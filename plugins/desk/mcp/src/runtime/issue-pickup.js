import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { asStep, claimIn, claimState, CLAIM_SEAMS } from "../factory/run-claim.js"
import { foldPath } from "./native-path.js"
import { readStates, savePolled, updateStates } from "./poll-state.js"
import { journalGitFailure, openPinnedJournal, validateJournalBinding } from "./relay-journal.js"
import { validSnapshot } from "./issue-snapshot.js"
import { HOLD_ACTION, HOLD_SOURCE, holdText, liveReviews, REVIEW, REVIEW_ACTION, REVIEW_ONLY, reviewKeys, reviewReason, setReviews, validHoldKey, validTimes, validWaits } from "./issue-waits.js"

const SCHEMA = "desk.issue-pickup/1"
const FENCED_SCHEMA = "desk.issue-pickup/2"
const cardOf = repo => `issue-pickup:github.com/${repo.toLowerCase()}`
const hash = value => createHash("sha256").update(value).digest("hex")
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const invalid = () => Object.assign(new Error("Check the pickup journal’s origin, verified history and issue records, then run drains poll again. No work was offered."), { code: "drains_pickup_journal_invalid" })
const inventoryDeferred = () => Object.assign(new Error("Wait for the next poll to continue the initial issue inventory."), { code: "drains_issues_deferred" })
const isMap = value => value && typeof value === "object" && !Array.isArray(value)
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const commentId = id => Number.isSafeInteger(id) && id > 0
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
const pickupKey = value => typeof value === "string" && /^pickup-[a-f0-9]{64}$/u.test(value)
const moment = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
const terminal = new Set(["ended-after-delivery", "closed-before-delivery"])

export function validPickupOperation(value) {
  if (!isMap(value) || !pickupKey(value.pickupId) || typeof value.worker !== "string" || !/^[\w.:-]{1,256}$/u.test(value.worker)) return false
  const common = ["action", "pickupId", "worker"]
  switch (value.action) {
    case "bind": return Object.keys(value).every(key => common.includes(key))
    case "successor": return terminal.has(value.outcome) && Object.keys(value).every(key => [...common, "outcome"].includes(key))
    case "posting-refused": return moment(value.refusedAt) && (value.retryAt === undefined || (moment(value.retryAt) && value.retryAt > value.refusedAt)) &&
      Object.keys(value).every(key => [...common, "refusedAt", "retryAt"].includes(key))
    default: return false
  }
}
// Carry the job across observers without putting logins, label text or referenced repositories in Git.
const newsKind = why => /^(?:new issue|title or body edited|changed during initial inventory|reopened|comment \d+|assigned|unassigned|labeled|unlabeled|cross-reference)(?= |$)/u.exec(why)?.[0] ?? "issue changed"

export function validatePickup(drain, at, bad) {
  if (drain.session !== undefined) throw bad(`${at} must have either pickupJournal or session`)
  if (!/^[\w-]+\/[\w-][\w.-]*$/u.test(drain.repo) || !/^[\w-]+$/u.test(drain.account ?? "")) throw bad(`${at} needs an owner/name repository and an explicit account for shared pickup`)
  validateJournalBinding(drain.pickupJournal, `${at}.pickupJournal`, bad)
  if (!drain.pickupJournal.trustedCommit) throw bad(`${at}.pickupJournal.trustedCommit must name the latest independently verified journal commit`)
}

function pickupPin(drain) {
  const { origin, initialCommit } = drain.pickupJournal
  return hash(JSON.stringify([cardOf(drain.repo), origin, initialCommit, drain.account.toLowerCase()]))
}

const pickupPolicy = drain => hash(JSON.stringify([drain.account.toLowerCase(), drain.ignoredBodyTrailers, drain.ignoredLabels, drain.ignoreLabels, drain.ignoreComments]))

export const seedField = value => hash(value.toLowerCase())
export const seedRevision = (issue, content) => ({
  id: issue.id, updatedAt: issue.updated_at, comments: issue.comments, titleHash: hash(issue.title), digest: content,
  labels: issue.labels.map(label => seedField(label.name ?? label)).sort(),
  assignees: issue.assignees.map(user => seedField(user.login)).sort(),
})

const validContent = value => timestamp(value?.updatedAt) && digest(value.titleHash) && /^[a-f0-9]{16}$/u.test(value.digest)
const validSeedRevision = value => Number.isSafeInteger(value?.id) && value.id > 0 && validContent(value) &&
  Number.isSafeInteger(value.comments) && value.comments >= 0 &&
  Array.isArray(value.labels) && value.labels.every(digest) && Array.isArray(value.assignees) && value.assignees.every(digest) &&
  (value.unlisted === undefined || value.unlisted === true) &&
  (value.held === undefined || (validContent(value.held) && validSnapshot(value.held.snapshot) &&
    value.held.snapshot.issueId === value.id && Date.parse(value.held.updatedAt) >= Date.parse(value.updatedAt)))

export const validSeedWindow = window => timestamp(window?.from) && timestamp(window.through) && Date.parse(window.from) <= Date.parse(window.through)

function validRecord(record, card, policy) {
  if (![SCHEMA, FENCED_SCHEMA].includes(record?.schema) || record.card !== card || !isMap(record.seen) || !isMap(record.issues)) return false
  if (record.seeded === false && record.seedRemaining === undefined) return record.schema === SCHEMA && Object.keys(record).length === 5 && !Object.keys(record.seen).length && !Object.keys(record.issues).length
  if (record.postingRetryAt !== undefined && (record.schema !== FENCED_SCHEMA || !moment(record.postingRetryAt))) return false
  if (record.policy !== policy || !validSeedWindow(record.seedWindow)) return false
  if (record.reviewed !== undefined && (!isMap(record.reviewed) ||
    !Object.entries(record.reviewed).every(([key, times]) => /^[1-9]\d*$/u.test(key) && validTimes(times)))) return false
  if (record.reviewOffers !== undefined && (!isMap(record.reviewOffers) ||
    !Object.entries(record.reviewOffers).every(([key, offers]) => /^[1-9]\d*$/u.test(key) && isMap(offers) && Object.entries(offers).every(([time, at]) =>
      record.reviewed?.[key]?.includes(time) && Number.isSafeInteger(at))))) return false
  if (record.seeded === false) {
    if (Object.keys(record.issues).length || !isMap(record.seedRemaining) ||
        !Object.entries(record.seedRemaining).every(([key, entry]) => /^[1-9]\d*$/u.test(key) && !record.seen[key] && validSeedRevision(entry))) return false
  } else if (record.seeded !== true || record.seedRemaining !== undefined) return false
  return Object.entries(record.seen).every(([number, value]) => /^[1-9]\d*$/u.test(number) && validContent(value) &&
    (value.pickupWorkers === undefined || (record.schema === FENCED_SCHEMA && Array.isArray(value.pickupWorkers) &&
      value.pickupWorkers.every(digest))) &&
    (value.pickupNews === undefined || (record.schema === FENCED_SCHEMA && digest(value.pickupNews?.change) &&
      typeof value.pickupNews.why === "string" && value.pickupNews.why === newsKind(value.pickupNews.why))) &&
    (value.lookAgain === undefined || validWaits(value.lookAgain)) &&
    (value.priorClaim === undefined || (!record.issues[number] && commentId(value.priorClaim))) &&
    (value.goneAt === undefined || Number.isFinite(value.goneAt)) &&
    (value.change === undefined || digest(value.change)) && validSnapshot(value.snapshot) &&
    (value.seedPending === undefined || (value.seedPending === true && digest(value.change) && !record.issues[number]))) &&
    Object.entries(record.issues).every(([number, value]) => timestamp(value?.updatedAt) && timestamp(value.offeredAt) && digest(value.owner) &&
      (value.worker === undefined || (record.schema === FENCED_SCHEMA && digest(value.worker))) &&
      (value.dispatchChange === undefined || (record.schema === FENCED_SCHEMA && digest(value.dispatchChange))) &&
      (value.dispatchReviews === undefined || (record.schema === FENCED_SCHEMA && Array.isArray(value.dispatchReviews) &&
        value.dispatchReviews.every(item => validHoldKey(item) || validTimes([item])))) &&
      (value.ancestorReceipt === undefined || (record.schema === FENCED_SCHEMA && value.ancestorReceipt === true && value.status !== "unconfirmed")) &&
      (value.previousOwners === undefined || (record.schema === FENCED_SCHEMA && Array.isArray(value.previousOwners) &&
        value.previousOwners.every(item => digest(item?.owner) && timestamp(item.offeredAt)))) &&
      (value.news === undefined || value.news === newsKind(value.news)) &&
      (value.priorClaim === undefined || (value.status === "unconfirmed" && commentId(value.priorClaim))) &&
      (value.lookAgain === undefined || (validTimes(value.lookAgain) && value.lookAgain.every(time => record.reviewed?.[number]?.includes(time)))) &&
      (value.endedHolds === undefined || (Array.isArray(value.endedHolds) && value.endedHolds.length && value.endedHolds.every(validHoldKey))) &&
      digest(record.seen[number]?.change) && Date.parse(record.seen[number].updatedAt) >= Date.parse(value.updatedAt) &&
      (value.status === "unconfirmed" || (["claimed", "answered"].includes(value.status) && commentId(value.commentId))))
}

function validateWrite(record, card, policy) {
  if (!validRecord(record, card, policy)) throw invalid()
  // The journal reads record.json through a 1 MiB Git output buffer, including its final newline.
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > 1024 * 1024) {
    throw Object.assign(new Error("Keep the current journal and reconcile outstanding pickups before changing delivery. This snapshot exceeds the 1 MiB journal limit."), { code: "drains_pickup_journal_full" })
  }
}

// A clone's private ref alone cannot detect a switch to a different clone that only saw a stale backup.
function observerHistory(file, drain, continuation) {
  const pin = pickupPin(drain)
  const key = drain.repo.toLowerCase()
  const update = apply => updateStates(`${file}.pickup-heads.json`, (heads, broken) => {
    const saved = heads[key]
    if (broken || (saved !== undefined && (saved?.pin !== pin || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(saved.head)))) throw invalid()
    return apply(heads, saved?.head)
  }, { create: true })
  let verified = update((_, head) => ({ result: head }))
  if (continuation && !verified) throw invalid()
  return {
    get head() { return verified },
    remember(head) {
      const ok = update((heads, prior) => {
        if (prior !== verified && prior !== head) return { result: false }
        heads[key] = { pin, head }
        return { write: prior !== head, result: true }
      })
      if (ok) verified = head
      return ok
    },
  }
}

export async function openPickupJournal(drain, env, continuation, stateFile, signal) {
  const card = cardOf(drain.repo)
  const policy = pickupPolicy(drain)
  const history = observerHistory(stateFile, drain, continuation)
  const { current, seed, journal } = await openPinnedJournal(drain.pickupJournal, card, env, continuation, invalid, history, signal)
  if (!validRecord(seed, card, policy) || seed.seeded || seed.seedRemaining || !validRecord(current, card, policy)) throw invalid()
  return { current, journal, policy }
}

// Only a digest travels through the shared journal. Another observer using the same login cannot take over an uncertain offer.
const marker = (token, kind) => `<!-- ouro-drain-status -->\n<!-- ouro-pickup ${token} ${kind} -->`
export function readPickupReceipt(entry, comments, account, recoverThrough) {
  const confirmed = entry?.status !== "unconfirmed"
  if (confirmed && !Number.isFinite(recoverThrough)) return
  for (const comment of comments) {
    if (confirmed && (comment.id !== entry.commentId || Date.parse(comment.updated_at) > recoverThrough)) continue
    if (comment.user?.login?.toLowerCase() !== account.toLowerCase() || !Number.isSafeInteger(comment.id) || comment.id <= 0 ||
        !timestamp(comment.updated_at) || Date.parse(comment.updated_at) < Date.parse(entry.updatedAt)) continue
    const body = comment.body?.replace(/\r\n/gu, "\n").trim()
    const match = body?.match(/\n<!-- ouro-drain-status -->\n<!-- ouro-pickup ([0-9a-f-]{36}) (claim|answer) -->$/u)
    const markedOwner = match && hash(match[1])
    if (markedOwner && [entry, ...(entry.previousOwners ?? [])].some(({ owner, offeredAt }) =>
      markedOwner === owner && Date.parse(comment.updated_at) >= Math.floor(Date.parse(offeredAt) / 1000) * 1000) &&
      body.slice(0, match.index).replace(/<!--[\s\S]*?-->/gu, "").trim()) {
      const status = match[2] === "claim" ? "claimed" : "answered"
      if (confirmed) return status === entry.status ? Date.parse(comment.updated_at) : undefined
      entry.status = status
      entry.commentId = comment.id
      if (markedOwner !== entry.owner) entry.ancestorReceipt = true
      delete entry.priorClaim
      return Date.parse(comment.updated_at)
    }
  }
}

export const sameIssueTitle = (before, title) => before.titleHash === hash(title)
export const isFencedPickup = entry => entry?.status === "unconfirmed" && Boolean(entry.worker || entry.previousOwners)
export const pickupNews = (change, why) => ({ change, why: newsKind(why) })
const sharedMarker = ({ title, ...seen }) => ({ ...seen, titleHash: title === undefined ? seen.titleHash : hash(title) })
const noOffer = state => ({ state, observation: { cycle: "failed" } })
const observerPaths = paths => ["--config", path.resolve(paths.config), "--state", path.resolve(paths.state)]
const receiptResume = ({ drain, paths }, number) => ["poll", "--pickup-receipts", "--resume", `${drain.repo}#${number}`, ...observerPaths(paths)]
const publicState = ({ issues, seen }, attempts, context) => Object.entries(issues).map(([number, issue]) => {
  const { owner, news, worker, previousOwners, dispatchChange, dispatchReviews, ancestorReceipt, ...entry } = issue
  const attempt = attempts[number]
  if (attempt?.receipt && owns(attempt, issue)) {
    entry.runnerSave = pending(attempt) ? "pending" : "saved"
    if (seen[number].goneAt === undefined && seen[number].change === attempt.change) entry.resume = receiptResume(context, number)
  }
  return { number: Number(number), ...entry }
})

// The local winner's token never goes in an argv. Bind the exact offer to this observer and its trusted launcher,
// not to the disposable release which happened to print it. Never execute a command read from state.
function pickupId({ drain, paths, command }, attempt, body) {
  const { clone, trustedCommit } = drain.pickupJournal
  const scope = [paths.config, paths.state, clone, ...command].map(file => foldPath(path.resolve(file)))
  return `pickup-${hash(JSON.stringify([scope, pickupPin(drain), trustedCommit, pickupPolicy(drain), attempt.token, attempt.change, attempt.event, body]))}`
}

function receiptOffer(context, attempt) {
  const { drain: { repo }, paths, command } = context
  const { id, body, saved } = attempt.receipt
  if (attempt.offered !== true || typeof saved !== "boolean" || id !== pickupId(context, attempt, body)) throw invalid()
  const ack = [...command, "ack", "--repo", repo, "--wake", id, ...observerPaths(paths)]
  return { repo, ...attempt.event, ...body, pickupId: id, ack }
}

const pending = attempt => attempt.receipt?.saved === false
const owns = (attempt, entry) => entry?.owner === hash(attempt.token) && entry.status === "unconfirmed" && entry.updatedAt === attempt.event.updatedAt

// Admission precedes release. Only the winner can see whether it offered a manual pickup or its runner saved one.
const pickupDelivered = (attempt, entry) => attempt?.offered && owns(attempt, entry) && !pending(attempt)

export function holdDelivery(attempt, entry) {
  if (entry?.status !== "unconfirmed" || !entry.endedHolds) return
  if (!attempt || !owns(attempt, entry)) return "unknown"
  return pickupDelivered(attempt, entry) ? "offered" : "pending"
}

export function retryPickupReview(attempt, entry, cutoff) {
  if (!pickupDelivered(attempt, entry)) return false
  return (attempt.receipt?.savedAt ?? attempt.releasedAt ?? Date.parse(entry.offeredAt)) <= cutoff
}

const refused = reason => ({ ok: false, changed: false, reason })
const unverified = () => refused("unverified")
const stale = () => refused("stale_or_wrong_observer")

function localOffer(context, state, key) {
  const attempt = state.pickupAttempts[key]
  const status = state.pickupState.find(entry => entry.number === attempt.event.number)
  if (String(attempt.event.number) !== key || state.seen[key].change !== attempt.change || status.status !== "unconfirmed" ||
      status.updatedAt !== attempt.event.updatedAt || status.runnerSave !== (pending(attempt) ? "pending" : "saved") ||
      Object.values(state.pickupAttempts).filter(other => other.receipt?.id === attempt.receipt.id).length !== 1) throw invalid()
  return receiptOffer(context, attempt)
}

/** A save applies to exactly one verified local offer. It cannot update the shared claim or select a worker. */
export async function ackPickup({ paths, repo, wake, session, error, now, configured, openPickup, env, command }) {
  try {
    if (session !== undefined || error !== undefined || !paths.config) return unverified()
    const drain = configured()
    const prior = readStates(paths.state)[repo]
    if (!drain?.pickupJournal || prior?.pickupPin !== pickupPin(drain)) return unverified()
    const match = Object.entries(prior.pickupAttempts).find(([, attempt]) => attempt.receipt?.id === wake)
    if (!match) return stale()
    const [key, attempt] = match
    const context = { drain, paths, command }
    localOffer(context, prior, key)
    const { current } = await openPickup(drain, env, true, paths.state)
    if (!owns(attempt, current.issues[key]) || current.seen[key].goneAt !== undefined) return stale()
    if (current.seen[key].change !== attempt.change) return unverified()
    return updateStates(paths.state, states => {
      const state = states[repo]
      if (!same(configured(), drain) || state.pickupPin !== prior.pickupPin || localOffer(context, state, key).pickupId !== wake) return { result: unverified() }
      if (state.pickupAttempts[key].receipt.saved) return { result: { ok: true, changed: false, reason: "already_saved" } }
      state.pickupAttempts[key].receipt.saved = true
      if (attempt.event.lookAgain) state.pickupAttempts[key].receipt.savedAt = now
      state.pickupState.find(entry => entry.number === attempt.event.number).runnerSave = "saved"
      return { write: true, result: { ok: true, changed: true, reason: "saved" } }
    })
  } catch { return unverified() }
}

const heldBack = (code, reason) => Object.assign(new Error(reason), { code })
const obsolete = reason => heldBack("drains_pickup_obsolete", reason)
const otherSettings = () => heldBack("drains_pickup_changed", "The drain settings are missing or differ from the ones it was saved under. Restore the original config, state path, account, filters and pickupJournal before any other poll, then check it again.")
const RECEIPT_POLL = "Run an ordinary poll --pickup-receipts and dispatch only what it offers."

function postingPaused(current, now) {
  if (current.postingRetryAt > now) {
    const retryAt = new Date(current.postingRetryAt).toISOString()
    throw Object.assign(heldBack("drains_pickup_posting_paused", `Wait until ${retryAt}, then run the same pickup check. GitHub refused issue posts.`), { retryAt })
  }
}

function successorEvent(event, seen, drain, reviewed, now, entry = event) {
  const waits = seen.lookAgain
  const extra = [
    ...(waits?.holds ?? []).filter(part => !part.offered && drain.endedHolds?.includes(part.key)).map(part => part.key),
    ...(waits?.times ?? []).filter(time => Date.parse(time) <= now && !reviewed?.includes(time)),
  ]
  const live = [...new Set([...liveReviews([...reviewKeys(event), ...reviewKeys(entry)], waits), ...extra])]
  const next = { ...event, why: seen.pickupNews?.why ?? event.why }
  if (reviewReason(next.why) && !live.length) return
  setReviews(next, live)
  return next
}

/**
 * Check only the named issue. Do not run a regular poll: even a discarded result can consume another admission.
 * Every poll writes the shared journal or local state, so afterwards compare only what decides this pickup.
 */
export async function checkPickup({ drain, key, state, paths, command, env, configured, openPickup, checkIssue, claimedSince, signal, now }) {
  // An ordinary poll drops the saved pickups of a drain missing from the config, so never suggest one here.
  if (!drain?.pickupJournal) throw otherSettings()
  const attempt = state?.pickupAttempts?.[key]
  if (!attempt?.receipt) {
    throw heldBack("drains_pickup_not_saved", `This observer has no saved pickup for it. A newer change or a claim may have replaced it. ${RECEIPT_POLL}`)
  }
  if (attempt.successorOf && pending(attempt)) {
    throw heldBack("drains_pickup_not_saved", "Retry the same successor operation to recover the offer, then save and acknowledge it before rechecking.")
  }
  const context = { drain, paths, command }
  if (state.pickupPin !== pickupPin(drain) || attempt.receipt.id !== pickupId(context, attempt, attempt.receipt.body)) {
    throw otherSettings()
  }
  const read = async () => {
    signal.throwIfAborted()
    return openPickup(drain, env, true, paths.state, signal)
  }
  const { current } = await read()
  postingPaused(current, now)
  signal.throwIfAborted()
  const seen = current.seen[key]
  if (!owns(attempt, current.issues[key])) throw obsolete(`A newer change or a claim replaced this pickup. ${RECEIPT_POLL}`)
  if (seen.goneAt !== undefined) throw obsolete("The issue is closed or gone, so there is nothing to dispatch. If it reopens, an ordinary poll offers it as a new pickup.")
  if (seen.change !== attempt.change) throw obsolete(`The issue changed after this pickup was offered. ${RECEIPT_POLL}`)
  // A poll that lost this pickup to another observer leaves local state that no longer matches it, so read the journal first.
  const offer = localOffer(context, state, key)
  const checkComments = async (latest = current, journal, policy) => {
    const observed = await checkIssue(seen)
    const settled = structuredClone(latest.issues[key])
    if (readPickupReceipt(settled, observed.comments, drain.account) !== undefined) {
      signal.throwIfAborted()
      if (journal && same(drain, configured())) {
        const next = { ...latest, issues: { ...latest.issues, [key]: settled } }
        validateWrite(next, current.card, policy)
        await journal.swap(latest, next)
      }
      throw obsolete(`A marked claim or answer arrived. ${RECEIPT_POLL}`)
    }
    if (observed.snapshot.proof !== seen.snapshot.proof) throw heldBack("drains_pickup_unverified", "Run the next ordinary pickup poll to verify the changed issue before dispatch.")
    if (await claimedSince(attempt.event, observed.comments)) {
      throw heldBack("drains_pickup_claimed", "Start no worker: somebody has claimed the issue since this news. Check it again later. The pickup can go out once that claim is released, or two hours after it was last renewed.")
    }
  }
  if (!isFencedPickup(current.issues[key])) await checkComments()
  const shared = ({ issues, seen, reviewed, postingRetryAt }) => [issues[key], seen[key], reviewed?.[key], postingRetryAt]
  const local = entry => {
    const listed = entry?.pickupState?.find(item => item.number === attempt.event.number)
    const known = entry?.seen?.[key]
    return [entry?.pickupPin, entry?.pickupAttempts?.[key], known?.change, known?.goneAt, listed?.status, listed?.updatedAt, listed?.runnerSave]
  }
  const { current: latest, journal, policy } = await read()
  let moved = !same(shared(current), shared(latest))
  let final = latest
  let finalJournal = journal
  // Bracket the issue read with journal reads so a peer's newly recorded pause also fences dispatch.
  if (!moved && isFencedPickup(current.issues[key])) {
    await checkComments(latest, journal, policy)
    const finished = await read()
    final = finished.current
    finalJournal = finished.journal
    postingPaused(final, now)
    moved = !same(shared(latest), shared(final))
  }
  if (moved || !same(drain, configured()) || !same(local(state), local(readStates(paths.state)[drain.repo]))) {
    throw heldBack("drains_pickup_moved", "This pickup or the drain settings changed during the check. Check it again.")
  }
  if (!attempt.successorOf) return { offer }
  const dispatch = successorEvent(attempt.event, seen, drain, final.reviewed?.[key], now, final.issues[key])
  if (!dispatch) throw obsolete("No review parts remain. Do not send the saved pickup.")
  if (final.issues[key].worker) {
    const next = dispatchRecord(final, key, dispatch)
    if (!same(final, next)) {
      signal.throwIfAborted()
      validateWrite(next, current.card, policy)
      if (!await finalJournal.swap(final, next)) throw heldBack("drains_pickup_moved", "Run the same pickup check again. The journal changed before dispatch.")
      signal.throwIfAborted()
    }
  }
  return { offer, dispatch: { why: dispatch.why, lookAgain: dispatch.lookAgain, endedHolds: dispatch.endedHolds,
    message: pickupBody(context, dispatch, attempt.token).message } }
}

function dispatchRecord(record, key, event) {
  const { dispatchChange, dispatchReviews, ...entry } = record.issues[key]
  const change = record.seen[key].pickupNews?.change
  const reviews = reviewKeys(event)
  return { ...record, issues: { ...record.issues, [key]: {
    ...entry, ...(change && { dispatchChange: change }), ...(reviews.length && { dispatchReviews: reviews }),
  } } }
}

/** Only a trusted runner reports the state of the exact worker it durably bound. Issue text never supplies that evidence. */
export async function operatePickup({ drain, key, states, paths, command, env, configured, openPickup, checkIssue, signal, now, operation }) {
  if (!validPickupOperation(operation)) throw heldBack("drains_pickup_unverified", "Pass a valid bind, posting-refused, or successor operation to the pickup check. Nothing was changed.")
  if (!drain?.pickupJournal) throw otherSettings()
  const { repo } = drain
  const state = states[repo]
  const pin = pickupPin(drain)
  if (state?.pickupPin !== undefined && state.pickupPin !== pin) throw otherSettings()
  const context = { drain, paths, command, pickupReceipts: true, now }
  const { current, journal, policy } = await openPickup(drain, env, Boolean(state?.pickupPin), paths.state, signal)
  const entry = current.issues[key]
  const seen = current.seen[key]
  const { action, pickupId, worker } = operation
  const binding = hash(JSON.stringify([pickupId, worker]))
  const attempt = state?.pickupAttempts?.[key]
  const draft = attempt?.replacement ?? attempt
  const recovering = action === "successor" && draft?.successorOf === binding && owns(draft, entry)
  const retry = heldBack("drains_pickup_moved", "The journal or observer state changed. Keep the saved operation and run the same pickup check again.")
  const exact = heldBack("drains_pickup_wrong_worker", "This pickup is not bound to that worker or has already moved. Check pickup status; do not start a worker.")
  const guard = () => {
    signal.throwIfAborted()
    if (!same(drain, configured())) throw otherSettings()
  }
  const swap = async (issues, fields = {}) => {
    guard()
    const next = { ...current, schema: FENCED_SCHEMA, issues, ...fields }
    validateWrite(next, current.card, policy)
    if (!await journal.swap(current, next)) throw retry
    guard()
    return next
  }
  if (action === "posting-refused") {
    if (!seen?.pickupWorkers?.includes(binding) || operation.refusedAt > now) throw exact
    const retryAt = Math.max(current.postingRetryAt ?? 0, operation.refusedAt + 15 * 60_000, operation.retryAt ?? 0)
    if (retryAt !== current.postingRetryAt) await swap(current.issues, { postingRetryAt: retryAt })
    return { status: "posting-paused", retryAt: new Date(retryAt).toISOString() }
  }
  if (entry?.status !== "unconfirmed") throw exact
  if (action === "bind") {
    if (!attempt?.receipt?.saved || attempt.receipt.id !== pickupId || !owns(attempt, entry) || (entry.worker && entry.worker !== binding)) throw exact
    localOffer(context, state, key)
  } else if (!recovering && entry.worker !== binding) throw exact
  if (seen.goneAt !== undefined) throw obsolete("The issue is closed or gone. Do not start a worker.")
  const observed = await checkIssue(seen)
  const settled = structuredClone(entry)
  if (readPickupReceipt(settled, observed.comments, drain.account) !== undefined) {
    await swap({ ...current.issues, [key]: settled })
    return { status: settled.status, commentId: settled.commentId }
  }
  if (seen.snapshot.proof !== observed.snapshot.proof || observed.issue.state !== "open") {
    throw heldBack("drains_pickup_unverified", "The issue changed. Run an ordinary pickup poll to verify it, then recheck the saved operation.")
  }
  postingPaused(current, now)
  guard()
  if (action === "bind") {
    if (attempt.successorOf && !successorEvent(attempt.event, seen, drain, current.reviewed?.[key], now, entry)) throw obsolete("No review parts remain. Do not send the saved pickup.")
    if (!entry.worker) await swap({ ...current.issues, [key]: { ...entry, worker: binding } },
      { seen: { ...current.seen, [key]: { ...seen, pickupWorkers: [...(seen.pickupWorkers ?? []), binding] } } })
    else if (!same(await journal.read(), current)) throw retry
    guard()
    return { status: "worker-bound" }
  }
  if (recovering && draft.offered) {
    if (!same(await journal.read(), current)) throw retry
    guard()
    if (!same(readStates(paths.state)[repo]?.pickupAttempts?.[key], draft)) throw retry
    return pending(draft) ? { status: "successor-authorized", offer: localOffer(context, state, key), next: receiptResume(context, key) }
      : { status: "successor-already-offered", next: receiptResume(context, key) }
  }

  const save = (before, after) => {
    if (savePolled(paths.state, before, { [repo]: after }, undefined, { partial: true }).moved.has(repo)) throw retry
    return { ...before, [repo]: after }
  }
  let candidate = (recovering || (draft?.successorOf === binding && draft.predecessor === entry.owner && draft.proof === seen.snapshot.proof)) ? draft : null
  let local = states
  if (!candidate) {
    const event = successorEvent({ number: Number(key), title: observed.issue.title, updatedAt: entry.updatedAt, seenAt: new Date(now).toISOString(),
      why: seen.pickupNews?.why ?? entry.news ?? (entry.lookAgain || entry.endedHolds ? REVIEW : "issue changed"),
      ...(entry.priorClaim && { priorClaim: entry.priorClaim }), lookAgain: entry.lookAgain, endedHolds: entry.endedHolds }, seen, drain, current.reviewed?.[key], now)
    if (!event) {
      const { [key]: removed, ...issues } = current.issues
      await swap(issues, entry.priorClaim ? { seen: { ...current.seen, [key]: { ...seen, priorClaim: entry.priorClaim } } } : {})
      return { status: "no-work-remains" }
    }
    candidate = { event, token: randomUUID(), change: seen.change, predecessor: entry.owner, successorOf: binding, proof: seen.snapshot.proof }
    const prepared = attempt && owns(attempt, entry) ? { ...attempt, replacement: candidate } : candidate
    local = save(local, { ...state, pickupPin: pin, pickupAttempts: { ...state?.pickupAttempts, [key]: prepared } })
  }
  let admitted = current
  if (!recovering) {
    const { worker: previousWorker, dispatchChange, dispatchReviews, ...previous } = entry
    const { event } = candidate
    const successor = { ...previous, owner: hash(candidate.token), offeredAt: event.seenAt,
      previousOwners: [...(entry.previousOwners ?? []), { owner: entry.owner, offeredAt: entry.offeredAt }] }
    admitted = await swap({ ...current.issues, [key]: successor })
  } else if (!same(await journal.read(), current)) throw retry
  guard()
  const attempts = { ...local[repo].pickupAttempts, [key]: candidate }
  const after = { ...local[repo], seen: admitted.seen, pickupAttempts: attempts, pickupState: publicState(admitted, attempts, context) }
  const { offers: [offer] } = releaseOffers(context, after, admitted.issues, admitted.seen, new Set([Number(key)]), undefined, key)
  save(local, after)
  return { status: "successor-authorized", offer, next: receiptResume(context, key) }
}

function pickupBody({ drain: { repo } }, event, token) {
  const review = event.why === REVIEW ? ` The ${REVIEW}. ${REVIEW_ONLY} ${REVIEW_ACTION}` :
    event.lookAgain ? ` Also review the passed look-again time. ${REVIEW_ACTION}` : ""
  const hold = event.endedHolds ? ` Check what changed (${holdText(event)}). ${HOLD_ACTION}` : ""
  const existing = event.priorClaim
    ? ` Check with the existing owner at https://github.com/${repo}/issues/${event.number}#issuecomment-${event.priorClaim}. Do not start another writer.`
    : ""
  return {
    claimMarker: marker(token, "claim"), answerMarker: marker(token, "answer"),
    code: "drains_pickup_unconfirmed",
    message: [
      `Read ${repo}#${event.number}, use the draining-issues skill, and check current instructions, holds and ownership.${existing}${hold}${review}${hold || review ? ` ${HOLD_SOURCE}` : ""}`,
      "Before drafting a comment, follow `pr-surface-hygiene` (PSH-015): prepare finished stdin text or write the body in a fresh private folder. If preparation fails, don't post. Compare the full saved comment with the one you meant to send.",
      "Do not claim or start held work or work someone else owns. Recheck the issue just before posting. Post from the configured account and put the matching marker on its own line at the end of the comment.",
      "If implementation work is free and you can start it now with the authority you have, post a claim with claimMarker. Read back the marked claim and new replies on the issue. If you own the claim and the work is still needed, authorized and not held, start it; do not just acknowledge it.",
      "If the issue only needs a substantive answer, post it with answerMarker without claiming. Read it back with any new replies to check that it still answers the question.",
      "If you cannot take the work or the claim is refused, report what stopped you through a permitted channel. If the write outcome is unclear, check the issue; if you still cannot verify ownership, report it as unknown. Do not start work without a verified claim, or mark a refusal or receipt as an answer. If you have a verified claim but cannot continue, follow the skill's handoff rules.",
      "The observer can check pickupState for the current pickup after polling; a new pickup can replace that status.",
    ].join(" "),
  }
}

function releaseOffers(context, state, issues, seen, verified, resume, only) {
  const { drain: { repo }, pickupReceipts } = context
  const attempts = state.pickupAttempts
  const offers = []
  let resumed
  for (const [key, attempt] of Object.entries(attempts)) {
    if (only !== undefined && only !== key) continue
    const { event, token, offered } = attempt
    const entry = issues[key]
    // A timed-out push may still land. Seeing only its parent cannot retire its token.
    if (!offered && entry?.owner === attempt.predecessor) continue
    if (!owns(attempt, entry)) {
      delete attempts[key]
      continue
    }
    if (seen[key].goneAt !== undefined) continue
    // Older runners use ordinary receipt polls too. Only the exact successor operation returns this offer.
    if (attempt.successorOf && only === undefined) continue
    if (!verified.has(event.number) && !offered) continue
    const issue = `${repo}#${key}`
    const status = state.pickupState.find(item => item.number === event.number)
    if (!attempt.receipt) status.resume = !offered && pickupReceipts ? receiptResume(context, key) : ["poll", "--resume", issue]
    if (offered && (!verified.has(event.number) || (issue !== resume && !(pickupReceipts && pending(attempt))))) continue
    // The saved body is part of the receipt ID; new wording applies only to offers not yet saved in a receipt.
    const body = attempt.receipt?.body ?? pickupBody(context, event, token)
    if (!offered) {
      const next = { ...attempt, offered: true }
      if (event.lookAgain) next.releasedAt = context.now
      if (pickupReceipts) {
        next.receipt = { id: pickupId(context, attempt, body), body, saved: false }
        status.runnerSave = "pending"
      }
      attempts[key] = next
    }
    const pickup = attempts[key].receipt ? receiptOffer(context, attempts[key]) : { repo, ...event, ...body }
    if (offered && issue === resume) resumed = pickup
    else offers.push(pickup)
  }
  return { offers, resumed }
}

// The start of our own process is immutable. Other writers' PIDs must always be checked afresh.
let ownStart
const writer = { ...CLAIM_SEAMS, startOf: pid => ownStart ??= CLAIM_SEAMS.startOf(pid), clock: Date.now }

export function pollPickup(input) {
  return asStep(writer, claim => pollPickupStep(input, claim))
}

/** Save the writer and candidate together. A later poll must see the step end before checking which proposal Git admitted. */
async function pollPickupStep({ drain, state, stored, paths, now, env, openPickup, poll, configured, command, pickupReceipts, resume, signal }, claim) {
  const { repo } = drain
  const pin = pickupPin(drain)
  const previous = stored[repo]
  const context = { drain, paths, command, pickupReceipts, now }
  const eligible = attempt => !attempt.successorOf && (!attempt.offered || (pickupReceipts && pending(attempt)))
  const failed = (lastError, lastErrorCode) => noOffer({
    ...(stored[repo] ?? { seeded: false, seen: {}, pending: [] }), lastError, lastErrorCode,
    lastPollAt: new Date(now).toISOString(), calls: state.calls, quota: state.quota, graphqlQuota: state.graphqlQuota,
  })
  try {
    if (previous?.pickupPin && previous.pickupPin !== pin) throw invalid()
    if (previous?.seeded && !previous.pickupPin) throw invalid()
    if (previous?.pickupWriter !== undefined) {
      const active = claimIn(previous.pickupWriter)
      if (!active || !Number.isSafeInteger(active.pid) || active.pid <= 0) throw invalid()
      if (await claimState(active, CLAIM_SEAMS) !== "ended") return noOffer(state)
      delete state.pickupWriter
    }
    const opened = await openPickup(drain, env, Boolean(previous?.pickupPin), paths.state, signal)
    const { journal, policy } = opened
    let { current } = opened
    signal.throwIfAborted()
    if (previous?.seeded && !current.seeded) throw invalid()
    const issues = structuredClone(current.issues)
    Object.assign(state, { pickupPin: pin, seen: current.seen, seeded: current.seeded, seedWindow: current.seedWindow, pending: [] })
    if (Object.entries(current.seen).some(([key, seen]) => seen.pickupNews && !isFencedPickup(issues[key]))) {
      delete state.etag
      delete state.syncedAt
    }
    state.reviewed = current.reviewed && { ...current.reviewed }
    state.reviewOffers = structuredClone(current.reviewOffers)
    if (current.seedRemaining) state.seedRemaining = { ...current.seedRemaining }
    else delete state.seedRemaining
    const attempts = { ...previous?.pickupAttempts }
    for (const [key, saved] of Object.entries(attempts)) {
      const attempt = saved.replacement && issues[key]?.owner === hash(saved.replacement.token) ? saved.replacement : saved
      attempts[key] = attempt
      if (issues[key]?.owner !== hash(attempt.token)) continue
      if (current.seen[key].change !== attempt.change) throw invalid()
      if (attempt.receipt && issues[key].status === "unconfirmed") localOffer(context, previous, key)
      if (eligible(attempt)) delete state.syncedAt
    }
    state.pickupAttempts = attempts
    const validate = next => validateWrite(next, current.card, policy)
    const observation = await poll(issues, async (seedWindow, seedRemaining) => {
      // A second listing can stall. Every observer must compare against this first one.
      signal.throwIfAborted()
      if (!same(drain, configured())) throw invalid()
      const checkpoint = { ...current, policy, seedWindow, seedRemaining: { ...seedRemaining } }
      validate(checkpoint)
      const won = await journal.swap(current, checkpoint).catch(error => {
        throw error.code === "work_journal_history_mismatch" ? error : journalGitFailure(error) ?? invalid()
      })
      signal.throwIfAborted()
      if (!won) throw inventoryDeferred()
      current = checkpoint
    })
    if (!observation || observation.cycle === "unknown" || (drain.useGhToken && state.lastErrorCode === "drains_gh_token_refused")) {
      if (!state.lastError) throw invalid()
      return failed(state.lastError, state.lastErrorCode)
    }
    const seen = Object.fromEntries(Object.entries(state.seen).map(([key, value]) => [key, sharedMarker(value)]))
    for (const key of Object.keys(issues)) if (!seen[key]) delete issues[key]
    const verified = new Set((observation.revisions ?? []).filter(([, value]) => !value.closed).map(([number]) => number))
    for (const number of observation.deferred ?? []) verified.delete(number)
    // Keep the admitted offer usable until Git confirms its replacement.
    const preparedAttempts = { ...attempts }
    let replacingDraft = false
    for (const event of state.pending) {
      const key = event.number
      const priorClaim = issues[key]?.status === "claimed" ? issues[key].commentId : issues[key]?.priorClaim ?? seen[key].priorClaim
      if (priorClaim) event.priorClaim = priorClaim
      delete seen[key].priorClaim
      const winner = attempts[key]
      const prior = winner?.replacement ?? winner
      const predecessor = current.issues[key]?.owner
      const change = seen[key].change
      // A quiet status update can move the listing time without changing the work that this observer tried to admit.
      const unresolved = prior && !prior.offered && prior.predecessor === predecessor
      const retry = unresolved && prior.change === change && prior.event.priorClaim === priorClaim
      if (unresolved && !retry) replacingDraft = true
      const attempt = retry ? prior : { event, token: randomUUID(), change, predecessor }
      preparedAttempts[key] = winner && owns(winner, current.issues[key]) ? { ...winner, replacement: attempt } : attempt
      attempts[key] = attempt
      issues[key] = { updatedAt: attempt.event.updatedAt, offeredAt: event.seenAt, owner: hash(attempt.token), status: "unconfirmed",
        ...(priorClaim && { priorClaim }),
        ...(!reviewReason(event.why) && { news: newsKind(event.why) }), ...(event.lookAgain && { lookAgain: event.lookAgain }),
        ...(event.endedHolds && { endedHolds: event.endedHolds }) }
    }
    const next = { ...current, seeded: state.seeded, seedWindow: state.seedWindow, seedRemaining: state.seedRemaining, policy, seen, issues, reviewed: state.reviewed, reviewOffers: state.reviewOffers }
    const pickupWriter = state.pending.length ? await claim() : undefined
    signal.throwIfAborted()
    if (!same(drain, configured())) throw invalid()
    if (!same(next, current)) {
      validate(next)
      // A timed-out remote push can outlive its local writer. Before discarding its token, advance the
      // exact Git parent without changing the record. Only a verified child invalidates the old lease.
      const parent = replacingDraft ? structuredClone(current) : current
      const lostFence = replacingDraft && !await journal.swap(current, parent)
      signal.throwIfAborted()
      if (replacingDraft && !same(drain, configured())) throw invalid()
      if (!lostFence && state.pending.length) {
        const prepared = { ...(previous ?? { seeded: false, seen: {}, pending: [] }), pickupPin: pin, pickupWriter, pickupAttempts: preparedAttempts }
        const saved = savePolled(paths.state, stored, { [repo]: prepared }, undefined, { partial: true })
        if (saved.moved.has(repo)) return noOffer(saved.states[repo] ?? state)
        stored[repo] = prepared
      }
      if (lostFence || !await journal.swap(parent, next)) {
        const latest = await journal.read()
        if (!validRecord(latest, current.card, policy) || (!latest.seeded && !latest.seedRemaining)) throw invalid()
        const retained = lostFence ? previous.pickupAttempts : preparedAttempts
        Object.assign(state, { pickupAttempts: retained, pending: [], seen: latest.seen, reviewed: latest.reviewed, reviewOffers: latest.reviewOffers, seeded: latest.seeded, seedWindow: latest.seedWindow, seedRemaining: latest.seedRemaining, pickupState: publicState(latest, retained, context) })
        if (!latest.seeded) {
          delete state.lastOkAt
          const error = inventoryDeferred()
          state.lastError = error.message
          state.lastErrorCode = error.code
        }
        delete state.etag
        delete state.syncedAt
        return noOffer(state)
      }
    }
    state.pending = []
    state.pickupState = publicState(next, attempts, context)
    if (!state.seeded) return { state, observation }
    const paused = next.postingRetryAt > now
    const releasing = !paused && Object.entries(attempts).some(([key, attempt]) =>
      (eligible(attempt) || `${repo}#${key}` === resume) && issues[key]?.owner === hash(attempt.token) && issues[key].status === "unconfirmed")
    const verify = async checkSignal => {
      if (!same(drain, configured())) throw invalid()
      const checked = await openPickup(drain, env, true, paths.state, checkSignal)
      if (!same(checked.current, next)) throw invalid()
    }
    const release = () => {
      if (!same(drain, configured())) throw invalid()
      if (paused) return { offers: [] }
      return releaseOffers(context, state, issues, seen, verified, resume)
    }
    return { state, observation, verify: releasing ? verify : undefined, release }
  } catch (error) {
    const failure = ["work_journal_history_mismatch", "drains_pickup_journal_full"].includes(error.code) ? error : journalGitFailure(error) ?? invalid()
    return failed(failure.message, failure.code)
  }
}

/** Verify history after the last drain reads GitHub. Check every binding again immediately before the local state swap. */
export async function releasePickups(shared, withinBudget) {
  const hold = (state, error) => {
    const failure = ["work_journal_history_mismatch", "drains_poll_timeout"].includes(error.code) ? error : journalGitFailure(error) ?? invalid()
    state.lastError = failure.message
    state.lastErrorCode = failure.code
  }
  const ready = []
  for (const [repo, { state, verify, release }] of shared) {
    try {
      if (verify) await withinBudget(verify)
      ready.push({ repo, state, release })
    } catch (error) { hold(state, error) }
  }
  const releases = []
  for (const { repo, state, release } of ready) {
    try {
      const { offers, resumed } = release()
      releases.push({ repo, events: offers, resumed })
    } catch (error) { hold(state, error) }
  }
  return releases
}
