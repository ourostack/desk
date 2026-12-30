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
const LINKED_ISSUES = 10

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

const reference = String.raw`(?:https://github\.com/[\w.-]+/[\w.-]+/(?:issues|pull)/|(?:[\w.-]+/[\w.-]+)?#)\d+\b`
const worksOn = new RegExp(String.raw`\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|address(?:e[sd])?|refs?|references|relate[sd] to|part of|for|issues?)\b:? *(${reference}(?:(?: *, *(?:and +)?| +and +| *& *)${reference})*)`, "giu")

/** The issues in this repository that a draft's body says it is for. */
function issuesNamed(repo, number, body) {
  const text = withoutFences(body ?? "").replace(/<!--[\s\S]*?(?:-->|$)/gu, "").replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/[*_`]/gu, "")
  const found = [...text.matchAll(worksOn)].flatMap(([, list]) => list.match(new RegExp(reference, "giu")))
    .map(name => /^(?:https:\/\/github\.com\/)?(.*?)(?:\/issues\/|\/pull\/|#)(\d+)$/iu.exec(name))
    .filter(([, name]) => sameLogin(name || repo, repo))
    .map(match => Number(match[2]))
  return [...new Set(found)].filter(named => named !== number)
}

const holding = (waits, ended) => waits.other || waits.holds.some(key => !ended.includes(key))

// The hold parts to offer now, and whether the author has already turned them down.
function partsToOffer({ waits, offered, offers, last, declined }) {
  // Counted from when the offer was first printed: its receipt can come after the answer, or never.
  const turnedDown = offer => offer?.role === "author" && declined >= offer.firstAt - DELIVERY_LEAD_MS
  const fresh = waits.holds.filter(key => !offered.includes(key))
  const answered = Object.values(offers ?? {}).find(offer => turnedDown(offer) && fresh.every(key => offer.holds.includes(key)))
  if (answered) return { holds: answered.holds, passedOn: true }
  if (fresh.length) return { holds: fresh }
  return turnedDown(last) ? { holds: last.holds, passedOn: true } : null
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
  entry.issues = issuesNamed(repo, number, pull.body)
  entry.declined = declinedAt(comments, api.login)
  entry.unread = now - Date.parse(pull.updated_at) < SETTLE_MS
  delete entry.checkAt
  delete entry.stuck
  return { pull, comments }
}

// Who gets the offer, decided from what GitHub says now. Null while a hold stands or somebody else has the work.
async function recipient(api, drain, number, entry, { now, successor }) {
  const read = await readDraft(api, drain.repo, number, entry, now)
  if (!read || holding(entry.waits, drain.endedHolds)) return null
  const parts = partsToOffer(entry)
  if (!parts) return null
  if (entry.issues.length > LINKED_ISSUES) {
    entry.stuck = `names ${entry.issues.length} issues and Desk checks ${LINKED_ISSUES}, so name fewer in its description`
    return null
  }
  const commits = await api.pullCommits(drain.repo, number)
  const author = commits.map(commitSession).findLast(Boolean)
  const reason = !author ? "unnamed" : author === successor ? "yours" : author === entry.refused ? "unreachable" : parts.passedOn ? "declined" : undefined
  const dates = commits.map(commit => ({ session: commitSession(commit), at: Date.parse(commit.commit?.committer?.date) || 0 }))
  const pushedAt = Math.max(0, ...dates.map(({ at }) => at))
  const authorAt = Math.max(0, ...dates.filter(({ session }) => session === author).map(({ at }) => at))
  const free = comments => {
    const claim = liveClaim(api.login, comments, pushedAt, now)
    // A claim names no session. It is the author's when they committed under it, and the drain's own never stops the drain.
    return !claim || (reason ? claim.name === drain.claimAs : claim.since <= authorAt)
  }
  if (!free(read.comments)) return null
  for (const named of entry.issues) {
    let issue
    try {
      issue = await api.issue(drain.repo, named)
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error
      entry.stuck = `names #${named}, which GitHub can't find, so correct its description`
      return null
    }
    if (issue.state !== "open") continue
    const comments = await api.comments(drain.repo, named, ALL_COMMENTS)
    if (!free(comments) || holding(draftWaits(issue, comments, api.login), drain.endedHolds)) return null
  }
  return { role: reason ? "successor" : "author", session: reason ? successor : author, holds: parts.holds, ...(reason && { reason }) }
}

function saveOffer(repo, number, entry, offer, now) {
  const id = `draft-${createHash("sha256").update(JSON.stringify([repo, number, offer.role, offer.session, offer.holds])).digest("hex").slice(0, 16)}`
  // An offer that no longer stands is kept too: its receipt can still arrive. The first reason stays, so a repeat reads the same.
  entry.offers = { ...entry.offers, [id]: { ...offer, ...entry.offers?.[id], checkedAt: now } }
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
  if (!drain.endedHolds || drain.pickupJournal || !api.openPulls) {
    for (const entry of Object.values(drafts.seen)) delete entry.waiting
    return
  }
  if (!canRead()) return
  state.drafts = drafts
  const full = listed.full || !(now - syncedAt < SYNC_MS)
  mergeRows(drafts, full ? await api.openPulls(drain.repo) : listed.issues.filter(row => row.pull_request), full, api.login, now)
  drafts.syncedAt = full ? now : syncedAt
  let failure
  // Longest untried first, so one that never answers can't keep the others waiting.
  for (const [key, entry] of Object.entries(drafts.seen).sort(([, a], [, b]) => (a.triedAt ?? 0) - (b.triedAt ?? 0))) {
    if (entry.goneAt !== undefined) continue
    const number = Number(key)
    try {
      if (entry.unread) {
        if (!canRead(2)) return
        entry.triedAt = now
        await readDraft(api, drain.repo, number, entry, now)
      }
      const parts = entry.goneAt === undefined && !holding(entry.waits, drain.endedHolds) && partsToOffer(entry)
      if (!parts) {
        delete entry.waiting
        continue
      }
      const printed = Object.values(entry.offers ?? {}).some(({ role, printedAt }) => now - printedAt < RETRY_MS && !(parts.passedOn && role === "author"))
      if (entry.checkAt > now || printed) continue
      if (!canRead(3 + 2 * Math.min(entry.issues.length, LINKED_ISSUES))) return
      entry.triedAt = now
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

const WHY = {
  unnamed: "Its commits don't say which session worked on it, so its saved branch is offered to you.",
  yours: "You worked on it last, so its saved branch is offered to you.",
  unreachable: "Its author's session can't be reached, so its saved branch is offered to you.",
  declined: "Its author says they can't continue, so its saved branch is offered to you.",
}

function draftMessage(repo, number, { reason, holds }) {
  const lead = `Draft ${pullUrl(repo, number)}:`
  const who = WHY[reason] ?? "You worked on it last, so its saved branch is offered to you first."
  const cannot = reason ? "" : " If you can't continue, push what you have, release your claim and comment on the draft with a line that starts `Can't continue:` and says why. Desk then offers it to one other session."
  return { replaces: lead, message: `${lead} its last hold ended (${holds.join(", ")}). ${who} First read the draft, the issue it names and their newest comments. Stop if somebody else has claimed or pushed to it, or if another wait or instruction still applies. Then claim the issue the way the repository does, continue from the pushed branch, and remove only the time and Hold lines that ended. This is not an approval: don't mark the draft ready or merge it because of this message. The usual review and publication rules still apply.${cannot}` }
}

/** For a wake about an issue whose hold ended, when a draft already has the work: the draft's author goes first. */
export function draftNote(state, events) {
  const theirs = Object.entries(state.drafts?.seen ?? {}).flatMap(([number, { goneAt, issues, waits, offers, waiting, last }]) => {
    const role = offers?.[waiting]?.role ?? last?.role
    if (goneAt !== undefined || role === "successor" || !(waits?.holds.length || role)) return []
    const named = events.filter(event => event.endedHolds && issues.includes(event.number)).map(event => `#${event.number}`)
    return named.length ? [`Draft #${number} already has the work for ${named.join(", ")}.`] : []
  })
  return theirs.length ? ` ${theirs.join(" ")} Review the wait on the issue, but don't continue that work or start a worker for it: Desk offers the draft to its author first, and to you if they can't take it.` : ""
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
    if ((offer.role !== "author" && state.targetGone?.candidate) || holding(waits, current.endedHolds ?? [])) continue
    offer.printedAt = now
    offer.firstAt ??= now
    wakes.push({ id, occurrence: id, repo: drain.repo, session: offer.session, ...draftMessage(drain.repo, number, offer), done: done(drain.repo, id, offer.session) })
  }
  return wakes
}

export function draftOffer(state, id, session) {
  for (const entry of Object.values(state?.drafts?.seen ?? {})) {
    const offer = entry.offers?.[id]
    if (offer && (!session || offer.session === session)) return { entry, id, offer }
  }
  return null
}

/**
 * Record how an offer went. `gone` is why its session can't take it, when it can't. `claimed` means the runner has already had
 * this offer and can't say whether it arrived, so it isn't sent again.
 */
export function ackDraft({ entry, id, offer }, { error, claimed, gone, now }) {
  if (error && !claimed) {
    delete offer.printedAt
    offer.error = error.slice(0, 200)
    if (!gone || offer.role !== "author") return { ok: true, changed: true, reason: "recorded the failed delivery; the draft offer stays waiting" }
    entry.refused = offer.session
    delete entry.waiting
    return { ok: true, changed: true, reason: "the author can't be reached; the next poll offers the draft to the drain's session" }
  }
  const { role, session, holds, firstAt = now } = offer
  entry.offered = [...new Set([...entry.offered, ...holds])].sort()
  entry.last = { id, role, session, holds, firstAt, ...(claimed && { unconfirmed: true }) }
  // A late receipt from the author leaves an offer already made to the successor as it is.
  if (role === "author") delete entry.offers[id]
  else delete entry.offers
  if (role !== "author" || entry.waiting === id) delete entry.waiting
  return { ok: true, changed: true, reason: claimed ? "delivery unconfirmed; the draft won't be offered again for these holds, and status names it" : "recorded the draft offer's delivery" }
}

/** A receipt that arrives after the runner couldn't confirm the same offer. */
export function confirmDraft(state, id) {
  const entry = Object.values(state?.drafts?.seen ?? {}).find(({ last }) => last?.id === id && last.unconfirmed)
  if (entry) delete entry.last.unconfirmed
  return Boolean(entry)
}

export function draftWarnings(state) {
  const live = Object.entries(state.drafts?.seen ?? {}).filter(([, { goneAt }]) => goneAt === undefined)
  const list = (title, items) => items.length ? `, ${title}: ${items.join(", ")}` : ""
  return list("draft offers waiting", live.filter(([, { waiting }]) => waiting)
    .map(([number, { offers, waiting }]) => `#${number} to its ${offers[waiting].role}${offers[waiting].error ? ` (not delivered: ${offers[waiting].error})` : ""}`)) +
    list("draft offers unconfirmed", live.filter(([, { last }]) => last?.unconfirmed)
      .map(([number, { last }]) => `#${number} to its ${last.role} (ask session ${last.session.slice(0, 8)} whether it has it)`)) +
    list("drafts Desk can't offer", live.filter(([, { stuck }]) => stuck).map(([number, { stuck }]) => `#${number} ${stuck}`))
}
