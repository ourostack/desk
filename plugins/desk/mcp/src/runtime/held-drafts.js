// A draft pull request can wait for a hold as an issue can. When its last hold ends, its saved branch is offered to its author
// once, and to one successor if the author is gone or says they can't continue. Nothing here writes to GitHub, and an offer never
// marks a draft ready or merges it. Nothing is read until the runner's config records an ended hold. See docs/issue-drains.md.
import { createHash } from "node:crypto"
import { withoutFences } from "../desk/card-text.js"
import { liveClaim } from "./issue-claims.js"
import { draftWaits } from "./issue-waits.js"

const SYNC_MS = 3_600_000
const RETRY_MS = 10 * 60_000
/** GitHub's times are in whole seconds, so a draft that changed this recently is read once more. */
const SETTLE_MS = 60_000
const DELIVERY_LEAD_MS = 60_000
const GONE_MS = 30 * 24 * SYNC_MS
const ALL_COMMENTS = "1970-01-01T00:00:00Z"
const LINKED_ISSUES = 3

const sessionLine = /^Session: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[ \t]*$/gimu
/** The session a commit names, which Desk's Git hook adds. */
export const commitSession = commit => [...(commit.commit?.message ?? "").matchAll(sessionLine)].at(-1)?.[1].toLowerCase()

const sameLogin = (a, b) => a?.toLowerCase() === b.toLowerCase()
const watched = (row, login) => row.state === "open" && row.draft === true && (sameLogin(row.user?.login, login) || row.user?.type === "Bot")
const pullUrl = (repo, number) => `https://github.com/${repo}/pull/${number}`

function declinedAt(comments, login) {
  const times = comments
    .filter(({ body, user }) => sameLogin(user?.login, login) && /^ {0,3}Can['’]t continue:/mu.test(withoutFences(body ?? "")))
    .map(({ updated_at }) => Date.parse(updated_at))
  return times.length ? Math.max(...times) : undefined
}

function issuesNamed(repo, body) {
  const line = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|refs?|part of|for|issue):? +(?:(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/giu
  const numbers = [...(body ?? "").matchAll(line)]
    .filter(([, url, name]) => sameLogin(url?.slice("https://github.com/".length) ?? name ?? repo, repo))
    .map(([, , , number]) => Number(number))
  return [...new Set(numbers)].slice(0, LINKED_ISSUES)
}

const holding = (waits, ended, now) => waits.unclear || waits.holds.some(key => !ended.includes(key)) || waits.times.some(time => Date.parse(time) > now)

// The hold parts to offer now, and whether the author has already had them.
function partsToOffer(entry) {
  const fresh = entry.waits.holds.filter(key => !entry.offered.includes(key))
  if (fresh.length) return { holds: fresh }
  const { last, declined } = entry
  return last?.role === "author" && declined >= last.at - DELIVERY_LEAD_MS ? { holds: last.holds, passedOn: true } : null
}

function mergeRows(drafts, rows, full, login, now) {
  for (const row of rows) {
    const known = drafts.seen[row.number]
    if (!watched(row, login)) {
      if (known) known.goneAt ??= now
      continue
    }
    const entry = known ?? (drafts.seen[row.number] = { offered: [], unread: true })
    delete entry.goneAt
    if (entry.updatedAt === row.updated_at) continue
    entry.updatedAt = row.updated_at
    entry.unread = true
  }
  const listed = new Set(rows.map(row => String(row.number)))
  for (const [number, entry] of Object.entries(drafts.seen)) {
    if (full && !listed.has(number)) entry.goneAt ??= now
    // Kept a while, so a draft that is reopened isn't offered for the same hold again.
    if (now - entry.goneAt > GONE_MS) delete drafts.seen[number]
  }
}

async function readDraft(api, repo, number, entry, now) {
  const pull = await api.pull(repo, number)
  if (!watched(pull, api.login)) {
    entry.goneAt ??= now
    return null
  }
  const comments = await api.comments(repo, number, ALL_COMMENTS)
  entry.waits = draftWaits(pull, comments, api.login)
  entry.declined = declinedAt(comments, api.login)
  entry.unread = now - Date.parse(pull.updated_at) < SETTLE_MS
  delete entry.checkAt
  return { pull, comments }
}

// Who gets the offer, decided from what GitHub says now. Null while a hold stands or somebody else has the work.
async function recipient(api, drain, number, entry, { now, successor }) {
  const read = await readDraft(api, drain.repo, number, entry, now)
  if (!read || holding(entry.waits, drain.endedHolds, now)) return null
  const parts = partsToOffer(entry)
  if (!parts) return null
  const commits = await api.pullCommits(drain.repo, number)
  const author = commits.map(commitSession).findLast(Boolean)
  const toAuthor = author && !parts.passedOn && author !== entry.refused && author !== successor
  const pushedAt = Math.max(0, ...commits.map(({ commit }) => Date.parse(commit?.committer?.date) || 0))
  const free = comments => {
    const claim = liveClaim(api.login, comments, pushedAt, now)
    // The author claims before opening the draft. A drain's own claim covers the workers it runs.
    return !claim || claim.name === drain.claimAs || (toAuthor && claim.since < Date.parse(read.pull.created_at))
  }
  if (!free(read.comments)) return null
  for (const named of issuesNamed(drain.repo, read.pull.body)) {
    const issue = await api.issue(drain.repo, named)
    if (issue.state !== "open") continue
    const comments = await api.comments(drain.repo, named, ALL_COMMENTS)
    if (!free(comments) || holding(draftWaits(issue, comments, api.login), drain.endedHolds, now)) return null
  }
  return { role: toAuthor ? "author" : "successor", session: toAuthor ? author : successor, holds: parts.holds }
}

function saveOffer(repo, number, entry, offer, now) {
  const id = `draft-${createHash("sha256").update(JSON.stringify([repo, number, offer.role, offer.session, offer.holds])).digest("hex").slice(0, 16)}`
  // An offer that no longer stands is kept too: its receipt can still arrive.
  entry.offers = { ...entry.offers, [id]: { ...entry.offers?.[id], ...offer, checkedAt: now } }
  entry.waiting = id
}

/**
 * Look at the drafts that wait for a hold, and check again on GitHub each one that is due an offer. `canRead(reads)` says whether
 * there is time for more. A draft it leaves, or can't read, waits for the next poll.
 */
export async function pollDrafts(api, drain, state, { listed, now, canRead, successor }) {
  const drafts = state.drafts ?? { seen: {} }
  const { syncedAt } = drafts
  // Forgotten until the changes are merged, so a poll that fails reads the whole list next time.
  delete drafts.syncedAt
  if (!drain.endedHolds || drain.pickupJournal || !api.openPulls || !canRead()) return
  state.drafts = drafts
  const full = listed.full || !(now - syncedAt < SYNC_MS)
  mergeRows(drafts, full ? await api.openPulls(drain.repo) : listed.issues.filter(row => row.pull_request), full, api.login, now)
  drafts.syncedAt = full ? now : syncedAt
  let failure
  for (const [key, entry] of Object.entries(drafts.seen)) {
    if (entry.goneAt !== undefined) continue
    const number = Number(key)
    try {
      if (entry.unread) {
        if (!canRead(2)) return
        await readDraft(api, drain.repo, number, entry, now)
      }
      const printed = Object.values(entry.offers ?? {}).some(({ printedAt }) => now - printedAt < RETRY_MS)
      if (entry.goneAt !== undefined || holding(entry.waits, drain.endedHolds, now) || !partsToOffer(entry)) {
        delete entry.waiting
        continue
      }
      if (entry.checkAt > now || printed) continue
      if (!canRead(4 + 2 * LINKED_ISSUES)) return
      const offer = await recipient(api, drain, number, entry, { now, successor })
      delete entry.waiting
      if (offer) saveOffer(drain.repo, number, entry, offer, now)
      else entry.checkAt = now + RETRY_MS
    } catch (error) {
      if (error.rateLimited || error.code === "drains_gh_token_refused") throw error
      entry.unread = true
      failure ??= Object.assign(new Error(`Read draft #${number} at the next poll: ${error.message}`), { code: error.code })
    }
  }
  if (failure) throw failure
}

function draftMessage(repo, number, { role, holds }) {
  const lead = `Draft ${pullUrl(repo, number)}:`
  const who = role === "author"
    ? "You worked on it last, so its saved branch is offered to you first."
    : "Its author can't be reached or can't continue, so its saved branch is offered to you."
  const cannot = role === "author"
    ? " If you can't continue, push what you have, release your claim and comment on the draft with a line that starts `Can't continue:` and says why. Desk then offers it to one other session."
    : ""
  return { replaces: lead, message: `${lead} its last hold ended (${holds.join(", ")}). ${who} First read the draft, the issue it names and their newest comments. Stop if somebody else has claimed or pushed to it, or if another wait or instruction still applies. Then claim the issue the way the repository does, continue from the pushed branch, and remove only the time and Hold lines that ended. This is not an approval: don't mark the draft ready or merge it because of this message. The usual review and publication rules still apply.${cannot}` }
}

/** The offers checked in this poll, for a drain whose config still says what the check relied on. */
export function draftWakes(drain, state, now, configured, done) {
  const wakes = []
  const due = Object.entries(state?.drafts?.seen ?? {}).filter(([, { offers, waiting }]) => offers?.[waiting]?.checkedAt === now)
  if (!due.length) return wakes
  let current
  try {
    current = configured()
  } catch { /* A config that can't be read right now leaves these offers to the next poll, not every wake. */ }
  if (current?.session !== drain.session || current?.account !== drain.account) return wakes
  for (const [number, { offers, waiting: id, waits }] of due) {
    const offer = offers[id]
    // While the drain's own successor starts, only an author can take a draft.
    if ((offer.role !== "author" && state.targetGone?.candidate) || holding(waits, current.endedHolds ?? [], now)) continue
    offer.printedAt = now
    wakes.push({ id, occurrence: id, repo: drain.repo, session: offer.session, ...draftMessage(drain.repo, number, offer), done: done(drain.repo, id, offer.session) })
  }
  return wakes
}

export function draftOffer(state, id, session) {
  for (const entry of Object.values(state?.drafts?.seen ?? {})) {
    const offer = entry.offers?.[id]
    if (offer && (!session || offer.session === session)) return { entry, offer }
  }
  return null
}

/** Record how an offer went. `gone` is why its session can't take it, when it can't. */
export function ackDraft({ entry, offer }, { error, gone, now }) {
  if (error) {
    delete offer.printedAt
    offer.error = error.slice(0, 200)
    if (!gone || offer.role !== "author") return { ok: true, changed: true, reason: "recorded the failed delivery; the draft offer stays waiting" }
    entry.refused = offer.session
    delete entry.waiting
    return { ok: true, changed: true, reason: "the author can't be reached; the next poll offers the draft to the drain's session" }
  }
  const { role, session, holds } = offer
  entry.offered = [...new Set([...entry.offered, ...holds])].sort()
  entry.last = { role, session, holds, at: now }
  delete entry.offers
  delete entry.waiting
  return { ok: true, changed: true, reason: "recorded the draft offer's delivery" }
}

export function draftWarnings(state) {
  const waiting = Object.entries(state.drafts?.seen ?? {})
    .filter(([, { goneAt, waiting: id }]) => goneAt === undefined && id)
    .map(([number, { offers, waiting: id }]) => `#${number} to its ${offers[id].role}${offers[id].error ? ` (not delivered: ${offers[id].error})` : ""}`)
  return waiting.length ? `, draft offers waiting: ${waiting.join(", ")}` : ""
}
