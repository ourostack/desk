import { createHash, randomUUID } from "node:crypto"
import { savePolled } from "./poll-state.js"
import { openPinnedJournal, validateJournalBinding } from "./relay-journal.js"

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

function validRecord(record, card, policy) {
  if (record?.schema !== SCHEMA || record.card !== card || !isMap(record.seen) || !isMap(record.issues)) return false
  if (record.seeded === false) return Object.keys(record).length === 5 && !Object.keys(record.seen).length && !Object.keys(record.issues).length
  if (record.seeded !== true || record.policy !== policy) return false
  return Object.entries(record.seen).every(([number, value]) => /^[1-9]\d*$/u.test(number) && timestamp(value?.updatedAt) &&
    digest(value.titleHash) && /^[a-f0-9]{16}$/u.test(value.digest) && (value.goneAt === undefined || Number.isFinite(value.goneAt))) &&
    Object.entries(record.issues).every(([number, value]) => timestamp(value?.updatedAt) && timestamp(value.offeredAt) && digest(value.owner) &&
      Date.parse(record.seen[number]?.updatedAt) >= Date.parse(value.updatedAt) &&
      (value.status === "unconfirmed" || (["claimed", "answered"].includes(value.status) && Number.isSafeInteger(value.commentId) && value.commentId > 0)))
}

export async function openPickupJournal(drain, env, continuation) {
  const card = cardOf(drain.repo)
  const policy = hash(JSON.stringify([drain.account.toLowerCase(), drain.ignoredBodyTrailers, drain.ignoredLabels, drain.ignoreLabels, drain.ignoreComments]))
  const { current, seed, journal } = await openPinnedJournal(drain.pickupJournal, card, env, continuation, invalid)
  if (!validRecord(seed, card, policy) || seed.seeded || !validRecord(current, card, policy)) throw invalid()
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

// GitHub may give the issue and its first answer the same second. A final answer can also leave the open list with the issue.
export async function checkPickupBoundaries(api, repo, issues, state, listed) {
  const latest = new Map(listed.issues.map(issue => [issue.number, issue]))
  const checked = {}
  for (const [key, entry] of Object.entries(issues)) {
    const before = state.seen[key]
    if (entry.status !== "unconfirmed" || before.goneAt !== undefined) continue
    const issue = latest.get(Number(key))
    const closed = issue?.state === "closed" || (listed.full && !issue)
    checked[key] = entry.owner
    if (!closed && (state.pickupChecked?.[key] === entry.owner || (issue && issue.updated_at !== before.updatedAt))) continue
    const since = new Date(Date.parse(entry.updatedAt) - 1000).toISOString()
    readPickupReceipt(entry, await api.comments(repo, Number(key), since), api.login)
  }
  state.pickupChecked = checked
}

export const sameIssueTitle = (before, title) => before.titleHash ? before.titleHash === hash(title) : before.title === title
const sharedMarker = ({ title, ...seen }) => ({ ...seen, titleHash: title === undefined ? seen.titleHash : hash(title) })
const noOffer = state => ({ state, observation: { cycle: "failed" }, offers: [] })
const publicState = issues => Object.entries(issues).map(([number, { owner, ...entry }]) => ({ number: Number(number), ...entry }))

function releaseOffers(repo, attempts, issues, seen, deferred) {
  const offers = []
  for (const [key, { event, token }] of Object.entries(attempts)) {
    const entry = issues[key]
    if (entry?.status === "unconfirmed" && entry.owner === hash(token) && entry.updatedAt === event.updatedAt && seen[key].goneAt === undefined) {
      if (deferred.has(event.number)) continue
      offers.push({ repo, ...event, claimMarker: marker(token, "claim"), answerMarker: marker(token, "answer") })
    }
    delete attempts[key]
  }
  return offers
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
    const { current, journal, policy } = await openPickup(drain, env, Boolean(previous?.pickupPin))
    if (previous?.seeded && !current.seeded) throw invalid()
    const issues = structuredClone(current.issues)
    Object.assign(state, { pickupPin: pin, seen: current.seen, seeded: current.seeded, pending: [] })
    const observation = await poll(issues)
    if (!observation || observation.cycle === "unknown") {
      if (!state.lastError) throw invalid()
      return noOffer(state)
    }
    const seen = Object.fromEntries(Object.entries(state.seen).map(([key, value]) => [key, sharedMarker(value)]))
    for (const key of Object.keys(issues)) if (!seen[key]) delete issues[key]
    const attempts = { ...previous?.pickupAttempts }
    for (const event of state.pending) {
      const key = event.number
      const prior = attempts[key]
      if (prior?.event.updatedAt !== event.updatedAt || prior.digest !== seen[key].digest || issues[key]?.owner === hash(prior.token)) {
        attempts[key] = { event, token: randomUUID(), digest: seen[key].digest }
      }
      issues[key] = { updatedAt: event.updatedAt, offeredAt: event.seenAt, owner: hash(attempts[key].token), status: "unconfirmed" }
    }
    const next = { ...current, seeded: true, policy, seen, issues }
    if (!same(drain, configured())) throw invalid()
    if (!same(next, current)) {
      if (state.pending.length) {
        const prepared = { ...(previous ?? { seeded: false, seen: {}, pending: [] }), pickupPin: pin, pickupAttempts: { ...attempts } }
        const saved = savePolled(paths.state, stored, { [repo]: prepared }, undefined, { partial: true })
        if (saved.moved.has(repo)) return noOffer(saved.states[repo])
        stored[repo] = prepared
      }
      if (!await journal.swap(current, next)) {
        const latest = await journal.read()
        if (!validRecord(latest, current.card, policy) || !latest.seeded) throw invalid()
        Object.assign(state, { pickupAttempts: attempts, pending: [], seen: latest.seen, seeded: true, pickupState: publicState(latest.issues) })
        delete state.etag
        delete state.syncedAt
        return noOffer(state)
      }
    } else if (Object.keys(attempts).length && !same(await journal.read(), current)) throw invalid()
    if (!same(drain, configured())) throw invalid()
    const offers = releaseOffers(repo, attempts, issues, seen, new Set(observation.deferred))
    state.pending = []
    state.pickupAttempts = attempts
    state.pickupState = publicState(issues)
    return { state, observation, offers }
  } catch (error) {
    const failure = error.code === "work_journal_history_mismatch" ? error : invalid()
    return noOffer({
      ...(stored[repo] ?? { seeded: false, seen: {}, pending: [] }), lastError: failure.message, lastErrorCode: failure.code,
      lastPollAt: new Date(now).toISOString(), calls: state.calls, quota: state.quota, graphqlQuota: state.graphqlQuota,
    })
  }
}
