// Show what has changed since the card was written. Opening a card checks its pull requests and issues in one request.
// Opening or updating it also checks Actions runs linked from open steps. A run result never sets a step's state.

import { linksIn } from "../desk/card-links.js"
import { readStepLinks } from "../desk/step-delivery.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { readWait } from "../desk/waits.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { gitHubWaitAhead } from "../runtime/work-ready.js"
import { ghChildEnv } from "./delivery-gate.js"
import { handedTo } from "./ready.js"
import { redactCredentialLikeText } from "../util/redact.js"

const TIMEOUT_MS = 2000
// On a busy machine `gh` can take half a minute. A run's lookup goes on this long after the reply, for the next one to use.
const LATE_MS = 60_000
const STILL_ASKING = "GitHub is slow to answer, so Desk is still asking. Open the card again in a minute."
const EARLIER = "GitHub hasn't answered this time, so this is its answer at `seen_at`. It doesn't show whether the run was started again since."
const githubReader = (gh, env) => gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
const NOTE = "GitHub says these have merged or closed. Go by this, not by the card: if a sentence or step still treats one as open, fix it with task_update `correct`."

export { linksIn }

// A sentence can end in a run link followed by a period. A suffix such as ".json" is part of a different path.
const RUN_LINK = /https:\/\/(?:www\.)?github\.com\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/(job|attempts)\/([1-9]\d*))?\/?(?=[?#]|[.,;:!]*(?:$|[\s'"`)\]>]))/giu
const ACTIVE = new Set(["queued", "in_progress", "pending", "requested", "waiting"])
const CONCLUSIONS = new Set(["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure"])

function runsIn({ id: step, state, evidence }) {
  if (SETTLED.includes(state)) return []
  const runs = new Map()
  for (const [, name, id, target, number] of evidence.matchAll(RUN_LINK)) {
    const repo = name.toLowerCase()
    const job = target?.toLowerCase() === "job"
    const suffix = target ? `/${target.toLowerCase()}/${number}` : ""
    const url = `https://github.com/${repo}/actions/runs/${id}${suffix}`
    const route = `/repos/${repo}/actions/${job ? `jobs/${number}` : `runs/${id}${suffix}`}`
    runs.set(url, { step, url, repo, id, job, number, route })
  }
  return [...runs.values()]
}

const sameId = (value, expected) => Number.isSafeInteger(value) && String(value) === expected

async function readRun(gh, { repo, id, job, number, route }) {
  let run
  try {
    const result = await gh(["api", "--hostname", "github.com", route], { timeoutMs: LATE_MS, background: true })
    if (result.code !== 0) return null
    run = JSON.parse(result.stdout)
  } catch {
    return null
  }
  if (job) {
    if (!sameId(run?.id, number) || !sameId(run.run_id, id) || typeof run.run_url !== "string" || run.run_url.toLowerCase() !== `https://api.github.com/repos/${repo}/actions/runs/${id}`) return null
  } else {
    if (!sameId(run?.id, id) || typeof run.repository?.full_name !== "string" || run.repository.full_name.toLowerCase() !== repo) return null
    if (number && !sameId(run.run_attempt, number)) return null
  }
  if (ACTIVE.has(run.status)) return { status: run.status }
  if (run.status !== "completed") return null
  return { status: "completed", conclusion: CONCLUSIONS.has(run.conclusion) ? run.conclusion : "unavailable" }
}

// By reader and then by URL: when it was last asked about (`turn`), the lookup under way (`pending`) and the last answer (`seen`), for as long as this process lives.
const lookups = new WeakMap()
let turns = 0

function lookupsOf(reader) {
  if (!lookups.has(reader)) lookups.set(reader, new Map())
  return lookups.get(reader)
}

function lookUp(known, gh, link) {
  const entry = known.get(link.url) ?? {}
  known.set(link.url, entry)
  entry.turn = turns += 1
  entry.pending ??= readRun(gh, link).then((answer) => {
    entry.pending = undefined
    if (answer !== null) entry.seen = { ...answer, seen_at: new Date().toISOString() }
    return answer
  })
  return entry.pending
}

// What to say about a link GitHub hasn't answered for this time.
function lastKnown({ seen, pending } = {}) {
  if (seen?.status === "completed") return { ...seen, note: EARLIER }
  const before = seen ? `It was ${seen.status} at ${seen.seen_at}. ` : ""
  const note = `${before}${pending ? STILL_ASKING : ""}`.trim()
  return { status: "unavailable", ...(note ? { note } : {}) }
}

/** Only finished or unchecked runs need attention. Keep the step and the link together even if the card body is cut short. */
export async function stepRuns(body, { env = process.env, gh, budgetMs = TIMEOUT_MS }) {
  if (!/\/actions\/runs\//iu.test(body) || (gh === undefined && looksLikeNodeTestRunner(env))) return {}
  const links = (readSteps(body).rows ?? []).flatMap(runsIn)
  if (links.length === 0) return {}
  const run = githubReader(gh, env)
  const known = lookupsOf(gh ?? commandRunner)
  // Only a few are asked about at once, so they take turns.
  const order = [...links].sort((a, b) => (known.get(a.url)?.turn ?? 0) - (known.get(b.url)?.turn ?? 0))
  const answers = await readStepLinks(order, (link) => lookUp(known, run, link), budgetMs)
  const shown = []
  for (const { step, url, job } of links) {
    const answer = answers.get(url) ?? lastKnown(known.get(url))
    if (!ACTIVE.has(answer.status)) shown.push({ step, url, ...(job ? { kind: "job" } : {}), ...answer })
  }
  return shown.length === 0 ? {} : { step_runs: shown }
}

/** A date in words Desk reads, to the minute. */
const dayOf = (at) => {
  const iso = new Date(at).toISOString()
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : `${iso.slice(0, 16)}Z`
}
/** One wait in words Desk reads the same way under any repository. */
const waitWords = (wait) => wait.at !== undefined ? dayOf(wait.at)
  : wait.ref.includes("/actions/runs/") ? `https://github.com/${wait.ref}`
  : `${wait.ref} ${wait.tag ? `to be released in ${wait.tag}` : wait.closes ? "to close" : "to merge"}`
const sameRef = (one, other) => one.ref !== undefined && other.ref?.toLowerCase() === one.ref.toLowerCase()

/**
 * Compare the rows actually replaced and saved, including edits made with `correct` or `replace_section`. A step keeps its wait while a wait in its
 * new words is still ahead. Otherwise each wait it dropped that is still ahead is named, in full, so the words put back wait for the same thing.
 */
export async function droppedWaitNotes(before, after, { oldRepo, repo, env, gh, card, cardStatus }) {
  const prior = new Map(before.map((row) => [row.id, row]))
  const lost = []
  const now = Date.now()
  const live = ({ at, by }) => (at ?? by ?? Infinity) > now
  const workerCard = env.DESK_WORK_CARD?.endsWith(`/${card}`) ? env.DESK_WORK_CARD : undefined
  const handoffs = async (row) => {
    const active = []
    for (const ref of handedTo(row)) {
      if (ref === card) continue
      const status = await cardStatus(...ref.split("/")).catch(() => null)
      if (status && !TERMINAL_STATES.includes(status)) active.push(`task:${ref}`)
    }
    return active
  }
  for (const row of after) {
    const old = prior.get(row.id)
    if (row.state !== "in progress" || !old) continue
    if (old.evidence === row.evidence && (old.repo ?? oldRepo) === (row.repo ?? repo)) continue
    const kept = (readWait(row.evidence, row.repo ?? repo).waits ?? []).filter(live)
    // A date still ahead holds the step by itself.
    if (kept.some(({ at }) => at !== undefined)) continue
    const { waits, names } = readWait(old.evidence, old.repo ?? oldRepo)
    const dropped = (waits ?? []).filter(live).filter((wait) => !kept.some((one) => sameRef(wait, one)))
    const others = await handoffs(old)
    if ((!dropped.length && !others.length) || (await handoffs(row)).length) continue
    lost.push({ id: row.id, kept, dropped, others, reviews: old.state === "in review" ? names : [] })
  }
  if (!lost.length) return []
  const links = lost.flatMap((row) => [
    ...(row.kept.length ? [{ url: `${row.id}\0kept`, row, pending: row.kept }] : []),
    ...row.dropped.filter(({ ref }) => ref).map((wait) => ({ url: `${row.id}\0${wait.ref}`, row, pending: [wait] })),
  ])
  const run = githubReader(gh, env)
  const answers = await readStepLinks(links, async ({ row, pending }, remaining) => {
    if (!gh && looksLikeNodeTestRunner(env)) return null
    const until = Date.now() + remaining
    try {
      return await gitHubWaitAhead({ pending, reviews: row.reviews }, async (args, { partial = false } = {}) => {
        const timeoutMs = until - Date.now()
        if (timeoutMs <= 0) throw Object.assign(new Error("Check the wait on GitHub: Desk ran out of time."), { code: "step_wait_timeout" })
        const response = await run(["api", ...args, "--hostname", "github.com"], { timeoutMs })
        if (response.code !== 0 && !partial) throw new Error(response.stderr)
        return JSON.parse(response.stdout)
      }, workerCard, { ownBranchUnknown: workerCard === undefined })
    } catch {
      return null
    }
  }, TIMEOUT_MS)
  return lost.flatMap(({ id, kept, dropped, others }) => {
    // Words that may still hold the step are taken as holding it.
    if (kept.length && answers.get(`${id}\0kept`) !== false) return []
    const ahead = dropped.filter((wait) => !wait.ref || answers.get(`${id}\0${wait.ref}`) !== false)
    if (!ahead.length && !others.length) return []
    const unsure = ahead.some((wait) => wait.ref && !answers.has(`${id}\0${wait.ref}`)) ? " Desk couldn't check whether that wait ended on GitHub." : ""
    const by = ahead.find((wait) => wait.by !== undefined)?.by
    const words = [
      ...(others.length ? [others.join(" and ")] : []),
      ...(ahead.length ? [`Waits for ${ahead.map(waitWords).join(" and ")}.${by === undefined ? "" : ` Look again by: ${dayOf(by)}`}`] : []),
    ].join(". ")
    return [`Step "${id}" lost its wait: ${JSON.stringify(redactCredentialLikeText(words))}.${unsure} Without a wait, Desk will open another worker when the card is ready. If still waiting, use task_update to put the wait in step.evidence. Desk reads a sentence like "Waits for owner/repo#12 to merge", "Waits for owner/repo#12 to close", "Waits for owner/repo#12 to be released in v2-*", "Waits for https://github.com/owner/repo/actions/runs/34" or "Waits for YYYY-MM-DD" (join waits with "and"). Put "Look again by: YYYY-MM-DDThh:mmZ" at the end. For a handoff, use "task:track/slug".`]
  })
}

export async function settledLinks(input) {
  return (await cardLinkDetails(input)).answer
}

// Keep the unchecked references separate from their explanation so a budgeted reply can show the names alone.
export async function cardLinkDetails({ card, env = process.env, gh }) {
  if (TERMINAL_STATES.includes(card.data.status) || (gh === undefined && looksLikeNodeTestRunner(env))) return { answer: {} }
  const [{ unchecked, ...issues }, runs] = await Promise.all([
    settledIssues(card, env, gh),
    stepRuns(card.content, { env, gh }),
  ])
  return { answer: { ...issues, ...runs }, unchecked }
}

async function settledIssues(card, env, gh) {
  const { links, unnamed } = linksIn(card.content, card.data.repos)
  if (links.length + unnamed.length === 0) return {}
  const run = githubReader(gh, env)
  const fields = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { state closedAt } ... on Issue { state closedAt } } }`)
  let data = null
  try {
    // One link GitHub cannot show makes gh exit 1, with the others' answers still on stdout.
    if (links.length > 0) data = JSON.parse((await run(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: TIMEOUT_MS })).stdout).data
  } catch {
    // Every link is then named as not checked.
  }
  const settled = []
  const unknown = []
  for (const [index, { owner, name, number }] of links.entries()) {
    const item = data?.[`l${index}`]?.issueOrPullRequest
    const shown = `${owner}/${name}#${number}`
    if (!item) unknown.push(shown)
    else if (item.state !== "OPEN") {
      const how = item.state === "MERGED" ? "merged" : item.__typename === "Issue" ? "issue closed" : "closed without merging"
      settled.push(`${shown} ${how} ${item.closedAt.slice(0, 16)}Z`)
    }
  }
  const notChecked = [
    ...(unknown.length === 0 ? [] : [`GitHub did not answer for ${unknown.join(", ")}`]),
    ...(unnamed.length === 0 ? [] : [`the card does not say which repository ${unnamed.join(", ")} is in`]),
  ]
  if (settled.length + notChecked.length === 0) return {}
  return {
    unchecked: [...unknown, ...unnamed],
    settled_links: {
      ...(settled.length === 0 ? {} : { note: NOTE, links: settled }),
      ...(notChecked.length === 0 ? {} : { not_checked: `${notChecked.join("; ")}. Check before you rely on what the card says about them.` }),
    },
  }
}
