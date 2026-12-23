// What the flush does with the capture record (`capture-publish.js`): when one is due, whether the store takes it, and what is kept in
// `status.capture[<store>]` about it. `flush.js` calls this file at three seams (the early "nothing pending" return, the batch, the rejection read)
// and never decides anything about the record itself.
//
// Bookkeeping lives only in `status.capture[store]`, never in a delivered record, so an older Desk's flush ignores it. Its keys, all optional,
// and every value a fixed code, a number, a timestamp or a git blob sha (never a name, a count or a path):
//   blob         the sha of the record the default branch is known to hold (the empty record's is forgotten once it is there)
//   sent_at      when a record was last pushed
//   pr           the number of the pull request that carried it, until the default branch holds it or the store refuses it
//   sent_bytes   the exact record pushed in `pr` (counts of this machine's own store scope only), so an open pull request keeps carrying those bytes
//   sent_share   per host, the captured share (derived over capturable) of the record last pushed, kept after the record settles so a record whose share
//                moved by `SHARE_JUMP` or more is due now (a plain ratio between 0 and 1 per host name, never a count, or the code `not_counted` for a
//                host sent as not counted, so a switch between a share and not counted is due now too)
//   sent_rules   what the record in `pr` was to be judged by: this Desk's version and the store's `.github` tree sha
//   refused      the fixed code of the store's refusal that named the record; `refused_sha` and `refused_rules` are the record and the rules it answered
//   skipped      `store_not_ready`: the store's `capture.json` is not exactly `{"capture":1}`
//   invalid      `capture_invalid`: the record failed its own gate (a bug in the caller or the coverage); nothing is sent
//   check_unavailable  how many times in a row the store's own check could not read the record's commits (stale, not a refusal); cleared when a record settles
//   retry_after  written by an earlier Desk, which waited for it; ignored
//   dropped      `capture_dropped`: a push rebuilt the intake branch without the record and the default branch does not hold it, so it was not delivered
//                (`sent_at` is forgotten with it: the record is due again at the next flush, not after 20 hours); `dropped_at` is when that was seen
// Keys this file does not know are kept as they are.
//
// Due, with no network: coverage whose `ran_at` is a parsable time not in the future and under three days old (a failed pass leaves the earlier
// coverage in place, so it is used only while that holds; none, or a stale one, sends nothing and retracts nothing), a record
// (or the empty record that retracts one sent before) whose blob differs from `blob`, and either 20 hours since `sent_at` or a captured share (derived over derived + frozen + pending + not_seen) of any host named by both
// this record and the last one sent that differs by `SHARE_JUMP` (0.15) or more from the last one's (`sent_share`), or that is not counted in one of them and
// has a share in the other, so a corrected record replaces a wrong one at once. A record whose pull request is
// still open (`pr` is set while the flush has a batch it has not seen settled) is carried in every rebuild of the branch, so it is never dropped
// from the open pull request by an unrelated rebuild. Nothing else waits: a record that failed its own gate is judged again, and a store that was not
// ready is asked again, at the next flush. A refused record goes again at once under other rules, or in its turn when its bytes differ (`refusalStands`).
//
// The store's acceptance is read from its own file at the root of the default branch, `capture.json`, whose content is exactly the JSON object
// `{"capture":1}`: `GET repos/<store>/contents/capture.json?ref=<default branch>`, the file decoded from base64 and parsed as JSON, and the record goes
// only when the parsed value is an object whose only key is `capture` and whose value is the number 1. Anything else (no file, an error answer, not JSON,
// an extra key, another value) is `store_not_ready`. `factory.json` is deliberately not read or changed, so an older client's andon parser keeps working.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/` files.

import { EMPTY_RECORD, captureFor, isCaptureInvalid } from "./capture-publish.js"
import { CAPTURE_PATH, validateCaptureBytes } from "./capture-schema.js"
import { loopSlotFrom, triageRefreshFrom } from "./loop-slot.js"
import { gitBlobSha, readStatus, writeStatus } from "./outbox.js"
import { refusalAnswers, storeAcceptsContext } from "./context-capability.js"
import { deskFailure } from "../runtime/desk-failure.js"

const CAPTURE_FLAG = 1
const SEND_INTERVAL_MS = 20 * 60 * 60 * 1000
// A record whose captured share for any host differs by this much (a fraction, as the store's own alarm reads it) from the last record sent is due now, not after the 20 hours.
export const SHARE_JUMP = 0.15
// The `sent_share` value of a host the record sent as `{ "not_counted": true }`.
const NOT_COUNTED_SHARE = "not_counted"
const FRESH_MS = 3 * 24 * 60 * 60 * 1000
const NOT_READY = "store_not_ready"
const INVALID = "capture_invalid"
const DROPPED = "capture_dropped"
const DROP_UNCONFIRMED = "capture_drop_unconfirmed"

const SHA = /^[0-9a-f]{40}$/u
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const timeOf = (value) => (typeof value === "string" ? Date.parse(value) : Number.NaN)
const iso = (ms) => new Date(ms).toISOString()
const RECORD_KEYS = ["blob", "sent_at", "pr", "sent_rules", "refused", "refused_sha", "refused_rules", "skipped", "invalid", "retry_after", "check_unavailable", "sent_bytes", "dropped", "dropped_at", "sent_share", "loop_context", "loop_context_checked_at"]

/** The coverage the record may be built from: parsable `ran_at`, not in the future, under three days old; else null. */
function freshCoverage(status, nowMs) {
  const coverage = status?.coverage
  if (!isObject(coverage)) return null
  const ranAt = timeOf(coverage.ran_at)
  return Number.isFinite(ranAt) && ranAt <= nowMs && nowMs - ranAt < FRESH_MS ? coverage : null
}

/**
 * The captured share of each counted host of a record (`derived` over `derived + frozen + pending + not_seen`), as `{ host: share }`, and
 * `NOT_COUNTED_SHARE` for a host sent as `{ "not_counted": true }`; a host with nothing capturable, or an unreadable record, has none.
 */
export function sharesOf(bytes) {
  const shares = {}
  try {
    const hosts = JSON.parse(Buffer.from(bytes).toString("utf8"))?.hosts
    for (const [host, entry] of Object.entries(isObject(hosts) ? hosts : {})) {
      if (!isObject(entry)) continue
      if (entry.not_counted === true) {
        shares[host] = NOT_COUNTED_SHARE
        continue
      }
      const capturable = ["derived", "frozen", "pending", "not_seen"].reduce((sum, key) => sum + (Number.isSafeInteger(entry[key]) ? entry[key] : Number.NaN), 0)
      if (Number.isFinite(capturable) && capturable > 0) shares[host] = entry.derived / capturable
    }
  } catch {
    return {}
  }
  return shares
}

/**
 * Whether any host both records name has a share that differs by `SHARE_JUMP` or more, or is not counted in one and has a share in the other (what
 * the store can say about it changed). A host only one of them names, or one with nothing capturable, is not compared.
 */
function shareMoved(before, after) {
  return Object.entries(after).some(([host, share]) => {
    const was = before[host]
    if (typeof was === "number" && typeof share === "number") return Math.abs(share - was) >= SHARE_JUMP - 1e-9
    return (was === NOT_COUNTED_SHARE && typeof share === "number") || (typeof was === "number" && share === NOT_COUNTED_SHARE)
  })
}

// The shares of the record last pushed: kept as `sent_share`, else read from the bytes an open pull request carries; `null` when neither is there.
const lastShares = (cap) => (isObject(cap.sent_share) ? cap.sent_share : typeof cap.sent_bytes === "string" ? sharesOf(cap.sent_bytes) : null)

/** How many stores have `contribute: true`, a store counted once however its name is spelled and only when every spelling says so (as the sweep reads consent). */
export function contributingStores(stores) {
  const merged = new Map()
  for (const [name, entry] of Object.entries(stores)) merged.set(name.toLowerCase(), (merged.get(name.toLowerCase()) ?? true) && isObject(entry) && entry.contribute === true)
  return [...merged.values()].filter(Boolean).length
}

/** The record `cap` says was pushed, as `{ path, bytes, sha, empty }`, or `null` when no bytes were kept (state older than `sent_bytes`). */
export function sentRecord(cap, path) {
  if (typeof cap.sent_bytes !== "string") return null
  const bytes = Buffer.from(cap.sent_bytes, "utf8")
  return { path, bytes, sha: gitBlobSha(bytes), empty: cap.sent_bytes === EMPTY_RECORD }
}

const bookkeeping = (status, store) => (isObject(status?.capture) && isObject(status.capture[store]) ? status.capture[store] : {})

/**
 * `planCapture({ status, consent, store, intakeId, nowMs, mayBeOpen }) -> { work, due, carry, record, cap, invalid }`, from local state only.
 * `consent` is the `stores` map the flush read. `record` is `{ path, bytes (a Buffer), sha, capture: true, empty }` or null. `work` is true when
 * the flush has to go online for the record; `invalid` is true when the record failed its own gate (the caller records it).
 */
export function planCapture({ status, consent, store, intakeId, nowMs, mayBeOpen }) {
  const cap = bookkeeping(status, store)
  const none = { work: false, due: false, carry: false, record: null, cap, invalid: false }
  const coverage = freshCoverage(status, nowMs)
  if (coverage === null) return none
  const sentBefore = (typeof cap.blob === "string" && SHA.test(cap.blob)) || Number.isSafeInteger(cap.pr)
  const loop = loopSlotFrom(isObject(status?.loop) ? status.loop.health : null, nowMs,
    cap.loop_context === true ? { triageRefresh: triageRefreshFrom(status, { store, nowMs }) } : {})
  const made = captureFor(coverage, { store, intakeId, sentBefore, loop, contributing: contributingStores(consent) })
  if (isCaptureInvalid(made)) return { ...none, invalid: true }
  if (made === null || made.sha === cap.blob) return none
  const sentAt = timeOf(cap.sent_at)
  // A corrected record replaces a wrong one at once; a small change waits out the interval.
  const before = lastShares(cap)
  const due = !(sentAt <= nowMs && nowMs - sentAt < SEND_INTERVAL_MS) || (before !== null && shareMoved(before, sharesOf(made.bytes)))
  const carry = Number.isSafeInteger(cap.pr) && mayBeOpen === true
  const fresh = { path: made.path, bytes: Buffer.from(made.bytes, "utf8"), sha: made.sha, capture: true, empty: made.bytes === EMPTY_RECORD }
  if (due) return { work: true, due, carry, record: fresh, cap, invalid: false }
  // Not due by the clock, but the rules that refused the last record may have changed since: only the store can say.
  if (cap.refused !== undefined) return { work: true, due, carry, record: fresh, cap, invalid: false }
  // Not due: an open pull request carries exactly the bytes sent, never newer ones, so nothing is pushed to it inside the 20 hours.
  const kept = sentRecord(cap, made.path)
  const record = carry && kept !== null ? { ...fresh, ...kept } : null
  return { work: record !== null, due, carry, record, cap, invalid: false }
}

// The bookkeeping of `store` after `change(cap)`; an empty one is removed. Unknown keys stay.
async function update(env, store, change) {
  const status = await readStatus(env)
  const all = isObject(status.capture) ? status.capture : {}
  const next = change(bookkeeping(status, store))
  const { [store]: _old, ...others } = all
  await writeStatus(env, { capture: Object.keys(next).length === 0 ? others : { ...others, [store]: next } })
}

/** Enrich only a fresh snapshot after the actual default branch advertises compatibility. Carried bytes never change. */
export async function prepareCaptureContext(env, { client, store, ref, record, fresh, nowMs }) {
  if (!fresh || record.empty) return record
  const value = JSON.parse(record.bytes.toString("utf8"))
  if (!isObject(value.loop)) return record
  const ready = await storeAcceptsContext(client, store, ref, "loop_context")
  await update(env, store, (cap) => ({ ...cap, loop_context: ready, loop_context_checked_at: iso(nowMs) }))
  if (ready) value.loop.triage_refresh = triageRefreshFrom(await readStatus(env), { store, nowMs })
  else delete value.loop.triage_refresh
  value.loop = Object.fromEntries(Object.entries(value.loop).sort(([left], [right]) => left.localeCompare(right)))
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8")
  if (!validateCaptureBytes(bytes).ok) throw new Error(deskFailure({
    code: "capture_context_invalid", thing: "capture record", probably: "the capture record with its context settings does not pass the capture schema",
    look: "call desk_doctor and read its factory section", keepWorking: "the stored capture record was left as it was and the flush carries on without it",
    fix: "run the flush again; if it repeats, file the bug",
  }))
  return { ...record, bytes, sha: gitBlobSha(bytes) }
}

const without = (cap, keys) => Object.fromEntries(Object.entries(cap).filter(([key]) => !keys.includes(key)))
const SIGNALS = ["pr", "sent_bytes", "sent_rules", "refused", "refused_sha", "refused_rules", "skipped", "invalid", "retry_after", "dropped", "dropped_at"]
const SETTLED_CLEARS = [...SIGNALS, "check_unavailable"]

/**
 * The store's own check could not read the commits for the pull request that carried the record: one more in a row. The record is not blamed
 * (it goes again in its turn), but a store that keeps failing must show, so the count is kept (`check_unavailable`) and `retentionLines` reads it. A delivery that settles clears it.
 */
export const saveCheckUnavailable = (env, store) => update(env, store, (cap) => ({ ...cap, check_unavailable: (Number.isSafeInteger(cap.check_unavailable) ? cap.check_unavailable : 0) + 1 }))

/** The record failed its own gate: only the fixed code is kept. */
export const saveInvalid = (env, store) => update(env, store, (cap) => ({ ...without(cap, ["skipped", "retry_after"]), invalid: INVALID }))

/** The store's refusal named the record: the code, the record and the rules it was judged by; the pull request that carried it is closed. */
export const saveRefused = (env, store, code) => update(env, store, (cap) => ({
  ...without(cap, SIGNALS), refused: code, refused_sha: sentRecord(cap, "")?.sha ?? null, refused_rules: cap.sent_rules ?? null,
}))

/** Whether the store's refusal was given under other rules than `rules`, or by an older Desk, so it says nothing about a record sent now. */
export const refusalOutdated = (cap, rules) => cap.refused !== undefined && !refusalAnswers(cap.refused_rules, rules)

/** Whether the store's refusal still answers this record: the same bytes, under the same rules. */
export const refusalStands = (cap, item, rules) => cap.refused !== undefined && refusalAnswers(cap.refused_rules, rules) && cap.refused_sha === item.sha

/** The store's `capture.json` does not say `{"capture":1}`: nothing is sent, and the next flush asks again. */
export const saveNotReady = (env, store) => update(env, store, (cap) => ({ ...without(cap, ["invalid", "retry_after"]), skipped: NOT_READY }))

const sentShare = (bytes) => {
  const shares = sharesOf(bytes)
  return Object.keys(shares).length === 0 ? {} : { sent_share: shares }
}

/** The record was pushed in pull request `pr`. */
export const saveSent = (env, store, item, pr, nowMs) => update(env, store, (cap) => ({ ...without(cap, [...SIGNALS, "sent_share"]), pr, sent_rules: item.rules, sent_bytes: item.bytes.toString("utf8"), ...sentShare(item.bytes), sent_at: item.fresh === false ? cap.sent_at : iso(nowMs) }))

/** The default branch holds the record's bytes (`sha`); an empty record that is there is forgotten, with everything else kept about the delivery. */
export const saveSettled = (env, store, item) => update(env, store, (cap) => (item.empty ? without(cap, [...RECORD_KEYS]) : { ...without(cap, SETTLED_CLEARS), blob: item.sha }))

/**
 * A push rebuilt the intake branch without the record, and the default branch does not hold it: the record was not delivered. Nothing is pending for it
 * any more (a later refusal of that pull request is not the record's), the reason is kept (`dropped`, `dropped_at`), and `sent_at` is forgotten so the
 * record is due at the next flush instead of 20 hours after it was lost. Without kept bytes (`confirmed: false`) the drop cannot be checked against what
 * was sent (the record may have landed), so it is named `capture_drop_unconfirmed`, never raised as a finding, and `sent_at` stays so the 20 hours still apply.
 */
export const saveDropped = (env, store, nowMs, { confirmed }) => update(env, store, (cap) => ({ ...without(cap, confirmed ? ["pr", "sent_bytes", "sent_rules", "sent_at", "sent_share"] : ["pr", "sent_bytes", "sent_rules"]), dropped: confirmed ? DROPPED : DROP_UNCONFIRMED, dropped_at: iso(nowMs) }))

/** An empty record with nothing on the default branch to retract: forgotten. */
export const saveForgotten = (env, store) => update(env, store, (cap) => without(cap, RECORD_KEYS))

/**
 * What a settled lookup (`landed(item)`, the default branch's blob at the item's path, `undefined` for none) means for the record `item`:
 * `"settled"` (the bytes are there), `"forget"` (an empty record with nothing to retract) or `"send"`. A listing that cannot say sends.
 */
export function judge(item, found, { pending = false } = {}) {
  if (found === item.sha) return "settled"
  // An empty record with nothing to retract on the default branch is forgotten, unless an open pull request still holds the earlier record: it is replaced.
  return item.empty && found === undefined && !pending ? "forget" : "send"
}

/** Whether the store's default branch holds a `capture.json` that is exactly `{"capture":1}`; see the header. `client` is the flush's client. */
export async function storeAcceptsCapture(client, store, branch) {
  const answer = await client.api("GET", `repos/${store}/contents/capture.json?ref=${encodeURIComponent(branch)}`)
  if (answer.status !== 200 || !isObject(answer.json) || answer.json.encoding !== "base64" || typeof answer.json.content !== "string") return false
  try {
    const config = JSON.parse(Buffer.from(answer.json.content, "base64").toString("utf8"))
    return isObject(config) && Object.keys(config).join() === "capture" && config.capture === CAPTURE_FLAG
  } catch {
    return false
  }
}

/** The blob sha at each `capture/<name>` of a tree, read through `read(treeSha) -> Map(name -> { type, sha })`. */
export async function captureOnBranch(read, treeSha) {
  const blobs = new Map()
  const dir = (await read(treeSha)).get("capture")
  if (dir?.type !== "tree") return blobs
  for (const [name, entry] of await read(dir.sha)) {
    if (entry.type === "blob" && CAPTURE_PATH.test(`capture/${name}`)) blobs.set(`capture/${name}`, entry.sha)
  }
  return blobs
}

/** The store's own check could not read the commits: its infrastructure failed, not the record. Never the record's refusal. */
export const CHECK_UNAVAILABLE = "capture_check_unavailable"

/**
 * Whether a refusal `code` names the record: a `capture_` code (but not `capture_check_unavailable`, a failure of the store's own check, which is
 * stale like a conflict: the next batch goes again), or any code that is not a stale one (`stale`) on the pull request that carried the
 * record (`onRecordedPr`). The store's own validator may refuse the record with the plain schema codes facts use, so on that pull request the
 * facts are not blamed: they go again without the record, and a real facts error is refused (and quarantined) on the next pull request.
 */
export const namesRecord = (code, { onRecordedPr, stale }) => (code.startsWith("capture_") && code !== CHECK_UNAVAILABLE) || (onRecordedPr && !stale.has(code))
