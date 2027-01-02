// Relays: small GitHub automations the always-on runtime runs for a repository whose own settings cannot (or not yet) do the job.
// A `dispatch` relay watches a workflow and fires another workflow or a repository_dispatch event once per new watched head whose
// run succeeds, after a quiet period for a newer head. A
// `merge-when-green` relay merges a labelled pull request once every check it names is green on its head and, if asked, the base
// branch's latest completed run of a workflow is green; with `strict` it also judges named workflows' jobs (minus advisory ones) and updates a
// head that is behind its base. Like `drains.js poll`, no model turn is spent: each poll reads GitHub
// with conditional requests (an unchanged answer is a free 304) and acts. See docs/relays.md.
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { deskFailure } from "./desk-failure.js"
import { deliveryStatus, dispatchState, mergeDispatchPoll, reconcileDispatch, saveDispatchEvidence } from "./dispatch-journal.js"
import { drainsHome, quotaHold, rateLimitMessage, readDrainConfig, readDrainStates } from "./drains.js"
import { hasCloudLine, withCloudLine, withoutAiCredit } from "./merge-credit.js"
import { MERGE_RECEIPT, mergeCard, openRelayJournal, relayCard, validateRelayJournal } from "./relay-journal.js"
import { builder, planLine, provesMerge, readCandidates, readCommit, readTip, tidy } from "./relay-candidates.js"
import { takeLease } from "./poll-lease.js"
import { movedSince, readStates, savePolled, writeStates } from "./poll-state.js"

const DEFAULT_EVERY_SECONDS = 30
const MIN_EVERY_SECONDS = 10
/** A runner that fires every 30 s jitters, so a relay is due a little before its interval has fully passed. */
const DUE_SLACK_MS = 5_000
const HANDLED_KEPT = 200
/** A dispatch fires once the newest successful run on a new head has been the newest for this long. */
const DEFAULT_SETTLE_SECONDS = 60
const MAX_SETTLE_SECONDS = 3600
const HISTORY = 50
const MERGED_KEPT = 20
const FIRST_LOOK = "its first look"
/** A refused merge is tried again after this long, or at once when the head changes. */
const REFUSED_MS = 5 * 60_000
const LINE_MS = 60 * 60_000
/**
 * A status comment that only reports progress is edited at most this often; the merge always updates it. Each edit also
 * changes the pull request, so the next poll reads it and the labelled list again in full instead of as a free 304.
 */
const COMMENT_MS = 10 * 60_000
/**
 * A labelled pull request still waiting is read again no sooner than this, growing to the cap as it waits: while its checks run, every read of
 * them is a full (counted) answer, so reading each 30 s poll would spend most of the account's hourly quota on CI that takes minutes.
 */
const WAIT_READ_MIN_MS = 30_000
const WAIT_READ_MAX_MS = 60_000
/** A merge relay with nothing labelled polls less often: its interval stretches by one step per this many empty polls, up to `MAX_IDLE_STRETCH` times. */
const IDLE_POLLS_PER_STEP = 20
const MAX_IDLE_STRETCH = 4
/**
 * An idle relay (nothing labelled, nothing pending) never polls faster than this once it has backed off, however short its `everySeconds`.
 * A relay with `backOffWhenIdle: false` keeps its own interval: its idle polls are free 304s, and what it watches must be heard within seconds.
 */
const IDLE_FLOOR_SECONDS = 120
const SPEND_WINDOW_MS = 60 * 60_000
/**
 * A pass's reads stop this long after its runner started it, and a relay still reading then saves what it has and carries on next poll.
 * Shepherd stops a runner at 120 s, release lookup included, so the lease ends `LEASE_GRACE_MS` later, still inside that.
 */
const PASS_MS = 90_000
/** A pass that started late still gets this long, even if that runs past Shepherd's limit. */
const MIN_PASS_MS = 15_000
const LEASE_GRACE_MS = 15_000
/** A relay's last poll is named in its status once it took this long. */
const SLOW_POLL_MS = 10_000
const CHECKS_PAGE = 100
const COMMENT_PAGES = 5
const TYPES = ["dispatch", "merge-when-green"]
const METHODS = ["squash", "merge", "rebase"]
const RUN_FIELDS = ["id", "head_sha", "head_branch", "html_url", "run_number"]
const PLACEHOLDER = /\{\{\s*run\.(\w+)\s*\}\}/gu

export function relayPaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, "relays.json"), state: path.join(home, "relays-state.json") }
}

function problem(code, thing, probably, look, fix) {
  return new Error(deskFailure({ code, thing, probably, look, keepWorking: "no relay fired or merged and no marker moved", fix }))
}

// ── Config ──

const isText = (value) => typeof value === "string" && value.trim() !== ""
const textList = (value) => Array.isArray(value) && value.length > 0 && value.every(isText)
const isRepo = (value) => typeof value === "string" && /^[\w.-]+\/[\w.-]+$/u.test(value)
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

function checkValues(values, where, bad) {
  if (!isObject(values)) throw bad(`${where} is not an object`)
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string") throw bad(`${where}.${key} is not text`)
    for (const [, field] of value.matchAll(PLACEHOLDER)) if (!RUN_FIELDS.includes(field)) throw bad(`${where}.${key} names {{run.${field}}}; use one of ${RUN_FIELDS.map((name) => `{{run.${name}}}`).join(", ")}`)
  }
}

/** The relays in a config file's text, validated. A bad entry is an error, never a silent drop: a dropped relay would stop a deploy or a merge. */
export function parseRelayConfig(raw, file) {
  const bad = (what) => problem("desk_relays_config_invalid", "relays config", `${file} ${what}, probably a hand edit`, "open the file and compare it with docs/relays.md", "correct the entry and run the command again")
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw bad("is not valid JSON")
  }
  const list = isObject(parsed) ? parsed.relays : undefined
  if (!Array.isArray(list)) throw bad('has no "relays" array')
  if (parsed.mergeJournal !== undefined || parsed.dispatchJournal !== undefined) throw bad("needs mergeJournal or dispatchJournal on the individual relay")
  const names = new Set()
  return list.map((entry, index) => {
    const at = `relays[${index}]`
    if (!isObject(entry)) throw bad(`${at} is not an object`)
    const { name, type, account, readAccount, everySeconds, backOffWhenIdle } = entry
    if (typeof name !== "string" || !/^\w[\w .-]*$/u.test(name.trim())) throw bad(`${at}.name is not a name (letters, digits, spaces, "." and "-")`)
    if (names.has(name.trim())) throw bad(`${at} reuses the name ${name.trim()}`)
    names.add(name.trim())
    if (!TYPES.includes(type)) throw bad(`${at}.type is not ${TYPES.map((value) => JSON.stringify(value)).join(" or ")}`)
    if (account !== undefined && !isText(account)) throw bad(`${at}.account is not a GitHub login`)
    if (readAccount !== undefined && !isText(readAccount)) throw bad(`${at}.readAccount is not a GitHub login`)
    if (everySeconds !== undefined && (!Number.isInteger(everySeconds) || everySeconds < MIN_EVERY_SECONDS)) throw bad(`${at}.everySeconds is not a whole number of seconds, ${MIN_EVERY_SECONDS} or more`)
    if (backOffWhenIdle !== undefined && typeof backOffWhenIdle !== "boolean") throw bad(`${at}.backOffWhenIdle is not true or false`)
    const common = { name: name.trim(), type, ...(account === undefined ? {} : { account: account.trim() }), ...(readAccount === undefined ? {} : { readAccount: readAccount.trim() }), everySeconds: everySeconds ?? DEFAULT_EVERY_SECONDS, ...(backOffWhenIdle === false ? { backOffWhenIdle } : {}) }
    if (entry.mergeJournal !== undefined || entry.dispatchJournal !== undefined) Object.assign(common, validateRelayJournal(entry, at, bad))
    if (type === "dispatch") return { ...common, ...parseDispatch(entry, at, bad) }
    return { ...common, ...parseMerge(entry, at, bad) }
  })
}

function parseDispatch({ watch, fire, settleSeconds }, at, bad) {
  if (settleSeconds !== undefined && (!Number.isInteger(settleSeconds) || settleSeconds < 0 || settleSeconds > MAX_SETTLE_SECONDS)) throw bad(`${at}.settleSeconds is not a whole number of seconds, from 0 to ${MAX_SETTLE_SECONDS}`)
  if (!isObject(watch) || !isRepo(watch.repo) || !isText(watch.workflow)) throw bad(`${at}.watch needs "repo" (owner/name) and "workflow" (a file name such as ci.yml)`)
  if (watch.branch !== undefined && !isText(watch.branch)) throw bad(`${at}.watch.branch is not a branch name`)
  if (watch.conclusion !== undefined && watch.conclusion !== "success") throw bad(`${at}.watch.conclusion is not "success", the only conclusion that fires`)
  if (!isObject(fire) || !isRepo(fire.repo)) throw bad(`${at}.fire needs "repo" (owner/name)`)
  if (isText(fire.workflow) === isText(fire.event)) throw bad(`${at}.fire needs exactly one of "workflow" (a workflow_dispatch target) or "event" (a repository_dispatch type)`)
  if (fire.ref !== undefined && !isText(fire.ref)) throw bad(`${at}.fire.ref is not a branch name`)
  if (fire.inputs !== undefined) checkValues(fire.inputs, `${at}.fire.inputs`, bad)
  if (fire.inputs !== undefined && isText(fire.event)) throw bad(`${at}.fire.inputs only goes with "workflow"; a repository_dispatch event carries the run's details in client_payload`)
  return {
    watch: { repo: watch.repo, workflow: watch.workflow.trim(), ...(watch.branch === undefined ? {} : { branch: watch.branch.trim() }), conclusion: "success" },
    fire: { repo: fire.repo, ...(isText(fire.workflow) ? { workflow: fire.workflow.trim() } : { event: fire.event.trim() }), ...(fire.ref === undefined ? {} : { ref: fire.ref.trim() }), ...(fire.inputs === undefined ? {} : { inputs: fire.inputs }) },
    settleSeconds: settleSeconds ?? DEFAULT_SETTLE_SECONDS,
  }
}

const STRICT_FIELDS = ["requiredWorkflows", "advisoryJobs", "advisoryWorkflows", "requireCurrentBase", "serial", "testTogether"]
/** More at once would cost more runners than a line gains. */
const MAX_TOGETHER = 20

/** The strict-mode block: a bad field fails loudly, an unknown field too (a misspelt advisory list would otherwise make an advisory job block, or worse, silently not apply). */
function parseStrict(strict, at, bad) {
  if (!isObject(strict)) throw bad(`${at}.strict is not an object`)
  for (const key of Object.keys(strict)) if (!STRICT_FIELDS.includes(key)) throw bad(`${at}.strict.${key} is not a strict field; use ${STRICT_FIELDS.join(", ")}`)
  if (!textList(strict.requiredWorkflows)) throw bad(`${at}.strict.requiredWorkflows is not a non-empty list of workflow names or file names such as ci`)
  for (const key of ["advisoryJobs", "advisoryWorkflows"]) if (strict[key] !== undefined && !(Array.isArray(strict[key]) && strict[key].every(isText))) throw bad(`${at}.strict.${key} is not a list of names`)
  if (strict.testTogether !== undefined && !(Number.isInteger(strict.testTogether) && strict.testTogether >= 1 && strict.testTogether <= MAX_TOGETHER)) throw bad(`${at}.strict.testTogether is not a whole number of pull requests to test at once, from 1 to ${MAX_TOGETHER}`)
  if (strict.testTogether !== undefined && (strict.requireCurrentBase === false || strict.serial === false)) throw bad(`${at}.strict.testTogether needs requireCurrentBase and serial, which are on unless the entry turns them off`)
  for (const key of ["requireCurrentBase", "serial"]) if (strict[key] !== undefined && typeof strict[key] !== "boolean") throw bad(`${at}.strict.${key} is not true or false`)
  return {
    requiredWorkflows: strict.requiredWorkflows.map((name) => name.trim()),
    advisoryJobs: (strict.advisoryJobs ?? []).map((name) => name.trim()),
    advisoryWorkflows: (strict.advisoryWorkflows ?? []).map((name) => name.trim()),
    requireCurrentBase: strict.requireCurrentBase ?? true,
    serial: strict.serial ?? true,
    ...(strict.testTogether === undefined ? {} : { testTogether: strict.testTogether }),
  }
}

function parseMerge({ repo, label, method, deleteBranch, requiredChecks, requireMainWorkflowGreen, skippedPasses, updateBehind, strict, mergeJournal }, at, bad) {
  if (!isRepo(repo)) throw bad(`${at}.repo is not "owner/name"`)
  if (label !== undefined && !isText(label)) throw bad(`${at}.label is not a label name`)
  if (method !== undefined && !METHODS.includes(method)) throw bad(`${at}.method is not "squash", "merge" or "rebase"`)
  if (deleteBranch !== undefined && typeof deleteBranch !== "boolean") throw bad(`${at}.deleteBranch is not true or false`)
  if (!textList(requiredChecks)) throw bad(`${at}.requiredChecks is not a non-empty list of check names (a "*" matches any text)`)
  if (requireMainWorkflowGreen !== undefined && !isText(requireMainWorkflowGreen)) throw bad(`${at}.requireMainWorkflowGreen is not a workflow file name such as ci.yml`)
  if (skippedPasses !== undefined && typeof skippedPasses !== "boolean") throw bad(`${at}.skippedPasses is not true or false`)
  if (strict?.testTogether !== undefined) {
    if (method === "rebase") throw bad(`${at}.strict.testTogether needs method "squash" or "merge": a rebase lands files no candidate tested`)
    if (requireMainWorkflowGreen !== undefined) throw bad(`${at}.strict.testTogether judges the base by strict.requiredWorkflows, so leave out requireMainWorkflowGreen`)
    if (mergeJournal !== undefined) throw bad(`${at}.strict.testTogether already lets several machines share the line, so leave out mergeJournal`)
  }
  if (updateBehind !== undefined && typeof updateBehind !== "boolean") throw bad(`${at}.updateBehind is not true or false`)
  return {
    repo,
    label: (label ?? "merge-when-green").trim(),
    method: method ?? "squash",
    deleteBranch: deleteBranch ?? true,
    requiredChecks: requiredChecks.map((check) => check.trim()),
    ...(requireMainWorkflowGreen === undefined ? {} : { requireMainWorkflowGreen: requireMainWorkflowGreen.trim() }),
    ...(skippedPasses === undefined ? {} : { skippedPasses }),
    ...(updateBehind === undefined ? {} : { updateBehind }),
    ...(strict === undefined ? {} : { strict: parseStrict(strict, at, bad) }),
  }
}

export function readRelayConfig(file) {
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw problem("desk_relays_config_unreadable", "relays config", `${file} cannot be read (${error.code}), probably because its owner or permissions changed`, "check the file's permissions", "fix them and run the command again")
    return []
  }
  return parseRelayConfig(raw, file)
}

// ── State ──

export const readRelayStates = readStates

function note(state, now, event) {
  state.history = [...state.history, { at: new Date(now).toISOString(), ...event }].slice(-HISTORY)
}

// ── GitHub reads ──

const readerOf = (ctx) => ctx.readApi ?? ctx.api
const epochOf = (reader) => (typeof reader.credentialEpoch === "string" && reader.credentialEpoch !== "" ? reader.credentialEpoch : undefined)
const usableEntry = (stored, epoch) => (isObject(stored) && typeof stored.etag === "string" && stored.etag !== "" && "value" in stored && stored.epoch === epoch ? stored : undefined)

/**
 * One conditional read. `reduce` turns the body into the small value kept in the state next to the ETag, so a 304 (which costs
 * nothing against the quota) still hands back what the last answer meant. A value marked `volatile` is never cached.
 *
 * An entry belongs to the credential epoch of the client that reads (`readApi`, else `api`), kept as `epoch`: an entry from another
 * epoch, or a legacy entry with none, sends no validator and its body is not reused, so a switched account or refreshed token never
 * sees another's answer. A client with no epoch of its own (an injected one) is unidentified; it reuses only entries that have no
 * epoch either, which is that client's own caller's promise that it is one identity. Whether a stored value exists is tested by
 * presence, so a stored `false`, `0`, `""`, `null` or `[]` is reused. A 304 with nothing usable stored is read once more without
 * validators; a second 304 is a failure, never an empty answer.
 */
async function cached(ctx, state, route, reduce) {
  const reader = readerOf(ctx)
  const epoch = epochOf(reader)
  const hit = usableEntry(state.cache[route], epoch)
  ctx.touched.add(route)
  let answer = await reader.get(route, { etag: hit?.etag })
  if (answer.notModified && hit) return hit.value
  if (answer.notModified) {
    answer = await reader.get(route, {})
    if (answer.notModified) throw Object.assign(new Error(`Try the poll again later, and report it if it keeps happening: GitHub answered 304 Not Modified to ${route.split("?")[0]} although no ETag was sent, so there is nothing stored to reuse`), { code: "relays_unexpected_304", status: 304 })
  }
  const value = await reduce(answer.body, answer.next)
  if (value?.volatile) delete state.cache[route]
  else state.cache[route] = { etag: answer.etag, value, ...(epoch === undefined ? {} : { epoch }) }
  return value
}

const forget = (state, touched) => {
  for (const route of Object.keys(state.cache)) if (!touched.has(route)) delete state.cache[route]
}

const globPattern = (pattern) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u")

const httpProblem = (action, repo, response) => Object.assign(new Error(`Check that the relay's account can ${action} in ${repo}, then try again: GitHub answered HTTP ${response.status}${response.body?.message ? ` (${response.body.message})` : ""}`), { code: "relays_check_the_account_can", status: response.status })

// ── dispatch ──

const runSummary = (run) => ({ id: run.id, head_sha: run.head_sha, head_branch: run.head_branch, html_url: run.html_url, run_number: run.run_number })

const render = (text, run) => text.replace(PLACEHOLDER, (_, field) => String(run[field]))

async function prepareDispatch(ctx, state, relay, run) {
  const { fire } = relay
  const send = async (route, body, action) => {
    const response = await ctx.api.send("POST", route, body)
    if (!response.ok) throw Object.assign(httpProblem(action, fire.repo, response), { dispatchRefused: [400, 401, 403, 404, 422, 429].includes(response.status) })
    return `${fire.repo} ${fire.workflow ?? fire.event}`
  }
  if (fire.workflow) {
    const ref = fire.ref ?? (await cached(ctx, state, `/repos/${fire.repo}`, (body) => body.default_branch))
    const inputs = fire.inputs ? Object.fromEntries(Object.entries(fire.inputs).map(([key, value]) => [key, render(value, run)])) : undefined
    return () => send(`/repos/${fire.repo}/actions/workflows/${encodeURIComponent(fire.workflow)}/dispatches`, { ref, ...(inputs ? { inputs } : {}) }, `dispatch ${fire.workflow}`)
  }
  const client_payload = { relay: relay.name, run_id: run.id, run_url: run.html_url, head_sha: run.head_sha, head_branch: run.head_branch }
  return () => send(`/repos/${fire.repo}/dispatches`, { event_type: fire.event, client_payload }, `send the ${fire.event} event`)
}

/**
 * Records the fresh runs. The newest one on a head the relay has not fired for becomes the pending fire; a newer head restarts the
 * quiet period, and another run on the same head only updates which run is named. A head the relay fired for, or passed over for a
 * newer one, is remembered, so a second event's run that finishes on it later never fires it again, and never after a newer head.
 */
function recordHead(state, ctx, fresh) {
  const finished = new Set([state.lastFire?.headSha, ...(state.firedHeads ?? []), ...(state.passedOver ?? [])])
  const eligible = fresh.filter((run) => !finished.has(run.head_sha))
  const candidate = eligible.reduce((best, run) => (best === undefined || run.id > best.id ? run : best), undefined)
  if (!candidate) return
  const pending = state.pending
  const runs = (pending?.runs ?? 0) + fresh.length
  const now = new Date(ctx.now).toISOString()
  if (!pending) state.pending = { at: now, run: candidate, runs }
  else if (candidate.id < pending.run.id) state.pending = { ...pending, runs }
  else state.pending = { at: candidate.head_sha === pending.run.head_sha ? pending.at : now, run: candidate, runs }
  const passed = [pending?.run.head_sha, ...eligible.map((run) => run.head_sha)].filter((sha) => sha && sha !== state.pending.run.head_sha)
  if (passed.length > 0) state.passedOver = [...new Set([...(state.passedOver ?? []), ...passed])].slice(-HANDLED_KEPT)
}

/**
 * Fires once per watched head: a successful run on a head the relay has already fired for, or passed over for a newer one, is
 * remembered and never fires again, so a restart does not either. A run on a new head waits `settleSeconds` for a newer head, then fires once for the newest one. The first
 * poll only records the runs that already succeeded.
 */
async function runDispatch(relay, state, ctx) {
  const { watch } = relay
  const route = `/repos/${watch.repo}/actions/workflows/${encodeURIComponent(watch.workflow)}/runs?status=success&per_page=30&exclude_pull_requests=true${watch.branch ? `&branch=${encodeURIComponent(watch.branch)}` : ""}`
  const runs = await cached(ctx, state, route, (body) => body.workflow_runs.filter((run) => run.status === "completed" && run.conclusion === "success").map(runSummary))
  const prepare = (run) => prepareDispatch(ctx, state, relay, run)
  if ((ctx.api.dispatchJournalOf || state.delivery) && await reconcileDispatch({ relay, state, ctx, runs, prepare, refusedMs: REFUSED_MS })) return
  delete state.deliveryCard
  state.waitingOn = `the next successful ${watch.workflow} run${watch.branch ? ` on ${watch.branch}` : ""}`
  if (!state.seeded) {
    state.handled = runs.map((run) => run.id)
    state.seeded = true
    note(state, ctx.now, { event: "seeded", runs: runs.length })
    return
  }
  const handled = new Set(state.handled)
  const fresh = runs.filter((run) => !handled.has(run.id))
  if (fresh.length > 0) {
    state.handled = [...state.handled, ...fresh.map((run) => run.id)].slice(-HANDLED_KEPT)
    recordHead(state, ctx, fresh)
  }
  const { pending } = state
  state.idlePolls = pending || fresh.length > 0 ? 0 : (state.idlePolls ?? 0) + 1
  if (!pending) return
  const { head_sha: sha, id } = pending.run
  if (ctx.now < Date.parse(pending.at) + relay.settleSeconds * 1000) {
    state.waitingOn = `${relay.settleSeconds}s with no newer successful ${watch.workflow} run on a new head, then a fire for head ${short(sha)} (run ${id})`
    return
  }
  if (state.retryAt && ctx.now < Date.parse(state.retryAt)) {
    state.waitingOn = `a fire GitHub refused, to be tried again after ${state.retryAt}`
    return
  }
  if (ctx.moved()) {
    state.waitingOn = `another poll that is handling head ${short(sha)}`
    return
  }
  let target
  try {
    const fire = await prepare(pending.run)
    target = await fire()
  } catch (error) {
    state.retryAt = new Date(ctx.now + REFUSED_MS).toISOString()
    throw error
  }
  delete state.retryAt
  delete state.pending
  state.firedHeads = [...(state.firedHeads ?? []), sha].slice(-HANDLED_KEPT)
  state.lastFire = { at: new Date(ctx.now).toISOString(), runId: id, runUrl: pending.run.html_url, headSha: sha, runs: pending.runs, target }
  note(state, ctx.now, { event: "fired", runId: id, headSha: sha, runs: pending.runs, target })
  ctx.save()
}

// ── merge-when-green ──

/** Changes with anything about a pull request but whether it merges. `updated_at` moves for a comment added, edited or deleted too. */
const seenOf = (pull) => (isText(pull.updated_at) && isText(pull.head?.sha) ? digest(JSON.stringify([pull.updated_at, pull.head.sha, pull.base?.ref, Boolean(pull.draft), pull.title, pull.labels.map((label) => label.name).sort()])) : undefined)
const pullSummary = (body) => ({
  seen: seenOf(body),
  state: body.state,
  draft: Boolean(body.draft),
  commits: body.commits,
  comments: body.comments,
  headSha: body.head?.sha,
  headRef: body.head?.ref,
  headRepo: body.head?.repo?.full_name ?? null,
  baseRef: body.base?.ref,
  baseSha: body.base?.sha,
  baseRepo: body.base?.repo?.full_name,
  mergeable: body.mergeable ?? null,
  mergeableState: body.mergeable_state,
  labels: body.labels.map((label) => label.name),
  title: body.title ?? "",
  body: body.body ?? "",
})

// Whether a commit being squashed has the credit line Copilot's cloud requires, or what to wait for before that is known.
// GitHub caps the pull's commit list at 250. Compare the exact base and head instead, so a push cannot mix two branches' pages.
async function squashCredit(ctx, state, relay, pr) {
  if (relay.method !== "squash") return { cloud: false }
  const incomplete = "GitHub to return every commit on this branch before the relay can squash it"
  let cloud = false
  if (!isText(pr.baseSha) || !isText(pr.headSha) || !Number.isSafeInteger(pr.commits) || pr.commits < 1) return { hold: incomplete }
  const seen = new Set()
  for (let page = 1; page <= Math.ceil(pr.commits / CHECKS_PAGE); page++) {
    const route = `/repos/${relay.repo}/compare/${pr.baseSha}...${pr.headSha}?per_page=${CHECKS_PAGE}&page=${page}`
    // A page saved before this read looked for the line can't say whether it has it.
    if (state.cache[route] && typeof state.cache[route].value?.cloud !== "boolean") delete state.cache[route]
    const part = await cached(ctx, state, route, ({ total_commits, commits }) => {
      const cloud = commits.some(({ commit }) => hasCloudLine(commit?.message))
      // An older Desk that reads this page pauses on `credited`. Without it, that Desk would merge and leave the line out.
      return { total: total_commits, ids: commits.map(({ sha, commit }) => typeof commit?.message === "string" ? sha : null), cloud, credited: cloud }
    })
    if (part.total !== pr.commits || !part.ids.every(isText)) return { hold: incomplete }
    for (const id of part.ids) seen.add(id)
    cloud ||= part.cloud
  }
  return seen.size === pr.commits && seen.has(pr.headSha) ? { cloud } : { hold: incomplete }
}

/** A comment's lines outside its code blocks. `plain` is false when a fence is indented, quoted, in a list or never closed, or when there is HTML: then
 * nobody can tell here what is code, so every line is given, and the caller lets that doubt leave a hold standing. */
function outsideCode(body) {
  const all = body.split(/\r\n?|\n/u)
  const lines = []
  let open = null
  for (const line of all) {
    const fence = /^(?:`{3,}(?=[^`]*$)|~{3,})/u.exec(line)?.[0]
    if (/^[\s>*+\-\d.)]+(?:`{3}|~{3})/u.test(line) || (!open && /^[\s>*+\-\d.)]*</u.test(line) && !/^ {0,3}<!-- [^<>]* -->[ \t]*$/u.test(line))) return { lines: all, plain: false }
    if (open) {
      if (fence?.startsWith(open) && /^[ \t]*$/u.test(line.slice(fence.length))) open = null
    } else if (fence) open = fence
    else lines.push(line)
  }
  return open ? { lines: all, plain: false } : { lines, plain: true }
}

const MARKER = /^ {0,3}<!-- ouro-hold-ended: (\d+) -->[ \t]*$/u
/** The hold that an end names, null when it names none, or undefined when it has a marker that may be an example. `gh ouro-pr` puts what somebody typed
 * above its marker, and that can hold an open code block, so its own two forms are known by what else they say: a wait ended in its own comment names
 * itself, and a new comment links the wait just above the marker. */
function holdEnded(id, body) {
  const all = body.trimEnd().split(/\r\n?|\n/u)
  if (all[0].startsWith("No longer waiting: ")) {
    if (all.includes(`<!-- ouro-hold-ended: ${id} -->`)) return String(id)
    const last = MARKER.exec(all.at(-1))?.[1]
    if (last && all.at(-2) === "" && all.at(-3)?.startsWith("That ends [this wait](") && all.at(-3).endsWith(`#issuecomment-${last}).`)) return last
  }
  const { lines, plain } = outsideCode(body)
  const named = lines.map((line) => MARKER.exec(line)?.[1]).find(Boolean)
  if (named && plain) return named
  // A marker in code, a list, a quote or a sentence names a hold too, so such an end isn't one that names none.
  return body.includes("ouro-hold-ended:") ? undefined : null
}
const CLAIM = /^ {0,3}<!-- ouro-claim: [\w.-]+ -->[ \t]*$/u
const LOOK_AGAIN = /^ {0,3}Look again by:[ \t]*\d{4}-\d\d-\d\dT\d\d:\d\dZ[ \t]*$/u

// GitHub lists comments oldest first. Store only each page's trusted gh ouro-pr marks: a hold's comment id, or an end with
// the id of the hold it names, if any.
function waitPage(comments, next) {
  const marks = []
  for (const { id, author_association, body } of comments) {
    if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(author_association)) continue
    if (typeof body !== "string") return { incomplete: true }
    const line = body.split("\n", 1)[0].replaceAll("**", "").replace(/^[\s_*]+/u, "").trimEnd()
    // People also write "Waiting for CI", or that they no longer do, with no hold in mind. So a hold in those words needs a time to look
    // again, past or not, and an end needs its marker. A claim that waits holds the issue, not the merge.
    const { lines, plain } = outsideCode(body)
    if (/^waiting on/iu.test(line) || (/^waiting for(?![a-z])/iu.test(line) && lines.some((one) => LOOK_AGAIN.test(one)) && !(plain && lines.some((one) => CLAIM.test(one))))) marks.push({ hold: String(id) })
    else if (/^no longer waiting( (?:on|for)(?![a-z])|:|$)/iu.test(line)) {
      // A marker in code or in a sentence is an example, and would end somebody else's hold.
      const ends = holdEnded(id, body)
      if (ends === undefined) marks.push({ doubt: true })
      else if (ends || !/^no longer waiting for/iu.test(line)) marks.push({ ends })
    }
  }
  // An older version would misread these marks. It looks for `marks`, finds none and reads the comments again.
  return { waitMarks: marks, count: comments.length, more: next || comments.length === CHECKS_PAGE }
}

/** Whether a hold still stands. An end that names none counts only while one hold stands and no end before it named one, as in gh ouro-pr. */
function stillHeld(marks) {
  let holds = []
  let named = false
  for (const { hold, ends, doubt } of marks) {
    if (hold) holds.push(hold)
    else if (ends) holds = holds.filter((id) => id !== ends)
    else if (!doubt && holds.length === 1 && !named) holds = []
    named ||= Boolean(ends || doubt)
  }
  return holds.length > 0
}

const COMMENTS_MOVED = "GitHub to return every comment so the relay can check for a gh ouro-pr wait"
async function ouroPrHold(ctx, state, relay, number, pr) {
  const incomplete = COMMENTS_MOVED
  if (!Number.isSafeInteger(pr.comments) || pr.comments < 0) return incomplete
  const marks = []
  let seen = 0
  for (let page = 1; ; page++) {
    const route = `/repos/${relay.repo}/issues/${number}/comments?per_page=${CHECKS_PAGE}&page=${page}`
    // A page saved before every hold counted, or before "Waiting for" did, can lack one, so read it again.
    if (!state.cache[route]?.value?.waitMarks) delete state.cache[route]
    const part = await cached(ctx, state, route, waitPage)
    if (part.incomplete) return incomplete
    marks.push(...part.waitMarks)
    seen += part.count
    if (!part.more) break
    if (!part.count || seen > pr.comments) return incomplete
  }
  if (seen !== pr.comments) return incomplete
  return stillHeld(marks) ? "A gh ouro-pr hold hasn't ended. `gh ouro-pr merge <pull request>` lists each hold and how to end it, and merges when none is left." : null
}

/**
 * The message a merge lands with. GitHub copies the branch commits' co-author trailers into a squash commit unless the
 * message is given, and most AI credit must stay out, so the relay always gives the message. `cloud` says a squashed
 * commit has the one line that stays.
 */
function mergeMessage(pr, number, method, cloud) {
  if (method === "rebase") return {}
  const body = cloud ? withCloudLine(pr.body) : withoutAiCredit(pr.body)
  return { commit_title: method === "squash" ? `${pr.title} (#${number})` : `Merge pull request #${number} from ${pr.headRef}`, commit_message: body }
}

const checkSummary = (run) => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion ?? null, startedAt: run.started_at ?? null })

/** A queued run has no start time. Choose one ordering for the whole check: mixing time and id pairwise can pick an older green run. */
function latestAttempt(attempts, shared) {
  const timed = !shared || attempts.every((run) => run.startedAt)
  let newest
  for (const run of attempts) {
    if (!newest || ((timed && (run.startedAt ?? "").localeCompare(newest.startedAt ?? "")) || (run.id ?? 0) - (newest.id ?? 0)) >= 0) newest = run
  }
  return newest
}

/** Conclusions that say nothing against a head when nobody requires the check. */
const NOT_AGAINST = new Set(["success", "skipped", "neutral", "cancelled"])
const latestCheckRuns = (runs, shared) => [...Map.groupBy(runs, (run) => run.name).values()].map(group => latestAttempt(group, shared))

/** Whether the newest attempt of any check, or a commit status, failed: an earlier attempt that a rerun replaced doesn't count. */
const anyFailed = (runs, statuses, shared) => [...latestCheckRuns(runs, shared), ...statuses.map(statusAsRun)].some((run) => run.status === "completed" && !NOT_AGAINST.has(run.conclusion))

/** The head's check runs. More than a page cannot be told apart by the first page's ETag, so that answer is read in full every poll. */
async function readChecks(ctx, state, repo, sha) {
  const route = `/repos/${repo}/commits/${sha}/check-runs?per_page=${CHECKS_PAGE}`
  // A cached read from before check runs kept their ids and start times cannot tell the newest attempt, so it is read again.
  // An entry the reader may not use, or one without a runs list, is dropped as well.
  const stored = usableEntry(state.cache[route], epochOf(readerOf(ctx)))
  if (state.cache[route] && !(Array.isArray(stored?.value?.runs) && !stored.value.runs.some((run) => run.id === undefined))) delete state.cache[route]
  return cached(ctx, state, route, async (body) => {
    const runs = [...body.check_runs]
    for (let page = 2; page <= Math.ceil(body.total_count / CHECKS_PAGE); page++) runs.push(...(await readerOf(ctx).get(`/repos/${repo}/commits/${sha}/check-runs?per_page=${CHECKS_PAGE}&page=${page}`)).body.check_runs)
    return { runs: runs.map(checkSummary), volatile: body.total_count > CHECKS_PAGE }
  })
}

/** The head's commit statuses, newest per context, as the combined status lists them. A `pending` or `error` state is not green, and an empty list is not a verdict. */
async function readStatuses(ctx, state, repo, sha) {
  const route = `/repos/${repo}/commits/${sha}/status?per_page=${CHECKS_PAGE}`
  return cached(ctx, state, route, async (body) => {
    const statuses = [...body.statuses]
    for (let page = 2; page <= Math.ceil(body.total_count / CHECKS_PAGE); page++) statuses.push(...(await readerOf(ctx).get(`${route}&page=${page}`)).body.statuses)
    return { statuses: statuses.map((status) => ({ context: status.context, state: status.state })), volatile: body.total_count > CHECKS_PAGE }
  })
}

/** A commit status judged like a check run: `success` is green, `pending` is still running, and `failure` and `error` are red. */
const statusAsRun = (status) => ({ name: status.context, status: status.state === "pending" ? "in_progress" : "completed", conclusion: status.state === "pending" ? null : status.state === "success" ? "success" : "failure" })

// A retry replaces the result in the runs list. It isn't evidence of either recovery or failure.
async function lastVerdict(ctx, state, repo, run) {
  let attempt = run.attempt
  let result = run
  while (result.status !== "completed" || result.conclusion === "cancelled") {
    if (!(attempt > 1)) return null
    result = await cached(ctx, state, `/repos/${repo}/actions/runs/${run.id}/attempts/${--attempt}`, workflowRunSummary)
  }
  return { id: run.id, workflowId: run.workflowId, conclusion: result.conclusion, url: run.url, attempt: result === run ? undefined : attempt }
}

async function readMain(ctx, state, repo, workflow, branch) {
  const route = `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=20&exclude_pull_requests=true`
  for (let page = 1; ; page++) {
    const part = await cached(ctx, state, page === 1 ? route : `${route}&page=${page}`, (body, more) => ({
      runs: body.workflow_runs.map(run => ({ ...workflowRunSummary(run), url: run.html_url, attempt: run.run_attempt, event: run.event })), more,
    }))
    // A fork's pull request from its own branch of the same name is listed too; it says nothing about this branch.
    for (const run of part.runs.filter(run => !run.event?.startsWith("pull_request"))) {
      const verdict = await lastVerdict(ctx, state, repo, run)
      if (verdict) return verdict
    }
    if (!part.more || part.runs.length < 20) return null
  }
}

const shown = (runs) => `${runs.slice(0, 3).map((run) => `${run.name} ${run.status === "completed" ? run.conclusion : run.status}`).join(", ")}${runs.length > 3 ? `, and ${runs.length - 3} more` : ""}`

/** The conclusions a `skippedPasses` relay also accepts. Every other conclusion, and a check still running, keeps the pull request waiting. */
const SKIPPED_PASSES = new Set(["skipped", "neutral"])

/**
 * GitHub posts a matrix job that is skipped before it expands under its literal template name, such as `npm test (${{ matrix.os }}, ...)`.
 * A skipped check like that matches every required pattern that starts with the text before its first `${{`.
 */
const skippedTemplateMatches = (run, required) => {
  const at = run.name.indexOf("${{")
  return run.conclusion === "skipped" && at > 0 && required.startsWith(run.name.slice(0, at))
}

/** An unexpanded matrix template that GitHub skipped stands in for a matrix that never ran; it says nothing once the matrix ran under expanded names. */
const isTemplateSkip = (run) => run.conclusion === "skipped" && run.name.includes("${{")

/** A matrix job cancelled before it expanded is posted under its literal template name too; it is only a placeholder once the same job's expanded shards are on the head. */
const isCancelledTemplate = (run, newest) => {
  const at = run.name.indexOf("${{")
  return run.conclusion === "cancelled" && at > 0 && newest.some((other) => other !== run && !other.name.includes("${{") && other.name.startsWith(run.name.slice(0, at)))
}

/**
 * What still keeps the head from merging, as one line per entry that is not fully green. Only the newest attempt of each check counts, and it counts only
 * when it completed with `success`, or with `skipped` or `neutral` when `skippedPasses` is set. Each required pattern must also match something.
 * Every other check run and commit status on the head must be green too: a check that is not required (a path-filtered one, say) still blocks while it fails or runs, whatever `skippedPasses` says.
 * Only a required check needs `skippedPasses` for a skip: a skipped or neutral check that nothing requires never holds the head.
 */
export function waitingOnChecks(requiredChecks, runs, skippedPasses = false, statuses = [], shared = false) {
  const green = (run) => run.status === "completed" && (run.conclusion === "success" || (skippedPasses && SKIPPED_PASSES.has(run.conclusion)))
  const newest = [...latestCheckRuns(runs, shared), ...statuses.map(statusAsRun)]
  const counted = new Set()
  const required = requiredChecks.flatMap((required) => {
    const found = newest.filter((run) => globPattern(required).test(run.name) || skippedTemplateMatches(run, required))
    const expanded = found.filter((run) => !isTemplateSkip(run) && !isCancelledTemplate(run, newest))
    const matching = expanded.length > 0 ? expanded : found
    for (const run of found) counted.add(run)
    if (matching.length === 0) return [`${required}: not started`]
    const notGreen = matching.filter((run) => !green(run))
    return notGreen.length === 0 ? [] : [`${required}: ${notGreen.length === matching.length && matching.length === 1 ? shown(notGreen) : `${notGreen.length} of ${matching.length} not green (${shown(notGreen)})`}`]
  })
  // A check nobody required holds the head while it is still going or once it ended in anything but success, skipped, neutral or cancelled (failure, timed out, action required); skipped, neutral and cancelled ones (a superseded run, a path filter) say nothing against it.
  const others = newest.filter((run) => !counted.has(run) && (run.status !== "completed" || !NOT_AGAINST.has(run.conclusion)))
  return others.length === 0 ? required : [...required, `${others.length} other check${others.length === 1 ? "" : "s"} on the head not green (${shown(others)})`]
}

const MERGE_CHECKS_FILE = ".github/merge-checks.json"
/** A base branch without the file is asked again no sooner than this; each answer of 404 is a counted call. */
const NO_MERGE_CHECKS_MS = 5 * 60_000

/**
 * The repository's own merge predicate: `required` in `.github/merge-checks.json` on the base branch. When the file is there, those names (globs) are the only checks
 * judged, in place of the relay's `requiredChecks` and of every other check on the head, and a check that has not reported counts as missing. The answer is kept
 * with its ETag, so an unchanged file on an unchanged base is a free 304. Returns the list, or null when the base has no usable file.
 */
async function readMergeChecks(ctx, state, relay, baseRef) {
  const missing = (state.noMergeChecks ??= {})
  if (missing[baseRef] && ctx.now - Date.parse(missing[baseRef]) < NO_MERGE_CHECKS_MS) return null
  const route = `/repos/${relay.repo}/contents/${MERGE_CHECKS_FILE}?ref=${encodeURIComponent(baseRef)}`
  try {
    const required = await cached(ctx, state, route, (body) => {
      try {
        const list = JSON.parse(Buffer.from(body.content, "base64").toString("utf8")).required
        return { required: textList(list) ? list.map((name) => name.trim()) : null }
      } catch {
        return { required: null }
      }
    })
    delete missing[baseRef]
    return required.required
  } catch (error) {
    if (error.status !== 404) throw error
    missing[baseRef] = new Date(ctx.now).toISOString()
    return null
  }
}

const RED = new Set(["failure", "timed_out", "cancelled", "startup_failure"])
const MERGEABLE = new Set(["clean", "unstable", "has_hooks"])
const mergeabilityUnknown = (pr, shared) => pr.mergeableState === "unknown" || (pr.mergeable === null && (!shared || !pr.mergeableState))

function waitingOnPull(pr, allowBehind, shared) {
  if (pr.draft) return ["it is a draft"]
  if (pr.mergeable === false || pr.mergeableState === "dirty") return ["it has merge conflicts"]
  // An unknown answer is not waited out: the merge request itself makes GitHub work it out (see `mergeabilityUnknown`).
  if (pr.mergeableState === "behind" && !allowBehind) return [`it is behind ${pr.baseRef}`]
  if (!MERGEABLE.has(pr.mergeableState) && pr.mergeableState !== "behind" && !mergeabilityUnknown(pr, shared)) return [`GitHub reports it as ${pr.mergeableState}, so the branch rules do not let it merge`]
  return []
}


// ── strict mode ──

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase()
/** A workflow is named by its `name:` or its file's name without the extension, so `ci` matches `ci.yml` and a workflow called `ci`. */
const workflowNamed = (run, name) => sameName(run.name, name) || sameName(path.posix.basename(run.path).replace(/\.ya?ml$/iu, ""), name)
/** A job is named exactly, or as a matrix job that starts with the name and a parenthesis (`resource-macos (14)`). */
const jobNamed = (job, names) => names.some((name) => sameName(job, name) || job.toLowerCase().startsWith(`${name.toLowerCase()} (`))

const workflowRunSummary = (run) => ({ id: run.id, workflowId: run.workflow_id, name: run.name, path: run.path, status: run.status, conclusion: run.conclusion ?? null, runNumber: run.run_number, event: run.event ?? null, branch: run.head_branch ?? null, tries: run.run_attempt ?? 1, took: run.status === "completed" ? Date.parse(run.updated_at) - Date.parse(run.run_started_at) || 0 : 0 })

/** Every workflow run on the head. */
async function readAllRuns(ctx, state, repo, sha) {
  const route = `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`
  // A list saved before runs kept what started them can't say which workflows a pull request runs.
  if (state.cache[route]?.value?.runs?.some((run) => run.event === undefined)) delete state.cache[route]
  const { runs } = await cached(ctx, state, route, async body => {
    const runs = body.workflow_runs.map(workflowRunSummary)
    for (let page = 2; page <= Math.ceil(body.total_count / 100); page++) runs.push(...(await readerOf(ctx).get(`${route}&page=${page}`)).body.workflow_runs.map(workflowRunSummary))
    return { runs, volatile: body.total_count > 100 }
  })
  return runs
}

/** The newest run of each workflow on the head; an older run of the same workflow was superseded. */
async function readWorkflowRuns(ctx, state, repo, sha) {
  const runs = await readAllRuns(ctx, state, repo, sha)
  const newest = new Map()
  for (const run of runs) if (!newest.has(run.workflowId) || run.runNumber > newest.get(run.workflowId).runNumber) newest.set(run.workflowId, run)
  return [...newest.values()]
}

async function readJobs(ctx, state, repo, runId, attempt) {
  const route = `/repos/${repo}/actions/runs/${runId}${attempt ? `/attempts/${attempt}/jobs?` : "/jobs?filter=latest&"}per_page=${CHECKS_PAGE}`
  return cached(ctx, state, route, async (body) => {
    const jobs = [...body.jobs]
    for (let page = 2; page <= Math.ceil(body.total_count / CHECKS_PAGE); page++) jobs.push(...(await readerOf(ctx).get(`${route}&page=${page}`)).body.jobs)
    return { jobs: jobs.map((job) => ({ name: job.name, status: job.status, conclusion: job.conclusion ?? null })), volatile: body.total_count > CHECKS_PAGE || body.jobs.some((job) => job.status !== "completed") }
  })
}

/**
 * Strict judgement of the head: every job of each required workflow finished green (a skip counts only with `skippedPasses`), except the advisory jobs
 * and the jobs of advisory workflows, which are ignored and only named as warnings. The head's other checks are judged as in plain mode, minus the advisory ones.
 */
async function strictChecks(relay, state, ctx, sha, failures = [], repoChecks, rollsBack) {
  const { strict } = relay
  const workflowRuns = await readWorkflowRuns(ctx, state, relay.repo, sha)
  const advisoryJobs = strict.advisoryJobs
  const derived = []
  const requiredJobs = []
  const waiting = []
  const warnings = []
  let red = false
  for (const run of workflowRuns.filter((candidate) => strict.advisoryWorkflows.some((name) => workflowNamed(candidate, name)))) {
    const { jobs } = await readJobs(ctx, state, relay.repo, run.id)
    derived.push(...jobs.map((job) => job.name))
  }
  const green = (job) => job.status === "completed" && (job.conclusion === "success" || (relay.skippedPasses && SKIPPED_PASSES.has(job.conclusion)))
  // A repository predicate replaces the normal list, not the obligation to prove every failed workflow by identity.
  const required = failures.filter(f => f.id).map(failure => ({ name: failure.name, run: workflowRuns.find(run => run.workflowId === failure.id), failure }))
  if (!repoChecks) for (const name of strict.requiredWorkflows) {
    if (!failures.some(f => f.path && workflowNamed(f, name))) required.push({ name, run: workflowRuns.find(candidate => workflowNamed(candidate, name)) })
  }
  for (const { name, run, failure } of required) {
    if (!run) {
      waiting.push(`${name} has not started on this head`)
      continue
    }
    const { jobs } = await readJobs(ctx, state, relay.repo, run.id)
    requiredJobs.push(...jobs.map((job) => job.name))
    const judged = jobs.filter((job) => !jobNamed(job.name, advisoryJobs))
    warnings.push(...jobs.filter((job) => jobNamed(job.name, advisoryJobs) && !green(job) && !SKIPPED_PASSES.has(job.conclusion)).map((job) => `${name} job ${job.name} ${job.status === "completed" ? job.conclusion : job.status} (advisory)`))
    const before = waiting.length
    for (const job of judged) {
      if (job.status !== "completed") waiting.push(`${name} job ${job.name} to finish (${job.status})`)
      else if (!green(job)) {
        red = true
        waiting.push(`${name} job ${job.name} finished ${job.conclusion}`)
      }
    }
    if (waiting.length === before && run.status !== "completed") waiting.push(`${name} to finish (more of its jobs have not started)`)
    else if (waiting.length === before && judged.length === 0 && run.status === "completed" && run.conclusion !== "success") waiting.push(`${name} finished ${run.conclusion} with no job to judge`)
    if (waiting.length === before) {
      const advisoryFailure = jobs.some(job => jobNamed(job.name, advisoryJobs) && RED.has(job.conclusion))
      if (run.conclusion !== "success" && !(relay.skippedPasses && SKIPPED_PASSES.has(run.conclusion)) && !(run.conclusion === "failure" && advisoryFailure)) {
        red = true
        waiting.push(`${name} to finish successfully on this head`)
      }
      // A job that failed on the base must pass here, unless this head rolls back the commit that could have added it.
      for (const failed of failure?.jobs ?? []) {
        const same = jobs.filter(job => job.name === failed)
        if (same.length ? !same.every(green) : !(await rollsBack?.(failure))) waiting.push(`${name} job ${failed} to pass on this head`)
      }
    }
  }
  const { runs } = await readChecks(ctx, state, relay.repo, sha)
  const { statuses } = await readStatuses(ctx, state, relay.repo, sha)
  // A job name an advisory workflow shares with a required workflow's job stays judged: only the operator's own advisoryJobs may silence it.
  const ignored = [...advisoryJobs, ...derived.filter((name) => !requiredJobs.some((required) => sameName(required, name)))]
  const kept = repoChecks ? runs : runs.filter((run) => !jobNamed(run.name, ignored))
  warnings.push(...runs.filter((run) => jobNamed(run.name, ignored) && run.status === "completed" && !SKIPPED_PASSES.has(run.conclusion) && run.conclusion !== "success").map((run) => `${run.name} ${run.conclusion} (advisory)`))
  waiting.push(...waitingOnChecks(repoChecks ?? relay.requiredChecks, kept, relay.skippedPasses, statuses, strict.requireCurrentBase || Boolean(ctx.admit)))
  return { waiting, warnings: [...new Set(warnings)], red: red || anyFailed(kept, statuses, strict.requireCurrentBase || Boolean(ctx.admit)) }
}

const changedPaths = body => body.files?.length < 300 ? body.files.flatMap(file => [file.filename, file.previous_filename].filter(isText)) : null

async function compareHead(ctx, state, relay, pr) {
  const route = `/repos/${relay.repo}/compare/${encodeURIComponent(pr.baseRef)}...${pr.headSha}?per_page=1`
  // Older comparisons kept only the status, not the commits it describes.
  if (state.cache[route]?.value?.base === undefined) delete state.cache[route]
  return cached(ctx, state, route, body => ({ status: body.status, base: body.base_commit?.sha ?? null, fork: body.merge_base_commit?.sha, paths: changedPaths(body) }))
}

const behind = ({ status }) => status === "behind" || status === "diverged"
const headIsBehind = async (ctx, state, relay, pr) => behind(await compareHead(ctx, state, relay, pr))

const BASE_RUN_PAGES = 3

// A file at a commit never comes back, so its absence is kept like any other answer.
async function fileGone(ctx, state, route) {
  ctx.touched.add(route)
  if (state.cache[route]?.value?.gone) return true
  try {
    return (await cached(ctx, state, route, () => ({ gone: false }))).gone
  } catch (error) {
    if (error.status !== 404) throw error
    state.cache[route] = { value: { gone: true } }
    return true
  }
}

/** A strict relay can require a workflow on the head without setting a separate main-workflow gate. */
async function baseFailures(ctx, state, relay, pr, tip = pr.baseSha, fresh = false) {
  if (!relay.strict.serial) return []
  const branch = pr.baseRef
  const { line } = ctx
  if (!fresh && line.health?.branch === branch && line.health.tip === tip) return line.health.failures
  const { repo, strict, requireMainWorkflowGreen } = relay
  const main = requireMainWorkflowGreen && branch === await cached(ctx, state, `/repos/${repo}`, body => body.default_branch)
    ? await readMain(ctx, state, repo, requireMainWorkflowGreen, branch) : null
  const route = `/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100&exclude_pull_requests=true`
  const failures = new Map()
  const answered = new Set()
  const pending = new Set()
  const seen = new Set()
  const verdicts = []
  const required = new Set(strict.requiredWorkflows)
  let mainMissing = main && main.conclusion !== "success"
  const readPage = at => cached(ctx, state, at, (body, more) => ({
    runs: body.workflow_runs.filter(run => run.head_branch === branch && !run.event?.startsWith("pull_request"))
      .map(run => ({ ...workflowRunSummary(run), sha: run.head_sha, attempt: run.run_attempt })), more,
  }))
  const consider = async run => {
    const id = run.workflowId
    if (seen.has(`${id} ${run.id}`)) return
    seen.add(`${id} ${run.id}`)
    if (run.status !== "completed") pending.add(`${run.sha} ${id}`)
    if (answered.has(id)) return
    const gate = run.id === main?.id || failures.get(id)?.gate
    if (!gate && !strict.requiredWorkflows.some(name => workflowNamed(run, name))) return
    if (run.id === main?.id) mainMissing = false
    const result = await lastVerdict(ctx, state, repo, run)
    // Since the last green run, a commit whose run failed or never finished could be the one that broke it.
    if (!result) return void failures.get(id)?.suspects.push(run.sha)
    const jobs = result.conclusion === "success" ? [] : (await readJobs(ctx, state, repo, run.id, result.attempt)).jobs
    const failed = jobs.filter(job => !["success", "skipped", "neutral"].includes(job.conclusion))
    const blocking = failed.filter(job => gate || !jobNamed(job.name, strict.advisoryJobs))
    // A run whose jobs were all skipped tested nothing: it neither breaks nor heals the branch.
    if (!failed.length && SKIPPED_PASSES.has(result.conclusion)) return
    verdicts.push(run)
    if (result.conclusion === "success" || (failed.length && !blocking.length)) {
      answered.add(id)
      // A display name and a file name can overlap. One identity cannot end the search for both.
      for (const name of required) if (workflowNamed(run, name)) {
        required.delete(name)
        break
      }
      if (failures.has(id)) failures.get(id).good = run.sha
    } else {
      if (!failures.has(id)) failures.set(id, { id, gate, name: run.name, path: run.path, tip: run.sha, jobs: blocking.map(job => job.name), red: [], suspects: [] })
      failures.get(id).red.push(run.sha)
      failures.get(id).suspects.push(run.sha)
    }
  }
  const settled = () => !required.size && !mainMissing && [...failures.values()].every(failure => failure.good)
  let capped = false
  for (let page = 1; ; page++) {
    const part = await readPage(`${route}&page=${page}`)
    for (const run of part.runs) await consider(run)
    if (!part.more || settled()) break
    // Other workflows' runs can bury a required one; past a few pages, each workflow's own list is cheaper.
    if (page >= BASE_RUN_PAGES) {
      capped = true
      break
    }
  }
  if (capped) {
    const ids = new Set([...failures.values()].filter(failure => !failure.good).map(failure => failure.id))
    if (mainMissing) ids.add(main.workflowId)
    if (required.size) {
      const workflows = await cached(ctx, state, `/repos/${repo}/actions/workflows?per_page=100`, body => body.workflows.map(({ id, name, path }) => ({ id, name, path })))
      for (const name of required) for (const workflow of workflows) if (workflowNamed(workflow, name)) ids.add(workflow.id)
    }
    for (const id of [...ids].filter(Number.isInteger)) {
      const own = `/repos/${repo}/actions/workflows/${id}/runs?branch=${encodeURIComponent(branch)}&per_page=100&exclude_pull_requests=true`
      // Past one page, only a known failure still looking for its last green run (or the gate's missing run) earns more reads; the loop has already stopped for one that found it.
      const searching = () => failures.has(id) || (mainMissing && id === main.workflowId)
      for (let page = 1; !answered.has(id) && (page === 1 || searching()); page++) {
        const part = await readPage(`${own}&page=${page}`)
        for (const run of part.runs) await consider(run)
        if (!part.more) break
      }
    }
  }
  // A workflow whose file is gone from the branch (renamed, say) can't keep it red once a workflow of the same name has answered in its place:
  // on its newest red commit or one built on it, never from before the break. On a base rewritten past that commit, a result on the new
  // history counts: the tip itself, or a commit the tip is built on that the old red commit never contained.
  const answersFor = async failure => {
    const contains = async (older, newer) => older === newer || await cached(ctx, state, `/repos/${repo}/compare/${older}...${newer}?per_page=1&page=1`, body => body.status === "ahead")
    const rewritten = !(await contains(failure.tip, tip))
    const answers = async sha => rewritten ? sha === tip || (await contains(sha, tip) && !(await contains(sha, failure.tip))) : contains(failure.tip, sha)
    for (const name of strict.requiredWorkflows.filter(name => workflowNamed(failure, name))) {
      let found = false
      for (const run of verdicts) {
        if (run.workflowId === failure.id || !workflowNamed(run, name)) continue
        if ((found = await answers(run.sha))) break
      }
      if (!found) return false
    }
    return true
  }
  for (const [id, failure] of failures) {
    const names = strict.requiredWorkflows.filter(name => workflowNamed(failure, name))
    if (!names.length || !failure.path?.startsWith(".github/workflows/")) continue
    if (await fileGone(ctx, state, `/repos/${repo}/contents/${encodeURI(failure.path.split("@")[0])}?ref=${tip}`) && await answersFor(failure)) {
      failures.delete(id)
      // A replacement that fails too has no green run of its own yet: the old one's history says what broke.
      for (const other of failures.values()) if (!other.good && names.some(name => workflowNamed(other, name))) {
        other.good = failure.good
        other.suspects.push(...failure.suspects.filter(sha => !other.suspects.includes(sha)))
      }
    }
  }
  if (mainMissing) failures.set(null, { name: requireMainWorkflowGreen })
  if (line.health?.branch === branch && line.health.failures.length && !failures.size) line.recovered = true
  line.health = { branch, tip, main, failures: [...failures.values()], pending }
  return line.health.failures
}

const commitFiles = (body, more) => ({ parent: body.parents?.[0]?.sha, parents: body.parents?.map(parent => parent.sha), changed: more ? null : changedPaths(body) })

/** A branch that contains a suspect and whose net changes put its files back as they were before it. */
async function reverts(ctx, state, repo, pr, comparison, suspect, newer) {
  const { parent, changed } = await cached(ctx, state, `/repos/${repo}/commits/${suspect}`, commitFiles)
  if (!parent || !changed?.length || !changed.every(file => comparison.paths?.includes(file))) return false
  const remaining = await cached(ctx, state, `/repos/${repo}/compare/${parent}...${pr.headSha}?per_page=1&page=1`, body =>
    body.merge_base_commit?.sha === parent ? changedPaths(body) : null)
  if (!remaining || changed.some(file => remaining.includes(file))) return false
  return newer.includes(comparison.fork) || cached(ctx, state, `/repos/${repo}/compare/${suspect}...${pr.headSha}?per_page=1&page=1`, body => body.merge_base_commit?.sha === suspect)
}

/**
 * Compare the net changes, not claims or an early revert that later commits might undo. GitHub caps files at 300.
 * Which suspect broke the branch can be unknown (a cancelled run, say), so reverting any of them earns the turn; its checks still decide.
 */
async function restoresBase(ctx, state, relay, pr, comparison, failures) {
  const { repo } = relay
  const pending = ctx.line.health?.pending ?? new Set()
  for (const { id, tip, good, red, suspects = red } of failures) {
    if (!good || !tip || !comparison.base || comparison.fork === good) return false
    // A newer base with no run coming (skipped CI, a path filter) still holds the failing code; one still running may not.
    if (comparison.base !== tip && (pending.has(`${comparison.base} ${id}`) ||
      !(await cached(ctx, state, `/repos/${repo}/compare/${tip}...${comparison.base}?per_page=1&page=1`, body => body.status === "ahead")))) return false
    let found = false
    // Oldest first: the earliest suspect is the likeliest cause.
    for (let at = suspects.length - 1; at >= 0 && !found; at--) found = await reverts(ctx, state, repo, pr, comparison, suspects[at], suspects.slice(0, at + 1))
    if (!found) return false
  }
  return true
}

/**
 * A red main never holds a head that already answers it: the head holds main's tip and every job that failed on main's run is green on the head.
 * A revert of the breaking commit, a fix and a flake that passed this time all qualify; an unrelated head that still fails the job does not.
 * Check runs of any event count (push, pull_request or a dispatch). A job that failed on main but has no run on the head (it runs only on push, say)
 * is asked for once per head with a `workflow_dispatch` of the main workflow on the head's branch; a workflow that cannot be dispatched is named in the reason.
 * Returns `{ healedBy }` (the failed jobs' names) when the head answers main, `{ notes }` (lines for the status comment) when it may yet, or null when it does not.
 */
async function headHealsMain(ctx, state, relay, record, pr, main) {
  try {
    if (await headIsBehind(ctx, state, relay, pr)) return null
    const { jobs } = await readJobs(ctx, state, relay.repo, main.id, main.attempt)
    const failed = jobs.filter((job) => job.status === "completed" && RED.has(job.conclusion)).map((job) => job.name)
    if (failed.length === 0) return null
    const { runs } = await readChecks(ctx, state, relay.repo, pr.headSha)
    const newest = (name) => {
      const attempts = runs.filter((run) => sameName(run.name, name))
      return ctx.admit ? latestAttempt(attempts, true) : attempts.sort((a, b) => b.id - a.id)[0]
    }
    if (failed.every((name) => newest(name)?.status === "completed" && newest(name).conclusion === "success")) return { healedBy: failed }
    if (failed.some((name) => newest(name) && !(newest(name).status === "completed" && newest(name).conclusion === "success"))) return null
    if (ctx.rechecking) return null
    return { notes: [await dispatchMissing(ctx, state, relay, record, pr, failed.filter((name) => !newest(name)))] }
  } catch (error) {
    if (ctx.admit) throw error
    return null
  }
}

/** Asks for the main workflow on the head's branch once per head, and says in a line what the head waits for or why nothing can be done. */
async function dispatchMissing(ctx, state, relay, record, pr, missing) {
  const workflow = relay.requireMainWorkflowGreen
  const names = missing.join(", ")
  if (record.dispatch?.sha !== pr.headSha) {
    const sameRepo = pr.headRepo && pr.headRepo.toLowerCase() === pr.baseRepo.toLowerCase()
    const response = sameRepo ? await ctx.api.send("POST", `/repos/${relay.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, { ref: pr.headRef }) : null
    const reason = !sameRepo ? "its branch is in a fork, which cannot be dispatched"
      : response.ok ? null
        : response.status === 422 && /workflow_dispatch/iu.test(response.body.message) ? `${workflow} has no \`workflow_dispatch\` trigger, so nothing can run those jobs on a pull request head. Add \`workflow_dispatch:\` under \`on:\` in ${workflow}`
          : `dispatching ${workflow} answered HTTP ${response.status} (${response.body.message})`
    record.dispatch = { sha: pr.headSha, at: new Date(ctx.now).toISOString(), ...(reason ? { failed: reason } : {}) }
    note(state, ctx.now, { event: "dispatched-missing-jobs", head: short(pr.headSha), ok: !reason, jobs: missing, ...(reason ? { reason } : {}) })
  }
  return record.dispatch.failed
    ? `${names} failed on ${pr.baseRef} but never ran on this head, and ${record.dispatch.failed}`
    : `${names} failed on ${pr.baseRef} but have not run on this head; dispatched ${workflow} on \`${pr.headRef}\` and waiting for it`
}

const QUEUED = /^queued behind #/u

/** A place in line lapses after `LINE_MS` without an answer, because a check that never starts must not stop everyone behind it. */
const placeLasts = (ctx, record) => ctx.now - Math.max(Date.parse(record.firstReadAt), record.update ? Date.parse(record.update.at) : 0) < LINE_MS

/**
 * Keeps or frees the front of a serial line after a pull request was judged. It is held while the head has the base, or is being updated
 * to it, and its checks can still pass: otherwise the next poll updates the next one, and every merge restarts the checks of all that wait.
 * One whose hour ran out goes behind the others (`lapsed`) until somebody pushes to it, or it would take another hour at its next turn.
 * A fix for a red base takes the front from one that isn't (`goesFirst`): a head that holds a red base usually fails the same job, so
 * its checks are mostly lost anyway, and every hour the base stays red holds back everyone's work.
 * A shared journal keeps its own order.
 */
function keepLine(relay, ctx, record, number, checking) {
  if (ctx.queue || !relay.strict.serial) return
  if (checking && record.inLine && !placeLasts(ctx, record)) record.lapsed = true
  const front = ctx.line.head ?? number
  if (checking && !record.lapsed && (front === number || goesFirst(ctx, record, number, front)) && placeLasts(ctx, record)) {
    record.inLine = true
    ctx.line.head = number
    return
  }
  delete record.inLine
  if (ctx.line.head === number) delete ctx.line.head
}

/** Brings the head up to the base once per head. A refusal (a conflict, say) is remembered and reported, never retried for that head. */
/** Brings a behind head up to date, but only for the oldest pull request in line: a younger one waits, so that merging in arrival order does not restart every head's checks at once. */
async function updateInTurn(ctx, state, relay, record, pr, number) {
  // One that queued earlier in this poll keeps its turn when the front frees up before the poll ends; the next poll updates it.
  const ahead = ctx.line.head ?? ctx.line.queued
  if (relay.strict?.serial !== false && ahead !== undefined && ahead !== number && !goesFirst(ctx, record, number, ahead)) {
    if (!ctx.queue) ctx.line.queued ??= number
    return [ctx.line.fixes?.has(ahead)
      ? `queued behind #${ahead}: it fixes the red ${pr.baseRef}, so it is brought up to date first`
      : `queued behind #${ahead}: the oldest labelled pull request is brought up to date first, so a busy ${pr.baseRef} cannot starve it`]
  }
  if (relay.strict?.serial !== false && ahead !== undefined && ahead !== number) note(state, ctx.now, { event: "fix-goes-first", number, ahead })
  const waiting = await updateBranch(ctx, state, relay, record, pr, number)
  if (!record.update.failed) ctx.line.head = number
  return waiting
}

async function updateBranch(ctx, state, relay, record, pr, number) {
  const response = await ctx.api.send("PUT", `/repos/${relay.repo}/pulls/${number}/update-branch`, { expected_head_sha: pr.headSha })
  record.update = { from: pr.headSha, at: new Date(ctx.now).toISOString(), ...(response.ok ? {} : { failed: response.body.message ?? `HTTP ${response.status}` }) }
  note(state, ctx.now, { event: "updated-branch", number, ok: response.ok, ...(record.update.failed ? { reason: record.update.failed } : {}) })
  return updateWaiting(record, pr)
}

const updateWaiting = (record, pr) => record.update.failed
  ? [`could not update the branch to ${pr.baseRef} (${record.update.failed}); it needs a push that brings in ${pr.baseRef}`]
  : [`updated branch to ${pr.baseRef}; waiting for GitHub to publish the new head, then for its checks`]

const unknownWriter = () => Object.assign(new Error("Verify the relay writer before polling: the account login is missing or does not match"), { code: "relays_writer_unknown" })

const statusMarker = relay => `<!-- desk-relay-status:${relay.name} -->`
const commentTarget = (relay, number, writer, id) => digest(JSON.stringify([mergeCard(relay.repo), number, relay.name, writer.toLowerCase(), id]))

async function findComment(ctx, relay, number, expected) {
  const marker = statusMarker(relay)
  const writer = ctx.api.login
  for (let page = 1; page <= COMMENT_PAGES; page++) {
    const { body, next } = await readerOf(ctx).get(`/repos/${relay.repo}/issues/${number}/comments?per_page=100&page=${page}`)
    const own = body.find((comment) => (ctx.queue ? comment.body?.split(/\r?\n/u, 1)[0] === marker : comment.body?.includes(marker))
      && (!writer || comment.user?.login?.toLowerCase() === writer.toLowerCase())
      && (expected === undefined || (commentTarget(relay, number, writer, comment.id) === expected.target &&
        digest(comment.body.replace(/\r\n/gu, "\n").slice(marker.length + 1)) === expected.digest)))
    if (own) return own.id
    if (!next) return null
  }
  if (ctx.queue) throw Object.assign(new Error(`Check the relay writer's status comment. The relay searched ${COMMENT_PAGES} pages without a match and GitHub listed more.`), { code: "relays_status_missing" })
  return null
}

/** Keeps one marked comment per pull request and relay, edited in place; progress-only edits wait `COMMENT_MS`, a merge never does. */
async function writeStatus(ctx, relay, number, record, text, { final }) {
  if (record.commentText === text || (ctx.comment && ctx.comment.digest === digest(text))) return
  if (!final && (record.commentId || ctx.comment) && ctx.now - Date.parse(record.commentAt) < COMMENT_MS) return
  const body = `${statusMarker(relay)}\n${text}`
  let id = record.commentId
  try {
    id ??= await findComment(ctx, relay, number, ctx.comment)
    if (!id && ctx.comment) throw Object.assign(new Error("Check the relay account and the existing status comment: the shared journal records a comment this reader cannot find"), { code: "relays_status_missing" })
  } catch (error) {
    if (final) ctx.finalEditUnsent = true
    throw error
  }
  if (id) {
    const response = await ctx.api.send("PATCH", `/repos/${relay.repo}/issues/comments/${id}`, { body })
    if (response.status === 404 && !ctx.admit) id = null
    else if (!response.ok) throw httpProblem("edit its status comment", relay.repo, response)
  }
  if (!id) {
    const response = await ctx.api.send("POST", `/repos/${relay.repo}/issues/${number}/comments`, { body })
    if (!response.ok) throw httpProblem("comment on the pull request", relay.repo, response)
    id = response.body.id
  }
  Object.assign(record, { commentId: id, commentText: text, commentAt: new Date(ctx.now).toISOString() })
}

const short = (sha) => String(sha).slice(0, 7)
const advisoryText = (warnings) => (warnings?.length > 0 ? `\n\nAdvisory, not judged: ${warnings.join("; ")}.` : "")
const waitingText = (relay, pr, waiting, warnings) => `**${relay.label}** has not merged this yet (head \`${short(pr.headSha)}\`). Waiting on:\n${waiting.map((line) => `- ${line}`).join("\n")}${advisoryText(warnings)}\n\nThis comment is edited as that changes.`
const mergedSummary = (relay, pr, sha) => `**${relay.label}** merged this (${relay.method}, head \`${short(pr.headSha)}\`, now \`${short(sha)}\`).`
const mergedText = (relay, pr, sha, deleted, judged, warnings, on) => `${mergedSummary(relay, pr, sha)} ${relay.strict ? `Every job of ${relay.strict.requiredWorkflows.join(", ")} on ${on ?? "the head"} finished green${relay.strict.requireCurrentBase && !on ? ` and the head contained ${pr.baseRef}` : ""}, and every other check and status was green` : "Every check and status on the head was green"}${judged ? (judged.healedBy ? ` and, although ${judged.branch}'s latest completed ${relay.requireMainWorkflowGreen} run ${judged.id} (${judged.url}) was red, the head held ${judged.branch} and was green on every job that failed there (${judged.healedBy.join(", ")})` : ` and ${judged.branch}'s latest completed ${relay.requireMainWorkflowGreen} run ${judged.id} (${judged.url}) was green`) : ""}${deleted ? "; the branch is deleted" : ""}.${advisoryText(warnings)}`

async function deleteBranch(ctx, relay, pr) {
  if (!relay.deleteBranch || !pr.headRepo || pr.headRepo.toLowerCase() !== pr.baseRepo.toLowerCase() || pr.headRef === pr.baseRef) return false
  const response = await ctx.api.send("DELETE", `/repos/${relay.repo}/git/refs/heads/${pr.headRef.split("/").map(encodeURIComponent).join("/")}`)
  // 404 and 422 mean the branch is already gone (the repository may delete it on merge).
  return response.ok || [404, 422].includes(response.status)
}

// Only a push (or a person) clears a conflict or a draft, so such a pull request is read less often than one waiting on checks.
const PUSH_ONLY_WAIT = /^it (has merge conflicts|is a draft)$/u
const WAIT_READ_PUSH_ONLY_MAX_MS = 300_000

/** How long a waiting pull request keeps its last answers before it is read again. */
export const waitReadMs = (record, now) => Math.min(record.waitingOn?.length > 0 && record.waitingOn.every((reason) => PUSH_ONLY_WAIT.test(reason)) ? WAIT_READ_PUSH_ONLY_MAX_MS : WAIT_READ_MAX_MS, Math.max(WAIT_READ_MIN_MS, (now - Date.parse(record.firstReadAt)) / 4))

/** A waiting pull request not yet due for another read keeps its cached answers (and their tags) through this poll's cleanup. */
function skipRead(relay, state, ctx, number) {
  const record = state.prs[number]
  if (record?.status !== "waiting" || !record.readAt || ctx.now >= Date.parse(record.readAt) + waitReadMs(record, ctx.now)) return false
  for (const route of Object.keys(state.cache)) if (route.endsWith(`/pulls/${number}`) || route.includes(`/issues/${number}/comments?`) || (record.headSha && route.includes(`/commits/${record.headSha}/`)) || route === `/repos/${relay.repo}` || route.includes("/workflows/") || route.includes("/contents/") || route.includes("/actions/runs") || route.includes("/compare/")) ctx.touched.add(route)
  return true
}

const digest = (text) => createHash("sha256").update(text).digest("hex")
const lostAdmission = Symbol("another observer changed this pull")
const unresolved = (number, final = false) => Object.assign(new Error(`Leave the journal entry in place and check the pull request and workflow runs before resuming. ${final ? "The final delivery after the merge" : "A merge relay write"} is unconfirmed for #${number}.`), { code: "relays_merge_unconfirmed" })
const finalPending = (number) => Object.assign(new Error(`Check the final relay comment on #${number}: delivery remains pending after the merge`), { code: "relays_final_pending" })
const throttled = (retryAt) => Object.assign(new Error(`Wait until ${new Date(retryAt).toISOString()}: GitHub throttled the merge relay`), { code: "relays_merge_throttled" })

function mergeRetryAt(answer, now) {
  const signalled = signalledRetryAt(answer, now)
  if (answer.status !== 429 && !answer.rateLimited && !(answer.status === 403 && (signalled || rateLimitMessage(answer.body?.message ?? answer.message)))) return
  return Math.max((answer.receivedAt ?? now) + REFUSED_MS, signalled ?? 0)
}

/** The repository, not a single pull, owns update order and the list of unfinished deliveries after pulls close. */
async function mergeQueue(relay, state, ctx) {
  const journal = await ctx.mergeJournalOf({ card: mergeCard(relay.repo) })
  const read = async () => {
    const value = await journal.read()
    if (value === null) throw Object.assign(new Error("Check the journal origin and restore the missing repository record before polling. Only a new queue may start empty"), { code: "relays_journal_missing" })
    if (value?.schema !== MERGE_RECEIPT || !isObject(value.pulls)) throw Object.assign(new Error("Check the merge journal before resuming: the repository record is invalid"), { code: "relays_journal_invalid" })
    return value
  }
  let snapshot = await read()
  let serial = snapshot.serial
  const use = (value) => {
    snapshot = value
    serial = value.serial
    ctx.line.head = serial?.number
  }
  return {
    get pulls() { return snapshot.pulls },
    get retryAt() { return snapshot.retryAt },
    async resumeSerial() {
      if (serial && !snapshot.pulls[serial.number]?.pending) {
        const current = await cached(ctx, state, `/repos/${relay.repo}/pulls/${serial.number}`, pullSummary)
        if (current.state !== "open" || digest(current.headSha) !== serial.head) serial = undefined
      }
      ctx.line.head = serial?.number
    },
    async defer(deadline) {
      for (let attempt = 0; !(snapshot.retryAt >= deadline); attempt++) {
        if (attempt === 3) throw Object.assign(new Error("Keep all merge observers paused until the journal records the retry deadline. Three attempts failed"), { code: "relays_retry_unconfirmed" })
        const next = { ...snapshot, retryAt: deadline }
        if (await journal.swap(snapshot, next) === true) return use(next)
        use(await read())
      }
    },
    async verify(number, ticket) {
      use(await read())
      if (JSON.stringify(snapshot.pulls[number]) !== JSON.stringify(ticket)) throw unresolved(number)
      return snapshot.retryAt
    },
    // Only the owner may finish its ticket. A competing change to another pull can require a fresh CAS, never a second GitHub write.
    async save(number, receipt, { finish, update = false, retryAt }) {
      // Require a live ticket before finishing, even after a failed pre-write check.
      if (finish) use(await read())
      for (let attempt = 0; attempt < 3; attempt++) {
        if (finish && JSON.stringify(snapshot.pulls[number]) !== JSON.stringify(finish)) throw unresolved(number)
        const pulls = { ...snapshot.pulls, [number]: receipt }
        const completed = Object.keys(pulls).filter((key) => pulls[key].merged && !pulls[key].pending && !pulls[key].finalPending)
        completed.sort((a, b) => (pulls[a].mergedAt ?? 0) - (pulls[b].mergedAt ?? 0))
        // Keep the fact of a merge even when a delayed GitHub list outlives the detailed receipt.
        for (const key of completed.slice(0, -MERGED_KEPT)) pulls[key] = { merged: true, pending: false }
        const next = { schema: MERGE_RECEIPT, pulls }
        const active = update ? { number, head: receipt.head } : serial
        const release = finish && active?.number === number && receipt.update?.[active.head]?.failed !== false
        if (active && !release) next.serial = active
        const deadline = Math.max(snapshot.retryAt ?? 0, retryAt ?? 0)
        if (deadline > ctx.now) next.retryAt = deadline
        if (await journal.swap(snapshot, next) === true) return use(next)
        const latest = await read()
        const current = latest.pulls[number]
        if (current?.attempt !== receipt.attempt) {
          if (finish) throw unresolved(number)
          throw lostAdmission
        }
        use(latest)
        if (JSON.stringify(current) === JSON.stringify(receipt)) return
        if (!finish) throw unresolved(number)
      }
      throw unresolved(number)
    },
  }
}

const waitingOnLatest = (relay, ctx, latest) => waitingOnPull(latest, Boolean(relay.strict || relay.updateBehind), Boolean(ctx.queue))

/** The pull request read again: `latest`, and whether it is still the one that was judged and can still merge. */
async function rereadPull(relay, state, ctx, number, pr, progress = false) {
  const latest = await cached(ctx, state, `/repos/${relay.repo}/pulls/${number}`, pullSummary)
  const same = !(latest.state !== "open" || latest.headSha !== pr.headSha || latest.headRef !== pr.headRef || latest.headRepo !== pr.headRepo ||
      latest.baseRef !== pr.baseRef || latest.baseSha !== pr.baseSha || latest.baseRepo !== pr.baseRepo || !latest.labels.includes(relay.label) ||
      (!progress && (latest.comments !== pr.comments || latest.commits !== pr.commits || waitingOnLatest(relay, ctx, latest).length)))
  return { latest, same }
}

// Bind the deferred edit to the verified merge without storing the comment body, branch or commit IDs.
const editProof = (relay, entry, sha) => digest(JSON.stringify([entry.attempt, entry.head, entry.comment.target, entry.comment.digest, relay.label, relay.method, sha]))

async function finishStatus(relay, state, ctx, number, entry) {
  const { body } = await readerOf(ctx).get(`/repos/${relay.repo}/pulls/${number}`)
  if (body.number !== number || body.state !== "closed" || body.merged !== true ||
      !isText(body.head?.sha) || digest(body.head.sha) !== entry.head || !isText(body.merge_commit_sha) ||
      editProof(relay, entry, body.merge_commit_sha) !== entry.unsentEdit) throw finalPending(number)
  const pr = { headSha: body.head.sha, baseRepo: body.base?.repo?.full_name }
  // Avoid rewriting the journal on each invisible poll. The winner checks the target again after admission.
  if (!await findComment(ctx, relay, number, entry.comment)) throw finalPending(number)
  return observePull(relay, state, ctx, number, pr, body.merge_commit_sha)
}

/** Only a confirmed fast-forward admits a writer. Distinct attempts must never produce identical Git commits. */
async function observePull(relay, state, ctx, number, pr, finalSha) {
  if (!isText(pr.baseRepo) || !sameName(pr.baseRepo, relay.repo)) {
    delete state.cache[`/repos/${relay.repo}/pulls/${number}`]
    throw Object.assign(new Error("Check the pull request's canonical base repository and the merge relay configuration: the repository identity is missing or does not match"), { code: "relays_repository_mismatch" })
  }
  const before = ctx.queue.pulls[number]
  if (before && before.pending !== false) throw unresolved(number)
  if (before?.merged && !finalSha) return
  const record = finalSha ? { status: "merged", sha: finalSha } : (state.prs[number] ??= {})
  // A local id can predate this writer or the journal. Rediscover the writer's marker on this pull before every edit.
  delete record.commentId
  delete record.commentText
  if (before?.comment !== undefined) {
    if (!isText(before.comment?.digest)) throw unresolved(number)
    if (!isText(before.comment.target) || !/^[0-9a-f]{64}$/u.test(before.comment.target)) {
      throw Object.assign(new Error("Leave the comment in place and review the pull request and shared journal manually. The receipt lacks a verified comment ID; a matching marker and text cannot identify the original."), { code: "relays_status_unverified" })
    }
    record.commentAt = before.comment.at
  }
  const head = digest(pr.headSha)
  if (before?.refused?.head === head) record.refused = { sha: pr.headSha, at: before.refused.at, reason: "previous attempt refused" }
  for (const field of ["dispatch", "update"]) {
    const previous = before?.[field]?.[head]
    if (previous) record[field] = { [field === "dispatch" ? "sha" : "from"]: pr.headSha, at: previous.at, ...(previous.failed ? { failed: "GitHub refused the previous attempt on this head" } : {}) }
  }
  let ticket
  let uncertain = false
  let retryAt
  const admit = async (update = false) => {
    if (ticket) return
    const next = { ...before, pending: true, attempt: randomUUID(), head }
    // Consume the proof in the claim, before PATCH. A crash or ambiguous reply must never authorize another edit.
    delete next.unsentEdit
    await ctx.queue.save(number, next, { update })
    ticket = next
  }
  const send = async (method, route, body) => {
    if (uncertain) throw unresolved(number)
    if (retryAt) throw throttled(retryAt)
    const updating = method === "PUT" && route.endsWith("/update-branch")
    await admit(updating && relay.strict?.serial !== false)
    const progress = !finalSha && state.prs[number].status === "waiting" && (method === "PATCH" || route.endsWith("/comments"))
    const repair = updating || route.endsWith("/dispatches")
    if (updating && relay.strict?.serial && relay.strict.requireCurrentBase) {
      const comparison = await compareHead(ctx, state, relay, pr)
      if (!behind(comparison) || (comparison.base && comparison.base !== ctx.line.health.tip)) {
        ctx.line.recovered = true
        throw lostAdmission
      }
      const failures = await baseFailures(ctx, state, relay, pr, comparison.base ?? pr.baseSha, true)
      if (ctx.line.recovered || !(fixesRedBase(pr, failures) || await restoresBase(ctx, state, relay, pr, comparison, failures))) throw lostAdmission
    }
    if ((repair || progress) && !(await rereadPull(relay, state, ctx, number, pr, progress)).same) throw lostAdmission
    if (repair && await ouroPrHold(ctx, state, relay, number, pr)) throw lostAdmission
    const deadline = await ctx.queue.verify(number, ticket)
    if (deadline > ctx.now) {
      // This ticket still belongs to us, and GitHub has not seen this edit.
      if (method === "PATCH" && !progress) writer.finalEditUnsent = true
      throw throttled(deadline)
    }
    uncertain = true
    const response = await ctx.api.send(method, route, body)
    // A disconnect, server error or incomplete success could have applied the write. No other observer may retry it.
    if (response.ok) {
      if (method === "PUT" && route.endsWith("/merge") && (response.body?.merged !== true || !isText(response.body.sha))) throw unresolved(number)
      if (method === "POST" && route.endsWith("/comments") && (!Number.isSafeInteger(response.body?.id) || response.body.id <= 0)) throw unresolved(number)
      if (method === "PATCH" && (!Number.isSafeInteger(response.body?.id) || !route.endsWith(`/comments/${response.body.id}`))) throw unresolved(number)
    } else if (!(response.status >= 400 && response.status < 500 && response.status !== 408)) throw unresolved(number)
    uncertain = false
    retryAt = mergeRetryAt(response, ctx.now)
    if (retryAt) {
      state.mergeRetryAt = retryAt
      ctx.save()
      throw throttled(retryAt)
    }
    return response
  }
  const writer = { ...ctx, admit, comment: before?.comment, api: { ...ctx.api, send } }
  try {
    if (finalSha) {
      await admit()
      await writeStatus(writer, relay, number, record, mergedSummary(relay, pr, finalSha), { final: true })
    } else await processPull(relay, state, writer, number, pr)
  } finally {
    const current = finalSha ? record : state.prs[number] ?? record
    if (uncertain && current.status !== "merged") throw unresolved(number)
    if (ticket) {
      const after = { ...ticket, pending: uncertain }
      if (current.status === "merged") {
        after.merged = true
        after.mergedAt = before?.mergedAt ?? ctx.now
        after.finalPending = !current.commentText
        if (writer.finalEditUnsent && before?.comment?.target && !uncertain && !retryAt) after.unsentEdit = editProof(relay, ticket, current.sha)
      }
      if (current.refused?.sha === pr.headSha) after.refused = { head, at: current.refused.at }
      if (current.commentText) after.comment = { at: current.commentAt, digest: digest(current.commentText), target: commentTarget(relay, number, ctx.api.login, current.commentId) }
      for (const field of ["dispatch", "update"]) {
        const action = record[field]
        if ((action?.sha ?? action?.from) === pr.headSha) after[field] = { ...before?.[field], [head]: { at: action.at, failed: Boolean(action.failed) } }
      }
      try {
        await ctx.queue.save(number, after, { finish: ticket, retryAt })
      } finally {
        // If the receipt lost its race, still share the deadline without replacing anyone's ticket.
        if (retryAt) await ctx.queue.defer(retryAt)
      }
    }
    if (uncertain) throw unresolved(number, true)
  }
}

async function handlePull(relay, state, ctx, number) {
  const prs = state.prs
  // One that queued is read again as soon as the line is free, and keeps its turn in a poll that skips it.
  const queued = !ctx.queue && relay.strict?.serial && QUEUED.test(prs[number]?.waitingOn?.[0] ?? "")
  // A fix for a red base is read every poll, so it can take the front the moment it needs to; so is one waiting for its base's repair.
  if (!prs[number]?.waitingForBase && !ctx.line.fixes?.has(number) && !(queued && ctx.line.head === undefined) && skipRead(relay, state, ctx, number)) {
    if (queued) ctx.line.queued ??= number
    return
  }
  const route = `/repos/${relay.repo}/pulls/${number}`
  if (state.cache[route]?.value?.comments === undefined) delete state.cache[route]
  const pr = await cached(ctx, state, route, pullSummary)
  if (pr.state !== "open") return delete prs[number]
  if (ctx.mergeJournalOf !== undefined) return observePull(relay, state, ctx, number, pr)
  return processPull(relay, state, ctx, number, pr)
}

/** In a line tested together, one that GitHub keeps refusing is tried less often, so that it can't hold the front for ever. */
const MAX_REFUSALS = 3
const MAX_REFUSED_MS = 24 * LINE_MS
/** It also sits out this many looks: the ones behind need one to start their tests without it and another to land, however rarely a machine looks. */
const REFUSED_LOOKS = 3
const sitsOut = (relay, record, now) => now - Date.parse(record.refused.at) < refusedPause(relay, record) || (record.refused.times >= MAX_REFUSALS && (record.refused.looks ?? 0) < REFUSED_LOOKS)
const refusedPause = (relay, record) => (relay.strict?.testTogether && record.refused?.times >= MAX_REFUSALS ? Math.min(MAX_REFUSED_MS, LINE_MS * 2 ** (record.refused.times - MAX_REFUSALS)) : REFUSED_MS)

async function qualifyPull(relay, state, ctx, number, pr, record) {
  const { strict } = relay
  let checking = false
  let waiting = waitingOnPull(pr, Boolean(strict || relay.updateBehind), Boolean(ctx.admit))
  let mainBranch
  let judged
  let warnings = []
  let cloud
  let failures = []
  let unpassed = false
  let paused = false
  let comparison
  const reverted = new Map()
  // Only a head proven to roll back a suspect of this failure may lack a job that failed on the base: the rollback is what removed it.
  const rollsBack = async failure => {
    if (!reverted.has(failure)) reverted.set(failure, await restoresBase(ctx, state, relay, pr, comparison, [failure]) || await updatedRepair(failure))
    return reverted.get(failure)
  }
  // The relay's own update of a rollback proven for this failure, onto the current tip, is still that rollback where later base commits edit its files.
  const updatedRepair = async failure => {
    const proven = record.update?.repair
    if (!Array.isArray(proven) || !proven.includes(failure.id) || record.update.failed || record.update.from === pr.headSha || !comparison.base) return false
    const { parents } = await cached(ctx, state, `/repos/${relay.repo}/commits/${pr.headSha}`, commitFiles)
    return parents?.length === 2 && parents[0] === record.update.from && parents[1] === comparison.base
  }
  delete record.waitingForBase
  // Branch rules that require the checks call a head blocked while they run, so its place depends on the checks.
  if (strict && record.inLine && !ctx.queue && !pr.draft && pr.mergeable !== false && pr.mergeableState === "blocked") {
    checking = (ctx.line.fixes?.has(number) || record.update?.repair || !(await baseFailures(ctx, state, relay, pr)).length) && !(await strictChecks(relay, state, ctx, pr.headSha)).red
  }
  if (!pr.labels.includes(relay.label)) waiting = [`the ${relay.label} label is gone`]
  if (waiting.length === 0) {
    const credit = await squashCredit(ctx, state, relay, pr)
    cloud = credit.cloud
    waiting = [credit.hold, await ouroPrHold(ctx, state, relay, number, pr)].filter(Boolean)
  }
  if (waiting.length === 0 && strict?.requireCurrentBase) {
    comparison = await compareHead(ctx, state, relay, pr)
    // The pull's recorded base SHA can predate the named branch by several pushes.
    failures = await baseFailures(ctx, state, relay, pr, comparison.base ?? pr.baseSha, ctx.rechecking)
    if (!["ahead", "identical", "behind", "diverged"].includes(comparison.status)) {
      waiting = [`another comparison with ${pr.baseRef} because its tip could not be verified`]
    } else if (behind(comparison) && !relay.strict.testTogether) {
      if (ctx.rechecking) waiting = [`it is behind ${pr.baseRef}`]
      else if (record.update?.from === pr.headSha) waiting = updateWaiting(record, pr)
      else {
        const rollback = !ctx.line.recovered && (await restoresBase(ctx, state, relay, pr, comparison, failures))
        // A forward fix can't revert the suspect, and its checks must run on the red base it fixes, so it is updated in its turn too.
        if (ctx.line.recovered || !(rollback || fixesRedBase(pr, failures))) {
          record.waitingForBase = true
          waiting = [ctx.line.recovered ? `another look after ${pr.baseRef} recovered` : `${pr.baseRef}'s ${failures[0].name} failed; waiting for a repair before updating this branch`]
        } else {
          waiting = await updateInTurn(ctx, state, relay, record, pr, number)
          if (rollback && failures.length && record.update?.from === pr.headSha) record.update.repair = failures.map(failure => failure.id)
        }
      }
      checking = record.update?.from === pr.headSha && !record.update.failed
    }
  }
  if (waiting.length === 0) {
    const repoChecks = await readMergeChecks(ctx, state, relay, pr.baseRef)
    if (repoChecks && !failures.length) {
      const { runs } = await readChecks(ctx, state, relay.repo, pr.headSha)
      const { statuses } = await readStatuses(ctx, state, relay.repo, pr.headSha)
      const latest = strict?.requireCurrentBase || Boolean(ctx.admit)
      waiting = waitingOnChecks(repoChecks, runs, relay.skippedPasses, statuses, latest)
      checking = Boolean(strict?.requireCurrentBase) && !anyFailed(runs, statuses, latest)
    } else if (strict) {
      // A head that is behind is tested again on the red base, and only that result has to answer what failed there.
      const answers = strict.testTogether && behind(comparison) ? [] : failures
      const judgedHead = await strictChecks(relay, state, ctx, pr.headSha, answers, repoChecks, rollsBack)
      ;({ waiting, warnings } = judgedHead)
      checking = strict.requireCurrentBase && !judgedHead.red
      if (waiting.length > 0 && record.update && !record.update.failed && record.update.from !== pr.headSha) waiting.unshift(`updated branch to ${pr.baseRef} (the head was ${short(record.update.from)}); waiting for ${strict.requiredWorkflows.join(", ")} on the new head`)
    } else {
      const { runs } = await readChecks(ctx, state, relay.repo, pr.headSha)
      const { statuses } = await readStatuses(ctx, state, relay.repo, pr.headSha)
      waiting = waitingOnChecks(relay.requiredChecks, runs, relay.skippedPasses, statuses, Boolean(ctx.admit))
      // A red head that is behind may already be fixed on the base, and a rerun reuses the old tree: bring it up to date. A pending or green head is left, so a busy base does not restart every pull request's checks.
      const red = runs.some((run) => run.status === "completed" && RED.has(run.conclusion))
      if (!ctx.rechecking && relay.updateBehind && waiting.length > 0 && red && (await headIsBehind(ctx, state, relay, pr))) waiting = record.update?.from === pr.headSha ? updateWaiting(record, pr) : await updateInTurn(ctx, state, relay, record, pr, number)
    }
    const unchecked = waiting.length
    unpassed = unchecked > 0
    if (relay.requireMainWorkflowGreen) {
      mainBranch = await cached(ctx, state, `/repos/${relay.repo}`, (body) => body.default_branch)
      const main = await readMain(ctx, state, relay.repo, relay.requireMainWorkflowGreen, mainBranch)
      if (ctx.line.health?.branch === mainBranch && (main?.id !== ctx.line.health.main?.id || main?.conclusion !== ctx.line.health.main?.conclusion)) {
        if (ctx.line.health.failures.length && main?.conclusion === "success") ctx.line.recovered = true
        delete ctx.line.health
        waiting.push(`another look because the ${mainBranch} workflow changed`)
        checking = false
      }
      if (!main) waiting.push(`${mainBranch} has no completed ${relay.requireMainWorkflowGreen} run that was not cancelled yet`)
      else {
        judged = { branch: mainBranch, id: main.id, url: main.url }
        if (main.conclusion !== "success") {
          const healed = pr.baseRef === mainBranch && (await headHealsMain(ctx, state, relay, record, pr, main))
          if (healed?.healedBy) judged.healedBy = healed.healedBy
          else waiting.push(`${mainBranch}'s latest completed ${relay.requireMainWorkflowGreen} run ${main.id} (${main.url}) is ${main.conclusion}`, ...(healed?.notes ?? []))
        }
      }
    }
    // A red main isn't this head's to wait out: the one that heals main may be behind it. One that says it fixes main, or a proven
    // rollback of what broke it, keeps its place.
    if (!ctx.line.fixes?.has(number) && (failures.length ? !record.update?.repair : waiting.length > unchecked)) checking = false
  }
  const pause = refusedPause(relay, record)
  if (waiting.length === 0 && record.refused?.sha === pr.headSha && sitsOut(relay, record, ctx.now)) {
    checking = false
    paused = true
    if (record.refused.times >= MAX_REFUSALS) record.refused.looks = (record.refused.looks ?? 0) + 1
    waiting = [`GitHub refused the merge (${record.refused.reason}); trying again after ${new Date(Date.parse(record.refused.at) + pause).toISOString()}`]
  }
  if (waiting.length === 0) delete record.lapsed
  if (strict && !strict.testTogether) keepLine(relay, ctx, record, number, checking)
  return { waiting, judged, warnings, cloud, comparison, failures, rollsBack, unpassed, paused }
}

async function processPull(relay, state, ctx, number, pr) {
  const prs = state.prs
  const record = (prs[number] ??= {})
  if (record.headSha !== pr.headSha && (record.update?.from !== record.headSha || record.update?.failed)) delete record.lapsed
  if (record.headSha !== pr.headSha || !record.firstReadAt) record.firstReadAt = new Date(ctx.now).toISOString()
  record.readAt = new Date(ctx.now).toISOString()
  record.headSha = pr.headSha
  const qualified = await qualifyPull(relay, state, ctx, number, pr, record)
  let { waiting, judged, warnings, cloud } = qualified
  const { front } = ctx
  if (waiting.length === 0 && front) ({ waiting, warnings } = await front.recheck(qualified))
  if (waiting.length === 0) {
    if (ctx.admit) {
      await ctx.admit()
      // Admission can be slow. Repeat the same gates without cached absence.
      delete state.noMergeChecks?.[pr.baseRef]
      ;({ waiting, judged, warnings, cloud } = await qualifyPull(relay, state, { ...ctx, rechecking: true }, number, pr, record))
    }
    // A reread of the pull alone need not reveal a base push during the checks.
    if (!waiting.length && !front && relay.strict?.requireCurrentBase && !["ahead", "identical"].includes((await compareHead(ctx, state, relay, pr)).status)) {
      waiting = [`another comparison with ${pr.baseRef} because its tip moved`]
    }
    // Read the pull last. Only the SHA binds the PUT.
    const { latest, same } = await rereadPull(relay, state, ctx, number, pr)
    if (latest.state !== "open" || !latest.labels.includes(relay.label)) return delete prs[number]
    if (!same) {
      // A merge moves the base, so GitHub can call the next pull request "unknown" on the first read and "blocked" on this one. Keep it in the status, and read it again next poll.
      const reasons = waitingOnLatest(relay, ctx, latest)
      const on = reasons.length > 0 ? reasons : ["another look on the next poll, because it changed during this one"]
      if (JSON.stringify(record.waitingOn) !== JSON.stringify(on)) note(state, ctx.now, { event: "waiting", number, on })
      Object.assign(record, { status: "waiting", waitingOn: on, at: new Date(ctx.now).toISOString() })
      delete record.readAt
      return
    }
    pr = latest
    // GitHub's merge names the head and not the base, so the tip is read once more, last.
    if (front && !(await front.holds())) waiting = [`another look because ${pr.baseRef} moved`]
  }
  if (waiting.length > 0) {
    if (JSON.stringify(record.waitingOn) !== JSON.stringify(waiting)) note(state, ctx.now, { event: "waiting", number, on: waiting })
    Object.assign(record, { status: "waiting", waitingOn: waiting, at: new Date(ctx.now).toISOString() })
    await writeStatus(ctx, relay, number, record, waitingText(relay, pr, waiting, warnings), { final: false })
    return
  }
  // The head sha makes GitHub refuse the merge if a push landed after the checks were read.
  const response = await ctx.api.send("PUT", `/repos/${relay.repo}/pulls/${number}/merge`, { merge_method: relay.method, sha: pr.headSha, ...mergeMessage(pr, number, relay.method, cloud) })
  if (!response.ok && response.status === 405 && mergeabilityUnknown(pr, Boolean(ctx.admit))) {
    // GitHub works mergeability out when asked, so this refusal is "not yet": read the pull request again next poll, never after the five-minute pause.
    delete state.cache[`/repos/${relay.repo}/pulls/${number}`]
    delete record.readAt
    Object.assign(record, { status: "waiting", waitingOn: ["GitHub is still working out whether it merges cleanly; the merge is tried again on the next poll"], at: new Date(ctx.now).toISOString() })
    note(state, ctx.now, { event: "mergeability-pending", number })
    return
  }
  if (!response.ok) {
    const reason = response.body.message ?? `HTTP ${response.status}`
    const times = record.refused?.sha === pr.headSha ? (record.refused.times ?? 1) + 1 : 1
    record.refused = { sha: pr.headSha, at: new Date(ctx.now).toISOString(), reason, ...(relay.strict?.testTogether ? { times } : {}) }
    note(state, ctx.now, { event: "refused", number, reason })
    throw httpProblem(`merge #${number}`, relay.repo, response)
  }
  const at = new Date(ctx.now).toISOString()
  const deleted = await deleteBranch(ctx, relay, pr).catch(() => false)
  state.lastMerge = { at, number, sha: response.body.sha }
  if (ctx.line.head === number && !ctx.queue) delete ctx.line.head
  prs[number] = { status: "merged", headSha: pr.headSha, sha: response.body.sha, at, commentId: record.commentId, commentAt: record.commentAt }
  note(state, ctx.now, { event: "merged", number, sha: response.body.sha, branchDeleted: deleted })
  ctx.save()
  await writeStatus(ctx, relay, number, prs[number], mergedText(relay, pr, response.body.sha, deleted, judged, warnings, front?.on), { final: true })
}

/** What the open pull request list says of each labelled one: enough to tell a fix for a red base, or one that changed, before any of them is read. */
const labelledSummary = (relay) => (body) => body.filter((pull) => (pull.labels ?? []).some((label) => label.name === relay.label))
  .map((pull) => ({ number: pull.number, title: pull.title ?? "", labels: pull.labels.map((label) => label.name), base: pull.base?.ref ?? null, seen: seenOf(pull) }))

/** Returns the labelled numbers, oldest first, and keeps the open list's summary of each in `ctx.labelled` for `redBaseFixes`. */
async function labelledPulls(relay, state, ctx) {
  const listed = await cached(ctx, state, `/repos/${relay.repo}/issues?state=open&labels=${encodeURIComponent(relay.label)}&per_page=100`, (body) => body.filter((issue) => issue.pull_request).map((issue) => issue.number))
  // GitHub's label-filtered issue list can lag by tens of minutes; the pull request list carries each pull request's labels, so a labelled one the first list misses is still found.
  const openRoute = `/repos/${relay.repo}/pulls?state=open&per_page=100`
  let open = await cached(ctx, state, openRoute, labelledSummary(relay))
  // A state saved before the summary kept only numbers, and GitHub answers 304 to it while nothing changes.
  if (open.some((pull) => typeof pull === "number")) {
    delete state.cache[openRoute]
    open = await cached(ctx, state, openRoute, labelledSummary(relay))
  }
  ctx.labelled = open
  const direct = open.map((pull) => pull.number)
  const missed = direct.filter((number) => !listed.includes(number))
  if (missed.length === 0) delete state.listLagNoted
  else if (JSON.stringify(state.listLagNoted) !== JSON.stringify(missed)) {
    note(state, ctx.now, { event: "label-list-lag", numbers: missed })
    state.listLagNoted = missed
  }
  const labelled = [...new Set([...listed, ...direct])]
  for (const [number, record] of Object.entries(state.prs)) if (record.status !== "merged" && !labelled.includes(Number(number))) delete state.prs[number]
  state.idlePolls = labelled.length === 0 ? (state.idlePolls ?? 0) + 1 : 0
  const merged = Object.entries(state.prs).filter(([, record]) => record.status === "merged").sort((a, b) => b[1].at.localeCompare(a[1].at))
  for (const [number] of merged.slice(MERGED_KEPT)) delete state.prs[number]
  return labelled.sort((a, b) => a - b)
}

/**
 * A pull request says it fixes its red base on purpose: with the `fixes-main` label, which red-main reports are filed under and
 * ourostack's merge queue moves first, or with a title that starts `Fixes <base>:`. Neither lands on an ordinary pull request by
 * accident, and either counts only while the base is red, so a label left on after the base went green moves nothing.
 * `headHealsMain` can't decide this: it needs a head that already holds the base, and a fix waiting in line usually doesn't yet.
 */
const FIX_LABEL = "fixes-main"
const saysItFixes = (pull) => Boolean(pull.base) && (pull.labels.includes(FIX_LABEL) || pull.title.trim().toLowerCase().startsWith(`fixes ${pull.base.toLowerCase()}:`))

/** A pull request that says it fixes its base, read while that base's required workflows fail (`failures` from `baseFailures`). */
const fixesRedBase = (pr, failures) => failures.length > 0 && saysItFixes({ base: pr.baseRef, labels: pr.labels, title: pr.title })

/**
 * Whether a base is red, from reads the relay makes anyway or a cheap one: the default branch's `requireMainWorkflowGreen` run, or
 * the newest completed run on the base of each required workflow, a cancelled one skipped as `readMain` does.
 */
async function baseIsRed(relay, state, ctx, base) {
  if (relay.requireMainWorkflowGreen) {
    const mainBranch = await cached(ctx, state, `/repos/${relay.repo}`, (body) => body.default_branch)
    const main = base === mainBranch ? await readMain(ctx, state, relay.repo, relay.requireMainWorkflowGreen, mainBranch) : null
    if (main && main.conclusion !== "success") return true
  }
  const { runs } = await cached(ctx, state, `/repos/${relay.repo}/actions/runs?branch=${encodeURIComponent(base)}&status=completed&per_page=50&exclude_pull_requests=true`, (body) => ({ runs: body.workflow_runs.map((run) => ({ name: run.name, path: run.path, conclusion: run.conclusion })) }))
  return relay.strict.requiredWorkflows.some((name) => RED.has(runs.find((run) => workflowNamed(run, name) && run.conclusion !== "cancelled")?.conclusion))
}

/** The labelled pull requests that say they fix their base while it is red. A base that can't be read is taken as not red: the line keeps today's order. */
async function redBaseFixes(relay, state, ctx) {
  const fixes = new Set()
  const red = new Map()
  for (const pull of ctx.labelled.filter(saysItFixes)) {
    if (!red.has(pull.base)) red.set(pull.base, await baseIsRed(relay, state, ctx, pull.base).catch(() => false))
    if (red.get(pull.base)) fixes.add(pull.number)
  }
  return fixes
}

/** A fix for a red base, whose place hasn't lapsed, goes before one that isn't a fix, even one already holding the front. */
const goesFirst = (ctx, record, number, ahead) => Boolean(ctx.line.fixes?.has(number) && !record.lapsed && !ctx.line.fixes.has(ahead))

/** A read can exhaust the shared quota before any pull has a ticket, including while listing the queue. */
async function runMerge(relay, state, ctx) {
  const errors = []
  const deferred = new Set()
  let errorCode
  ctx.line = {}
  if (ctx.mergeJournalOf !== undefined) {
    if (!isText(ctx.api.login) || (relay.mergeJournal && !sameName(ctx.api.login, relay.account))) throw unknownWriter()
    ctx.queue = await mergeQueue(relay, state, ctx)
  }
  const until = Math.max(state.mergeRetryAt ?? 0, ctx.queue?.retryAt ?? 0)
  for (const [number, entry] of Object.entries(ctx.queue?.pulls ?? {})) {
    if (!entry.pending && !entry.finalPending) continue
    if (until <= ctx.now && entry.pending === false && entry.merged === true && entry.finalPending === true && entry.unsentEdit && entry.comment?.target) {
      deferred.add(Number(number))
      continue
    }
    const issue = entry.pending ? unresolved(number, entry.finalPending) : finalPending(number)
    errorCode ??= issue.code
    errors.push(issue.message)
  }
  if (until > ctx.now) {
    state.hold = `GitHub throttled the merge relay until ${new Date(until).toISOString()}`
    await ctx.queue?.defer(until)
    if (errors.length) throw Object.assign(new Error(errors.join("; ")), { code: errorCode })
    return
  }
  delete state.mergeRetryAt
  const reader = readerOf(ctx)
  if (ctx.queue) ctx.readApi = { ...reader, get: async (...args) => {
    try {
      return await reader.get(...args)
    } catch (error) {
      const retryAt = mergeRetryAt(error, ctx.now)
      if (!retryAt) throw error
      state.mergeRetryAt = retryAt
      await ctx.queue?.defer(retryAt)
      throw throttled(retryAt)
    }
  } }
  await ctx.queue?.resumeSerial()
  const labelled = await labelledPulls(relay, state, ctx)
  // Named before any is read, so the status still lists the ones a poll that stops early never reaches.
  for (const number of labelled) {
    const entry = ctx.queue?.pulls[number]
    if (!entry?.merged) state.prs[number] ??= { waitingOn: [entry?.pending ? "confirmation of an earlier attempt" : FIRST_LOOK] }
  }
  // A poll can skip reading the one at the front, so its place comes from the last poll that read it.
  if (!ctx.queue && relay.strict?.serial) {
    ctx.line.head = labelled.find((number) => state.prs[number]?.inLine && placeLasts(ctx, state.prs[number]))
    labelled.sort((a, b) => Boolean(state.prs[a]?.lapsed) - Boolean(state.prs[b]?.lapsed) || a - b)
  }
  // A fix for a red base is read first and brought up to date first; a lapsed one still goes behind. A shared journal keeps its own order.
  if (!ctx.queue && relay.strict?.requireCurrentBase && relay.strict.serial) {
    const fixes = await redBaseFixes(relay, state, ctx)
    if (fixes.size > 0) {
      ctx.line.fixes = fixes
      const lapsed = (number) => Boolean(state.prs[number].lapsed)
      labelled.sort((a, b) => lapsed(a) - lapsed(b) || fixes.has(b) - fixes.has(a) || a - b)
    }
  }
  if (relay.strict?.testTogether) return runTogether(relay, state, ctx, labelled)
  for (const number of new Set([...deferred, ...labelled])) {
    if (ctx.queue?.retryAt > ctx.now) {
      state.hold = `GitHub throttled writes until ${new Date(ctx.queue.retryAt).toISOString()}`
      break
    }
    const entry = ctx.queue?.pulls[number]
    // Another observer merged it after this poll listed it.
    if (entry?.merged && !state.prs[number]?.status) delete state.prs[number]
    if (entry?.pending) continue
    try {
      if (entry?.finalPending) {
        if (deferred.has(number)) await finishStatus(relay, state, ctx, number, entry)
      } else await handlePull(relay, state, ctx, number)
    } catch (error) {
      if (error === lostAdmission) {
        delete state.prs[number]?.readAt
        continue
      }
      if (state.mergeRetryAt || ["relays_merge_throttled", "relays_journal_missing", "relays_journal_invalid", "work_journal_history_mismatch", "work_journal_sign_in", "work_journal_unreachable"].includes(error.code)) throw error
      if (ctx.mergeJournalOf) errorCode ??= error.code
      errors.push(["relays_merge_unconfirmed", "relays_final_pending"].includes(error.code) ? error.message : `#${number}: ${error.message}`)
    }
  }
  if (errors.length > 0) throw Object.assign(new Error(errors.join("; ")), errorCode ? { code: errorCode } : {})
}

// ── testing together ──

/** A candidate whose checks are going is read at most this often, and its jobs, always a full answer, less often. */
const CANDIDATE_READ_MS = 60_000
/** One that is ready is looked at in full this often while the base stays put. Landing always looks again first. */
const READY_READ_MS = 3 * 60_000
/** How long planning may go on using the last answer about one that the open list says hasn't changed. */
const SAME_READ_MS = 15 * 60_000
/** When GitHub won't answer for one, its last good look keeps its place this long. */
const READY_KEPT_MS = 15 * 60_000
const CANDIDATE_JOBS_MS = 5 * 60_000
/** A required workflow that hasn't started on a new test branch by then doesn't run on a push there, so the relay starts it. */
const CANDIDATE_START_MS = 2 * 60_000
/** When every job still waits for a machine, the ones behind would wait for one too. */
const QUEUED_MS = 3 * LINE_MS
/** However long a pull request's own checks took, a test branch where nothing moves for this long has failed. */
const MAX_QUIET_MS = 6 * 60 * 60_000
/** Two merges that conflict are not tried again for this long. The pair is named by its exact files, so this only bounds the list. */
const CONFLICT_KEPT_MS = 24 * 60 * 60_000

/** What the candidates module needs of GitHub. `fixed` is for an answer that can't change: once kept, it is not asked for again. */
const gitOf = (relay, state, ctx) => ({
  repo: relay.repo,
  label: relay.label,
  send: ctx.api.send,
  read: (route, reduce) => cached(ctx, state, route, reduce),
  fixed: (route, reduce) => {
    const kept = usableEntry(state.cache[route], epochOf(readerOf(ctx)))
    ctx.touched.add(route)
    return kept ? kept.value : cached(ctx, state, route, reduce)
  },
})

/** Starts a required workflow on a test branch, once. Returns what stopped it, if anything did. */
async function startWorkflow(ctx, state, relay, candidate, { name, id }) {
  const workflows = await cached(ctx, state, `/repos/${relay.repo}/actions/workflows?per_page=100`, (body) => body.workflows.map(({ id, name, path }) => ({ id, name, path })))
  const workflow = workflows.find((known) => (id === undefined ? workflowNamed(known, name) : known.id === id))
  if (!workflow) return `the repository has no workflow called ${name}`
  const answer = await ctx.api.send("POST", `/repos/${relay.repo}/actions/workflows/${workflow.id}/dispatches`, { ref: candidate.name })
  return answer.ok ? undefined : `add \`workflow_dispatch:\`, or a push to \`desk-relay/**\`, under \`on:\` in ${workflow.path}: GitHub answered HTTP ${answer.status}${answer.body?.message ? ` (${answer.body.message})` : ""}`
}

/** Keeps what was read about a commit through this poll's cleanup, its runs' jobs too: those are named by run. */
function keepCommit(state, ctx, sha) {
  const runs = new Set()
  for (const [route, { value }] of Object.entries(state.cache)) if (route.includes(sha)) {
    ctx.touched.add(route)
    if (route.includes("/actions/runs?head_sha=")) for (const { id } of value.runs) runs.add(String(id))
  }
  for (const route of Object.keys(state.cache)) if (runs.has(/\/actions\/runs\/(\d+)\//u.exec(route)?.[1])) ctx.touched.add(route)
}

/**
 * The workflows a candidate has to pass: the required ones, and every other one the pull request itself ran, because two changes can break
 * together in any of them. `id` marks the second kind.
 */
async function candidateWorkflows(ctx, state, relay, candidate, runs) {
  const { requiredWorkflows, advisoryWorkflows } = relay.strict
  const named = (run) => [...requiredWorkflows, ...advisoryWorkflows].some((name) => workflowNamed(run, name))
  const ownIds = new Map((await readAllRuns(ctx, state, relay.repo, candidate.head)).filter((run) => run.event === "pull_request" && !SKIPPED_PASSES.has(run.conclusion) && !named(run)).map((run) => [run.workflowId, run.name]))
  return [
    ...requiredWorkflows.map((name) => ({ name, run: runs.find((run) => workflowNamed(run, name)) })),
    ...[...ownIds].map(([id, name]) => ({ id, name, run: runs.find((run) => run.workflowId === id) })),
  ]
}

/**
 * The jobs that passed on the pull request and were skipped on the test branch: they tested nothing of the changes together. GitHub names a
 * skipped matrix or called workflow without its parts (`scan` for `scan (14)`), or with the expression it never filled in, so a skip is
 * held against a passed job that didn't run here and that its name could stand for. One the pull request skipped as well says nothing. A job
 * that is gone with no skip in its place was renamed or removed by a change, and the jobs there now are the ones that count.
 */
async function untestedJobs(ctx, state, relay, run, jobs, own) {
  const counts = (job) => !jobNamed(job.name, relay.strict.advisoryJobs)
  const skippedIn = (list) => new Set(list.filter((job) => SKIPPED_PASSES.has(job.conclusion) && counts(job)).map((job) => job.name))
  const skipped = skippedIn(jobs)
  if (skipped.size === 0) return []
  const ran = new Set(jobs.filter((job) => !SKIPPED_PASSES.has(job.conclusion)).map((job) => job.name))
  const untested = new Map()
  for (const other of own.filter(({ workflowId }) => workflowId === run.workflowId)) {
    const before = (await readJobs(ctx, state, relay.repo, other.id)).jobs
    const alreadySkipped = skippedIn(before)
    const gone = before.filter((job) => job.conclusion === "success" && counts(job) && !ran.has(job.name)).map((job) => job.name)
    for (const name of skipped) if (!alreadySkipped.has(name)) {
      const filled = name.replace(/\$\{\{.*?\}\}/gu, "*")
      const job = gone.find((passed) => [filled, `${filled} (*`, `${filled} / *`].some((pattern) => globPattern(pattern).test(passed)))
      if (job) untested.set(name, job)
    }
  }
  return [...untested].map(([name, job]) => `${run.name} job ${job} ran on the pull request but was skipped on the test branch${name === job ? "" : ` as ${name}`}`)
}

/** Judges a candidate whose runs have all ended: `strictChecks`, the workflows only the pull request named, and that every job which passed on the pull request ran here too. */
async function candidateChecks(ctx, state, relay, candidate, failures, rollsBack) {
  const judged = await strictChecks(relay, state, ctx, candidate.sha, failures, undefined, rollsBack)
  const runs = await readWorkflowRuns(ctx, state, relay.repo, candidate.sha)
  const own = (await readAllRuns(ctx, state, relay.repo, candidate.head)).filter((run) => run.event === "pull_request")
  for (const { id, name, run } of await candidateWorkflows(ctx, state, relay, candidate, runs)) {
    if (run?.status !== "completed") {
      if (id !== undefined) judged.waiting.push(`${name} to finish`)
      continue
    }
    const { jobs } = await readJobs(ctx, state, relay.repo, run.id)
    const said = await untestedJobs(ctx, state, relay, run, jobs, own)
    // A run that failed in nothing but advisory jobs passed, as it does on the pull request.
    const failed = jobs.some((job) => !jobNamed(job.name, relay.strict.advisoryJobs) && (!NOT_AGAINST.has(job.conclusion) || job.conclusion === "cancelled"))
    const passes = run.conclusion === "success" || (run.conclusion === "failure" && jobs.length > 0 && !failed)
    if (id !== undefined && !passes && !said.length) said.push(`${name} finished ${run.conclusion}`)
    judged.waiting.push(...said)
    judged.red ||= said.length > 0
  }
  return judged
}

/** Sets a candidate's `status` (`pending`, `green` or `red`) and what it waits on or failed at. A rerun of a red one counts. */
async function judgeCandidate(ctx, state, relay, candidate) {
  const verdicts = (state.candidates ??= {})
  const kept = (verdicts[candidate.sha] ??= { status: "pending", waiting: ["its checks to start"], movedAt: ctx.now })
  const settle = (status, waiting = []) => {
    Object.assign(kept, { status, waiting })
    Object.assign(candidate, { status, waiting })
  }
  settle(kept.status, kept.waiting)
  keepCommit(state, ctx, candidate.sha)
  if (kept.status === "green" || (kept.readAt && ctx.now - kept.readAt < CANDIDATE_READ_MS)) return
  kept.readAt = ctx.now
  const runs = await readWorkflowRuns(ctx, state, relay.repo, candidate.sha)
  // A failure stands until somebody runs the checks again, and the list of runs says so for free.
  const seen = JSON.stringify(runs.map(({ id, tries, status }) => [id, tries, status]))
  if (kept.status === "red" && kept.seen === seen) return
  if (kept.seen !== seen) kept.movedAt = ctx.now
  kept.seen = seen
  const workflows = await candidateWorkflows(ctx, state, relay, candidate, runs)
  if (workflows.every(({ run }) => run?.status === "completed")) {
    const { waiting, red } = await candidateChecks(ctx, state, relay, candidate)
    if (waiting.length === 0) return settle("green")
    if (red) return settle("red", waiting)
    settle("pending", waiting)
  } else {
    const started = (kept.started ??= {})
    for (const { name, id, run } of workflows) if (!run && !(name in started) && ctx.now - candidate.at >= CANDIDATE_START_MS) {
      started[name] = (await startWorkflow(ctx, state, relay, candidate, { name, id })) ?? null
      kept.movedAt = ctx.now
    }
    settle("pending", workflows.filter(({ run }) => run?.status !== "completed").map(({ name, run }) => (run ? `${name} to finish` : `${name} to start${started[name] ? `, which the relay could not do (${started[name]})` : ""}`)))
    // A job that already failed settles it, so the ones behind it don't wait for the slowest job to be tested again.
    if (ctx.now - (kept.jobsAt ?? candidate.at) >= CANDIDATE_JOBS_MS) {
      kept.jobsAt = ctx.now
      const states = []
      for (const { name, run } of workflows) {
        if (!run) continue
        const { jobs } = await readJobs(ctx, state, relay.repo, run.id)
        states.push(...jobs.map((job) => [name, job.name, job.status]))
        const failed = jobs.filter((job) => job.status === "completed" && !jobNamed(job.name, relay.strict.advisoryJobs) && !NOT_AGAINST.has(job.conclusion))
        if (failed.length > 0) return settle("red", failed.map((job) => `${name} job ${job.name} finished ${job.conclusion}`))
      }
      const jobs = digest(JSON.stringify(states))
      if (kept.jobs !== jobs) kept.movedAt = ctx.now
      kept.jobs = jobs
      kept.queued = states.length > 0 && !states.some(([, , status]) => status === "in_progress")
    }
  }
  // Waiting for a machine and long checks are both normal. What counts is how long nothing has started or ended, against how long these checks took on the pull request.
  const took = Math.max(0, ...(await readAllRuns(ctx, state, relay.repo, candidate.head)).map((run) => run.took))
  const limit = Math.min(MAX_QUIET_MS, Math.max(kept.queued ? QUEUED_MS : LINE_MS, 2 * took))
  if (ctx.now - kept.movedAt >= limit) settle("red", [`no answer from ${workflows.filter(({ run }) => run?.status !== "completed").map(({ name }) => name).join(", ") || "its checks"} within ${Math.round(limit / 60_000)} minutes`])
}

/** Looks at a green candidate once more before it lands. A check that turned since ends its turn: it must not stay at the front, never landing. */
async function recheckCandidate(ctx, state, relay, candidate, failures, rollsBack) {
  const now = await candidateChecks(ctx, state, relay, candidate)
  const judged = now.waiting.length ? now : await candidateChecks(ctx, state, relay, candidate, failures, rollsBack)
  if (judged.waiting.length) {
    // What failed on the base and isn't answered here won't be by waiting.
    Object.assign(state.candidates[candidate.sha], { status: now.waiting.length && !now.red ? "pending" : "red", waiting: judged.waiting, movedAt: ctx.now })
    delete state.candidates[candidate.sha].readAt
  }
  return judged
}

const numbers = (list) => list.map((number) => `#${number}`).join(", ")
const branchLink = (relay, { name, own }) => (own ? "its own head" : `[its test branch](https://github.com/${relay.repo}/commits/${name})`)

/** What a pull request that isn't landing in this poll waits on, in the line's terms. */
function togetherWaiting(relay, base, { ahead, candidate, out, failed, conflict, refused, red }) {
  const on = ahead?.length ? `${base} with ${numbers(ahead)}` : base
  if (candidate?.status === "green") return [ahead.length ? `${numbers(ahead)} to land first: it passed on ${on} (${branchLink(relay, candidate)})` : `another look at ${base}, then it lands: it passed (${branchLink(relay, candidate)})`]
  if (candidate) return [`its checks on ${on} (${branchLink(relay, candidate)}): ${candidate.waiting.join("; ")}`]
  if (out) return [`a push that fixes it, or its failed checks run again: merged with ${base} it failed twice (${branchLink(relay, out)}: ${out.waiting.join("; ")})`]
  if (failed) return [`another try once what is ahead has its answer: it failed on top of it (${branchLink(relay, failed)}: ${failed.waiting.join("; ")})`]
  if (conflict) return [conflict.length ? `${numbers(conflict)} to land or leave the line: it conflicts with what they change` : `a push that brings in ${base}: the two conflict`]
  if (refused) return [`a branch GitHub can merge here (${refused})`]
  if (red) return [`${base}'s ${red} failed; waiting for a repair before testing this on it`]
  return [`a free place: ${relay.strict.testTogether} are being tested at once`]
}

/** Whether the newest thing anybody did to this head was to bring in the base. Once is enough: another red answer is its own. */
async function broughtUpToDate(git, state, ctx, relay, pr) {
  const { parents } = await readCommit(git, pr.headSha)
  return parents.length === 2 && ["ahead", "identical"].includes(await cached(ctx, state, `/repos/${relay.repo}/compare/${parents[1]}...${encodeURIComponent(pr.baseRef)}?per_page=1`, (body) => body.status))
}

/** The base's commits known to fail by themselves, kept because most polls don't look at the base's own runs again. */
function brokenCommits(state, ctx, base) {
  const { health } = ctx.line
  const all = (state.broken ??= {})
  const known = all[base] ?? []
  if (health?.branch !== base) return known
  const others = known.filter((sha) => sha !== health.tip)
  all[base] = health.failures.length ? [...new Set([...others, ...health.failures.flatMap(({ red }) => red), health.tip])].slice(-HISTORY) : others
  return all[base]
}

/** One poll of a relay that tests the line together: judge every pull request by itself, lay out the line, land what is proven, tidy up. */
async function runTogether(relay, state, ctx, labelled) {
  const errors = []
  const git = gitOf(relay, state, ctx)
  const tips = new Map()
  const tipOf = async (base) => {
    if (!tips.has(base)) tips.set(base, await readTip(git, base))
    return tips.get(base)
  }
  const attempt = async (number, work) => {
    try {
      return await work()
    } catch (error) {
      errors.push(number === undefined ? error.message : `#${number}: ${error.message}`)
    }
  }
  const wait = async (number, pr, record, waiting) => {
    if (JSON.stringify(record.waitingOn) !== JSON.stringify(waiting)) note(state, ctx.now, { event: "waiting", number, on: waiting })
    Object.assign(record, { status: "waiting", waitingOn: waiting, at: new Date(ctx.now).toISOString() })
    await writeStatus(ctx, relay, number, record, waitingText(relay, pr, waiting), { final: false })
  }

  const heads = new Map()
  const pulls = new Map()
  /**
   * One pull request, for planning only. GitHub's answer about it carries its repository's last push, so a push to any branch makes
   * every conditional read of it a full one. The open list, read already, says whether it changed since the last answer. It can't
   * say whether it merges, so a moved base, `blocked` and `unknown` are read again. Landing always reads again.
   */
  const readPull = async (number, record, route, again) => {
    const { seen, base } = ctx.labelled.find((pull) => pull.number === number) ?? {}
    // Read before the pull request, so that a base that moves in between is seen as moved next time.
    const tip = seen && (await tipOf(base).catch(() => undefined))?.sha
    const kept = usableEntry(state.cache[route], epochOf(readerOf(ctx)))?.value
    const settled = kept && ((kept.mergeable === true && MERGEABLE.has(kept.mergeableState)) || (kept.mergeable === false && kept.mergeableState === "dirty"))
    const last = record.pullRead
    if (!again && settled && tip && kept.seen === seen && last?.tip === tip && ctx.now - last.at < SAME_READ_MS) {
      ctx.touched.add(route)
      return kept
    }
    delete record.pullRead
    const pr = await cached(ctx, state, route, pullSummary)
    if (tip) record.pullRead = { at: ctx.now, tip }
    return pr
  }

  /** The full look at one pull request: everything that can hold it, whatever the line does. */
  const look = async (number, record, route, again = false) => {
    const pr = await readPull(number, record, route, again)
    if (pr.state !== "open") return delete state.prs[number]
    if (pr.headSha !== record.headSha) delete record.ready
    heads.set(number, pr.headSha)
    record.readAt = new Date(ctx.now).toISOString()
    if (record.headSha !== pr.headSha || !record.firstReadAt) record.firstReadAt = new Date(ctx.now).toISOString()
    record.headSha = pr.headSha
    const { waiting, comparison, failures, rollsBack, unpassed, paused } = await qualifyPull(relay, state, ctx, number, pr, record)
    // A comment that came after this answer must not cost it its place and everyone behind it their tests.
    if (!again && record.ready && waiting.includes(COMMENTS_MOVED)) return look(number, record, route, true)
    delete record.ready
    const late = comparison !== undefined && behind(comparison)
    // A refused merge is tried again in place for a while: leaving the line would restart the tests of everyone behind it.
    if (waiting.length === 0 || (paused && record.refused.times < MAX_REFUSALS)) {
      const repair = failures.length > 0 && (fixesRedBase(pr, failures) || (await Promise.all(failures.map(rollsBack))).every(Boolean))
      const tip = await tipOf(pr.baseRef)
      // The base can move between two reads, so only the tip the comparison named counts.
      const found = { current: !late && comparison.base === tip.sha, red: failures[0]?.name, repair }
      record.ready = { at: ctx.now, tip: tip.sha, ...found }
      pulls.set(number, { pr, record, number, head: pr.headSha, ...found })
      return
    }
    // A head whose checks ended without a pass on an older base may pass on this one, and running them again would use the old files.
    const { runs } = late && unpassed ? await readChecks(ctx, state, relay.repo, pr.headSha) : { runs: [] }
    if (runs.length && !failures.length && record.update?.from !== pr.headSha && runs.every((run) => run.status === "completed") && !(await broughtUpToDate(git, state, ctx, relay, pr))) {
      await updateBranch(ctx, state, relay, record, pr, number)
    }
    await wait(number, pr, record, record.update?.from === pr.headSha ? updateWaiting(record, pr) : waiting)
  }

  for (const number of labelled) await attempt(number, async () => {
    const record = state.prs[number]
    // One with its place in line costs free reads only. One whose own checks are going is read as seldom as in the one-at-a-time line.
    if (!record.ready && skipRead(relay, state, ctx, number)) return
    const route = `/repos/${relay.repo}/pulls/${number}`
    const before = record.ready
    const known = before && state.cache[route]?.value
    const again = () => heads.set(number, known.headSha) && pulls.set(number, { pr: known, record, number, head: known.headSha, current: before.current && tips.get(known.baseRef)?.sha === before.tip, red: before.red, repair: before.repair })
    if (known && ctx.now - before.at < READY_READ_MS && (await tipOf(known.baseRef)).sha === before.tip) {
      // Only its own answers and the base's: a busy line always has somebody it keeps, so keeping every comparison would never end.
      keepCommit(state, ctx, known.headSha)
      for (const kept of Object.keys(state.cache)) if (kept === route || kept.includes(`/issues/${number}/comments?`) || kept.includes("/actions/runs?branch=") || kept.includes("/contents/")) ctx.touched.add(kept)
      again()
      return
    }
    try {
      await look(number, record, route)
    } catch (error) {
      // One read GitHub didn't answer must not cost it its place and everyone behind it their tests. Landing looks again by itself.
      if (known && record.ready && ctx.now - before.at < READY_KEPT_MS) {
        keepCommit(state, ctx, known.headSha)
        ctx.touched.add(route)
        state.cache[route] ??= { value: known }
        again()
      }
      throw error
    }
  })

  let found
  if (!(await attempt(undefined, async () => (found = await readCandidates(git))))) throw new Error(errors.join("; "))
  const { candidates, unfinished } = found
  for (const candidate of candidates) await attempt(candidate.number, () => judgeCandidate(ctx, state, relay, candidate))
  for (const sha of Object.keys(state.candidates ?? {})) if (!candidates.some((candidate) => candidate.sha === sha)) delete state.candidates[sha]
  const conflicts = (state.conflicts ??= {})
  for (const [pair, at] of Object.entries(conflicts)) if (ctx.now - at > CONFLICT_KEPT_MS) delete conflicts[pair]

  const used = new Set()
  const unplanned = new Set()
  const build = builder(git)
  try {
    for (const base of new Set([...pulls.values()].map(({ pr }) => pr.baseRef))) await attempt(undefined, async () => {
      const mine = [...pulls.values()].filter(({ pr }) => pr.baseRef === base)
      const tip = await tipOf(base)
      // These files passed as a candidate before they landed, so a failure on the base since is chance and the line goes on.
      const proven = state.proven?.[base] === tip.sha
      const here = candidates.filter((candidate) => candidate.base === base)
      const broken = brokenCommits(state, ctx, base)
      const repairs = new Set(mine.filter(({ repair }) => repair).map(({ number }) => number))
      for (const candidate of here) candidate.onRed = candidate.below !== tip.sha && broken.includes(candidate.below) && !repairs.has(candidate.number)
      const ready = mine.map(({ number, head, current, red, repair }) => ({ number, head, current, start: !red || proven || repair, first: repair && !proven }))
      unplanned.add(base)
      const { line, aside } = await planLine(git, { base, tip, ready, candidates: here, limit: relay.strict.testTogether, build, conflicts, now: ctx.now })
      unplanned.delete(base)
      for (const { candidate } of line) used.add(candidate.sha)
      for (const [number, why] of aside) {
        const { pr, record, red } = pulls.get(number)
        await attempt(number, () => wait(number, pr, record, togetherWaiting(relay, base, { ...why, red: why.base && red })))
      }
      await land({ relay, state, ctx, git, base, tip, line, pulls, build, attempt, proven })
      for (const [index, { number, candidate }] of line.entries()) {
        const { pr, record } = pulls.get(number)
        if (!state.prs[number] || state.prs[number].status === "merged") continue
        const ahead = line.slice(0, index).map((other) => other.number).filter((other) => state.prs[other]?.status !== "merged")
        // What landing already said about the front, a new hold say, is the better answer.
        if (!record.held) await attempt(number, () => wait(number, pr, record, togetherWaiting(relay, base, { ahead, candidate })))
        delete record.held
      }
    })
  } finally {
    await attempt(undefined, () => build.done())
  }
  // A line that could not be laid out says nothing about which branches it needs.
  if (unplanned.size === 0) await attempt(undefined, () => tidy(git, { candidates, unfinished, used, heads, strays: (state.strays ??= {}), givenUp: new Set(labelled.filter((number) => state.prs[number]?.refused?.times >= MAX_REFUSALS)), runsOf: (sha) => readWorkflowRuns(ctx, state, relay.repo, sha), now: ctx.now }))
  if (errors.length > 0) throw new Error(errors.join("; "))
}

/** Lands from the front while each next one is proven on the base as it then is. Nobody lands past one that is still waiting. */
async function land({ relay, state, ctx, git, base, tip, line, pulls, build, attempt, proven }) {
  for (const { number, head, attempt: tries, candidate } of line) {
    const { record } = pulls.get(number)
    const landed = await attempt(number, async () => {
      if (record.refused?.sha === head && ctx.now - Date.parse(record.refused.at) < REFUSED_MS) return false
      if (!(await provesMerge(git, { base, tip, front: { number, head, attempt: tries, candidate }, build, now: ctx.now }))) return false
      const pr = await cached(ctx, state, `/repos/${relay.repo}/pulls/${number}`, pullSummary)
      // What passed was this head. A newer one starts over.
      if (pr.state !== "open" || pr.headSha !== head) {
        delete record.ready
        return false
      }
      const front = {
        on: candidate.own ? undefined : `\`${short(candidate.sha)}\`, the same files this put on ${base},`,
        recheck: async ({ comparison, failures, rollsBack }) => {
          if (candidate.own) return behind(comparison) || comparison.base !== tip.sha ? { waiting: [`another look because ${base} moved`], warnings: [] } : strictChecks(relay, state, ctx, head, failures, undefined, rollsBack)
          return recheckCandidate(ctx, state, relay, candidate, proven ? [] : failures, rollsBack)
        },
        holds: async () => (await readTip(git, base)).sha === tip.sha,
      }
      await processPull(relay, state, { ...ctx, front }, number, pr)
      if (state.prs[number]?.status !== "merged") {
        record.held = true
        delete record.ready
        return false
      }
      return true
    })
    if (!landed) return
    const { sha } = state.lastMerge
    const { tree } = await readCommit(git, sha)
    if (tree !== candidate.tree) {
      // Somebody else pushed in the last moment. What is now on the base was not tested, so its own run there decides.
      note(state, ctx.now, { event: "landed-untested", number, sha })
      return
    }
    state.proven = { ...state.proven, [base]: sha }
    proven = true
    ctx.save()
    tip = { sha, tree }
  }
}

const RUNNERS = { dispatch: runDispatch, "merge-when-green": runMerge }

// ── Poll ──

const reposOf = (relay) => (relay.type === "dispatch" ? [relay.watch.repo, relay.fire.repo] : [relay.repo])

function accountOf(relay, drains, states) {
  return relay.account ?? reposOf(relay).map((repo) => drains.find((drain) => drain.repo === repo)?.account).find(Boolean) ?? states[relay.name]?.resolvedAccount
}

function freshest(readings) {
  return readings.filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
}

function safely(read, fallback) {
  try {
    return read()
  } catch {
    return fallback
  }
}

/** The api a relay reads through, counting what each call costs: a 304 is free, every other answer, failure and write counts against the account's quota, except a read held locally under the quota floor, which sent nothing. */
function metered(api, meter) {
  return {
    ...api,
    ...("dispatchJournalOf" in api ? { dispatchJournalOf: (options) => api.dispatchJournalOf?.(options) } : {}),
    get: async (route, options) => {
      try {
        const answer = await api.get(route, options)
        if (answer.notModified) meter.free += 1
        else meter.counted += 1
        return answer
      } catch (error) {
        // A read held locally under the quota floor sent no request, so it spent nothing.
        if (!error?.held) meter.counted += 1
        throw error
      }
    },
    send: async (...args) => {
      meter.counted += 1
      return api.send(...args)
    },
  }
}

/** Keeps the relay's last poll (with how long it took) and a rolling hour of spend in its state, so what a relay costs is read from the status instead of guessed. */
function recordSpend(state, meter, now, ms) {
  const at = new Date(now).toISOString()
  state.lastPoll = { at, ...meter, ms: Math.max(0, Math.round(ms)) }
  const window = state.spend
  if (!window || now - Date.parse(window.at) >= SPEND_WINDOW_MS) {
    if (window) state.spendLastHour = { counted: window.counted, free: window.free }
    state.spend = { at, counted: meter.counted, free: meter.free }
  } else {
    window.counted += meter.counted
    window.free += meter.free
  }
}

/**
 * Poll every due relay once. A relay's account is its own `account`, else the one its repository has in the drains config,
 * else the signed-in account (from `signedIn()`, active first) that can read every repository the relay uses. That choice is kept
 * in the relay's state until GitHub refuses it. With no account to pick from, the relay uses the CLI's active account.
 * Each relay's state is written as soon as it finishes, and again right after each fire or merge, so a restart never repeats either.
 * Embedders may supply mergeJournalOf({card}) returning a shared read()/swap(before, after) journal per repository. Every observer must opt in.
 *
 * One pass runs at a time: a pass takes the lease beside the state file, and leaves the relays alone while a live pass has it.
 * Reads stop `PASS_MS` after `startedAt` (when the runner started the pass): a relay still reading then fails like a lost connection,
 * keeping what it learnt for the next poll. `onLease(until)` hears when the lease ends, so a caller can stop a pass that outlives it.
 * `lease` replaces how the lease is taken, for a test of what two overlapping writers do to one state file.
 */
export async function pollRelays({ paths, drainFiles, connect, now, signedIn = () => [], mergeJournalOf, env = process.env, clock = Date.now, startedAt, alive, onLease = () => {}, lease: take = takeLease }) {
  const began = clock()
  const start = Number.isFinite(startedAt) && startedAt <= began ? startedAt : began
  const deadline = Math.max(start + PASS_MS, began + MIN_PASS_MS)
  const lease = take(`${paths.state}.lease`, { until: deadline + LEASE_GRACE_MS, now: began, ...(alive ? { alive } : {}) })
  if (lease.busy) {
    return { at: new Date(now).toISOString(), wakes: [], errors: [], calls: 0, spent: 0, busy: lease.busy,
      status: ["another relays poll has the relays, so this one left them to it; the next poll after it ends takes them", ...relayStatusLines(readRelayConfig(paths.config), readRelayStates(paths.state), now)] }
  }
  onLease(Date.parse(lease.until))
  const outOfTime = Object.assign(new Error("Wait for the next poll: this pass ran out of time, and the relay carries on from what it saved"), { code: "relays_poll_out_of_time" })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(outOfTime), Math.max(0, deadline - clock()))
  try {
    return await pollLeased({ paths, drainFiles, connect, now, signedIn, mergeJournalOf, env, clock, lease, signal: controller.signal, remaining: () => Math.max(1, deadline - clock()) })
  } finally {
    clearTimeout(timer)
    lease.release()
  }
}

async function pollLeased({ paths, drainFiles, connect, now, signedIn, mergeJournalOf, env, clock, lease, signal, remaining }) {
  const relays = readRelayConfig(paths.config)
  const stored = readRelayStates(paths.state)
  const states = Object.fromEntries(relays.map((relay) => [relay.name, stored[relay.name]?.type === relay.type ? structuredClone(stored[relay.name]) : { type: relay.type, cache: {}, history: [], ...(relay.type === "merge-when-green" ? { prs: {} } : {}) }]))
  const drains = safely(() => readDrainConfig(drainFiles.config), [])
  const drainStates = safely(() => readDrainStates(drainFiles.state), {})
  // A pass that lost its lease (it outlived its time, say, after its runner restarted) writes nothing more: a newer pass owns the state.
  const fence = () => {
    if (!lease.holds()) throw Object.assign(new Error("Leave the relays to the newer poll: this pass outlived its lease, so it saved nothing more"), { code: "relays_lease_lost" })
  }
  // A fire or a merge happened, so its relay's entry is written over whatever another poll left there.
  const save = (name) => {
    fence()
    writeStates(paths.state, { ...readRelayStates(paths.state), [name]: states[name] })
    stored[name] = structuredClone(states[name])
  }
  // A relay's poll is saved when it ends, so a pass stopped later still keeps it. An entry another writer changed meanwhile keeps theirs,
  // merged as the end of the pass always did; this pass still reports its own poll.
  const kept = new Set()
  const checkpoint = (name) => {
    if (JSON.stringify(states[name]) === JSON.stringify(stored[name])) return
    fence()
    const { moved } = savePolled(paths.state, stored, { [name]: states[name] }, undefined, { partial: true })
    if (!moved.has(name)) {
      stored[name] = structuredClone(states[name])
      return
    }
    if (states[name]?.deliveryCard) mergeDispatchPoll(paths.state, name, states[name], true)
    stored[name] = readRelayStates(paths.state)[name]
    kept.add(name)
  }
  const configured = relays.filter((entry) => entry.mergeJournal || entry.dispatchJournal)
  const pins = new Map()
  for (const relay of configured) {
    const card = relayCard(relay)
    if ((relay.mergeJournal && mergeJournalOf !== undefined) || relays.some((other) => other !== relay && relayCard(other) === card)) {
      throw Object.assign(new Error("Use one journal and one relay for each merge queue or dispatch route: the configured writer is ambiguous"), { code: "relays_journal_ambiguous" })
    }
    const { origin, initialCommit } = relay.mergeJournal ?? relay.dispatchJournal
    pins.set(relay.name, digest(JSON.stringify([card, relay.account, origin, initialCommit])))
  }
  for (const [name, prior] of Object.entries(stored)) {
    if (prior?.journalPin && prior.journalPin !== pins.get(name)) {
      throw Object.assign(new Error("Check the original relay journal settings before polling: a configured binding changed or disappeared"), { code: "relays_journal_changed" })
    }
  }
  const journals = new Map()
  // A journal Git can't reach in time stops only its own relay; one whose settings are wrong still stops the pass before any relay runs.
  const unreached = new Map()
  for (const relay of configured) {
    try {
      journals.set(relay.name, await openRelayJournal(relay, env, Boolean(stored[relay.name]?.journalPin)))
    } catch (error) {
      if (error.code !== "work_journal_unreachable") throw error
      unreached.set(relay.name, error)
    }
  }
  for (const [name, pin] of pins) {
    // A journal never opened left no mark of what this clone saw, so pinning it would refuse the clone on every later pass.
    if (stored[name]?.journalPin || unreached.has(name)) continue
    states[name].journalPin = pin
    save(name)
  }
  const connections = new Map()
  const connectOnce = (account) => {
    if (!connections.has(account ?? "")) connections.set(account ?? "", connect(account, { ...(account ? { login: account } : {}), signal, remaining }))
    return connections.get(account ?? "")
  }
  const sharedProbes = new Map()
  let candidates = null
  const accountsToTry = async () => (candidates ??= Promise.resolve().then(signedIn).catch(() => []))
  // The first signed-in account that can read every repository the relay uses; login undefined when there is no choice to make.
  // A refused account is not asked again until its relay's idle pace has passed; `probed` says whether any HTTP probe ran.
  const resolveAccount = async (relay, state) => {
    const accounts = await accountsToTry()
    if (accounts.length === 0) return { login: undefined, probed: false }
    const repos = reposOf(relay)
    const kept = {}
    let probed = false
    let transient = null
    for (const login of accounts) {
      let api
      try {
        api = await connectOnce(login)
      } catch (thrown) {
        const error = asError(thrown)
        if (probeOutcome(error) === "transient") transient ??= error
        continue
      }
      const epoch = typeof api.credentialEpoch === "string" ? api.credentialEpoch : null
      const slot = (repo) => `${login} ${repo}`
      const waiting = epoch ? repos.map((repo) => ({ repo, entry: state.probes?.[slot(repo)] })).find(({ repo, entry }) => entry?.key === accountProbeKey(relay, login, repo, epoch) && now < Date.parse(entry.retryAt) - (entry.outcome === "denied" ? DUE_SLACK_MS : 0)) : null
      if (waiting) {
        kept[slot(waiting.repo)] = waiting.entry
        if (waiting.entry.outcome === "transient") transient ??= Object.assign(new Error(waiting.entry.message), { code: waiting.entry.code })
        continue
      }
      let failure = null
      for (const repo of repos) {
        probed = true
        const shareKey = epoch ? `${login}\0${repo}\0${epoch}` : null
        let asked = shareKey ? sharedProbes.get(shareKey) : null
        if (!asked) {
          asked = Promise.resolve().then(() => api.get(`/repos/${repo}`)).then(() => ({ ok: true }), (error) => ({ ok: false, error: asError(error) }))
          if (shareKey) sharedProbes.set(shareKey, asked)
        }
        const result = await asked
        if (!result.ok) {
          failure = { repo, error: result.error }
          break
        }
      }
      if (!failure) {
        delete state.probes
        delete state.probeRetryAt
        return { login, probed }
      }
      const outcome = probeOutcome(failure.error)
      const retryAt = outcome === "denied" ? now + denialDelayMs(relay, state) : signalledRetryAt(failure.error, now)
      if (outcome === "transient") transient ??= failure.error
      if (epoch && retryAt !== null) {
        kept[slot(failure.repo)] = { outcome, checkedAt: new Date(now).toISOString(), retryAt: new Date(retryAt).toISOString(), key: accountProbeKey(relay, login, failure.repo, epoch), ...(outcome === "transient" ? { code: failure.error.code, message: String(failure.error.message) } : {}) }
      }
    }
    const waits = Object.values(kept).filter((entry) => entry.outcome === "denied").map((entry) => entry.retryAt).sort()
    if (Object.keys(kept).length > 0) state.probes = kept
    else delete state.probes
    if (waits.length > 0 && !transient) state.probeRetryAt = waits[0]
    else delete state.probeRetryAt
    return { login: undefined, probed, error: transient ?? Object.assign(new Error(`Set "account" on relay ${relay.name} in relays.json: none of the signed-in GitHub accounts (${accounts.join(", ")}) can reach ${repos.join(" and ")}`), { code: "relays_set_account_on_relay" }) }
  }
  const pollOne = async (relay, started) => {
    if (relay.type === "dispatch" && (relay.dispatchJournal || states[relay.name].deliveryCard)) states[relay.name] = dispatchState(relay, states[relay.name])
    const state = states[relay.name]
    const intervalMs = pollIntervalMs(relay, state)
    if (state.lastPollAt && now - Date.parse(state.lastPollAt) < intervalMs - DUE_SLACK_MS) return
    if (!accountOf(relay, drains, states)) {
      const resolved = await resolveAccount(relay, state)
      if (resolved.error) {
        state.lastError = resolved.error.message
        keepCode(state, resolved.error)
        // A probe skipped for its pace sent nothing, so it does not count as a poll.
        if (resolved.probed || !state.lastPollAt) state.lastPollAt = new Date(now).toISOString()
        return
      }
      if (resolved.login) state.resolvedAccount = resolved.login
    }
    const account = accountOf(relay, drains, states)
    const readAccount = relay.readAccount && relay.readAccount !== account ? relay.readAccount : undefined
    const readingsOf = (login) => [
      ...drains.filter((drain) => drain.account === login).map((drain) => drainStates[drain.repo]?.quota),
      ...relays.filter((other) => accountOf(other, drains, states) === login).map((other) => states[other.name].quota),
      ...relays.filter((other) => other.readAccount === login).map((other) => states[other.name].readQuota),
    ]
    const hold = quotaHold(freshest(readingsOf(account)), state.lastPollAt, now) ?? (readAccount ? quotaHold(freshest(readingsOf(readAccount)), state.lastPollAt, now) : null)
    if (hold) {
      state.hold = hold
      return
    }
    delete state.hold
    let api = null
    let readApi = null
    const meter = { counted: 0, free: 0 }
    try {
      if (unreached.has(relay.name)) throw unreached.get(relay.name)
      api = await connectOnce(account)
      if (readAccount) readApi = await connectOnce(readAccount)
      const ctx = { api: metered(api, meter), ...(readApi ? { readApi: metered(readApi, meter) } : {}), now, save: () => save(relay.name), moved: () => movedSince(paths.state, stored, relay.name), touched: new Set(),
        mergeJournalOf: relay.mergeJournal ? () => journals.get(relay.name) : mergeJournalOf }
      if (relay.dispatchJournal) {
        if (!isText(api.login) || !sameName(api.login, relay.account)) throw unknownWriter()
        ctx.api.dispatchJournalOf = () => journals.get(relay.name)
      }
      if (relay.type === "dispatch" && (ctx.api.dispatchJournalOf || state.delivery)) {
        state.deliveryCard = relayCard(relay)
        ctx.saveDispatch = () => {
          fence()
          saveDispatchEvidence(paths.state, stored, relay.name, state)
        }
      }
      await RUNNERS[relay.type](relay, state, ctx)
      // A relay that caught the stopped reads itself still did not finish.
      signal.throwIfAborted()
      forget(state, ctx.touched)
      state.lastOkAt = new Date(now).toISOString()
      delete state.lastError
      delete state.lastErrorCode
    } catch (thrown) {
      const error = signal.aborted ? signal.reason : thrown
      state.lastError = error.message
      keepCode(state, error)
      // A refusal means the remembered account cannot reach the repository (any more): choose again next poll.
      if (state.resolvedAccount && [401, 403, 404].includes(error.status)) delete state.resolvedAccount
    }
    if (api?.quota()) state.quota = api.quota()
    if (readApi?.quota()) state.readQuota = readApi.quota()
    recordSpend(state, meter, now, clock() - started)
    state.lastPollAt = new Date(now).toISOString()
  }
  // Every relay settles before a failure ends the pass, so none runs on after the lease and the time limits are let go.
  const settled = await Promise.allSettled(relays.map(async (relay) => {
    await pollOne(relay, clock())
    checkpoint(relay.name)
  }))
  const failed = settled.find(({ status }) => status === "rejected")
  if (failed) throw failed.reason
  // Each relay was saved as it ended; this drops the relays no longer configured.
  fence()
  savePolled(paths.state, stored, { ...states, ...Object.fromEntries([...kept].map((name) => [name, stored[name]])) })
  const apis = await Promise.all([...connections.values()].map((connection) => connection.catch(() => null)))
  const calls = apis.reduce((sum, api) => sum + (api ? api.calls().total : 0), 0)
  const spent = relays.reduce((sum, relay) => sum + (states[relay.name].lastPoll?.at === new Date(now).toISOString() ? states[relay.name].lastPoll.counted : 0), 0)
  const errors = relays.filter((relay) => states[relay.name].lastError).map((relay) => ({ relay: relay.name, error: states[relay.name].lastError, ...(states[relay.name].lastErrorCode ? { code: states[relay.name].lastErrorCode } : {}) }))
  return { at: new Date(now).toISOString(), wakes: [], errors, calls, spent, status: relayStatusLines(relays, states, now) }
}

/** How long a relay waits between polls: its own interval, stretched while idle but never below the idle floor. */
function pollIntervalMs(relay, state) {
  const stretch = relay.backOffWhenIdle !== false ? Math.min(MAX_IDLE_STRETCH, 1 + Math.floor((state.idlePolls ?? 0) / IDLE_POLLS_PER_STEP)) : 1
  return stretch > 1 ? Math.max(relay.everySeconds * stretch, IDLE_FLOOR_SECONDS) * 1000 : relay.everySeconds * 1000
}

/** A refused account is asked again on the relay's idle pace: the floor applies from the first refusal, an opted-out relay keeps its own interval. */
function denialDelayMs(relay, state) {
  return relay.backOffWhenIdle !== false ? Math.max(pollIntervalMs(relay, state), IDLE_FLOOR_SECONDS * 1000) : relay.everySeconds * 1000
}

/**
 * What a failed probe means. "denied": GitHub refused this account the repository (401, 403 that is not a rate limit, or 404) or it has no token.
 * "transient": a keyring that gave no answer, a server error, a timeout (408), any other status, a rate limit or hold, or anything unrecognised; it is never remembered as a refusal.
 */
function probeOutcome(error) {
  if (error?.code === "drains_sign_in_the_github_cli") return "denied"
  if (error?.code === "spend_held" || error?.rateLimited || error?.transient) return "transient"
  if ([401, 403, 404].includes(error?.status)) return "denied"
  return "transient"
}

/** When a transient failure said to come back: its Retry-After counted from when the answer arrived; the window reset only when the primary quota is known exhausted (x-ratelimit-remaining 0), then the later of the two; null when no applicable deadline is known. */
function signalledRetryAt(error, now) {
  const after = Number.isFinite(error?.retryAfterMs) ? (Number.isFinite(error.receivedAt) ? error.receivedAt : now) + error.retryAfterMs : null
  const reset = error?.exhausted && Number.isFinite(error?.resetAt) ? error.resetAt : null
  return after === null ? reset : reset === null ? after : Math.max(after, reset)
}

/** Whatever a probe rejected with, as an Error with a message; a real Error keeps its code, status and transient fields, an empty message gets a stated one. */
function asError(value) {
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : typeof value?.message === "string" ? value.message : ""
  const failure = value instanceof Error ? value : new Error(message)
  if (!failure.message) failure.message = "the account probe failed without saying why"
  if (!(value instanceof Error) && value && typeof value === "object") for (const field of ["code", "status", "transient", "rateLimited", "retryAfterMs", "resetAt", "receivedAt", "exhausted"]) if (value[field] !== undefined) failure[field] = value[field]
  return failure
}

/** Identifies one account's access to one repository for one relay configuration and credential, without holding the token. */
function accountProbeKey(relay, login, repo, credentialEpoch) {
  return createHash("sha256").update(JSON.stringify([relay, login, repo, credentialEpoch])).digest("hex")
}

/** Keep the failure's stable code beside its text, so a runner can branch on it. */
function keepCode(state, error) {
  if (typeof error.code === "string") state.lastErrorCode = error.code
  else delete state.lastErrorCode
}

// ── Visibility ──

function span(ms) {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
  const minutes = Math.round(ms / 60_000)
  return minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

const ago = (iso, now) => `${span(now - Date.parse(iso))} ago`

/** One line per relay: when it last polled, its last fire or merge, and what it is waiting on. */
export function relayStatusLines(relays, states, now) {
  return relays.map((relay) => {
    const state = states[relay.name] ?? {}
    const head = `relay ${relay.name} (${relay.type})`
    const slow = state.lastPoll?.ms >= SLOW_POLL_MS ? `, last poll took ${span(state.lastPoll.ms)}` : ""
    const tail = `${slow}${state.spend && state.spend.counted + state.spend.free > 0 ? `, spent ${state.spend.counted} counted calls (${state.spend.free} free) since ${state.spend.at}` : ""}${state.spendLastHour ? `, last full hour ${state.spendLastHour.counted} counted calls (${state.spendLastHour.free} free)` : ""}${state.hold ? `, held: ${state.hold}` : ""}${state.lastError ? `, last error: ${state.lastError}` : ""}`
    if (!state.lastPollAt) return `${head}: not polled yet${tail}`
    const probe = state.probeRetryAt && Date.parse(state.probeRetryAt) > now ? `, no signed-in account could read it, next account check in ${span(Date.parse(state.probeRetryAt) - now)}` : ""
    const polled = `polled ${ago(state.lastPollAt, now)}${probe}`
    if (relay.type === "dispatch") {
      if (state.delivery) return `${head} ${relay.watch.repo} ${relay.watch.workflow} -> ${relay.fire.repo}: ${polled}, ${deliveryStatus(state.delivery)}${tail}`
      const last = state.lastFire ? `last fired ${ago(state.lastFire.at, now)} for run ${state.lastFire.runId}${state.lastFire.headSha ? ` on head ${short(state.lastFire.headSha)}` : ""} -> ${state.lastFire.target}` : "never fired"
      const pending = state.pending ? `, head ${short(state.pending.run.head_sha)} (run ${state.pending.run.id}) pending` : ""
      return `${head} ${relay.watch.repo} ${relay.watch.workflow} -> ${relay.fire.repo}: ${polled}, ${last}${pending}, settle ${relay.settleSeconds}s, waiting on ${state.waitingOn}${tail}`
    }
    const open = Object.entries(state.prs).filter(([, record]) => record.status !== "merged")
    const last = state.lastMerge ? `last merged #${state.lastMerge.number} ${ago(state.lastMerge.at, now)}` : "never merged"
    const idle = state.lastErrorCode === "relays_merge_unconfirmed" ? "waiting for confirmation" : "no labelled pull request"
    // The last poll didn't look at this one again, so say how old its answer is.
    const asOf = (record) => (record.at && Date.parse(record.at) < Date.parse(state.lastPollAt) ? ` (as of ${ago(record.at, now)})` : "")
    const waiting = open.length === 0 ? idle : open.map(([number, record]) => `#${number} waiting on ${(record.waitingOn ?? [FIRST_LOOK]).join("; ")}${asOf(record)}`).join(" | ")
    return `${head} ${relay.repo}: ${polled}, ${last}, ${waiting}${tail}`
  })
}

/** What a relay did and is waiting on: its recorded events newest first, and the state it keeps. */
export function whyRelay(relays, states, name) {
  const relay = relays.find((candidate) => candidate.name === name)
  if (!relay) return { relay: name, note: `no relay is configured as ${name}; relays.json lists them` }
  const state = states[name] ?? { history: [] }
  return {
    relay: name,
    type: relay.type,
    config: relay,
    history: [...state.history].reverse().slice(0, 10),
    waiting: state.waitingOn ?? state.prs ?? null,
    ...(relay.type === "dispatch" ? { lastFiredHead: state.lastFire?.headSha ?? null, pending: state.pending ?? null } : {}),
    ...(relay.type === "dispatch" && state.delivery ? { delivery: state.delivery } : {}),
    lastError: state.lastError,
  }
}

/** What each merge relay has decided about one pull request, for `why owner/name#number`. */
export function relaysOfPull(relays, states, repo, number) {
  return relays.filter((relay) => relay.type === "merge-when-green" && relay.repo === repo).map((relay) => {
    const state = states[relay.name] ?? { prs: {}, history: [] }
    return { relay: relay.name, pull: state.prs[String(number)], history: state.history.filter((event) => event.number === number).reverse().slice(0, 10) }
  }).filter((entry) => entry.pull || entry.history.length > 0)
}
