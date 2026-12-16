// Ownership with expiring leases. A claim holds a card only while its owner keeps pushing: two hours with nothing pushed lapses it,
// and a claim whose owning session has ended has no owner. Only a push GitHub recorded renews a lease. Messages, reruns, a repeated
// claim and any time the claim record itself states are not inputs. Unverified push history or inaccessible/remote owner state never
// counts as expiry or shutdown; participating hosts coordinate atomically through a shared Git remote ref per card.
// See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { readFile as readFileAsync, stat } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { removeWithRetry } from "../util/remove-retry.js"
import { readFileWithRetryAsync, renameWithRetry } from "../util/rename-retry.js"
import { drainsHome } from "./drains.js"
import { readKeeperConfig } from "./keepers.js"
import { lastActivity, sessionStateDir } from "./session-activity.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

export const LEASE_MS = 2 * 60 * 60 * 1000
export const LEASE_REF_PREFIX = "refs/leases/"

const EVENTS_PER_PAGE = 100
const MAX_EVENT_PAGES = 3
const MAX_CAS_ATTEMPTS = 6
const LOCAL_LOCK_TIMEOUT_MS = 15_000
const LOCAL_LOCK_POLL_MS = 25
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/u
const SAFE_OWNER_SEGMENT = /^(?!\.\.?$)[^/\\\0]+$/u
const CAS_CONFLICT = /\((?:stale info|fetch first|non-fast-forward)\)|cannot lock ref|failed to lock|reference already exists/iu
const GIT_STRIP_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]

/** Deterministic, valid Git ref for one card on the shared lease authority. */
export function leaseRef(card) {
  return `${LEASE_REF_PREFIX}${createHash("sha256").update(String(card)).digest("hex")}`
}

export function leasePaths(options = {}) {
  const home = drainsHome(options)
  return {
    claims: path.join(home, "claims.json"),
    lock: path.join(home, "claims.lock"),
    config: options.config ? path.resolve(options.config) : path.join(home, "keepers.json"),
  }
}

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/u)[0]
const gitFailure = (run, fallback) => firstLine(run.stderr) || run.error?.message || fallback
const pickHost = (explicit, configured) => {
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit.trim()
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim()
  return os.hostname()
}

function normalizeOwnerEvidence(owner, ownerEnded) {
  if (owner !== null && owner !== undefined) return owner
  return { state: ownerEnded ? "ended" : "active" }
}

function normalizePushEvidence(push, lastPushMs) {
  if (push !== null && push !== undefined) {
    if (typeof push === "object") return push
    if (typeof push === "number" && Number.isFinite(push)) return { state: "pushed", at: push }
    return { state: "unknown", reason: "push_lookup_invalid", detail: "push lookup returned an unrecognized value" }
  }
  if (typeof lastPushMs === "number" && Number.isFinite(lastPushMs)) return { state: "pushed", at: lastPushMs }
  return { state: "none" }
}

/**
 * One claim's state: `ownerless` (its session ended), `lapsed` (confirmed nothing pushed for two hours since it began),
 * `held` (local active owner within the two-hour window), or `unknown` (push history or owner liveness could not be verified,
 * with explicit `uncertainty` entries; takeover is refused).
 */
export function assessLease({ claim, now, lastPushMs = null, push = null, ownerEnded = false, owner = null }) {
  const ownerInfo = normalizeOwnerEvidence(owner, ownerEnded)
  if (ownerInfo.state === "ended") return { state: "ownerless", why: "the session that owns it has ended" }
  const pushInfo = normalizePushEvidence(push, lastPushMs)
  // A time in the future (a clock or a hand edit) counts for nothing, so it can never stretch a lease.
  const past = (t) => (Number.isFinite(t) && t <= now ? t : -Infinity)
  const claimedMs = past(Date.parse(claim.claimedAt))
  const pushedMs = pushInfo.state === "pushed" ? past(pushInfo.at) : -Infinity
  const since = Math.max(claimedMs, pushedMs)
  if (Number.isFinite(since) && now - since < LEASE_MS) {
    const left = Math.floor((LEASE_MS - (now - since)) / 60_000)
    if (ownerInfo.state === "active") return { state: "held", why: `${left} minutes left unless something is pushed` }
    const detail = ownerInfo.detail ?? "owner session liveness is unverified because no local active or shutdown history was confirmed"
    const uncertainty = [{ aspect: "owner", reason: ownerInfo.reason ?? "owner_unverified", detail }]
    return { state: "unknown", why: `owner liveness cannot be verified (${detail}); ${left} minutes left unless something is pushed`, uncertainty }
  }
  if (pushInfo.state === "unknown") {
    const uncertainty = [{ aspect: "push", reason: pushInfo.reason ?? "push_unverified", detail: pushInfo.detail ?? "GitHub push history is unverified because the events lookup did not confirm push status" }]
    if (ownerInfo.state === "unknown") uncertainty.push({ aspect: "owner", reason: ownerInfo.reason ?? "owner_unverified", detail: ownerInfo.detail ?? "owner session liveness is unverified because no local active or shutdown history was confirmed" })
    return { state: "unknown", why: `lease expiry cannot be verified (${uncertainty.map((u) => u.detail).join("; ")})`, uncertainty }
  }
  if (!Number.isFinite(since)) return { state: "lapsed", why: "it has no start time and no push" }
  const idle = now - since
  return { state: "lapsed", why: `nothing pushed for ${Math.floor(idle / 60_000)} minutes` }
}

/** Takes a card only when no claim exists or (with `allowTakeover`) the existing claim is verified `lapsed` or `ownerless`; held and unknown claims stay untouched. */
export function takeClaim({ claims, card, owner, host, repo, branch, now, assess, allowTakeover = true }) {
  const existing = claims.find((c) => c.card === card)
  if (existing) {
    const assessment = assess(existing)
    if (!allowTakeover || (assessment.state !== "lapsed" && assessment.state !== "ownerless")) {
      return { claims, taken: false, owner: existing.owner, assessment }
    }
  }
  const rest = claims.filter((c) => c.card !== card)
  const nextRepo = repo ?? existing?.repo
  const nextBranch = branch ?? existing?.branch
  const next = {
    card,
    owner,
    ...(host ? { host } : {}),
    claimedAt: new Date(now).toISOString(),
    ...(nextRepo !== undefined ? { repo: nextRepo } : {}),
    ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
  }
  return { claims: [...rest, next], taken: true, owner, assessment: null }
}

/** Inspects one page of GitHub repository events; returns a decisive push result, or null when another page is needed to cover the lease window. */
export function inspectGithubPushPage(events, { branch, now, leaseMs = LEASE_MS }) {
  const targetRef = `refs/heads/${branch}`
  const cutoff = now - leaseMs
  let latestPastPush = -Infinity
  let futurePush = null
  let oldestEvent = Infinity
  let invalidTimestamp = false
  for (const event of events) {
    const matching = event?.type === "PushEvent" && event?.payload?.ref === targetRef
    const at = Date.parse(event?.created_at ?? "")
    if (!Number.isFinite(at)) {
      if (matching) return { state: "unknown", reason: "push_lookup_invalid", detail: "matching PushEvent has an invalid created_at timestamp" }
      invalidTimestamp = true
      continue
    }
    if (at < oldestEvent) oldestEvent = at
    if (matching) {
      if (at <= now) {
        if (at > latestPastPush) latestPastPush = at
      } else {
        futurePush = at
      }
    }
  }
  if (Number.isFinite(latestPastPush)) return { state: "pushed", at: latestPastPush }
  if (futurePush !== null) return { state: "pushed", at: futurePush }
  if (events.length < EVENTS_PER_PAGE) return { state: "none", reason: "no_matching_push" }
  if (!invalidTimestamp && oldestEvent <= cutoff) return { state: "none", reason: "no_push_in_window" }
  return null
}

/** The server's time of the last push to a branch, from GitHub's events: distinguishes lookup failure and truncated history from confirmed absence of pushes. */
export function ghLastPush(repo, branch, { now = Date.now(), env, spawn = spawnSync, maxPages = MAX_EVENT_PAGES } = {}) {
  if (!REPO_NAME.test(repo ?? "") || typeof branch !== "string" || branch.trim() === "") return { state: "none", reason: "no_push_target" }
  for (let page = 1; page <= maxPages; page++) {
    const run = spawn("gh", ["api", `repos/${repo}/events?per_page=${EVENTS_PER_PAGE}&page=${page}`], { encoding: "utf8", timeout: 20_000, env: env ?? process.env, windowsHide: true })
    if (run.error || run.status !== 0) {
      const detail = run.error?.message || firstLine(run.stderr) || `gh api exited ${run.status}`
      return { state: "unknown", reason: "push_lookup_failed", detail }
    }
    let events
    try {
      events = JSON.parse(run.stdout ?? "")
    } catch {
      return { state: "unknown", reason: "push_lookup_invalid", detail: "GitHub events response was not valid JSON" }
    }
    if (!Array.isArray(events)) return { state: "unknown", reason: "push_lookup_invalid", detail: "GitHub events response was not a JSON array" }
    const verdict = inspectGithubPushPage(events, { branch, now })
    if (verdict !== null) return verdict
  }
  return { state: "unknown", reason: "incomplete_event_history", detail: `retrieved ${maxPages * EVENTS_PER_PAGE} GitHub events without covering the full two-hour lease window` }
}

/** Checks an owning session's local history only when it belongs to this host; missing, unreadable or remote-host history is `unknown`, never ended. */
export async function inspectOwner(claim, { currentHost, env = process.env }) {
  if (typeof claim.host === "string" && claim.host !== "" && claim.host !== currentHost) {
    return { state: "unknown", reason: "remote_owner", detail: `owner ${claim.owner} belongs to host ${claim.host}, not ${currentHost}` }
  }
  if (typeof claim.owner !== "string" || !SAFE_OWNER_SEGMENT.test(claim.owner)) {
    return { state: "unknown", reason: "owner_history_unreadable", detail: `owner id ${JSON.stringify(claim.owner)} is not a valid local session id` }
  }
  const history = path.join(sessionStateDir(env), claim.owner, "events.jsonl")
  try {
    const info = await stat(history)
    if (!info.isFile()) return { state: "unknown", reason: "owner_history_unreadable", detail: `session history for ${claim.owner} is not a regular file` }
    const activity = await lastActivity(history)
    return activity?.closed === true ? { state: "ended" } : { state: "active" }
  } catch (error) {
    if (error?.code === "ENOENT") {
      const where = claim.host ? `on ${currentHost}` : "(it may belong to another host or another COPILOT_HOME)"
      return { state: "unknown", reason: "owner_history_missing", detail: `no local session history was found for ${claim.owner} ${where}` }
    }
    return { state: "unknown", reason: "owner_history_unreadable", detail: `session history for ${claim.owner} is unreadable because reading events.jsonl returned ${error.code}` }
  }
}

function invokePush(push, claim, { now, env, spawn }) {
  try {
    const raw = push(claim.repo, claim.branch, { now, env, spawn })
    if (raw === null || raw === undefined) return { state: "none" }
    return normalizePushEvidence(raw, null)
  } catch (error) {
    return { state: "unknown", reason: "push_lookup_failed", detail: error?.message ?? String(error) }
  }
}

function resolveAuthority({ paths, authority, host, env }) {
  if (typeof authority === "string" && authority.trim() !== "") {
    return { kind: "git", repo: authority.trim(), remote: "origin", host: pickHost(host, null) }
  }
  if (authority && typeof authority === "object") {
    return { kind: "git", repo: authority.repo, remote: authority.remote ?? "origin", host: pickHost(host, authority.host) }
  }
  if (paths?.config) {
    const config = readKeeperConfig(paths.config)
    const resolvedHost = pickHost(host, config.host)
    if (config.repo) return { kind: "git", repo: config.repo, remote: "origin", host: resolvedHost }
    if (config.peers.length > 0) return { kind: "unconfigured_multi_host", host: resolvedHost, peers: config.peers.map((p) => p.host) }
    return { kind: "local", host: resolvedHost }
  }
  return { kind: "local", host: pickHost(host, null) }
}

function cleanGitEnv(env) {
  const out = { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }
  for (const key of GIT_STRIP_ENV) delete out[key]
  return out
}

function runGit(repo, args, { env, input, spawn }) {
  const run = spawn("git", ["-C", repo, ...args], {
    encoding: "utf8",
    input,
    env: cleanGitEnv(env),
    timeout: 30_000,
    windowsHide: true,
  })
  return {
    status: run.status,
    stdout: String(run.stdout ?? ""),
    stderr: String(run.stderr ?? ""),
    error: run.error ?? null,
    timedOut: run.status === null && run.error?.code === "ETIMEDOUT",
  }
}

function parseClaimRecord(raw, expectedCard) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw { leasesAuthorityInvalid: error.message }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.card !== "string" || typeof parsed.owner !== "string" || (expectedCard !== null && parsed.card !== expectedCard)) {
    throw { leasesAuthorityInvalid: "stored claim record is malformed" }
  }
  return parsed
}

function readGitCardClaim({ repo, remote, card, env, spawn }) {
  const ref = leaseRef(card)
  const ls = runGit(repo, ["ls-remote", "--exit-code", remote, ref], { env, spawn })
  if (ls.status === 2) return { exists: false, oid: "", claim: null, cleanup: () => {} }
  if (ls.status !== 0) throw { leasesAuthorityUnavailable: gitFailure(ls, "git ls-remote exited non-zero without stderr output") }
  const tempRef = `refs/desk-lease-fetch/${process.pid}-${randomUUID()}`
  const fetched = runGit(repo, ["fetch", "--quiet", "--no-tags", "--refmap=", remote, `+${ref}:${tempRef}`], { env, spawn })
  if (fetched.status !== 0) throw { leasesAuthorityUnavailable: gitFailure(fetched, "git fetch exited non-zero without stderr output") }
  const cleanup = () => { runGit(repo, ["update-ref", "-d", tempRef], { env, spawn }) }
  try {
    const oid = runGit(repo, ["rev-parse", "--verify", "--quiet", `${tempRef}^{commit}`], { env, spawn }).stdout.trim()
    if (!oid) throw { leasesAuthorityInvalid: `${ref} did not resolve to a commit` }
    const cat = runGit(repo, ["cat-file", "-p", `${oid}:claim.json`], { env, spawn })
    if (cat.status !== 0) throw { leasesAuthorityInvalid: gitFailure(cat, "claim.json is missing from lease commit") }
    const claim = parseClaimRecord(cat.stdout, card)
    return { exists: true, oid, claim, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

function readAllGitClaims({ repo, remote, env, spawn }) {
  const ls = runGit(repo, ["ls-remote", "--exit-code", remote, `${LEASE_REF_PREFIX}*`], { env, spawn })
  if (ls.status === 2) return []
  if (ls.status !== 0) throw { leasesAuthorityUnavailable: gitFailure(ls, "git ls-remote exited non-zero without stderr output") }
  const prefix = `refs/desk-lease-status/${process.pid}-${randomUUID()}`
  const fetched = runGit(repo, ["fetch", "--quiet", "--no-tags", "--refmap=", remote, `+${LEASE_REF_PREFIX}*:${prefix}/*`], { env, spawn })
  if (fetched.status !== 0) throw { leasesAuthorityUnavailable: gitFailure(fetched, "git fetch exited non-zero without stderr output") }
  const listed = runGit(repo, ["for-each-ref", "--format=%(objectname)\t%(refname)", prefix], { env, spawn })
  const lines = listed.stdout.split(/\r?\n/u).filter(Boolean)
  try {
    const claims = []
    for (const line of lines) {
      const [oid] = line.split("\t")
      const cat = runGit(repo, ["cat-file", "-p", `${oid}:claim.json`], { env, spawn })
      if (cat.status !== 0) throw { leasesAuthorityInvalid: gitFailure(cat, "claim.json is missing from lease commit") }
      claims.push({ claim: parseClaimRecord(cat.stdout, null), leaseToken: oid })
    }
    return claims.sort((a, b) => a.claim.card.localeCompare(b.claim.card))
  } finally {
    if (lines.length > 0) {
      runGit(repo, ["update-ref", "--stdin"], { env, spawn, input: lines.map((line) => `delete ${line.split("\t")[1]}\n`).join("") })
    }
  }
}

function commitGitClaim({ repo, remote, card, oid, nextClaim, env, spawn }) {
  const ref = leaseRef(card)
  const body = `${JSON.stringify(nextClaim, null, 1)}\n`
  const steps = [
    () => [["hash-object", "-w", "--stdin"], body],
    (blob) => [["mktree"], `100644 blob ${blob}\tclaim.json\n`],
    (tree) => [["-c", "user.name=desk-leases", "-c", "user.email=desk-leases@localhost", "commit-tree", tree, ...(oid ? ["-p", oid] : []), "-m", `claim ${card}`], undefined],
  ]
  let commit = ""
  for (const step of steps) {
    const [args, input] = step(commit)
    const run = runGit(repo, args, { env, input, spawn })
    if (run.status !== 0) throw { leasesAuthorityUnavailable: gitFailure(run, "git object plumbing exited non-zero without stderr output") }
    commit = run.stdout.trim()
  }
  const pushed = runGit(repo, ["push", "--quiet", `--force-with-lease=${ref}:${oid}`, remote, `${commit}:${ref}`], { env, spawn })
  if (pushed.status === 0) return { ok: true, commit }
  if (CAS_CONFLICT.test(pushed.stderr)) return { ok: false, conflict: true }
  if (pushed.timedOut) {
    const check = runGit(repo, ["ls-remote", "--exit-code", remote, ref], { env, spawn })
    if (check.status === 0 && check.stdout.trim().startsWith(`${commit}\t`)) return { ok: true, commit }
  }
  throw { leasesAuthorityUnavailable: gitFailure(pushed, "git push exited non-zero without stderr output") }
}

async function readClaims(paths) {
  try {
    const raw = await readFileWithRetryAsync(paths.claims, "utf8", { readFile: readFileAsync, sleep: delay, platform: process.platform })
    const claims = JSON.parse(raw).claims
    return Array.isArray(claims) ? claims : []
  } catch (error) {
    if (error?.code === "ENOENT") return [] // no claims file means no claims
    throw { leasesFileInvalid: error.message } // the CLI turns this into its coded error
  }
}

async function withLeaseLock(lockFile, work, { timeoutMs, pollMs, env }) {
  assertNotRealStateUnderTest(path.dirname(lockFile), { env })
  mkdirSync(path.dirname(lockFile), { recursive: true })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let fd
    try {
      fd = openSync(lockFile, "wx", 0o600)
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      if (Date.now() >= deadline) {
        throw { leasesAuthorityUnavailable: `${lockFile} is held by another lease process and did not clear within ${timeoutMs} ms` }
      }
      await delay(pollMs)
      continue
    }
    try {
      writeFileSync(fd, `${process.pid}\n`)
    } finally {
      closeSync(fd)
    }
    try {
      return await work()
    } finally {
      removeWithRetry(lockFile, { force: true })
    }
  }
}

async function decideClaim({ existing, card, owner, host, repo, branch, now, env, push, spawn, allowTakeover }) {
  const claims = existing ? [existing] : []
  const ownerInfo = existing ? await inspectOwner(existing, { currentHost: host, env }) : null
  const pushInfo = existing ? invokePush(push, existing, { now, env, spawn }) : null
  const assess = (c) => assessLease({ claim: c, now, push: pushInfo, owner: ownerInfo })
  const result = takeClaim({ claims, card, owner, host, repo, branch, now, assess, allowTakeover })
  if (!result.taken) {
    const { assessment } = result
    const line = assessment.state === "unknown"
      ? `${card}: takeover refused; claim by ${result.owner} cannot be verified (${assessment.why})`
      : assessment.state === "held"
        ? `${card}: held by ${result.owner}; it can be taken when it lapses or its session ends`
        : `${card}: takeover disabled; prior claim by ${result.owner} is ${assessment.state} (${assessment.why})`
    return {
      taken: false,
      reply: {
        card,
        taken: false,
        owner: result.owner,
        ...(existing.host ? { host: existing.host } : {}),
        state: assessment.state,
        why: assessment.why,
        ...(assessment.uncertainty ? { uncertainty: assessment.uncertainty } : {}),
        status: [line],
      },
    }
  }
  const nextClaim = result.claims.find((c) => c.card === card)
  return {
    taken: true,
    nextClaim,
    reply: {
      card,
      taken: true,
      owner,
      host,
      status: [`${card}: claimed by ${owner}, lapses after two hours with nothing pushed`],
    },
  }
}

const sameClaim = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const localLeaseToken = (claim) => createHash("sha256").update(JSON.stringify(claim)).digest("hex")

function matchLeaseToken({ card, owner, host, leaseToken, currentClaim, currentToken }) {
  if (!currentClaim) return { valid: false, reason: "no_lease", card, currentOwner: null, currentHost: null, currentToken: null }
  const currentHost = currentClaim.host ?? null
  if (currentToken !== leaseToken) return { valid: false, reason: "stale_token", card, currentOwner: currentClaim.owner, currentHost, currentToken }
  if (currentClaim.owner !== owner) return { valid: false, reason: "owner_mismatch", card, currentOwner: currentClaim.owner, currentHost, currentToken }
  if (currentHost && currentHost !== host) return { valid: false, reason: "host_mismatch", card, currentOwner: currentClaim.owner, currentHost, currentToken }
  return { valid: true, reason: "held_token", card, currentOwner: currentClaim.owner, currentHost, currentToken }
}

/** Takes a card for a session and records it atomically in the shared Git authority (when configured) or the locked local store. */
export async function claimCard({ paths, authority, host, card, owner, repo, branch, now = Date.now(), env, push = ghLastPush, spawn = spawnSync, lockTimeoutMs = LOCAL_LOCK_TIMEOUT_MS, lockPollMs = LOCAL_LOCK_POLL_MS, allowTakeover = true }) {
  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  if (auth.kind === "unconfigured_multi_host") {
    throw { leasesAuthorityRequired: `keepers.json names peer host(s) (${auth.peers.join(", ")}) without a shared repo` }
  }
  if (auth.kind === "git") {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const current = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card, env, spawn })
      try {
        const decision = await decideClaim({ existing: current.claim, card, owner, host: auth.host, repo, branch, now, env, push, spawn, allowTakeover })
        if (!decision.taken) return decision.reply
        const pushed = commitGitClaim({ repo: auth.repo, remote: auth.remote, card, oid: current.oid, nextClaim: decision.nextClaim, env, spawn })
        if (pushed.ok) return { ...decision.reply, leaseToken: pushed.commit }
      } finally {
        current.cleanup()
      }
      await delay(10 + attempt * 15)
    }
    throw { leasesAuthorityUnavailable: "shared lease authority remained under contention after repeated compare-and-swap attempts" }
  }
  const lockFile = resolvedPaths.lock ?? `${resolvedPaths.claims}.lock`
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const initialClaims = await readClaims(resolvedPaths)
    const expected = initialClaims.find((c) => c.card === card) ?? null
    const decision = await decideClaim({ existing: expected, card, owner, host: auth.host, repo, branch, now, env, push, spawn, allowTakeover })
    if (!decision.taken) return decision.reply
    const committed = await withLeaseLock(lockFile, async () => {
      const latest = await readClaims(resolvedPaths)
      const current = latest.find((c) => c.card === card) ?? null
      if (!sameClaim(current, expected)) return false
      const updated = [...latest.filter((c) => c.card !== card), decision.nextClaim]
      mkdirSync(path.dirname(resolvedPaths.claims), { recursive: true })
      const tmp = `${resolvedPaths.claims}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ claims: updated }, null, 1)}\n`)
      renameWithRetry(tmp, resolvedPaths.claims)
      return true
    }, { timeoutMs: lockTimeoutMs, pollMs: lockPollMs, env })
    if (committed) return { ...decision.reply, leaseToken: localLeaseToken(decision.nextClaim) }
  }
  throw { leasesAuthorityUnavailable: "local lease store remained under contention after repeated compare-and-swap attempts" }
}

/** Verifies that `leaseToken` still matches the authoritative claim for `card`, `owner`, and `host` before a fenced side effect runs. */
export async function verifyLease({ paths, authority, host, card, owner, leaseToken, env, spawn = spawnSync }) {
  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  if (auth.kind === "unconfigured_multi_host") {
    throw { leasesAuthorityRequired: `keepers.json names peer host(s) (${auth.peers.join(", ")}) without a shared repo` }
  }
  if (auth.kind === "git") {
    const current = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card, env, spawn })
    try {
      return matchLeaseToken({ card, owner, host: auth.host, leaseToken, currentClaim: current.claim, currentToken: current.exists ? current.oid : null })
    } finally {
      current.cleanup()
    }
  }
  const claims = await readClaims(resolvedPaths)
  const existing = claims.find((c) => c.card === card) ?? null
  return matchLeaseToken({ card, owner, host: auth.host, leaseToken, currentClaim: existing, currentToken: existing ? localLeaseToken(existing) : null })
}

/** Reads the authoritative claims store and judges every claim against GitHub's last push and its owner's history. */
export async function leaseStatus({ paths, authority, host, now = Date.now(), env, push = ghLastPush, spawn = spawnSync }) {
  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  const records = auth.kind === "git"
    ? readAllGitClaims({ repo: auth.repo, remote: auth.remote, env, spawn })
    : (await readClaims(resolvedPaths)).map((claim) => ({ claim, leaseToken: localLeaseToken(claim) }))
  const leases = []
  for (const { claim, leaseToken } of records) {
    const ownerInfo = await inspectOwner(claim, { currentHost: auth.host, env })
    const pushInfo = invokePush(push, claim, { now, env, spawn })
    leases.push({
      card: claim.card,
      owner: claim.owner,
      ...(claim.host ? { host: claim.host } : {}),
      ...(claim.claimedAt ? { claimedAt: claim.claimedAt } : {}),
      leaseToken,
      ...assessLease({ claim, now, push: pushInfo, owner: ownerInfo }),
    })
  }
  return { leases, status: leases.map((l) => `${l.card}: ${l.state} (${l.why})`) }
}

