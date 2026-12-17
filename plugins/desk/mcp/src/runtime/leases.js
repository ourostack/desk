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
import { checkReconciledProofs, checkStructuralEffectProof, cleanAllGitEnv, normalizeEffectProof, resolveLocalBareAuthority, verifyEffectReadbackProof } from "./fenced-destination.js"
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
const COMMIT_OID = /^[0-9a-f]{40,64}$/u
const CAS_CONFLICT = /\((?:stale info|fetch first|non-fast-forward)\)|cannot lock ref|failed to lock|reference already exists/iu
const HOST_RELEASE_STATES = new Set(["released", "incomplete", "unknown"])
const EFFECT_FENCING_STATES = new Set(["fenced", "unfenced", "unknown"])
const EFFECT_OUTCOME_STATES = new Set(["absent", "applied", "unknown"])
const FENCING_COVERAGE_NOTE = "Lease fencing covers only destinations with verified opt-in fenced-destination proof enforcing the live leaseToken; unverified caller-supplied flags, unlisted, unfenced, or unknown-fencing destinations are never covered."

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
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const nonEmptyTrimmed = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null)
const isExactTrimmed = (value) => typeof value === "string" && value.length > 0 && value.trim() === value
const pickHost = (explicit, configured) => {
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit.trim()
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim()
  return os.hostname()
}

function normalizeScopeList(raw, fieldName) {
  const list = Array.isArray(raw) ? raw : [raw]
  if (list.length === 0) throw { leasesTransferInputInvalid: `${fieldName} must name at least one value` }
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = nonEmptyTrimmed(item)
    if (!clean) throw { leasesTransferInputInvalid: `${fieldName} contains an empty or non-string value` }
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

function normalizeEffects(raw, fieldName, errorKey) {
  if (!Array.isArray(raw)) throw { [errorKey]: `${fieldName} must be an array of effect readback objects` }
  const seen = new Set()
  const out = []
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (!isPlainObject(entry)) throw { [errorKey]: `${fieldName}[${i}] must be a JSON object` }
    const key = nonEmptyTrimmed(entry.key)
    if (!key) throw { [errorKey]: `${fieldName}[${i}].key must be a non-empty string` }
    if (seen.has(key)) throw { [errorKey]: `${fieldName} lists duplicate effect key "${key}"` }
    seen.add(key)
    const destination = nonEmptyTrimmed(entry.destination)
    if (!destination) throw { [errorKey]: `${fieldName}[${i}].destination must be a non-empty string` }
    if (!EFFECT_FENCING_STATES.has(entry.fencing)) {
      throw { [errorKey]: `${fieldName}[${i}].fencing must be "fenced", "unfenced", or "unknown"` }
    }
    if (!EFFECT_OUTCOME_STATES.has(entry.state)) {
      throw { [errorKey]: `${fieldName}[${i}].state must be "absent", "applied", or "unknown"` }
    }
    let ref
    if (entry.state === "applied") {
      ref = nonEmptyTrimmed(entry.ref)
      if (!ref) throw { [errorKey]: `${fieldName}[${i}].ref must be a non-empty string when state is "applied"` }
    } else if (entry.ref !== undefined && entry.ref !== null) {
      ref = nonEmptyTrimmed(entry.ref)
      if (!ref) throw { [errorKey]: `${fieldName}[${i}].ref must be a non-empty string when provided` }
    }
    let proof
    if (entry.proof !== undefined) {
      proof = normalizeEffectProof(entry.proof, `${fieldName}[${i}].proof`, errorKey)
    }
    out.push({ key, destination, fencing: entry.fencing, state: entry.state, ...(ref !== undefined ? { ref } : {}), ...(proof !== undefined ? { proof } : {}) })
  }
  return out
}

function verifyEffectEntry(fx, { card, liveContext }) {
  if (!liveContext) return checkStructuralEffectProof(fx, card)
  const key = JSON.stringify([card, fx])
  if (liveContext.effectCache.has(key)) return liveContext.effectCache.get(key)
  const verdict = verifyEffectReadbackProof(fx, { card, ...liveContext })
  liveContext.effectCache.set(key, verdict)
  return verdict
}

function checkTransferRecord(transfer, expectedOwner, expectedHost) {
  if (!isPlainObject(transfer)) return { ok: false, reason: "transfer record must be an object" }
  if (!isExactTrimmed(transfer.fromOwner) || transfer.fromOwner !== expectedOwner) return { ok: false, reason: "transfer.fromOwner must match claim.owner" }
  if (!isExactTrimmed(transfer.fromToken)) return { ok: false, reason: "transfer.fromToken must be a non-empty string" }
  if (!isExactTrimmed(transfer.fromHost)) return { ok: false, reason: "transfer.fromHost must be a non-empty string" }
  if (expectedHost !== undefined && transfer.fromHost !== expectedHost) return { ok: false, reason: "transfer.fromHost must match claim.host" }
  if (typeof transfer.initiatedAt !== "string" || typeof transfer.updatedAt !== "string" || !Number.isFinite(Date.parse(transfer.initiatedAt)) || !Number.isFinite(Date.parse(transfer.updatedAt))) {
    return { ok: false, reason: "transfer timestamps must be valid ISO 8601 strings" }
  }
  if (!HOST_RELEASE_STATES.has(transfer.hostRelease)) return { ok: false, reason: "transfer.hostRelease must be released, incomplete, or unknown" }
  if (!Array.isArray(transfer.toOwners) || transfer.toOwners.length === 0 || transfer.toOwners.some((o) => !isExactTrimmed(o))) {
    return { ok: false, reason: "transfer.toOwners must be a non-empty list of owner ids" }
  }
  if (!Array.isArray(transfer.toHosts) || transfer.toHosts.length === 0 || transfer.toHosts.some((h) => !isExactTrimmed(h))) {
    return { ok: false, reason: "transfer.toHosts must be a non-empty list of host names" }
  }
  if (!transfer.toOwners.some((o) => transfer.toHosts.some((h) => o !== transfer.fromOwner || h !== transfer.fromHost))) {
    return { ok: false, reason: "transfer target scope must allow a different owner or host than the predecessor" }
  }
  if (transfer.oldEffects !== null) {
    try {
      const normalized = normalizeEffects(transfer.oldEffects, "transfer.oldEffects", "leasesAuthorityInvalid")
      if (!sameClaim(normalized, transfer.oldEffects)) return { ok: false, reason: "transfer.oldEffects contains unnormalized or extra fields" }
    } catch (error) {
      return { ok: false, reason: error.leasesAuthorityInvalid }
    }
  }
  return { ok: true }
}

function buildFencingCoverage(oldEffects, newEffects = undefined, { card = null, liveContext = null } = {}) {
  const unfenced = new Set()
  const unknown = new Set()
  const fenced = new Set()
  for (const list of [oldEffects, newEffects]) {
    if (!Array.isArray(list)) continue
    for (const fx of list) {
      if (fx.fencing === "unfenced") unfenced.add(fx.destination)
      else if (fx.fencing === "unknown") unknown.add(fx.destination)
      else {
        const verified = verifyEffectEntry(fx, { card, liveContext })
        if (verified.ok) fenced.add(fx.destination)
        else if (verified.fencing === "unfenced") unfenced.add(fx.destination)
        else unknown.add(fx.destination)
      }
    }
  }
  for (const d of [...unfenced, ...unknown]) fenced.delete(d)
  const readbackRecorded = Array.isArray(oldEffects) && (newEffects === undefined || Array.isArray(newEffects))
  return {
    leaseAuthorityFenced: true,
    readbackRecorded,
    reportedFencedDestinations: [...fenced].sort(),
    unfencedDestinations: [...unfenced].sort(),
    unknownFencingDestinations: [...unknown].sort(),
    allReportedDestinationsFenced: readbackRecorded && unfenced.size === 0 && unknown.size === 0,
    note: FENCING_COVERAGE_NOTE,
  }
}

function evaluateTransfer(transfer, expectedOwner, expectedHost, { card, liveContext }) {
  const valid = checkTransferRecord(transfer, expectedOwner, expectedHost)
  if (!valid.ok) {
    const hold = { code: "invalid_transfer_record", detail: valid.reason }
    return {
      state: "transfer_held",
      why: `transfer record is malformed (${valid.reason})`,
      holds: [hold],
      uncertainty: [{ aspect: "transfer", reason: hold.code, detail: hold.detail }],
      fencingCoverage: buildFencingCoverage(null),
    }
  }
  const holds = []
  if (transfer.hostRelease === "incomplete") holds.push({ code: "incomplete_host_release", detail: "predecessor host release is incomplete" })
  else if (transfer.hostRelease === "unknown") holds.push({ code: "unknown_host_release", detail: "predecessor host release is unknown" })
  if (transfer.oldEffects === null) {
    holds.push({ code: "missing_old_effect_readback", detail: "pre-transfer effect readback has not been recorded" })
  } else {
    for (const fx of transfer.oldEffects) {
      if (fx.fencing === "unfenced") holds.push({ code: "unfenced_destination", key: fx.key, destination: fx.destination, detail: `destination ${fx.destination} for effect ${fx.key} is unfenced and not covered by lease fencing` })
      else if (fx.fencing === "unknown") holds.push({ code: "unknown_destination_fencing", key: fx.key, destination: fx.destination, detail: `destination ${fx.destination} for effect ${fx.key} has unknown fencing and is not covered by lease fencing` })
      else {
        const verified = verifyEffectEntry(fx, { card, liveContext })
        if (!verified.ok) holds.push({ code: verified.code, key: fx.key, destination: fx.destination, detail: verified.detail })
      }
      if (fx.state === "unknown") holds.push({ code: "uncertain_effect_outcome", key: fx.key, destination: fx.destination, detail: `effect ${fx.key} on ${fx.destination} has an unknown pre-transfer outcome` })
    }
  }
  const fencingCoverage = buildFencingCoverage(transfer.oldEffects, undefined, { card, liveContext })
  if (holds.length > 0) {
    return {
      state: "transfer_held",
      why: holds.map((h) => h.detail).join("; "),
      holds,
      uncertainty: holds.map((h) => ({ aspect: "transfer", reason: h.code, detail: h.detail })),
      fencingCoverage,
    }
  }
  return {
    state: "transferring",
    why: `planned handoff from ${transfer.fromOwner} to ${transfer.toOwners.join(", ")} is ready for acceptance`,
    holds: [],
    fencingCoverage,
  }
}

function summarizeTransfer(transfer, transferToken, assessment) {
  return {
    fromOwner: transfer.fromOwner,
    fromHost: transfer.fromHost,
    fromToken: transfer.fromToken,
    transferToken,
    toOwners: transfer.toOwners,
    toHosts: transfer.toHosts,
    initiatedAt: transfer.initiatedAt,
    updatedAt: transfer.updatedAt,
    hostRelease: transfer.hostRelease,
    oldEffects: transfer.oldEffects,
    state: assessment.state,
    holds: assessment.holds,
    fencingCoverage: assessment.fencingCoverage,
  }
}

function reconcileTransferEffects(oldEffects, newEffects, { card, liveContext }) {
  const holds = []
  const reconciled = []
  if (oldEffects === null) holds.push({ code: "missing_old_effect_readback", detail: "pre-transfer effect readback has not been recorded" })
  if (newEffects === null) holds.push({ code: "missing_new_effect_readback", detail: "post-transfer effect readback was not provided by the successor" })
  if (Array.isArray(oldEffects) && Array.isArray(newEffects)) {
    const oldMap = new Map(oldEffects.map((e) => [e.key, e]))
    const newMap = new Map(newEffects.map((e) => [e.key, e]))
    const keys = [...new Set([...oldMap.keys(), ...newMap.keys()])].sort()
    for (const key of keys) {
      const oldFx = oldMap.get(key)
      const newFx = newMap.get(key)
      if (oldFx && !newFx) {
        holds.push({ code: "missing_effect_readback", key, destination: oldFx.destination, detail: `successor readback is missing pre-transfer effect ${key} on ${oldFx.destination}` })
        continue
      }
      if (!oldFx) {
        holds.push({ code: "unexpected_effect_readback", key, destination: newFx.destination, detail: `successor readback reported unrecorded effect ${key} on ${newFx.destination} (state ${newFx.state})` })
        if (newFx.fencing === "unfenced") holds.push({ code: "unfenced_destination", key, destination: newFx.destination, detail: `destination ${newFx.destination} for effect ${key} is unfenced and not covered by lease fencing` })
        else if (newFx.fencing === "unknown") holds.push({ code: "unknown_destination_fencing", key, destination: newFx.destination, detail: `destination ${newFx.destination} for effect ${key} has unknown fencing and is not covered by lease fencing` })
        else {
          const verified = verifyEffectEntry(newFx, { card, liveContext })
          if (!verified.ok) holds.push({ code: verified.code, key, destination: newFx.destination, detail: verified.detail })
        }
        if (newFx.state === "unknown") holds.push({ code: "uncertain_effect_outcome", key, destination: newFx.destination, detail: `effect ${key} on ${newFx.destination} has an unknown post-transfer outcome` })
        continue
      }
      let keyHeld = false
      const hold = (entry) => { keyHeld = true; holds.push(entry) }
      for (const fx of [oldFx, newFx]) {
        if (fx.fencing === "unfenced") {
          hold({ code: "unfenced_destination", key, destination: fx.destination, detail: `destination ${fx.destination} for effect ${key} is unfenced and not covered by lease fencing` })
        } else if (fx.fencing === "unknown") {
          hold({ code: "unknown_destination_fencing", key, destination: fx.destination, detail: `destination ${fx.destination} for effect ${key} has unknown fencing and is not covered by lease fencing` })
        } else {
          const verified = verifyEffectEntry(fx, { card, liveContext })
          if (!verified.ok) hold({ code: verified.code, key, destination: fx.destination, detail: verified.detail })
        }
      }
      if (oldFx.state === "unknown" || newFx.state === "unknown") {
        hold({ code: "uncertain_effect_outcome", key, destination: newFx.destination, detail: `effect ${key} on ${newFx.destination} has an unknown outcome across transfer readback` })
      }
      if (oldFx.destination !== newFx.destination) {
        hold({ code: "effect_readback_mismatch", key, destination: newFx.destination, detail: `effect ${key} destination changed from ${oldFx.destination} to ${newFx.destination}` })
      } else if (oldFx.state !== "unknown" && newFx.state !== "unknown" && oldFx.state !== newFx.state) {
        hold({ code: "effect_readback_mismatch", key, destination: newFx.destination, detail: `effect ${key} on ${newFx.destination} changed from ${oldFx.state} to ${newFx.state}` })
      } else if (oldFx.state !== "unknown" && newFx.state !== "unknown" && (oldFx.ref ?? null) !== (newFx.ref ?? null)) {
        hold({ code: "effect_readback_mismatch", key, destination: newFx.destination, detail: `effect ${key} on ${newFx.destination} ref changed from ${oldFx.ref ?? "none"} to ${newFx.ref ?? "none"}` })
      } else if (!keyHeld && oldFx.fencing === "fenced" && newFx.fencing === "fenced") {
        const aligned = checkReconciledProofs(oldFx, newFx, { live: Boolean(liveContext), authorityGitDir: liveContext?.authorityGitDir ?? null, env: liveContext?.env, spawn: liveContext?.spawn })
        if (!aligned.ok) hold({ code: "effect_readback_mismatch", key, destination: newFx.destination, detail: aligned.detail })
      }
      if (!keyHeld) {
        reconciled.push({
          key,
          destination: oldFx.destination,
          fencing: "fenced",
          oldState: oldFx.state,
          newState: newFx.state,
          ...(oldFx.ref !== undefined ? { ref: oldFx.ref } : {}),
          disposition: oldFx.state === "applied" ? "already_applied_do_not_replay" : "confirmed_absent_safe_to_apply",
        })
      }
    }
  }
  return { ok: holds.length === 0, holds, reconciled, fencingCoverage: buildFencingCoverage(oldEffects, newEffects, { card, liveContext }) }
}

function dedupeHolds(holds) {
  const seen = new Set()
  const out = []
  for (const h of holds) {
    const id = `${h.code}|${h.key ?? ""}|${h.destination ?? ""}`
    if (!seen.has(id)) {
      seen.add(id)
      out.push(h)
    }
  }
  return out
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
 * One claim's state: `transferring` or `transfer_held` (active planned handoff on the durable record; never lapses or becomes
 * ownerless), `ownerless` (its session ended), `lapsed` (confirmed nothing pushed for two hours since it began),
 * `held` (local active owner within the two-hour window), or `unknown` (push history or owner liveness could not be verified,
 * with explicit `uncertainty` entries; takeover is refused).
 */
export function assessLease({ claim, now, lastPushMs = null, push = null, ownerEnded = false, owner = null, liveContext = null }) {
  if (claim.transfer !== undefined) return evaluateTransfer(claim.transfer, claim.owner, claim.host, { card: claim.card, liveContext })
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

function resolveLiveAuthorityGitDir(auth, { env, spawn }) {
  if (auth.kind !== "git") return null
  const resolved = resolveLocalBareAuthority(auth.repo, auth.remote, { env, spawn })
  return resolved.ok ? resolved.gitDir : null
}

function buildLiveContext({ auth, fromToken, transferToken, acceptedOid = null, env, spawn }) {
  return {
    authorityGitDir: resolveLiveAuthorityGitDir(auth, { env, spawn }),
    fromToken,
    transferToken,
    acceptedOid,
    env,
    spawn,
    effectCache: new Map(),
    destCache: new Map(),
  }
}

function runGit(repo, args, { env, input, spawn }) {
  const run = spawn("git", ["-C", repo, ...args], {
    encoding: "utf8",
    input,
    env: cleanAllGitEnv(env),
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
  if (parsed.transfer !== undefined) {
    const check = checkTransferRecord(parsed.transfer, parsed.owner, parsed.host)
    if (!check.ok) throw { leasesAuthorityInvalid: check.reason }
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

function commitGitClaim({ repo, remote, card, oid, nextClaim, env, spawn, message = `claim ${card}` }) {
  const ref = leaseRef(card)
  const body = `${JSON.stringify(nextClaim, null, 1)}\n`
  const steps = [
    () => [["hash-object", "-w", "--stdin"], body],
    (blob) => [["mktree"], `100644 blob ${blob}\tclaim.json\n`],
    (tree) => [["-c", "user.name=desk-leases", "-c", "user.email=desk-leases@localhost", "commit-tree", tree, ...(oid ? ["-p", oid] : []), "-m", message], undefined],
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

function writeLocalClaims(claimsFile, claims) {
  mkdirSync(path.dirname(claimsFile), { recursive: true })
  const tmp = `${claimsFile}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ claims }, null, 1)}\n`)
  renameWithRetry(tmp, claimsFile)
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

async function decideClaim({ existing, existingToken, auth, card, owner, host, repo, branch, now, env, push, spawn, allowTakeover }) {
  const claims = existing ? [existing] : []
  const isTransferring = existing?.transfer !== undefined
  const ownerInfo = existing && !isTransferring ? await inspectOwner(existing, { currentHost: host, env }) : null
  const pushInfo = existing && !isTransferring ? invokePush(push, existing, { now, env, spawn }) : null
  const liveContext = isTransferring
    ? buildLiveContext({ auth, fromToken: existing.transfer.fromToken, transferToken: existingToken, env, spawn })
    : null
  const assess = (c) => assessLease({ claim: c, now, push: pushInfo, owner: ownerInfo, liveContext })
  const result = takeClaim({ claims, card, owner, host, repo, branch, now, assess, allowTakeover })
  if (!result.taken) {
    const { assessment } = result
    const line = assessment.state === "unknown"
      ? `${card}: takeover refused; claim by ${result.owner} cannot be verified (${assessment.why})`
      : assessment.state === "held"
        ? `${card}: held by ${result.owner}; it can be taken when it lapses or its session ends`
        : assessment.state === "transferring"
          ? `${card}: takeover refused; planned handoff from ${result.owner} is ready for scoped acceptance (${assessment.why}); run drains leases accept with the active transfer token`
          : assessment.state === "transfer_held"
            ? `${card}: takeover refused; planned handoff from ${result.owner} is held (${assessment.why}); resolve the hold via drains leases handoff before accepting`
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
        ...(assessment.holds ? { holds: assessment.holds } : {}),
        ...(assessment.fencingCoverage ? { fencingCoverage: assessment.fencingCoverage } : {}),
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

function matchLeaseToken({ card, owner, host, leaseToken, currentClaim, currentToken, liveContext }) {
  if (!currentClaim) return { valid: false, reason: "no_lease", card, currentOwner: null, currentHost: null, currentToken: null }
  const currentHost = currentClaim.host ?? null
  if (currentToken !== leaseToken) return { valid: false, reason: "stale_token", card, currentOwner: currentClaim.owner, currentHost, currentToken }
  if (currentClaim.transfer !== undefined) {
    const assessment = evaluateTransfer(currentClaim.transfer, currentClaim.owner, currentClaim.host, { card, liveContext })
    return { valid: false, reason: "transfer_in_progress", card, currentOwner: currentClaim.owner, currentHost, currentToken, transferState: assessment.state }
  }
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
        const decision = await decideClaim({ existing: current.claim, existingToken: current.exists ? current.oid : null, auth, card, owner, host: auth.host, repo, branch, now, env, push, spawn, allowTakeover })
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
    const decision = await decideClaim({ existing: expected, existingToken: expected ? localLeaseToken(expected) : null, auth, card, owner, host: auth.host, repo, branch, now, env, push, spawn, allowTakeover })
    if (!decision.taken) return decision.reply
    const committed = await withLeaseLock(lockFile, async () => {
      const latest = await readClaims(resolvedPaths)
      const current = latest.find((c) => c.card === card) ?? null
      if (!sameClaim(current, expected)) return false
      const updated = [...latest.filter((c) => c.card !== card), decision.nextClaim]
      writeLocalClaims(resolvedPaths.claims, updated)
      return true
    }, { timeoutMs: lockTimeoutMs, pollMs: lockPollMs, env })
    if (committed) return { ...decision.reply, leaseToken: localLeaseToken(decision.nextClaim) }
  }
  throw { leasesAuthorityUnavailable: "local lease store remained under contention after repeated compare-and-swap attempts" }
}

function snapshotOf(claim, token, { auth, env, spawn }) {
  if (!claim) return { currentClaim: null, currentOwner: null, currentHost: null, currentToken: null }
  const liveContext = claim.transfer !== undefined
    ? buildLiveContext({ auth, fromToken: claim.transfer.fromToken, transferToken: token, env, spawn })
    : null
  const state = claim.transfer !== undefined ? evaluateTransfer(claim.transfer, claim.owner, claim.host, { card: claim.card, liveContext }).state : undefined
  return { currentClaim: claim, currentOwner: claim.owner, currentHost: claim.host ?? null, currentToken: token, ...(state ? { state } : {}) }
}

async function readLatestSnapshot({ auth, resolvedPaths, card, env, spawn }) {
  if (auth.kind === "git") {
    const latest = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card, env, spawn })
    try {
      return snapshotOf(latest.claim, latest.exists ? latest.oid : null, { auth, env, spawn })
    } finally {
      latest.cleanup()
    }
  }
  const claims = await readClaims(resolvedPaths)
  const claim = claims.find((c) => c.card === card) ?? null
  return snapshotOf(claim, claim ? localLeaseToken(claim) : null, { auth, env, spawn })
}

function conflictReply({ card, flag, latest, statusLine }) {
  return {
    card,
    [flag]: false,
    reason: "transfer_conflict",
    currentOwner: latest.currentOwner,
    currentHost: latest.currentHost,
    currentToken: latest.currentToken,
    ...(latest.state ? { state: latest.state } : {}),
    status: [statusLine],
  }
}

function planTransferInitiation({ currentClaim, currentToken, card, owner, host, auth, leaseToken, toOwners, toHosts, hostRelease, oldEffects, now, env, spawn }) {
  const refuse = (reason, statusLine, extra) => ({ ok: false, reply: { card, initiated: false, reason, ...extra, status: [statusLine] } })
  if (!currentClaim) {
    return refuse("no_lease", `${card}: handoff refused; no active lease exists (run drains leases take first)`, { currentOwner: null, currentHost: null, currentToken: null })
  }
  const currentHost = currentClaim.host ?? null
  const existingLiveContext = currentClaim.transfer !== undefined
    ? buildLiveContext({ auth, fromToken: currentClaim.transfer.fromToken, transferToken: currentToken, env, spawn })
    : null
  const existingState = currentClaim.transfer !== undefined ? evaluateTransfer(currentClaim.transfer, currentClaim.owner, currentClaim.host, { card, liveContext: existingLiveContext }).state : undefined
  if (currentToken !== leaseToken) {
    return refuse("stale_token", `${card}: handoff refused; token is stale for current owner ${currentClaim.owner} (inspect drains leases status for the live token)`, { currentOwner: currentClaim.owner, currentHost, currentToken, ...(existingState ? { state: existingState } : {}) })
  }
  if (currentClaim.owner !== owner) {
    return refuse("owner_mismatch", `${card}: handoff refused; card is owned by ${currentClaim.owner}, not ${owner}`, { currentOwner: currentClaim.owner, currentHost, currentToken })
  }
  if (currentHost && currentHost !== host) {
    return refuse("host_mismatch", `${card}: handoff refused; card belongs to host ${currentHost}, not ${host}`, { currentOwner: currentClaim.owner, currentHost, currentToken })
  }
  const updating = currentClaim.transfer !== undefined
  const existing = currentClaim.transfer
  if (updating) {
    const check = checkTransferRecord(existing, currentClaim.owner, currentClaim.host)
    if (!check.ok) {
      return refuse("invalid_transfer_record", `${card}: handoff refused; stored transfer record is malformed (${check.reason})`, { currentOwner: currentClaim.owner, currentHost, currentToken })
    }
  }
  const nextToOwners = toOwners ?? (updating ? existing.toOwners : null)
  if (!nextToOwners) {
    return refuse("transfer_scope_required", `${card}: handoff refused; opening a planned handoff requires --to-owner <session id>`, { currentOwner: currentClaim.owner, currentHost, currentToken })
  }
  const nextToHosts = toHosts ?? (updating ? existing.toHosts : (auth.kind === "git" ? null : [host]))
  if (!nextToHosts) {
    return refuse("transfer_scope_required", `${card}: handoff refused; opening a planned handoff on a shared Git authority requires --to-host <host>`, { currentOwner: currentClaim.owner, currentHost, currentToken })
  }
  const fromHost = currentHost ?? host
  const hasDifferentTarget = nextToOwners.some((o) => nextToHosts.some((h) => o !== owner || h !== fromHost))
  if (!hasDifferentTarget) {
    return refuse("self_transfer_forbidden", `${card}: handoff refused; target scope must allow a different owner or host than ${owner} on ${fromHost}`, { currentOwner: currentClaim.owner, currentHost, currentToken })
  }
  const nextHostRelease = hostRelease !== undefined ? hostRelease : (updating ? existing.hostRelease : "incomplete")
  const nextOldEffects = oldEffects !== undefined ? oldEffects : (updating ? existing.oldEffects : null)
  if (updating && sameClaim(nextToOwners, existing.toOwners) && sameClaim(nextToHosts, existing.toHosts) && nextHostRelease === existing.hostRelease && sameClaim(nextOldEffects, existing.oldEffects)) {
    const evalCurrent = evaluateTransfer(existing, currentClaim.owner, currentClaim.host, { card, liveContext: existingLiveContext })
    return refuse("no_transfer_change", `${card}: handoff unchanged; active transfer token ${currentToken.slice(0, 12)} already records this scope, release, and effect readback`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      transferToken: currentToken,
      state: evalCurrent.state,
      holds: evalCurrent.holds,
      fencingCoverage: evalCurrent.fencingCoverage,
    })
  }
  const nowIso = new Date(now).toISOString()
  const nextTransfer = {
    fromOwner: owner,
    fromHost,
    fromToken: updating ? existing.fromToken : currentToken,
    previousToken: currentToken,
    toOwners: nextToOwners,
    toHosts: nextToHosts,
    initiatedAt: updating ? existing.initiatedAt : nowIso,
    updatedAt: nowIso,
    hostRelease: nextHostRelease,
    oldEffects: nextOldEffects,
  }
  const nextClaim = {
    card,
    owner,
    host: fromHost,
    ...(currentClaim.claimedAt ? { claimedAt: currentClaim.claimedAt } : {}),
    ...(currentClaim.repo !== undefined ? { repo: currentClaim.repo } : {}),
    ...(currentClaim.branch !== undefined ? { branch: currentClaim.branch } : {}),
    revision: (currentClaim.revision ?? 0) + 1,
    transfer: nextTransfer,
  }
  const nextLiveContext = buildLiveContext({
    auth,
    fromToken: nextTransfer.fromToken,
    transferToken: updating ? currentToken : null,
    env,
    spawn,
  })
  const evaluation = evaluateTransfer(nextTransfer, owner, fromHost, { card, liveContext: nextLiveContext })
  return { ok: true, updating, previousToken: currentToken, nextClaim, nextTransfer, evaluation }
}

/**
 * Freezes an active card claim and opens or updates a scoped durable planned handoff on the shared Git authority or locked local store.
 * Single-shot compare-and-swap on the caller's exact token: never retries against a moved ref and never unfreezes a prior token.
 */
export async function initiateTransfer({ paths, authority, host, card, owner, leaseToken, toOwner, toOwners, toHost, toHosts, hostRelease, oldEffects, now = Date.now(), env, spawn = spawnSync, lockTimeoutMs = LOCAL_LOCK_TIMEOUT_MS, lockPollMs = LOCAL_LOCK_POLL_MS }) {
  const cleanCard = nonEmptyTrimmed(card)
  const cleanOwner = nonEmptyTrimmed(owner)
  const cleanToken = nonEmptyTrimmed(leaseToken)
  if (!cleanCard || !cleanOwner || !cleanToken) {
    throw { leasesTransferInputInvalid: "a planned handoff requires non-empty card, owner, and leaseToken values" }
  }
  if (hostRelease !== undefined && !HOST_RELEASE_STATES.has(hostRelease)) {
    throw { leasesTransferInputInvalid: `hostRelease must be "released", "incomplete", or "unknown"` }
  }
  const rawToOwners = toOwners !== undefined ? toOwners : toOwner
  const normToOwners = rawToOwners !== undefined ? normalizeScopeList(rawToOwners, "toOwner") : undefined
  const rawToHosts = toHosts !== undefined ? toHosts : toHost
  const normToHosts = rawToHosts !== undefined ? normalizeScopeList(rawToHosts, "toHost") : undefined
  const normOldEffects = oldEffects === undefined ? undefined : oldEffects === null ? null : normalizeEffects(oldEffects, "oldEffects", "leasesEffectsInvalid")

  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  if (auth.kind === "unconfigured_multi_host") {
    throw { leasesAuthorityRequired: `keepers.json names peer host(s) (${auth.peers.join(", ")}) without a shared repo` }
  }

  const finishReply = (plan, transferToken) => {
    const { evaluation, nextTransfer, updating, previousToken, nextClaim } = plan
    const nextAction = evaluation.state === "transferring"
      ? `run drains leases accept --card ${cleanCard} --owner <successor> --token ${transferToken} --effects <file>`
      : `resolve hold(s) via drains leases handoff --card ${cleanCard} --owner ${cleanOwner} --token ${transferToken}`
    return {
      card: cleanCard,
      initiated: true,
      updated: updating,
      owner: cleanOwner,
      host: nextClaim.host,
      previousToken,
      transferToken,
      state: evaluation.state,
      why: evaluation.why,
      holds: evaluation.holds,
      fencingCoverage: evaluation.fencingCoverage,
      transfer: summarizeTransfer(nextTransfer, transferToken, evaluation),
      status: [`${cleanCard}: planned handoff ${updating ? "updated" : "opened"} (${evaluation.state}; token ${transferToken.slice(0, 12)}); ${evaluation.why}; ${nextAction}`],
    }
  }
  const onConflict = async () => {
    const latest = await readLatestSnapshot({ auth, resolvedPaths, card: cleanCard, env, spawn })
    return conflictReply({ card: cleanCard, flag: "initiated", latest, statusLine: `${cleanCard}: handoff conflicted with a concurrent update (current owner ${latest.currentOwner ?? "none"}); run drains leases status before retrying` })
  }

  if (auth.kind === "git") {
    const current = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card: cleanCard, env, spawn })
    let plan
    let pushed
    try {
      plan = planTransferInitiation({
        currentClaim: current.claim,
        currentToken: current.exists ? current.oid : null,
        card: cleanCard,
        owner: cleanOwner,
        host: auth.host,
        auth,
        leaseToken: cleanToken,
        toOwners: normToOwners,
        toHosts: normToHosts,
        hostRelease,
        oldEffects: normOldEffects,
        now,
        env,
        spawn,
      })
      if (!plan.ok) return plan.reply
      pushed = commitGitClaim({ repo: auth.repo, remote: auth.remote, card: cleanCard, oid: current.oid, nextClaim: plan.nextClaim, env, spawn, message: `handoff ${cleanCard}` })
    } finally {
      current.cleanup()
    }
    if (pushed.ok) return finishReply(plan, pushed.commit)
    return onConflict()
  }

  const lockFile = resolvedPaths.lock ?? `${resolvedPaths.claims}.lock`
  const initialClaims = await readClaims(resolvedPaths)
  const expected = initialClaims.find((c) => c.card === cleanCard) ?? null
  const expectedToken = expected ? localLeaseToken(expected) : null
  const plan = planTransferInitiation({
    currentClaim: expected,
    currentToken: expectedToken,
    card: cleanCard,
    owner: cleanOwner,
    host: auth.host,
    auth,
    leaseToken: cleanToken,
    toOwners: normToOwners,
    toHosts: normToHosts,
    hostRelease,
    oldEffects: normOldEffects,
    now,
    env,
    spawn,
  })
  if (!plan.ok) return plan.reply
  const committed = await withLeaseLock(lockFile, async () => {
    const latest = await readClaims(resolvedPaths)
    const current = latest.find((c) => c.card === cleanCard) ?? null
    if (!sameClaim(current, expected)) return false
    const updated = [...latest.filter((c) => c.card !== cleanCard), plan.nextClaim]
    writeLocalClaims(resolvedPaths.claims, updated)
    return true
  }, { timeoutMs: lockTimeoutMs, pollMs: lockPollMs, env })
  if (committed) return finishReply(plan, localLeaseToken(plan.nextClaim))
  return onConflict()
}

function planTransferAcceptance({ currentClaim, currentToken, card, owner, host, auth, transferToken, newEffects, repo, branch, now, env, spawn }) {
  const refuse = (reason, statusLine, extra) => ({ ok: false, reply: { card, transferred: false, reason, ...extra, status: [statusLine] } })
  if (!currentClaim) {
    return refuse("no_lease", `${card}: transfer acceptance refused; no lease exists on this card`, { currentOwner: null, currentHost: null, currentToken: null })
  }
  const currentHost = currentClaim.host ?? null
  if (currentClaim.transfer === undefined) {
    const alreadyAcceptedByCaller = currentClaim.owner === owner && currentHost === host && currentClaim.transferredFrom?.transferToken === transferToken
    const note = alreadyAcceptedByCaller
      ? `${card}: transfer ${transferToken.slice(0, 12)} was already accepted by ${owner} on ${host} (live token ${currentToken.slice(0, 12)})`
      : `${card}: transfer acceptance refused; no planned handoff is active (current owner ${currentClaim.owner})`
    return refuse("no_active_transfer", note, { currentOwner: currentClaim.owner, currentHost, currentToken, alreadyAcceptedByCaller })
  }
  const liveContext = buildLiveContext({ auth, fromToken: currentClaim.transfer?.fromToken ?? null, transferToken: currentToken, env, spawn })
  const transferEval = evaluateTransfer(currentClaim.transfer, currentClaim.owner, currentClaim.host, { card, liveContext })
  if (currentToken !== transferToken) {
    return refuse("stale_transfer_token", `${card}: transfer acceptance refused; transfer token is stale (run drains leases status for the live transfer token)`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: transferEval.state,
      holds: transferEval.holds,
      fencingCoverage: transferEval.fencingCoverage,
    })
  }
  if (transferEval.holds[0]?.code === "invalid_transfer_record") {
    return refuse("invalid_transfer_record", `${card}: transfer acceptance refused; ${transferEval.why}`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: "transfer_held",
      holds: transferEval.holds,
      fencingCoverage: transferEval.fencingCoverage,
    })
  }
  const transfer = currentClaim.transfer
  if (owner === transfer.fromOwner && host === transfer.fromHost) {
    return refuse("self_accept_forbidden", `${card}: transfer acceptance refused; predecessor ${owner} on ${host} cannot accept its own handoff`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: transferEval.state,
      fencingCoverage: transferEval.fencingCoverage,
    })
  }
  if (!transfer.toOwners.includes(owner)) {
    return refuse("scope_mismatch", `${card}: transfer acceptance refused; handoff is scoped to owner(s) ${transfer.toOwners.join(", ")}, not ${owner}`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: transferEval.state,
      fencingCoverage: transferEval.fencingCoverage,
    })
  }
  if (!transfer.toHosts.includes(host)) {
    return refuse("scope_mismatch", `${card}: transfer acceptance refused; handoff is scoped to host(s) ${transfer.toHosts.join(", ")}, not ${host}`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: transferEval.state,
      fencingCoverage: transferEval.fencingCoverage,
    })
  }
  const fxEval = reconcileTransferEffects(transfer.oldEffects, newEffects, { card, liveContext })
  const holds = dedupeHolds([...transferEval.holds, ...fxEval.holds])
  if (holds.length > 0) {
    const why = holds.map((h) => h.detail).join("; ")
    return refuse(holds[0].code, `${card}: transfer held (${why}); resolve host release and effect readback before accepting`, {
      currentOwner: currentClaim.owner,
      currentHost,
      currentToken,
      state: "transfer_held",
      why,
      holds,
      fencingCoverage: fxEval.fencingCoverage,
    })
  }
  const acceptedAt = new Date(now).toISOString()
  const nextRepo = repo ?? currentClaim.repo
  const nextBranch = branch ?? currentClaim.branch
  const transferredFrom = {
    fromOwner: transfer.fromOwner,
    fromHost: transfer.fromHost,
    fromToken: transfer.fromToken,
    transferToken: currentToken,
    initiatedAt: transfer.initiatedAt,
    acceptedAt,
    hostRelease: transfer.hostRelease,
    oldEffects: transfer.oldEffects,
    newEffects,
    reconciledEffects: fxEval.reconciled,
    fencingCoverage: fxEval.fencingCoverage,
  }
  const nextClaim = {
    card,
    owner,
    host,
    claimedAt: acceptedAt,
    ...(nextRepo !== undefined ? { repo: nextRepo } : {}),
    ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
    revision: (currentClaim.revision ?? 0) + 1,
    transferredFrom,
  }
  return { ok: true, transfer, previousTransferToken: currentToken, reconciledEffects: fxEval.reconciled, fencingCoverage: fxEval.fencingCoverage, nextClaim }
}

/**
 * Atomically completes a scoped planned handoff as the successor after verifying host release and reconciling old/new external
 * effect readbacks. Single-shot compare-and-swap on `transferToken`: at most one contender can win and every prior token stays invalid.
 */
export async function acceptTransfer({ paths, authority, host, card, owner, transferToken, newEffects, repo, branch, now = Date.now(), env, spawn = spawnSync, lockTimeoutMs = LOCAL_LOCK_TIMEOUT_MS, lockPollMs = LOCAL_LOCK_POLL_MS }) {
  const cleanCard = nonEmptyTrimmed(card)
  const cleanOwner = nonEmptyTrimmed(owner)
  const cleanToken = nonEmptyTrimmed(transferToken)
  if (!cleanCard || !cleanOwner || !cleanToken) {
    throw { leasesTransferInputInvalid: "accepting a planned handoff requires non-empty card, owner, and transferToken values" }
  }
  const normNewEffects = newEffects === undefined || newEffects === null ? null : normalizeEffects(newEffects, "newEffects", "leasesEffectsInvalid")

  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  if (auth.kind === "unconfigured_multi_host") {
    throw { leasesAuthorityRequired: `keepers.json names peer host(s) (${auth.peers.join(", ")}) without a shared repo` }
  }

  const finishReply = (plan, leaseToken) => ({
    card: cleanCard,
    transferred: true,
    owner: cleanOwner,
    host: auth.host,
    leaseToken,
    previousOwner: plan.transfer.fromOwner,
    previousHost: plan.transfer.fromHost,
    previousToken: plan.transfer.fromToken,
    previousTransferToken: plan.previousTransferToken,
    reconciledEffects: plan.reconciledEffects,
    fencingCoverage: plan.fencingCoverage,
    transferredFrom: plan.nextClaim.transferredFrom,
    status: [`${cleanCard}: transfer accepted by ${cleanOwner} on ${auth.host}; exclusive lease token rotated (${leaseToken.slice(0, 12)})`],
  })
  const onConflict = async () => {
    const latest = await readLatestSnapshot({ auth, resolvedPaths, card: cleanCard, env, spawn })
    return conflictReply({ card: cleanCard, flag: "transferred", latest, statusLine: `${cleanCard}: transfer acceptance lost compare-and-swap race (current owner ${latest.currentOwner ?? "none"}); run drains leases status` })
  }

  if (auth.kind === "git") {
    const current = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card: cleanCard, env, spawn })
    let plan
    let pushed
    try {
      plan = planTransferAcceptance({
        currentClaim: current.claim,
        currentToken: current.exists ? current.oid : null,
        card: cleanCard,
        owner: cleanOwner,
        host: auth.host,
        auth,
        transferToken: cleanToken,
        newEffects: normNewEffects,
        repo,
        branch,
        now,
        env,
        spawn,
      })
      if (!plan.ok) return plan.reply
      pushed = commitGitClaim({ repo: auth.repo, remote: auth.remote, card: cleanCard, oid: current.oid, nextClaim: plan.nextClaim, env, spawn, message: `accept ${cleanCard}` })
    } finally {
      current.cleanup()
    }
    if (pushed.ok) return finishReply(plan, pushed.commit)
    return onConflict()
  }

  const lockFile = resolvedPaths.lock ?? `${resolvedPaths.claims}.lock`
  const initialClaims = await readClaims(resolvedPaths)
  const expected = initialClaims.find((c) => c.card === cleanCard) ?? null
  const expectedToken = expected ? localLeaseToken(expected) : null
  const plan = planTransferAcceptance({
    currentClaim: expected,
    currentToken: expectedToken,
    card: cleanCard,
    owner: cleanOwner,
    host: auth.host,
    auth,
    transferToken: cleanToken,
    newEffects: normNewEffects,
    repo,
    branch,
    now,
    env,
    spawn,
  })
  if (!plan.ok) return plan.reply
  const committed = await withLeaseLock(lockFile, async () => {
    const latest = await readClaims(resolvedPaths)
    const current = latest.find((c) => c.card === cleanCard) ?? null
    if (!sameClaim(current, expected)) return false
    const updated = [...latest.filter((c) => c.card !== cleanCard), plan.nextClaim]
    writeLocalClaims(resolvedPaths.claims, updated)
    return true
  }, { timeoutMs: lockTimeoutMs, pollMs: lockPollMs, env })
  if (committed) return finishReply(plan, localLeaseToken(plan.nextClaim))
  return onConflict()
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
      const liveContext = current.claim?.transfer !== undefined
        ? buildLiveContext({ auth, fromToken: current.claim.transfer.fromToken, transferToken: current.oid, env, spawn })
        : null
      return matchLeaseToken({ card, owner, host: auth.host, leaseToken, currentClaim: current.claim, currentToken: current.exists ? current.oid : null, liveContext })
    } finally {
      current.cleanup()
    }
  }
  const claims = await readClaims(resolvedPaths)
  const existing = claims.find((c) => c.card === card) ?? null
  const existingToken = existing ? localLeaseToken(existing) : null
  const liveContext = existing?.transfer !== undefined
    ? buildLiveContext({ auth, fromToken: existing.transfer.fromToken, transferToken: existingToken, env, spawn })
    : null
  return matchLeaseToken({ card, owner, host: auth.host, leaseToken, currentClaim: existing, currentToken: existingToken, liveContext })
}

/** Reads the authoritative claims store and judges every claim against GitHub's last push, its owner's history, and any durable planned transfer boundary. */
export async function leaseStatus({ paths, authority, host, now = Date.now(), env, push = ghLastPush, spawn = spawnSync }) {
  const resolvedPaths = paths ?? leasePaths({ env })
  const auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  const records = auth.kind === "git"
    ? readAllGitClaims({ repo: auth.repo, remote: auth.remote, env, spawn })
    : (await readClaims(resolvedPaths)).map((claim) => ({ claim, leaseToken: localLeaseToken(claim) }))
  const leases = []
  for (const { claim, leaseToken } of records) {
    const isTransferring = claim.transfer !== undefined
    const ownerInfo = isTransferring ? null : await inspectOwner(claim, { currentHost: auth.host, env })
    const pushInfo = isTransferring ? null : invokePush(push, claim, { now, env, spawn })
    const liveContext = isTransferring
      ? buildLiveContext({ auth, fromToken: claim.transfer.fromToken, transferToken: leaseToken, env, spawn })
      : null
    const assessment = assessLease({ claim, now, push: pushInfo, owner: ownerInfo, liveContext })
    const validTransfer = isTransferring && assessment.holds?.[0]?.code !== "invalid_transfer_record"
    leases.push({
      card: claim.card,
      owner: claim.owner,
      ...(claim.host ? { host: claim.host } : {}),
      ...(claim.claimedAt ? { claimedAt: claim.claimedAt } : {}),
      leaseToken,
      ...assessment,
      ...(validTransfer ? { transfer: summarizeTransfer(claim.transfer, leaseToken, assessment) } : {}),
      ...(claim.transferredFrom ? { transferredFrom: claim.transferredFrom } : {}),
    })
  }
  return { leases, status: leases.map((l) => `${l.card}: ${l.state} (${l.why})`) }
}

function holdLeaseResult(card, code, reason) {
  return { state: "held", card, code, reason }
}

function verifyTransferredFromRecord({ claim, oid, card, expectedPredecessor, now, auth, env, spawn }) {
  const repo = auth.repo
  const tf = claim.transferredFrom
  if (!isPlainObject(tf) || "transferredFrom" in tf || !isExactTrimmed(tf.fromOwner)) {
    return { ok: false, code: "invalid_transfer_record", detail: `transferredFrom on ${card} is malformed` }
  }
  if (tf.fromOwner !== expectedPredecessor) {
    return { ok: false, code: "predecessor_mismatch", detail: `card ${card} transferred from ${tf.fromOwner} to ${claim.owner}, not from ${expectedPredecessor}` }
  }
  if (!isExactTrimmed(tf.fromHost) || !isExactTrimmed(tf.fromToken) || !isExactTrimmed(tf.transferToken) || tf.hostRelease !== "released") {
    return { ok: false, code: "invalid_transfer_record", detail: `transferredFrom on ${card} is missing host, token, or released hostRelease evidence` }
  }
  const initMs = typeof tf.initiatedAt === "string" ? Date.parse(tf.initiatedAt) : NaN
  const accMs = typeof tf.acceptedAt === "string" ? Date.parse(tf.acceptedAt) : NaN
  if (!Number.isFinite(initMs) || !Number.isFinite(accMs) || initMs > now || accMs > now || accMs < initMs || claim.claimedAt !== tf.acceptedAt) {
    return { ok: false, code: "invalid_transfer_timestamp", detail: `transferredFrom timestamps on ${card} are invalid, out of order, or in the future` }
  }
  let normOld
  let normNew
  try {
    normOld = normalizeEffects(tf.oldEffects, "transferredFrom.oldEffects", "leasesAuthorityInvalid")
    normNew = normalizeEffects(tf.newEffects, "transferredFrom.newEffects", "leasesAuthorityInvalid")
  } catch (error) {
    return { ok: false, code: "unverified_transfer_effects", detail: error.leasesAuthorityInvalid }
  }
  const structuralFxEval = reconcileTransferEffects(normOld, normNew, { card, liveContext: null })
  if (!sameClaim(normOld, tf.oldEffects) || !sameClaim(normNew, tf.newEffects) || !structuralFxEval.ok || !sameClaim(tf.reconciledEffects, structuralFxEval.reconciled) || !sameClaim(tf.fencingCoverage, structuralFxEval.fencingCoverage)) {
    return { ok: false, code: "unverified_transfer_effects", detail: `transferredFrom effect readback or fencing coverage on ${card} is unverified` }
  }
  const parentsRun = runGit(repo, ["rev-list", "--parents", "-n", "1", oid], { env, spawn })
  const parts = parentsRun.status === 0 ? parentsRun.stdout.trim().split(/\s+/u) : []
  if (parts.length !== 2 || parts[0] !== oid || parts[1] !== tf.transferToken) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `lease commit parent for ${card} does not match transferredFrom.transferToken` }
  }
  const parentCat = runGit(repo, ["cat-file", "-p", `${tf.transferToken}:claim.json`], { env, spawn })
  if (parentCat.status !== 0) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `parent transfer commit for ${card} has no claim.json` }
  }
  let parentClaim
  try {
    parentClaim = parseClaimRecord(parentCat.stdout, card)
  } catch (error) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `parent transfer commit for ${card} is invalid (${error.leasesAuthorityInvalid})` }
  }
  if (parentClaim.transfer === undefined) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `parent commit for ${card} is not a transfer commit` }
  }
  const parentStructural = evaluateTransfer(parentClaim.transfer, parentClaim.owner, parentClaim.host, { card, liveContext: null })
  const pt = parentClaim.transfer
  if (parentStructural.state !== "transferring" || parentClaim.owner !== tf.fromOwner || parentClaim.host !== tf.fromHost || pt.fromToken !== tf.fromToken || pt.initiatedAt !== tf.initiatedAt || !pt.toOwners.includes(claim.owner) || !pt.toHosts.includes(claim.host) || !sameClaim(pt.oldEffects, tf.oldEffects)) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `parent transfer commit for ${card} disagrees with accepted owner, host, scope, or readback` }
  }
  if (!COMMIT_OID.test(tf.fromToken) || runGit(repo, ["merge-base", "--is-ancestor", tf.fromToken, tf.transferToken], { env, spawn }).status !== 0) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `transferredFrom.fromToken for ${card} is not an ancestor of the transfer commit` }
  }
  const fromCat = runGit(repo, ["cat-file", "-p", `${tf.fromToken}:claim.json`], { env, spawn })
  if (fromCat.status !== 0) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `predecessor lease commit for ${card} has no claim.json` }
  }
  let fromClaim
  try {
    fromClaim = parseClaimRecord(fromCat.stdout, card)
  } catch (error) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `predecessor lease commit for ${card} is invalid (${error.leasesAuthorityInvalid})` }
  }
  if (fromClaim.owner !== tf.fromOwner || fromClaim.host !== tf.fromHost || fromClaim.transfer !== undefined) {
    return { ok: false, code: "unverified_transfer_lineage", detail: `predecessor lease commit for ${card} does not prove prior exclusive ownership` }
  }
  const liveContext = buildLiveContext({ auth, fromToken: tf.fromToken, transferToken: tf.transferToken, acceptedOid: oid, env, spawn })
  const liveFxEval = reconcileTransferEffects(normOld, normNew, { card, liveContext })
  const parentLive = evaluateTransfer(parentClaim.transfer, parentClaim.owner, parentClaim.host, { card, liveContext })
  if (!liveFxEval.ok || parentLive.state !== "transferring" || !sameClaim(tf.reconciledEffects, liveFxEval.reconciled) || !sameClaim(tf.fencingCoverage, liveFxEval.fencingCoverage)) {
    return { ok: false, code: "unverified_transfer_effects", detail: `transferredFrom live fenced-destination verification failed on ${card}` }
  }
  return { ok: true, cutover: { from: expectedPredecessor, to: claim.owner, confirmedAt: tf.acceptedAt } }
}

/**
 * Read-only verification of one card's exclusive lease on the shared Git CAS authority (`refs/leases/<sha256(card)>`)
 * for a schedule expecting `expectedPredecessor`. Never writes or mutates any ref; fails closed with a concrete recovery step.
 */
export function inspectLeaseTransfer({ paths, authority, host, card, expectedPredecessor, now = Date.now(), env, spawn = spawnSync }) {
  const cleanCard = nonEmptyTrimmed(card)
  const expected = nonEmptyTrimmed(expectedPredecessor)
  if (!cleanCard || !expected) {
    return holdLeaseResult(cleanCard ?? "", "lease_input_invalid", "lease inspection requires non-empty card and expectedPredecessor; check schedules.json and run drains schedule status")
  }
  const resolvedPaths = paths ?? leasePaths({ env })
  let auth
  try {
    auth = resolveAuthority({ paths: resolvedPaths, authority, host, env })
  } catch (error) {
    return holdLeaseResult(cleanCard, "keepers_config_invalid", `keepers.json is invalid (${error.keepersConfigInvalid}); fix keepers.json and run drains leases status`)
  }
  if (auth.kind !== "git") {
    return holdLeaseResult(cleanCard, "lease_authority_required", 'no shared Git lease repo is configured; set "repo" in keepers.json and run drains leases status')
  }
  let current
  try {
    current = readGitCardClaim({ repo: auth.repo, remote: auth.remote, card: cleanCard, env, spawn })
  } catch (error) {
    if (error?.leasesAuthorityUnavailable) {
      return holdLeaseResult(cleanCard, "lease_authority_unavailable", `lease authority unreachable (${error.leasesAuthorityUnavailable}); check the keepers.json repo remote and run drains leases status`)
    }
    return holdLeaseResult(cleanCard, "lease_authority_invalid", `lease ref holds corrupt claim data (${error.leasesAuthorityInvalid}); inspect refs/leases/* and run drains leases status`)
  }
  try {
    if (!current.exists) {
      return holdLeaseResult(cleanCard, "lease_missing", `no exclusive lease exists for ${cleanCard}; run drains leases take --card ${cleanCard} --owner ${expected}`)
    }
    const { claim, oid } = current
    const claimedMs = typeof claim.claimedAt === "string" ? Date.parse(claim.claimedAt) : NaN
    if (!isExactTrimmed(claim.owner) || !isExactTrimmed(claim.host) || !Number.isFinite(claimedMs) || claimedMs > now) {
      return holdLeaseResult(cleanCard, "lease_authority_invalid", `lease claim for ${cleanCard} has missing owner/host or invalid claimedAt; inspect refs/leases/* and run drains leases status`)
    }
    if (claim.transfer !== undefined) {
      const liveContext = buildLiveContext({ auth, fromToken: claim.transfer.fromToken, transferToken: oid, env, spawn })
      const assessment = evaluateTransfer(claim.transfer, claim.owner, claim.host, { card: cleanCard, liveContext })
      if (assessment.state === "transferring") {
        return holdLeaseResult(cleanCard, "transferring", `run drains leases accept --card ${cleanCard} --owner ${claim.transfer.toOwners[0]} --token ${oid} --effects <file> (handoff awaiting acceptance)`)
      }
      const codes = [...new Set(assessment.holds.map((h) => h.code))].join(", ")
      return holdLeaseResult(cleanCard, "transfer_held", `run drains leases handoff --card ${cleanCard} --owner ${claim.owner} --token ${oid} (held: ${codes})`)
    }
    if (claim.owner === expected) {
      if (claim.transferredFrom !== undefined && (!isPlainObject(claim.transferredFrom) || claim.transferredFrom.fromOwner === expected)) {
        return holdLeaseResult(cleanCard, "invalid_transfer_record", `lease claim for ${cleanCard} has a corrupt transferredFrom record; inspect drains leases status and repair refs/leases/*`)
      }
      return { state: "active", card: cleanCard, owner: claim.owner, leaseToken: oid }
    }
    if (claim.owner.toLowerCase() === expected.toLowerCase() || claim.transferredFrom === undefined) {
      return holdLeaseResult(cleanCard, "owner_mismatch", `card ${cleanCard} is owned by ${claim.owner}, not ${expected}, without a verified planned handoff; run drains leases status`)
    }
    const verified = verifyTransferredFromRecord({ claim, oid, card: cleanCard, expectedPredecessor: expected, now, auth, env, spawn })
    if (!verified.ok) {
      const fix = verified.code === "predecessor_mismatch"
        ? "run drains leases status and update schedules.json"
        : "inspect drains leases status and repair refs/leases/*"
      return holdLeaseResult(cleanCard, verified.code, `${verified.detail}; ${fix}`)
    }
    return { state: "cutover", card: cleanCard, owner: claim.owner, leaseToken: oid, cutover: verified.cutover }
  } finally {
    current.cleanup()
  }
}

