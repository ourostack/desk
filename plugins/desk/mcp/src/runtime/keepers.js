// The keeper: a check that runs outside every agent session (launchd, Task Scheduler, cron: whatever the host has) and spends no model turn.
// It answers from outcomes, never from whether a session looks busy: a wait whose expiry passed, a wait renewed again and again, an
// ending the gate could not verify, a claim that lapsed or lost its owner, and a peer keeper that went quiet. Two hosts run it and each
// reads the other's heartbeat, so one host's keeper dying is itself a finding. See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { commitOneFile } from "./fast-refs.js"
import { canonicalKey, signHeartbeat, verifyHeartbeat } from "./keeper-identity.js"
import { progressOf } from "./outcomes.js"
import { drainsHome, readStates, writeStates } from "./poll-state.js"
import { stoppable } from "./spawn-git-sync.js"
import { checkDeliveryConfig, deliverFindings, waitIdentity } from "./keeper-delivery.js"

const PEER_QUIET_MS = 30 * 60_000
const RENEWED_WAITS = 3
const MAX_FINDINGS_PER_WAKE = 20
export const KEEPER_WAKE_PREFIX = "Keeper findings:"
// Systems we own. A wait on one that ran past its expiry is a defect in that system, so the job is to fix it, not to wait again.
const OWNED_SYSTEM = /\b(ci|checks?|actions?|workflows?|merge[- ]?queue|auto[- ]?merge|release|releases|publish(?:ing)?|pipelines?|runners?|keepers?)\b/iu

const squash = (value) => String(value).trim().replace(/\s+/gu, " ")
const isOwnedWait = (ending) => ending.kind === "waiting" && OWNED_SYSTEM.test(String(ending.on))
const fixesOf = (ending) => (Array.isArray(ending.fixes) ? ending.fixes : typeof ending.fixes === "string" ? [ending.fixes] : []).map(squash).filter(Boolean)
const verifiedConditionOf = (ending) => {
  const c = ending?.condition
  return c && typeof c === "object" && c.verified === true && typeof c.id === "string" && c.id ? c : null
}

/** Independently checks GitHub for whether a verified waiting condition (`github_pr`, `github_run`, `github_issue`) recovered. */
function ghConditionRecovery(condition) {
  const runGh = (args) => {
    const r = spawnSync("gh", args, { encoding: "utf8", timeout: 20_000, windowsHide: true })
    if (r.status !== 0) return null
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  if (condition.kind === "github_pr") {
    const data = runGh(["pr", "view", condition.url, "--json", "state,statusCheckRollup"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited pull request recovered" }
    if (data.state === "MERGED") return { recovered: true }
    const checks = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : []
    const green = checks.length > 0 && checks.every((c) => c.conclusion === "SUCCESS" || c.conclusion === "SKIPPED" || c.conclusion === "NEUTRAL" || c.state === "SUCCESS")
    return green ? { recovered: true } : { recovered: false, why: "the waited pull request is neither merged nor green on GitHub" }
  }
  if (condition.kind === "github_run") {
    const data = runGh(["run", "view", String(condition.run_id), "--repo", condition.repo, "--json", "status,conclusion,jobs"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited Actions run recovered" }
    if (condition.job_id) {
      const jobs = Array.isArray(data.jobs) ? data.jobs : []
      const job = jobs.find((j) => String(j.databaseId) === String(condition.job_id) || String(j.url).endsWith(`/job/${condition.job_id}`))
      return job?.status === "completed" && job.conclusion === "success" ? { recovered: true } : { recovered: false, why: "the waited Actions job has not succeeded on GitHub" }
    }
    return data.status === "completed" && data.conclusion === "success" ? { recovered: true } : { recovered: false, why: "the waited Actions run has not succeeded on GitHub" }
  }
  if (condition.kind === "github_issue") {
    const data = runGh(["issue", "view", condition.url, "--json", "state,stateReason"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited issue recovered" }
    return data.state === "CLOSED" && data.stateReason !== "NOT_PLANNED" ? { recovered: true } : { recovered: false, why: "the waited issue is not closed as completed on GitHub" }
  }
  return { recovered: false, why: `unsupported condition kind ${String(condition.kind)}` }
}

/** Owned-system wait slots matching the obligations named in `fixes`: verified condition id/URL first, then exact label, then case-folded label. */
function matchingSlots(owned, targets) {
  const matched = []
  for (const target of targets) {
    const folded = target.toLowerCase()
    const byCondition = [...owned.entries()].filter(([, w]) => w.verifiedCondition && (w.verifiedCondition.id === target || w.verifiedCondition.url.toLowerCase() === folded))
    const exact = byCondition.length > 0 ? byCondition : [...owned.entries()].filter(([, w]) => w.label === target)
    const hits = exact.length > 0 ? exact : [...owned.entries()].filter(([, w]) => w.normOn === folded)
    for (const hit of hits) if (!matched.some(([k]) => k === hit[0])) matched.push(hit)
  }
  return matched
}

/** Last endings and outstanding owned-system waits, ordered by the ledger's times. */
function lastPerCard(endings, { now, lookup, conditionLookup = ghConditionRecovery, scoped }) {
  const cards = new Map()
  const checks = new Map()
  const conditionChecks = new Map()
  for (const e of [...endings].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (typeof e.card !== "string" || !e.ending) continue
    const before = cards.get(e.card)
    const continues = before?.ending.kind === "waiting" && (scoped
      ? waitIdentity(before.ending) === waitIdentity(e.ending)
      : before.ending.on === e.ending.on)
    const chained = e.ending.kind !== "waiting" ? 0 : continues ? before.chained + 1 : 1
    let owned = before?.owned ?? new Map()
    let doneProblem = null
    if (e.ending.kind === "done" && owned.size > 0) {
      const matched = matchingSlots(owned, fixesOf(e.ending))
      if (matched.length > 0) {
        const ref = String(e.ending.shipped ?? "")
        if (!checks.has(ref)) checks.set(ref, progressOf({ card: e.card, endings: [e], lookup }))
        const result = checks.get(ref)
        const mergedAt = Date.parse(result.shipped[0]?.at)
        if (!result.shipped.length) doneProblem = result.unverified[0].why
        else if (!Number.isFinite(mergedAt) || mergedAt > now) doneProblem = "the pull request has no valid, non-future merge time"
        else {
          owned = new Map(owned)
          let blocked = false
          let unrecoveredWhy = null
          for (const [key, wait] of matched) {
            const latestExpired = Date.parse(wait.expires) <= now ? wait.waitAt : wait.latestExpiredStart
            const requiredSince = Math.max(wait.startedAt, latestExpired ?? wait.startedAt)
            if (requiredSince > mergedAt) { blocked = true; continue }
            if (wait.verifiedCondition) {
              const cid = wait.verifiedCondition.id
              if (!conditionChecks.has(cid)) conditionChecks.set(cid, conditionLookup(wait.verifiedCondition))
              const recovery = conditionChecks.get(cid)
              if (!recovery?.recovered) {
                unrecoveredWhy ??= recovery?.why ?? "the waited condition has not independently recovered"
                continue
              }
            }
            owned.delete(key)
          }
          if (unrecoveredWhy) doneProblem = unrecoveredWhy
          else if (blocked) doneProblem = "the pull request merged before an outstanding wait began"
        }
      }
    } else if (isOwnedWait(e.ending)) {
      const label = squash(e.ending.on)
      const normOn = label.toLowerCase()
      const verifiedCondition = verifiedConditionOf(e.ending)
      const slotKey = verifiedCondition ? `condition:${verifiedCondition.id}` : `${label}\0${squash(e.ending.blocks ?? "").toLowerCase()}`
      const groupKey = verifiedCondition ? `condition:${verifiedCondition.id}` : normOn
      const previous = owned.get(slotKey)
      const atMs = Date.parse(e.at)
      const prevExpired = previous && Date.parse(previous.expires) <= atMs
      const missedExpiry = previous?.missedExpiry ?? (prevExpired ? previous.expires : null)
      const latestExpiredStart = prevExpired ? previous.waitAt : (previous?.latestExpiredStart ?? null)
      owned = new Map(owned).set(slotKey, {
        ...e.ending,
        label,
        normOn,
        groupKey,
        verifiedCondition,
        startedAt: previous?.startedAt ?? atMs,
        waitAt: atMs,
        chained: (previous?.chained ?? 0) + 1,
        missedExpiry,
        latestExpiredStart,
      })
    }
    cards.set(e.card, { ...e, chained, waitStarted: chained > 1 ? before.waitStarted : e.at, owned, doneProblem })
  }
  return cards
}

/** What needs a job, from the ledger and the cards alone. A session's "busy" flag is not an input, so it can't hide anything. */
export function findings({ endings = [], inputs = null, now, lookup, conditionLookup = ghConditionRecovery, scoped = false }) {
  const out = []
  const ledger = (finding, event) => out.push(scoped ? { ...finding, ledgerEvent: event } : finding)
  for (const [card, e] of lastPerCard(endings, { now, lookup, conditionLookup, scoped })) {
    const expiredGroups = new Set()
    const byGroup = new Map()
    for (const w of e.owned.values()) {
      const expired = w.missedExpiry ?? (Date.parse(w.expires) <= now ? w.expires : null)
      const fixRef = w.verifiedCondition ? w.verifiedCondition.id : w.on
      const conditionField = w.condition ? { condition: w.condition } : {}
      if (expired) {
        expiredGroups.add(w.groupKey)
        ledger({ kind: "fix_system", card, on: w.on, blocks: w.blocks, ...conditionField, why: `its wait on ${w.on} expired ${expired}; ${w.on} is ours, so the job is to fix it and end \`done\` with a merged pull request and \`fixes: ${fixRef}\`` }, w.startedAt)
      }
      const group = byGroup.get(w.groupKey)
      byGroup.set(w.groupKey, { count: (group?.count ?? 0) + w.chained, latest: w })
    }
    for (const [groupKey, { count, latest }] of byGroup) {
      if (!expiredGroups.has(groupKey) && count >= RENEWED_WAITS) {
        const fixRef = latest.verifiedCondition ? latest.verifiedCondition.id : latest.on
        const conditionField = latest.condition ? { condition: latest.condition } : {}
        ledger({ kind: "fix_system", card, on: latest.on, blocks: latest.blocks, ...conditionField, why: `it has waited on ${latest.on} ${count} times; ${latest.on} is ours, so the job is to fix it and end \`done\` with a merged pull request and \`fixes: ${fixRef}\`` }, latest.startedAt)
      }
    }
    const { kind, on, blocks, expires, condition } = e.ending
    const conditionField = condition ? { condition } : {}
    if (kind === "waiting" && isOwnedWait(e.ending)) continue
    if (kind === "waiting" && Date.parse(expires) <= now) ledger({ kind: "wait_expired", card, on, blocks, ...conditionField, why: `its wait on ${on} expired ${expires}` }, e.waitStarted)
    else if (kind === "waiting" && e.chained >= RENEWED_WAITS) ledger({ kind: "wait_renewed", card, on, blocks, ...conditionField, why: `it has waited on ${on} ${e.chained} times in a row; a wait that keeps moving is not a wait` }, e.waitStarted)
    else if (kind === "unverified") ledger({ kind: "unverified_end", card, why: e.ending.why ?? "its last ending could not be verified" }, e.at)
    else if (kind === "done" && e.doneProblem) ledger({ kind: "unverified_end", card, why: `its claimed fix was not verified: ${e.doneProblem}; check the card with drains progress` }, e.at)
  }
  if (scoped) {
    for (const finding of out) {
      const hit = inputs && resolveCard(finding.card, inputs).hit
      if (hit?.source) Object.assign(finding, { source: hit.source, card: hit.card, revision: hit.revision })
      else finding.diagnosticOnly = true
    }
  }
  return inputs === null ? out : [...out, ...inputFindings({ endings, inputs })]
}

const CHECK_FIRST = "this is not proof nobody is working on it, so look for its owner and a live session before starting it"

/** Which scanned card a record's `card` names: either spelling joins only when exactly one scanned card matches and every configured source was fully read, because an unread root or Crew alias could hold another desk or card of that name. */
function resolveCard(id, { cards, sources }) {
  const parts = String(id).split("/")
  if (parts.length !== 2 && parts.length !== 3) return { miss: true }
  const slug = parts.slice(-2).join("/")
  const hits = cards.filter((c) => c.card === slug && (parts.length === 2 || c.desk === parts[0]))
  if (hits.length > 1) return { ambiguous: hits }
  if (hits.length === 0) return { miss: true }
  return sources.some((s) => s.state !== "ok") ? { uncertain: hits[0] } : { hit: hits[0] }
}

/** What the current cards say needs a job, joined to the ledger without ever crediting a record to a card it may not belong to. */
function inputFindings({ endings, inputs }) {
  if (inputs.inputs === "unconfigured") return [{ id: "inputs_unconfigured", kind: "inputs_unconfigured", card: null, why: "no Desk root is configured (desks in keepers.json), so no card was read; nothing is concluded about unfinished work, with or without a ready list" }]
  const out = []
  for (const s of inputs.sources) if (s.state !== "ok") out.push({ id: `input_${s.state}|${s.root}`, kind: `input_${s.state}`, card: null, why: `${s.root} ${s.state === "partial" ? "was only partly read" : "could not be read"}${s.reason ? ` (${s.reason})` : ""}, so nothing is concluded from it about unfinished work or an empty ready list` })
  // A card is identified by the root it was read from: two roots (or aliases) can share a desk name.
  const key = (c) => `${c.root}|${c.card}`
  const note = new Map()
  const noReady = new Set()
  const resolve = (id) => resolveCard(id, inputs)
  const report = (id) => {
    const r = resolve(id)
    if (r.miss) return out.push({ id: `unknown_card||${id}|ending`, kind: "unknown_card", card: String(id), why: `its ending names ${id}, which no desk root that was read has, so it is not credited to any card` })
    if (r.uncertain) return note.set(key(r.uncertain), `an ending for ${id} is not credited because another configured desk root was not fully read, so ${id} is not proven unique`)
    if (!r.ambiguous) return
    const desks = r.ambiguous.map((c) => c.desk).sort().join(", ")
    out.push({ id: `ambiguous_scope||${id}|ending`, kind: "ambiguous_scope", card: String(id), candidates: r.ambiguous.map((c) => c.desk).sort(), why: `its ending names ${id} and ${desks} all have a card by that name, so it is credited to none` })
    for (const c of r.ambiguous) note.set(key(c), `an ending for ${id} could belong to any of ${desks}`)
  }
  // The newest ending of each card decides, after every spelling of its id has been joined to the one card it names.
  const latest = new Map()
  for (const e of [...endings].sort((x, y) => String(x.at).localeCompare(String(y.at)))) {
    if (typeof e.card !== "string" || !e.ending) continue
    const r = resolve(e.card)
    if (r.hit) latest.set(key(r.hit), e.ending.kind)
    else if (r.uncertain) latest.delete(key(r.uncertain))
  }
  for (const [k, kind] of latest) if (kind === "no_ready_work") noReady.add(k)
  for (const [id, e] of lastPerCard(endings, { now: 0 })) if (e.ending.kind !== "done") report(id)
  for (const c of inputs.cards) {
    if (c.rest !== null || c.work === "none") continue
    const base = { desk: c.desk, card: c.card }
    if (c.source) {
      base.source = c.source
      base.work = [c.work, c.nextHash, c.ready, c.in_progress]
      base.revision = c.revision
    }
    if (c.work === "unknown") {
      out.push({ ...base, id: `card_unverified|${c.desk}|${key(c)}`, kind: "card_unverified", why: `it could not be judged: ${c.partial ?? "unreadable"}; it is not counted as empty or as safe` })
      continue
    }
    const many = (ids) => (ids.length === 1 ? "" : "s")
    const detail = c.work === "ready_steps" ? `ready step${many(c.ready)} ${c.ready.join(", ")}` : c.work === "in_progress_steps" ? `in progress step${many(c.in_progress)} ${c.in_progress.join(", ")}, started and not finished` : "a Next step is recorded and there is no steps table"
    const check = `${CHECK_FIRST}${note.has(key(c)) ? ` (${note.get(key(c))})` : ""}`
    out.push(noReady.has(key(c))
      ? { ...base, id: `ready_work_open|${c.desk}|${key(c)}`, kind: "ready_work_open", timing_unverified: true, why: `work is available now; whether it was available at the ending is unverified (${detail}); an earlier "no ready work" ending does not settle it; ${check}` }
      : { ...base, id: `unattended_work|${c.desk}|${key(c)}`, kind: "unattended_work", why: `unfinished work is available now (${detail}); ${check}` })
  }
  return out
}

const heartbeatBody = ({ identity, host, now, context }) => (identity ? signHeartbeat({ identity, host, now, context }) : `${JSON.stringify({ host, at: new Date(now).toISOString() })}\n`)

/** Writes this host's heartbeat where the peer reads it: signed when this keeper has an identity, otherwise a plain one no peer can verify. */
export function beat({ dir, host, now, identity, context }) {
  const file = path.join(dir, `${host}.json`)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, heartbeatBody({ identity, host, now, context }))
  renameSync(tmp, file)
  return file
}

const GIT_TIMEOUT_MS = 30_000
// On a busy Mac a push has taken 39 seconds and reading one ref back 36. Without its own heartbeat a keeper can't judge its peers. Only
// the schedule that runs it knows how long a whole poll may take (Shepherd stops one at 120 seconds), so the longer limit is its to give.
function pushTimeoutMs() {
  const asked = Number(process.env.DESK_KEEPER_PUSH_TIMEOUT_MS)
  return Number.isSafeInteger(asked) && asked > GIT_TIMEOUT_MS ? Math.min(asked, 300_000) : GIT_TIMEOUT_MS
}
const git = (repo, args, input, timeout = GIT_TIMEOUT_MS) => stoppable(spawnSync)("git", ["-C", repo, ...args], { encoding: "utf8", input, timeout, windowsHide: true })

function publicationFailure(step, { status, error, stderr }, input) {
  // Skip traces and echoed stdin. Spawn errors can include the command, and stdout carries object IDs.
  const text = stripVTControlCharacters((stderr ?? "").slice(0, 4096))
    .split(/\r\n?|\n/u)
    .filter(line => !/\b(?:trace|run_command|packet):/iu.test(line) && !(input && line.includes(input.trim())))
    // Git can print the destination or a blank hook line before the rejection.
    .filter(line => !/^\s*(?:To\s+|remote:\s*$)/iu.test(line))
    .join("\n")
    .replace(/\b(?:authorization|cookie)\s*[:=].*|\b(?:bearer|basic)\s+\S+/giu, "<redacted>")
  const message = scrubPublicGitText(text, { maxLength: 200 }) || "Git wrote no error message"
  return { step, timedOut: error?.code === "ETIMEDOUT", exitCode: status ?? null, message }
}

function publicationReason({ step, timedOut, exitCode, message }) {
  const exit = exitCode === null ? "no exit code" : `exit ${exitCode}`
  const outcome = timedOut ? `timed out after ${(step === "push" ? pushTimeoutMs() : GIT_TIMEOUT_MS) / 1000} seconds (${exit})` : `failed (${exit}; no timeout)`
  return `git ${step} ${outcome}: ${message}. Run drains keepers check to retry.`
}

/** Publishes the heartbeat as a one-file commit on `refs/heartbeats/<host>` of a shared remote (hosts such as GitHub refuse a bare blob there), so a peer reads it with no inbound ssh. Returns whether it landed. */
export function publish(options) {
  return publishResult(options).shared
}

// Git may lose the reply after the remote accepts the push. Only a single, exact ref at the push destination can settle that.
function confirmsPush(repo, ref, commit) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) return false
  const read = (args, timeout) => {
    const run = git(repo, args, undefined, timeout)
    return run.error || run.status !== 0 ? null : run.stdout.replace(/\r?\n$/u, "")
  }
  try {
    const endpoint = read(["remote", "get-url", "--push", "--all", "origin"])
    if (!endpoint || /[\0\r\n]/u.test(endpoint)) return false
    // This local check catches a second URL rewrite before we query a different repository.
    if (read(["ls-remote", "--get-url", "--", endpoint]) !== endpoint) return false
    return read(["ls-remote", "--exit-code", "--refs", "--", endpoint, ref], pushTimeoutMs()) === `${commit}\t${ref}`
  } catch {
    return false // Keep the push diagnostic. A lookup error can include the private destination.
  }
}

function publishResult({ repo, host, now, identity, context }) {
  if (!repo || !identity || !/^[\w.-]+$/u.test(host)) return { shared: false }
  const ref = `refs/heartbeats/${host}`
  const body = heartbeatBody({ identity, host, now, context })
  const message = `heartbeat ${host}`
  const name = "keeper"
  const email = "keeper@localhost"
  const push = (commit) => ({ step: "push", args: ["-q", "origin", `+${commit}:${ref}`] })
  // On a busy machine, starting Git once has taken longer than its whole limit, so the commit is made here where it can be.
  const made = commitOneFile(repo, { file: "heartbeat.json", text: body, message, name, email })
  // Otherwise Git makes it. Each step reads the one before: the heartbeat's blob, a tree holding it, a commit of that tree, then the push. Any step failing stops the publish.
  const steps = made ? [push] : [
    () => ({ step: "hash-object", args: ["-w", "--stdin"], input: body }),
    (blob) => ({ step: "mktree", args: [], input: `100644 blob ${blob}\theartbeat.json\n` }),
    (tree) => ({ step: "commit-tree", config: ["-c", `user.name=${name}`, "-c", `user.email=${email}`], args: [tree, "-m", message] }),
    push,
  ]
  let out = made ?? ""
  for (const next of steps) {
    const { step, config = [], args, input } = next(out)
    const run = git(repo, [...config, step, ...args], input, step === "push" ? pushTimeoutMs() : GIT_TIMEOUT_MS)
    if (run.error || run.status !== 0) {
      if (step === "push" && confirmsPush(repo, ref, out)) return { shared: true }
      return { shared: false, failure: publicationFailure(step, run, input) }
    }
    out = run.stdout.replace(/\r?\n$/u, "")
  }
  return { shared: true }
}

/** Reads a peer's published heartbeat; null when it cannot be fetched. */
function gitRead(repo, name) {
  if (!repo || !/^[\w.-]+$/u.test(name)) return null
  const ref = `refs/heartbeats/${name}`
  if (git(repo, ["fetch", "-q", "origin", `+${ref}:${ref}`]).status !== 0) return null
  return git(repo, ["cat-file", "-p", `${ref}:heartbeat.json`]).stdout
}

/** Reads a peer's heartbeat over ssh with no prompt; null when it cannot be read. */
function sshRead(peer, name) {
  if (!/^[\w.@-]+$/u.test(String(peer.ssh)) || !/^[\w.-]+$/u.test(name)) return null
  const run = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", peer.ssh, `cat "\${XDG_STATE_HOME:-$HOME/.local/state}/ouroboros-skills/desk/heartbeats/${name}.json"`], { encoding: "utf8", timeout: 20_000, windowsHide: true })
  return run.status === 0 ? run.stdout : null
}

/** Judges each peer from its signed heartbeat: verified (fresh), silent (signed by its pinned key but stale) or unverifiable (anything else, with the reason). A heartbeat nobody can verify is never health. */
function peerStatuses({ peers, clock, read, context }) {
  return peers.map((peer) => {
    let raw = null
    try { raw = read(peer, peer.host) } catch { /* unreadable */ }
    if (raw === null || raw === undefined) return { host: peer.host, state: "unverifiable", unavailable: true, reason: "no heartbeat was found in the shared location, so this peer has not started or the shared location is unreachable" }
    const now = clock()
    const v = verifyHeartbeat({ raw, host: peer.host, publicKey: peer.publicKey, context })
    if (!v.ok) return { host: peer.host, state: "unverifiable", reason: v.reason }
    if (v.at > now) return { host: peer.host, state: "unverifiable", reason: "its signed heartbeat is dated in the future" }
    if (now - v.at >= PEER_QUIET_MS) return { host: peer.host, state: "silent", signedAt: v.at, reason: `its last signed heartbeat is ${new Date(v.at).toISOString()}` }
    return { host: peer.host, state: "verified", signedAt: v.at, reason: null }
  })
}

/** A peer is silent when its last verified heartbeat is half an hour old, and unverifiable when no heartbeat can be proven to come from it. */
export function peerFindings({ peers = [], now, clock = () => now, read, context, shared, observedBeats }) {
  const out = []
  for (const [i, p] of peerStatuses({ peers, clock, read, context }).entries()) {
    if (p.state !== "verified" && shared === false && (!peers[i].ssh || p.unavailable)) {
      out.push({ kind: "peer_unverifiable", card: null, peer: p.host, diagnosticOnly: true, why: `this keeper could not publish to the shared repo; for ${p.host}, ${p.reason}. Check an independent heartbeat before concluding that peer is silent` })
      continue
    }
    if (p.signedAt !== undefined) observedBeats?.set(p.host, p.signedAt)
    if (p.state === "silent") out.push({ kind: "peer_silent", card: null, peer: p.host, why: `the keeper on ${p.host} has not shown a verified heartbeat in ${Math.round(PEER_QUIET_MS / 60_000)} minutes (${p.reason})` })
    else if (p.state === "unverifiable") out.push({ kind: "peer_unverifiable", card: null, peer: p.host, why: `the keeper on ${p.host} cannot be verified: ${p.reason}; pin its public key as publicKey in keepers.json (drains keepers identity prints it on that host)` })
  }
  return out
}

/** One private key must never stand for two identities, so a config that names a host or a key twice, or a peer that is this host, is refused. */
function ambiguous(host, peers, ownKey = null) {
  const hosts = new Set(host === null ? [] : [host])
  const keys = new Set(ownKey === null ? [] : [canonicalKey(ownKey)])
  for (const p of peers) {
    if (hosts.has(p.host)) throw { keepersConfigInvalid: `the host ${p.host} appears more than once among this host and its peers` }
    hosts.add(p.host)
    const key = canonicalKey(p.publicKey)
    if (key && keys.has(key)) throw { keepersConfigInvalid: `the public key pinned for ${p.host} is also pinned for another peer or is this host's own key` }
    if (key) keys.add(key)
  }
}

export function keeperPaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, "keepers.json"), state: path.join(home, "keepers-state.json") }
}

// Shepherd accepts a full id or an unambiguous prefix of at least eight characters.
export function sameSession(a, b) {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return left === right || (Math.min(left.length, right.length) >= 8 && (left.startsWith(right) || right.startsWith(left)))
}

// Shepherd's "archived or missing" can also mean a live session absent from the sidebar.
export function goneReason(error, session) {
  // Shepherd reports a short id, sometimes as `"title" (id, project-session alias)` or `id (project-session alias)`.
  const refusal = error.split("; fallback ", 1)[0].replace(/^the prompt was not delivered: /u, "")
    .replace(/^Failed to send message: (?:invalid argument: )?/iu, "")
    .replace(/^no such session:? ([\w-]+)\.?$/iu, "session $1 does not exist")
    .replace(/^session ".+" \(([^)]+)\) /iu, "session $1 ")
    .replace(/^session \S+ \(?project-session ([^ )]+)\)? /iu, "session $1 ")
  const match = /^session ([\w-]+) (?:is |was |has been )?(archived|deleted|does not exist|no longer exists)[.!]?$/iu.exec(refusal)
  return match && sameSession(match[1], session) ? match[2] : null
}

// An unfamiliar error can be a refused receipt for a successful send, not a refused send.
export function refusedBeforeDelivery(error, session) {
  if (error.includes("; fallback ")) return false
  return /^(?:not delivered|busy|session is busy|the app is closed)$/iu.test(error) ||
    /^[\w.-]+ refused it, nothing was sent: /u.test(error) || goneReason(error, session)
}

export function alertDestination(home, alertSession) {
  try {
    return alertSession ?? readKeeperDefaults(path.join(home, "keepers.json")).session
  } catch {
    // An unreadable keeper config leaves the caller to request an explicit alertSession.
    return null
  }
}

function checkLegacyReconcileShape(setting) {
  if (setting === undefined) return
  if (!["off", "observe", "act"].includes(setting?.mode)) throw { keepersConfigInvalid: "Remove the reconcile section or set reconcile.mode to off" }
  for (const key of ["launch", "restart"]) {
    if (setting[key] !== undefined && typeof setting[key] !== "boolean") throw { keepersConfigInvalid: `Set reconcile.${key} to true or false` }
  }
}

function checkLegacyReconcile(setting) {
  if (setting?.mode === "observe" || setting?.mode === "act") {
    throw {
      keepersConfigInvalid: `reconcile.mode is ${setting.mode}, but the card restarter was removed`,
      keepersConfigFix: "Remove the reconcile section from keepers.json, then run drains keepers check again.",
    }
  }
  checkLegacyReconcileShape(setting)
}

function readKeeperFile(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const peers = Array.isArray(raw.peers) ? raw.peers.filter((p) => typeof p?.host === "string") : []
    const host = typeof raw.host === "string" && /^[\w.-]+$/u.test(raw.host) ? raw.host : null
    ambiguous(host, peers)
    if (raw.desks !== undefined && (!Array.isArray(raw.desks) || raw.desks.some((d) => typeof d !== "string" || !path.isAbsolute(d)))) throw { keepersConfigInvalid: "desks must be a list of absolute Desk root paths" }
    if (raw.session !== undefined && (typeof raw.session !== "string" || raw.session.trim() === "")) throw { keepersConfigInvalid: "session must be a non-empty session id" }
    if (raw.delivery !== undefined) checkDeliveryConfig({ ...raw, host })
    return { host, repo: typeof raw.repo === "string" ? raw.repo : null, peers, reconcile: raw.reconcile, ...(raw.desks === undefined ? {} : { desks: raw.desks }), ...(raw.session === undefined ? {} : { session: raw.session.trim() }), ...(raw.delivery === undefined ? {} : { delivery: raw.delivery }), ...(typeof raw.context === "string" && raw.context ? { context: raw.context } : {}) }
  } catch (error) {
    if (error?.code === "ENOENT") return { host: null, repo: null, peers: [] }
    if (error.keepersConfigInvalid) throw error
    throw { keepersConfigInvalid: error.message } // an unreadable config must not read as "no peers", which would switch off the peer check
  }
}

/** Drain and schedule alerts and lane plans share these defaults even when the keeper itself needs a config change. */
export function readKeeperDefaults(file) {
  const { desks, session, reconcile } = readKeeperFile(file)
  checkLegacyReconcileShape(reconcile)
  return { desks, session }
}

/** `keepers.json` can name one session or a shared delivery queue. A peer with an `ssh` alias is read over ssh instead of Git. */
export function readKeeperConfig(file) {
  const { reconcile, ...config } = readKeeperFile(file)
  checkLegacyReconcile(reconcile)
  return config
}

const findingLine = (f) => `${f.kind}${f.card ? ` ${f.desk ? `${f.desk}/` : ""}${f.card}` : ""}: ${f.why}`

/** One keeper run: show this host's heartbeat, then list what needs a job. Idempotent, so a rerun reports the same findings until someone acts. */
export async function keepersCheck({ config, heartbeatDir, endings, inputs = null, now, clock = Date.now, read: readSsh, identity = null, lookup, conditionLookup, observedBeats }) {
  checkLegacyReconcile(config.reconcile)
  const host = config.host
  ambiguous(host, config.peers ?? [], identity?.publicKey ?? null)
  if (host !== null) beat({ dir: heartbeatDir, host, now, identity, context: config.context })
  const { shared, failure } = host !== null && config.repo ? publishResult({ repo: config.repo, host, now, identity, context: config.context }) : { shared: null }
  const read = readSsh ?? ((peer, name) => (peer.ssh ? sshRead(peer, name) : gitRead(config.repo, name)))
  const own = []
  if (host !== null && (!identity || shared === false)) {
    const why = failure
      ? `While publishing ${host}'s signed heartbeat to the shared repo, ${publicationReason(failure)}`
      : `this host has no keeper identity, so its heartbeat is unsigned and its peer cannot verify ${host}; run drains keepers identity`
    own.push({ kind: "own_heartbeat_unpublished", card: null, peer: host, why, ...(failure ? { publicationFailure: failure } : {}) })
  }
  const notices = findings({ endings, inputs, now, lookup, conditionLookup, scoped: Boolean(config.delivery) })
  const all = [...notices, ...own, ...peerFindings({ peers: config.peers, now, clock, read, context: config.context, shared, observedBeats })]
  return { host, findings: all, status: [host === null ? "this host has no name in keepers.json, so its heartbeat is not shown and its peer cannot check it" : `${host}: heartbeat shown${shared === false ? " locally only; publishing to the shared repo failed" : ""}`, `${all.length} finding${all.length === 1 ? "" : "s"}`, ...all.map(findingLine)] }
}

const findingKey = (f) => f.id ?? [f.kind, f.desk ?? "", f.card ?? "", f.peer ?? "", f.on ?? "", f.condition?.id ?? ""].join("|")
const findingsFingerprint = (list) => createHash("sha1").update(JSON.stringify([...new Set(list.map(findingKey))].sort())).digest("hex").slice(0, 16)

function wakeMessage({ host, findings: list }) {
  const shown = list.slice(0, MAX_FINDINGS_PER_WAKE).map((f) => `- ${findingLine(f)}`)
  const extra = list.length - shown.length
  return [
    `${KEEPER_WAKE_PREFIX} ${list.length} finding${list.length === 1 ? "" : "s"}${host ? ` on ${host}` : ""} need attention.`,
    ...shown,
    ...(extra > 0 ? [`... and ${extra} more; run drains keepers check for the full list.`] : []),
    "Act on each finding or confirm its owner; unchanged findings will not wake again until they clear or change.",
  ].join("\n")
}

/**
 * One scheduled keeper poll: run `keepersCheck`, then process the shared queue or emit at most one bounded wake for the configured owner `session`
 * when actionable findings are present and not yet acknowledged. Failed or unacknowledged wakes keep their wake id and
 * are retried on subsequent polls until `ackKeepers` records delivery.
 */
export async function pollKeepers({ paths, config, heartbeatDir, endings, inputs = null, now, clock, ackCommand, ackFlags = [], read, identity = null, lookup, conditionLookup }) {
  const observedBeats = new Map()
  const checked = await keepersCheck({ paths, config, heartbeatDir, endings, inputs, now, clock, read, identity, lookup, conditionLookup, observedBeats })
  if (config.delivery) {
    const result = await deliverFindings({ config, findings: checked.findings, inputs, observedBeats, limit: MAX_FINDINGS_PER_WAKE })
    return { at: new Date(now).toISOString(), ...checked, wakes: [], ...result, status: [...checked.status, ...result.status] }
  }
  const state = readStates(paths.state)
  state.publicationFailure = checked.findings.find(f => f.kind === "own_heartbeat_unpublished")?.publicationFailure
  const wakes = []
  const status = [...checked.status]
  // A connectivity warning may replace an acknowledged batch. Keep its peer receipts until a conclusive check clears them.
  const uncertain = checked.findings.filter(f => f.diagnosticOnly).map(f => f.peer)
  const held = [...(state.heldPeers ?? []), ...(state.delivered?.peers ?? []).filter(peer => uncertain.includes(peer.host))]
    .filter(peer => peer.session === config.session)
    .filter(peer => uncertain.includes(peer.host) || checked.findings.some(f => findingKey(f) === peer.key))
  state.heldPeers = [...new Map(held.map(peer => [peer.key, peer])).values()]
  const actionable = checked.findings.filter(f => !f.diagnosticOnly && !held.some(peer => peer.key === findingKey(f)))
  if (actionable.length === 0) {
    delete state.offered
    delete state.delivered
    delete state.lastError
  } else if (!config.session) {
    delete state.offered
    status.push('no owner session is set in keepers.json ("session"), so no wake was queued')
  } else {
    const fingerprint = findingsFingerprint(actionable)
    if (state.delivered?.fingerprint === fingerprint && state.delivered?.session === config.session) {
      status.push(`already delivered to ${config.session.slice(0, 8)} (${state.delivered.deliveredAt})`)
    } else {
      const id = state.offered?.fingerprint === fingerprint && state.offered?.session === config.session
        ? state.offered.id
        : createHash("sha1").update(JSON.stringify([config.session, fingerprint, now])).digest("hex").slice(0, 16)
      const peers = actionable.filter(f => f.kind.startsWith("peer_")).map(f => ({ host: f.peer, key: findingKey(f), session: config.session }))
      state.offered = { id, session: config.session, fingerprint, count: actionable.length, peers, offeredAt: new Date(now).toISOString() }
      wakes.push({
        id,
        name: checked.host ? `keeper findings (${checked.host})` : "keeper findings",
        session: config.session,
        message: wakeMessage({ host: checked.host, findings: actionable }),
        replaces: KEEPER_WAKE_PREFIX,
        done: [...ackCommand, "keepers", "ack", "--wake", id, ...ackFlags],
      })
    }
  }
  writeStates(paths.state, state)
  const errors = state.lastError ? [{ error: state.lastError }] : []
  return { at: new Date(now).toISOString(), host: checked.host, findings: checked.findings, wakes, errors, status }
}

/** Record how a keeper wake went. Delivery suppresses unchanged findings until they clear or change; failure keeps the wake offered for retry. */
export function ackKeepers({ paths, wake, error, now }) {
  const state = readStates(paths.state)
  if (state.offered?.id !== wake) return { ok: true, changed: false, reason: "this wake is not the one waiting, so the next poll offers the current one" }
  if (error) {
    state.lastError = `the keeper wake was not delivered: ${error}`
  } else {
    state.delivered = { id: state.offered.id, session: state.offered.session, fingerprint: state.offered.fingerprint, count: state.offered.count, peers: state.offered.peers, deliveredAt: new Date(now).toISOString() }
    delete state.offered
    delete state.lastError
  }
  writeStates(paths.state, state)
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the wake stays offered" : "recorded the delivery; unchanged findings will not wake again" }
}
