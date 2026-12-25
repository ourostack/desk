import { createHash, randomUUID } from "node:crypto"
import { savePolled, updateStates } from "./poll-state.js"
import { openPinnedJournal, validateJournalBinding } from "./relay-journal.js"
import { validSnapshot } from "./issue-snapshot.js"

const SCHEMA = "desk.issue-pickup/1"
const cardOf = repo => `issue-pickup:github.com/${repo.toLowerCase()}`
const hash = value => createHash("sha256").update(value).digest("hex")
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const invalid = () => Object.assign(new Error("Check the pickup journal’s origin, verified history and issue records, then run drains poll again. No work was offered."), { code: "drains_pickup_journal_invalid" })
const isMap = value => value && typeof value === "object" && !Array.isArray(value)
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)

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
  if (record?.schema !== SCHEMA || record.card !== card || !isMap(record.seen) || !isMap(record.issues)) return false
  if (record.seeded === false && record.seedRemaining === undefined) return Object.keys(record).length === 5 && !Object.keys(record.seen).length && !Object.keys(record.issues).length
  if (record.policy !== policy || !validSeedWindow(record.seedWindow)) return false
  if (record.seeded === false) {
    if (Object.keys(record.issues).length || !isMap(record.seedRemaining) ||
        !Object.entries(record.seedRemaining).every(([key, entry]) => /^[1-9]\d*$/u.test(key) && !record.seen[key] && validSeedRevision(entry))) return false
  } else if (record.seeded !== true || record.seedRemaining !== undefined) return false
  return Object.entries(record.seen).every(([number, value]) => /^[1-9]\d*$/u.test(number) && validContent(value) &&
    (value.goneAt === undefined || Number.isFinite(value.goneAt)) &&
    (value.change === undefined || digest(value.change)) && validSnapshot(value.snapshot) &&
    (value.seedPending === undefined || (value.seedPending === true && digest(value.change) && !record.issues[number]))) &&
    Object.entries(record.issues).every(([number, value]) => timestamp(value?.updatedAt) && timestamp(value.offeredAt) && digest(value.owner) &&
      digest(record.seen[number]?.change) && Date.parse(record.seen[number].updatedAt) >= Date.parse(value.updatedAt) &&
      (value.status === "unconfirmed" || (["claimed", "answered"].includes(value.status) && Number.isSafeInteger(value.commentId) && value.commentId > 0)))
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

export async function openPickupJournal(drain, env, continuation, stateFile) {
  const card = cardOf(drain.repo)
  const policy = hash(JSON.stringify([drain.account.toLowerCase(), drain.ignoredBodyTrailers, drain.ignoredLabels, drain.ignoreLabels, drain.ignoreComments]))
  const history = observerHistory(stateFile, drain, continuation)
  const { current, seed, journal } = await openPinnedJournal(drain.pickupJournal, card, env, continuation, invalid, history)
  if (!validRecord(seed, card, policy) || seed.seeded || seed.seedRemaining || !validRecord(current, card, policy)) throw invalid()
  return { current, journal, policy }
}

// Only a digest travels through the shared journal. Another observer using the same login cannot take over an uncertain offer.
const marker = (token, kind) => `<!-- ouro-drain-status -->\n<!-- ouro-pickup ${token} ${kind} -->`
export function readPickupReceipt(entry, comments, account) {
  if (entry?.status !== "unconfirmed") return
  for (const comment of comments) {
    if (comment.user?.login?.toLowerCase() !== account.toLowerCase() || !Number.isSafeInteger(comment.id) || comment.id <= 0 ||
        !timestamp(comment.updated_at) || Date.parse(comment.updated_at) < Math.max(Date.parse(entry.updatedAt), Math.floor(Date.parse(entry.offeredAt) / 1000) * 1000)) continue
    const body = comment.body?.replace(/\r\n/gu, "\n").trim()
    const match = body?.match(/\n<!-- ouro-drain-status -->\n<!-- ouro-pickup ([0-9a-f-]{36}) (claim|answer) -->$/u)
    if (match && hash(match[1]) === entry.owner && body.slice(0, match.index).replace(/<!--[\s\S]*?-->/gu, "").trim()) {
      entry.status = match[2] === "claim" ? "claimed" : "answered"
      entry.commentId = comment.id
      return
    }
  }
}

export const sameIssueTitle = (before, title) => before.titleHash === hash(title)
const sharedMarker = ({ title, ...seen }) => ({ ...seen, titleHash: title === undefined ? seen.titleHash : hash(title) })
const noOffer = state => ({ state, observation: { cycle: "failed" } })
const publicState = issues => Object.entries(issues).map(([number, { owner, ...entry }]) => ({ number: Number(number), ...entry }))

function releaseOffers(repo, state, issues, seen, verified, resume) {
  const attempts = state.pickupAttempts
  const offers = []
  let resumed
  for (const [key, attempt] of Object.entries(attempts)) {
    const { event, token, offered } = attempt
    const entry = issues[key]
    // A second local reader can still be looking at the parent while the first reader pushes.
    if (!offered && entry?.owner === attempt.predecessor) continue
    if (!entry || entry.owner !== hash(token) || entry.status !== "unconfirmed" || entry.updatedAt !== event.updatedAt) {
      delete attempts[key]
      continue
    }
    if (seen[key].goneAt !== undefined) continue
    if (!verified.has(event.number) && !offered) continue
    const issue = `${repo}#${key}`
    const status = state.pickupState.find(item => item.number === event.number)
    status.resume = ["poll", "--resume", issue]
    if (offered && (issue !== resume || !verified.has(event.number))) continue
    const pickup = {
      repo, ...event, claimMarker: marker(token, "claim"), answerMarker: marker(token, "answer"),
      code: "drains_pickup_unconfirmed",
      message: `Read ${issue} and check who is working on it. Use the draining-issues skill. End your visible claim or answer with claimMarker or answerMarker, then check pickupState for the comment ID.`,
    }
    if (offered) resumed = pickup
    else {
      attempts[key] = { ...attempt, offered: true }
      offers.push(pickup)
    }
  }
  return { offers, resumed }
}

/** Save the local candidate before pushing. Only a matching, still-open journal entry can release it, once, through the poll's final state swap. */
export async function pollPickup({ drain, state, stored, paths, now, env, openPickup, poll, configured }) {
  const { repo } = drain
  const pin = pickupPin(drain)
  const previous = stored[repo]
  state.calls = { total: 0, notModified: 0 }
  try {
    if (previous?.pickupPin && previous.pickupPin !== pin) throw invalid()
    if (previous?.seeded && !previous.pickupPin) throw invalid()
    const { current, journal, policy } = await openPickup(drain, env, Boolean(previous?.pickupPin), paths.state)
    if (previous?.seeded && !current.seeded) throw invalid()
    const issues = structuredClone(current.issues)
    Object.assign(state, { pickupPin: pin, seen: current.seen, seeded: current.seeded, seedWindow: current.seedWindow, pending: [] })
    if (current.seedRemaining) state.seedRemaining = { ...current.seedRemaining }
    else delete state.seedRemaining
    for (const [key, attempt] of Object.entries(previous?.pickupAttempts ?? {})) {
      if (issues[key]?.owner !== hash(attempt.token)) continue
      if (current.seen[key].change !== attempt.change) throw invalid()
      if (!attempt.offered) delete state.syncedAt
    }
    const observation = await poll(issues)
    if (!observation || observation.cycle === "unknown") {
      if (!state.lastError) throw invalid()
      return noOffer(state)
    }
    const seen = Object.fromEntries(Object.entries(state.seen).map(([key, value]) => [key, sharedMarker(value)]))
    for (const key of Object.keys(issues)) if (!seen[key]) delete issues[key]
    const verified = new Set((observation.revisions ?? []).filter(([, value]) => !value.closed).map(([number]) => number))
    for (const number of observation.deferred ?? []) verified.delete(number)
    const attempts = { ...previous?.pickupAttempts }
    for (const event of state.pending) {
      const key = event.number
      const prior = attempts[key]
      const predecessor = current.issues[key]?.owner
      const change = seen[key].change
      // A quiet status update can move the listing time without changing the work that this observer tried to admit.
      const retry = prior && !prior.offered && prior.predecessor === predecessor && prior.change === change
      const attempt = retry ? prior : { event, token: randomUUID(), change, predecessor }
      attempts[key] = attempt
      issues[key] = { updatedAt: attempt.event.updatedAt, offeredAt: event.seenAt, owner: hash(attempt.token), status: "unconfirmed" }
    }
    const next = { ...current, seeded: state.seeded, seedWindow: state.seedWindow, seedRemaining: state.seedRemaining, policy, seen, issues }
    if (!same(drain, configured())) throw invalid()
    if (!same(next, current)) {
      if (!validRecord(next, current.card, policy)) throw invalid()
      // work-journal.js reads record.json through a 1 MiB Git output buffer, including its final newline.
      if (Buffer.byteLength(JSON.stringify(next)) + 1 > 1024 * 1024) {
        throw Object.assign(new Error("Keep the current journal and reconcile outstanding pickups before changing delivery. This snapshot exceeds the 1 MiB journal limit."), { code: "drains_pickup_journal_full" })
      }
      if (state.pending.length) {
        const prepared = { ...(previous ?? { seeded: false, seen: {}, pending: [] }), pickupPin: pin, pickupAttempts: { ...attempts } }
        const saved = savePolled(paths.state, stored, { [repo]: prepared }, undefined, { partial: true })
        if (saved.moved.has(repo)) return noOffer(saved.states[repo])
        stored[repo] = prepared
      }
      if (!await journal.swap(current, next)) {
        const latest = await journal.read()
        if (!validRecord(latest, current.card, policy) || (!latest.seeded && !latest.seedRemaining)) throw invalid()
        Object.assign(state, { pickupAttempts: attempts, pending: [], seen: latest.seen, seeded: latest.seeded, seedWindow: latest.seedWindow, seedRemaining: latest.seedRemaining, pickupState: publicState(latest.issues) })
        if (!latest.seeded) {
          delete state.lastOkAt
          state.lastError = "Wait for the next poll to continue the initial issue inventory."
          state.lastErrorCode = "drains_issues_deferred"
        }
        delete state.etag
        delete state.syncedAt
        return noOffer(state)
      }
    }
    state.pending = []
    state.pickupAttempts = attempts
    state.pickupState = publicState(issues)
    if (!state.seeded) return { state, observation }
    const verify = async resume => {
      const releasing = Object.entries(attempts).some(([key, attempt]) =>
        (!attempt.offered || `${repo}#${key}` === resume) && issues[key]?.owner === hash(attempt.token) && issues[key].status === "unconfirmed")
      if (!releasing) return
      if (!same(drain, configured())) throw invalid()
      const checked = await openPickup(drain, env, true, paths.state)
      if (!same(checked.current, next)) throw invalid()
    }
    const release = resume => {
      if (!same(drain, configured())) throw invalid()
      return releaseOffers(repo, state, issues, seen, verified, resume)
    }
    return { state, observation, verify, release }
  } catch (error) {
    const failure = ["work_journal_history_mismatch", "drains_pickup_journal_full"].includes(error.code) ? error : invalid()
    return noOffer({
      ...(stored[repo] ?? { seeded: false, seen: {}, pending: [] }), lastError: failure.message, lastErrorCode: failure.code,
      lastPollAt: new Date(now).toISOString(), calls: state.calls, quota: state.quota, graphqlQuota: state.graphqlQuota,
    })
  }
}

/** Verify history after the last drain reads GitHub. Check every binding again immediately before the local state swap. */
export async function releasePickups(shared, resume) {
  const hold = (state, error) => {
    const failure = error.code === "work_journal_history_mismatch" ? error : invalid()
    state.lastError = failure.message
    state.lastErrorCode = failure.code
  }
  const ready = []
  for (const [repo, { state, verify, release }] of shared) {
    try {
      await verify(resume)
      ready.push({ repo, state, release })
    } catch (error) { hold(state, error) }
  }
  const releases = []
  for (const { repo, state, release } of ready) {
    try {
      const { offers, resumed } = release(resume)
      releases.push({ repo, events: offers, resumed })
    } catch (error) { hold(state, error) }
  }
  return releases
}
