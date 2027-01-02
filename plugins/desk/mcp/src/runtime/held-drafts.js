// A draft pull request can wait for a hold as an issue can. When its last hold ends, its saved branch is offered to its author
// once, and to one successor if the author is gone or says they can't continue. Nothing here writes to GitHub, and an offer never
// marks a draft ready or merges it. Nothing is read until the runner's config records an ended hold. See docs/issue-drains.md.
import { createHash } from "node:crypto"
import { withoutFences } from "../desk/card-text.js"
import { byMergeKeeper, liveClaim, ownClaimName } from "./issue-claims.js"
import { draftWaits, publicationLimit } from "./issue-waits.js"
import { sameSession } from "./keepers.js"

const SYNC_MS = 3_600_000
const RETRY_MS = 10 * 60_000
/** GitHub's times are in whole seconds, so a draft that changed this recently is read once more. */
const SETTLE_MS = 60_000
const DELIVERY_LEAD_MS = 60_000
const GONE_MS = 30 * 24 * SYNC_MS
const ALL_COMMENTS = "1970-01-01T00:00:00Z"
const LINKED_ISSUES = 10

const sessionLine = /^Session: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[ \t]*$/gimu
// The session a commit names, which Desk's Git hook adds.
const commitSession = commit => [...commit.commit.message.matchAll(sessionLine)].at(-1)?.[1].toLowerCase()

const sameLogin = (a, b) => a?.toLowerCase() === b.toLowerCase()
const watched = (row, login) => row.state === "open" && row.draft === true && (sameLogin(row.user?.login, login) || row.user?.type === "Bot")
const pullUrl = (repo, number) => `https://github.com/${repo}/pull/${number}`

function declinedAt(comments, login) {
  const times = comments
    .filter(({ body, user }) => sameLogin(user?.login, login) && /^ {0,3}Can['’]t continue:/mu.test(withoutFences(body)))
    .map(({ updated_at }) => Date.parse(updated_at))
  return times.length ? Math.max(...times) : undefined
}

const reference = String.raw`(?:https://github\.com/[\w.-]+/[\w.-]+/(?:issues|pull)/|(?:[\w.-]+/[\w.-]+)?#)\d+\b`
const references = text => text.match(new RegExp(reference, "giu")) ?? []
// "For" and "issue" are ordinary words, so they count only at the start of a line or after a word for the work itself.
const worksOn = String.raw`(?:\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|address(?:e[sd])?|implement(?:s|ed)?|solve[sd]?|complete[sd]?|refs?|references|relate[sd] to|contributes? to|part of|(?:is|work|draft|change|fix|patch|PR|pull request) for)|^(?:• |#+ )?(?:for|(?:(?:tracking|linked|related|parent) )?issues?))\b:?`
const noun = String.raw`(?:issues?|bugs?|tasks?|tickets?)\b`
const kind = String.raw`(?: +(?:the +)?(?:following +)?${noun}:?)?`
// "Fixes #1 (part) and #7": a note in brackets may follow each one.
const series = String.raw`(${reference}(?:(?: *\([^()\n]*\))?(?: *[,;] *(?:and +)?| +and +| *& *| +)(?:${noun} +)?${reference})*)`
const inline = new RegExp(String.raw`${worksOn}${kind} *${series}`, "gimu")
const list = new RegExp(String.raw`${worksOn}${kind}[ \t]*\n\s*((?:• .*(?:\n|$))+)`, "gimu")
// A list can name the work before its number ("the widget, #7"). Prose mentioning a number isn't a list of issues.
const item = new RegExp(String.raw`^• (?:[^#():\n]*[,:] +)?(?:${noun} +)?${series}`, "gimu")

/** The issues in this repository that a pull request's body says it is for. */
export function issuesNamed(repo, number, body) {
  const text = withoutFences(body ?? "").replaceAll("\r", "").replace(/<!--[\s\S]*?(?:-->|$)/gu, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ x]\][ \t]+)?/gimu, "• ")
    .replace(/\[([^\]]*)\]\(<?([^)>\s]*)[^)]*\)/gu, (_, words, link) => references(words).length ? words : references(link)[0] ?? words)
    .replace(/<(https:[^>\s]*)>/gu, "$1")
    .replace(/\bGH-(\d+)\b/giu, "#$1")
    // An underscore inside a word is part of a name, not emphasis.
    .replace(/[*`]|(?<!\w)_+|_+(?!\w)/gu, "")
  const items = [...text.matchAll(list)].flatMap(([, lines]) => [...lines.matchAll(item)])
  const found = [...text.matchAll(inline), ...items]
    .flatMap(([, named]) => references(named.replace(/\([^()]*\)/gu, "")))
    .map(name => /^(?:https:\/\/github\.com\/)?(.*?)(?:\/issues\/|\/pull\/|#)(\d+)$/iu.exec(name))
    .filter(([, name]) => sameLogin(name || repo, repo))
    .map(match => Number(match[2]))
  return [...new Set(found)].filter(named => named !== number)
}

// Why this draft, or an issue it is for, still waits. Undefined once every hold there has ended and nothing else is a wait.
function standing({ holds, other }, ended, on = "") {
  const left = holds.filter(key => !ended.includes(key))
  if (left.length) return `waits for ${left.join(", ")}${on}`
  return other ? `has another wait or a waiting label${on}` : undefined
}

// Remember which holds explained a label while both are visible. The lines can disappear before the next successful read.
function rememberLabels(entry, number, { labels, holds }) {
  const previous = entry.labels?.[number] ?? {}
  // Older polls saved only labels whose holds had already ended.
  const known = Array.isArray(previous) ? Object.fromEntries(previous.map(name => [name, []])) : previous
  entry.labels ??= {}
  const linked = Object.fromEntries(labels.map(name => [name, holds.length ? holds : known[name]]))
  entry.labels[number] = linked
  return linked
}

function withLabels(entry, number, waits, ended) {
  const linked = rememberLabels(entry, number, waits)
  return { ...waits, other: waits.other || Object.values(linked).some(keys => !keys?.every(key => ended.includes(key))) }
}

// The offer made last, whatever became of its receipt.
const newest = ({ offers, last }) => [...Object.entries(offers ?? {}).map(([id, offer]) => ({ ...offer, id })), ...(last ? [last] : [])]
  .filter(({ firstAt }) => firstAt).reduce((a, b) => b.firstAt > (a?.firstAt ?? 0) ? b : a, undefined)

// The hold parts to offer now, and whether they go to the successor whoever wrote the draft.
function partsToOffer(entry, holds) {
  const latest = newest(entry)
  const fresh = holds.filter(key => !entry.offered.includes(key))
  // Counted from when the offer was first printed: its receipt can come after the answer, or never. A decline that was already
  // there when the offer was made answered an earlier one.
  const turnedDown = latest?.role === "author" && entry.declined > (latest.declined ?? 0) && entry.declined >= latest.firstAt - DELIVERY_LEAD_MS
  if (turnedDown && latest.unconfirmed) return { holds: [...new Set([...latest.holds, ...fresh])].sort(), passedOn: true, latest }
  const unreceived = latest?.role === "successor" && entry.offers?.[latest.id]
  if ((turnedDown || unreceived) && fresh.every(key => latest.holds.includes(key))) return { holds: latest.holds, passedOn: true, latest }
  return fresh.length ? { holds: fresh, latest } : null
}

// The hold parts a draft waits for: those written on it, those on an issue it is for, which this poll has already read, and those
// it is `owed` an offer for, whose lines may be gone by now.
function holdsOn(state, entry, ended) {
  const onIssues = entry.issues.flatMap(named => {
    const marker = state.seen[named]
    if (!marker || marker.goneAt !== undefined) return []
    const holds = marker.lookAgain?.holds?.map(hold => hold.key) ?? []
    if (marker.lookAgain?.labels) rememberLabels(entry, named, { labels: marker.lookAgain.labels, holds })
    return holds
  })
  const inGit = Object.entries(entry.git ?? {}).flatMap(([key, claim]) => state.seen[key]?.goneAt === undefined ? claim.holds : [])
  return [...new Set([...entry.waits.holds, ...onIssues, ...inGit, ...(entry.owed ?? []).filter(key => ended.includes(key))])]
}

// Once every hold has ended, the draft is owed its offer until that arrives. The drain is told to take the ended lines off its
// issue, so they can't be what the offer depends on.
function owe(entry, holds, ended) {
  const parts = partsToOffer(entry, holds)
  if (!parts) delete entry.owed
  else if (holds.every(key => ended.includes(key))) entry.owed = parts.holds
  return parts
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

function release(entry) {
  delete entry.stuck
  delete entry.claimedBy
}

async function readDraft(api, { repo }, number, entry, now) {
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
  release(entry)
  return { pull, comments }
}

// A listing can lag or omit a reference. A history must contain every tip we already know, regardless of which read saw it.
function claimHistory(answer, state, entry, number, login) {
  const ref = state.claimRefs.refs[number]
  const known = [ref, state.seen[number]?.claimRef, entry.git?.[number]?.head]
  if (!answer || known.some(id => id && !answer.ids.some(commit => commit.startsWith(id)))) return undefined
  const { holds, restriction, other } = draftWaits({}, answer.claims, login)
  return { ref, head: answer.ids.at(-1), holds, restriction, other }
}

// A commit on a claim doesn't change the draft or issue listing. Keep only the hold keys for discovery; every offer reads the claims again.
async function readClaimHolds(api, repo, number, entry, state, { canRead, canSpend, now }) {
  const { refs, unlisted } = state.claimRefs
  const numbers = [number, ...entry.issues.filter(n => state.seen[n]?.goneAt === undefined)]
  const changed = numbers.filter(n => unlisted || (refs[n] && (entry.git?.[n]?.ref !== refs[n] || entry.git[n].other === undefined)))
  for (const key of Object.keys(entry.git ?? {})) {
    if (!numbers.includes(Number(key))) delete entry.git[key]
  }
  if (!changed.length || entry.issues.length > LINKED_ISSUES) return true
  if (!canRead(1 + changed.filter(n => n !== number && !state.seen[n]).length)) return false
  if (!canSpend()) {
    entry.stuck = "waits for GitHub's allowance to refill, so that Desk can read the claims on it"
    return false
  }
  entry.triedAt = now
  const kept = await api.keptClaims(repo, changed, canSpend, Boolean(unlisted))
  if (kept.refused) throw kept.refused
  for (const n of changed) {
    const answer = kept.get(n)
    const history = claimHistory(answer, state, entry, n, api.login)
    if (!history) throw Object.assign(new Error(`Wait for the next poll: GitHub hasn't returned the listed claims on #${n}`), { code: "drains_claims_unread" })
    if (history.holds.length && n !== number && !state.seen[n]) {
      if (!canRead()) return false
      const issue = await api.issue(repo, n)
      if (issue.state !== "open") {
        delete entry.git?.[n]
        continue
      }
      rememberLabels(entry, n, draftWaits(issue, answer.claims, api.login))
    }
    entry.git ??= {}
    entry.git[n] = history
  }
  return true
}

// Who gets the offer, decided from what GitHub says now. Null while a hold stands or somebody else has the work, and undefined
// when there is no time to finish the check.
async function recipient(api, drain, number, entry, { now, successor, canRead, state, reminderOnly }) {
  const { repo, endedHolds: ended } = drain
  const stop = why => {
    entry.stuck = why
    return null
  }
  const draft = await readDraft(api, drain, number, entry, now)
  if (!draft) return null
  if (entry.issues.length > LINKED_ISSUES) return stop(`names ${entry.issues.length} issues and Desk checks ${LINKED_ISSUES}, so name fewer in its description`)
  if (!canRead()) return undefined
  // Discovery alone cannot tell us who owns the work now.
  const kept = await api.keptClaims(repo, [number, ...entry.issues], canRead)
  if (kept.refused) throw kept.refused
  // Record every newer history before a hold or claim on any one of them stops this offer.
  const checked = new Map()
  for (const [n, answer] of kept) {
    const history = claimHistory(answer, state, entry, n, api.login)
    if (!history) continue
    entry.git ??= {}
    entry.git[n] = history
    checked.set(n, answer.claims)
  }
  const unseen = on => stop(`can have an owner Desk doesn't see, because the claims kept in git ${on} can't be read`)
  const onDraft = checked.get(number)
  if (!onDraft) return unseen("on it")
  const draftComments = [...draft.comments, ...onDraft]
  const noted = withLabels(entry, number, draftWaits(draft.pull, draftComments, api.login), ended)
  let issueRestriction
  const still = standing(noted, ended)
  if (still) return stop(still)
  const threads = [{ comments: draftComments, on: "" }]
  const holds = new Set([...noted.holds, ...(entry.owed ?? [])])
  for (const named of entry.issues) {
    let issue
    try {
      issue = await api.issue(repo, named)
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error
      return stop(`names #${named}, which GitHub can't find, so correct its description`)
    }
    if (issue.state !== "open") {
      delete entry.git[named]
      continue
    }
    const onIssue = checked.get(named)
    if (!onIssue) return unseen(`on #${named}`)
    const comments = [...await api.comments(repo, named, ALL_COMMENTS), ...onIssue]
    const waits = withLabels(entry, named, draftWaits(issue, comments, api.login, issueRestriction), ended)
    issueRestriction = waits.restriction
    const why = standing(waits, ended, ` on #${named}`)
    if (why) return stop(why)
    for (const key of waits.holds) holds.add(key)
    threads.push({ comments, on: ` on #${named}` })
  }
  entry.issueRestriction = issueRestriction
  if (reminderOnly) return null
  const parts = partsToOffer(entry, [...holds].sort())
  // The author can withdraw a decline between discovery and this final read.
  if (entry.last?.unconfirmed && !parts?.passedOn) return null
  if (!parts) {
    delete entry.owed
    return null
  }

  const commits = await api.pullCommits(repo, number)
  const author = commits.map(commitSession).findLast(Boolean)
  // A rebase keeps the time a commit was first written.
  const written = commits.filter(commit => commitSession(commit) === author).map(({ commit }) => Date.parse(commit.author.date))
  const backSince = time => Math.max(...written) > time
  const { latest } = parts
  const reason = !author ? "unnamed" : sameSession(author, successor) ? "yours" :
    state.successor?.to === successor && state.successor.handovers?.some(({ session }) => sameSession(session, author)) ? "replaced" :
    entry.refused?.session === author && !backSince(entry.refused.at) ? "unreachable" :
      latest?.role === "successor" && (parts.passedOn || !backSince(latest.firstAt)) ? latest.reason :
        parts.passedOn ? "declined" : undefined

  // A claim names no session. If the author's session was the first to commit here, the claim that stood then is theirs, and so is
  // any later one under that name, unless it also stood when somebody else began here: then it could be either's. Nothing else
  // shows whose a claim is: anybody can claim after that, and a session that commits second can be helping whoever claimed.
  const began = new Map()
  for (const row of commits) {
    const session = commitSession(row)
    const time = Date.parse(row.commit.author.date)
    if (!(began.get(session) <= time)) began.set(session, time)
  }
  // Later commits that name no session are merges and bots.
  if (began.get(undefined) > began.get(author)) began.delete(undefined)
  const claimsAt = time => threads.flatMap(({ comments }) =>
    liveClaim({ account: api.login }, comments.filter(({ created_at }) => Date.parse(created_at) <= time), 0, time)?.name ?? [])
  const others = [...began].filter(([session]) => session !== author).map(([, time]) => time)
  const first = author && others.every(time => time > began.get(author))
  const authorsClaims = first ? claimsAt(began.get(author)).filter(name => !others.flatMap(claimsAt).includes(name)) : []
  const own = [...(!reason || reason === "yours" ? authorsClaims : []), ...(reason && drain.claimAs ? [drain.claimAs] : [])]
  const pushedAt = Math.max(0, ...commits.filter(row => !byMergeKeeper(row)).map(({ commit }) => Date.parse(commit.committer.date)))
  for (const { comments, on } of threads) {
    const claim = liveClaim({ account: api.login }, comments, pushedAt, now)
    if (!claim || own.includes(claim.name) || (reason && ownClaimName(drain.claimAs, claim.name))) continue
    entry.claimedBy = claim.name
    return stop(`waits for ${claim.name} to release its claim${on}, or for that claim to lapse`)
  }
  return { role: reason ? "successor" : "author", session: reason ? successor : author, holds: parts.holds, ...(reason && { reason }), ...(entry.declined && { declined: entry.declined }) }
}

function saveOffer(repo, number, entry, offer, now) {
  const identity = [repo, number, offer.role, offer.session, offer.holds]
  // A verified miss ends one attempt. Its callbacks cannot settle the next one, even for the same session and holds.
  if (entry.retryOf) {
    identity.push(entry.retryOf)
    delete entry.offers?.[entry.retryOf]
  }
  const id = `draft-${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16)}`
  if (entry.last?.unconfirmed && offer.role === "successor") delete entry.last.unconfirmed
  // An offer that no longer stands is kept too: its receipt can still arrive. The first reason stays, so a repeat reads the same.
  entry.offers = { ...entry.offers, [id]: { ...offer, ...entry.offers?.[id], checkedAt: now } }
  entry.waiting = id
}

/**
 * Look at the drafts that wait for a hold, and check again on GitHub each one that is due an offer. `canRead(reads)` says whether
 * there is time for more, and `canSpend()` whether GitHub's allowance has room for the claims. A draft it leaves, or can't read, waits for the next poll.
 */
export async function pollDrafts(api, drain, state, { listed, now, canRead, canSpend, successor }) {
  const drafts = state.drafts ?? { seen: {} }
  const { syncedAt } = drafts
  // Forgotten until the changes are merged, so a poll that fails reads the whole list next time.
  delete drafts.syncedAt
  if (!drain.endedHolds || drain.pickupJournal || !api.openPulls) {
    for (const entry of Object.values(drafts.seen)) {
      delete entry.waiting
      release(entry)
    }
    return
  }
  state.drafts = drafts
  const ended = drain.endedHolds
  // Noted before anything is read, because a poll that runs out of time still tells the drain to take the ended lines off its issue.
  for (const entry of Object.values(drafts.seen)) {
    if (!entry.waits) continue
    // Earlier inventories lack the label list and may include passing mentions. Refresh them even on an unchanged listing.
    if (!entry.waits.labels) {
      entry.unread = true
      owe(entry, [...entry.waits.holds, ...(entry.owed ?? [])], ended)
    } else owe(entry, holdsOn(state, entry, ended), ended)
  }
  if (!canRead()) return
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
        await readDraft(api, drain, number, entry, now)
        if (entry.goneAt !== undefined) {
          delete entry.waiting
          continue
        }
      }
      if (!await readClaimHolds(api, drain.repo, number, entry, state, { canRead, canSpend, now })) return
      const holds = holdsOn(state, entry, ended)
      const parts = owe(entry, holds, ended)
      const own = [...entry.waits.holds, ...(entry.git?.[number]?.holds ?? [])]
      const { other } = withLabels(entry, number, { ...entry.waits, holds: own }, ended)
      const waiting = standing({ holds, other }, ended)
      if (entry.last?.unconfirmed && !parts?.passedOn) continue
      const printed = Object.values(entry.offers ?? {}).some(({ role, printedAt }) => now - printedAt < RETRY_MS && !(parts?.passedOn && role === "author"))
      // An issue reminder can outlive its draft offer. Recheck the same sources without reserving another delivery.
      const reminderOnly = (!parts || printed) && (entry.last || entry.waiting) &&
        state.pending.some(event => event.endedHolds && entry.issues.includes(event.number))
      if ((!parts && !reminderOnly) || waiting) {
        delete entry.waiting
        release(entry)
        // Worth saying only once something that held it has ended.
        if (parts?.passedOn || parts?.holds.some(hold => ended.includes(hold))) entry.stuck = waiting
        continue
      }
      if (!reminderOnly && (entry.checkAt > now || printed)) continue
      if (!canRead(4 + 2 * Math.min(entry.issues.length, LINKED_ISSUES))) return
      if (!canSpend()) {
        entry.stuck = "waits for GitHub's allowance to refill, so that Desk can read the claims on it"
        continue
      }
      entry.triedAt = now
      const offer = await recipient(api, drain, number, entry, { now, successor, canRead, state, reminderOnly })
      if (offer === undefined) return
      if (reminderOnly) continue
      delete entry.waiting
      if (offer) saveOffer(drain.repo, number, entry, offer, now)
      else entry.checkAt = now + RETRY_MS
    } catch (error) {
      if (error.rateLimited || error.code === "drains_gh_token_refused") throw error
      entry.unread = true
      failure ??= Object.assign(new Error(`Read draft #${number} at the next poll: ${error.message}`), { code: "drains_draft_unread" })
    }
  }
  if (failure) throw failure
}

const WHY = {
  unnamed: "Its commits don't say which session worked on it, so its saved branch is offered to you.",
  yours: "You worked on it last, so its saved branch is offered to you.",
  replaced: "A drain you replaced worked on it last, so its saved branch is offered to you.",
  unreachable: "Its author's session can't be reached, so its saved branch is offered to you.",
  declined: "Its author says they can't continue, so its saved branch is offered to you.",
}

// The draft can change while its issue wake is still pending, without another offer being due.
const currentLimit = (number, entry) => publicationLimit([entry.waits?.restriction, entry.git?.[number]?.restriction, entry.issueRestriction])

function draftMessage(repo, number, id, { reason, holds }, restriction) {
  const lead = `Draft ${pullUrl(repo, number)}:`
  const who = WHY[reason] ?? "You worked on it last, so its saved branch is offered to you first."
  const cannot = reason ? "" : " If you can't continue, push what you have, release your claim and comment on the draft with a line that starts `Can't continue:` and says why. Desk then offers it to one other session."
  const action = restriction
    ? `${restriction} Use a local copy of the saved branch only within that limit. Do not push, comment, change claims or labels, mark the draft ready or merge it. If you can't continue, keep your work local and tell the coordinator privately.`
    : `Then claim the issue the way the repository does, continue from the pushed branch, and remove only the \`Look again by:\` and \`Hold:\` lines of those holds, wherever they still are on the draft and the issue, with any waiting label that was only for them. This is not an approval: don't mark the draft ready or merge it because of this message. The usual review and publication rules still apply.${cannot}`
  const message = `${lead} these holds have ended (${holds.join(", ")}). ${who} First read the draft, the issue it names and their newest comments. Stop if somebody else has claimed it, in any words, or pushed to it, or if another wait or instruction prevents this work. ${action} Offer ID: ${id}.`
  return { replaces: lead, message }
}

// What the drain should do about a draft that already has the work of an issue whose hold ended.
function draftAdvice({ offers, waiting, last, stuck, claimedBy }) {
  if (last?.unconfirmed) return `Check whether session ${last.session} received offer ${last.id}. Don't start the work or send it elsewhere while delivery is uncertain.`
  if (claimedBy) return `${claimedBy} has claimed it. If that claim is yours, continue from the draft's branch. If not, leave the work to them.`
  if (stuck) return `Desk hasn't offered it to anybody, because it ${stuck}. Clear that first, and don't start the work again elsewhere.`
  if ((offers?.[waiting] ?? last)?.role === "successor") return "It is offered to you, so continue from the draft's branch and don't start the work again."
  return "Review the wait on the issue, but don't continue that work or start a worker for it: Desk offers the draft to its author first, and to you if they can't take it."
}

/** For a wake about an issue whose hold ended: whether a draft already has the work, and who goes on with it. */
export function draftNote(state, events) {
  const ended = events.filter(event => event.endedHolds).map(event => event.number)
  if (!state.drafts || !ended.length) return ""
  const live = Object.entries(state.drafts.seen).filter(([, { goneAt }]) => goneAt === undefined)
  const covered = new Set()
  const notes = live.flatMap(([number, entry]) => {
    const named = ended.filter(issue => entry.issues?.includes(issue))
    for (const issue of named) covered.add(issue)
    const restriction = currentLimit(number, entry)
    const limit = restriction ? ` ${restriction}` : ""
    return named.length ? [` Draft #${number} already has the work for ${named.map(issue => `#${issue}`).join(", ")}.${limit} ${draftAdvice(entry)}`] : []
  })
  const unknown = state.drafts.syncedAt === undefined || live.some(([, { issues }]) => !issues) ? ended.filter(issue => !covered.has(issue)) : []
  if (unknown.length) notes.push(` Before you start on ${unknown.map(issue => `#${issue}`).join(", ")}, look for an open draft that already has the work: Desk couldn't read them all this time.`)
  return notes.join("")
}

/** The offers checked in this poll, for a drain whose config still says what the check relied on. */
export function draftWakes(drain, state, now, configured, done, handover) {
  const wakes = []
  const due = Object.entries(state?.drafts?.seen ?? {}).filter(([, { offers, waiting }]) => offers?.[waiting]?.checkedAt === now)
  if (!due.length) return wakes
  let current
  try {
    current = configured()
  } catch { /* A config that can't be read right now leaves these offers to the next poll, not every wake. */ }
  if (current?.session !== drain.session || current?.account !== drain.account) return wakes
  for (const [number, entry] of due) {
    const { offers, waiting: id, waits } = entry
    const offer = offers[id]
    if (standing({ holds: [...waits.holds, ...offer.holds], other: waits.other }, current.endedHolds ?? [])) continue
    const news = handover(offer, id)
    if (news === null) continue
    offer.printedAt = now
    offer.firstAt ??= now
    const { replaces, message } = draftMessage(drain.repo, number, id, offer, currentLimit(number, entry))
    wakes.push({ id, occurrence: id, repo: drain.repo, session: offer.session, replaces, message: message + news, done: done(drain.repo, id, offer.session) })
  }
  return wakes
}

export function draftOffer(state, id, session, error) {
  for (const [number, entry] of Object.entries(state?.drafts?.seen ?? {})) {
    const offer = entry.offers?.[id]
    if (offer && offer.session === session && !(error && entry.retryOf === id)) return { number, entry, id, offer }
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
    entry.refused = { session: offer.session, at: now }
    delete entry.waiting
    return { ok: true, changed: true, reason: "the author can't be reached; the next poll offers the draft to the drain's session" }
  }
  const { role, session, holds, reason, declined, firstAt } = offer
  entry.offered = [...new Set([...entry.offered, ...holds])].sort()
  entry.last = { id, role, session, holds, firstAt, ...(reason && { reason }), ...(declined && { declined }), ...(claimed && { unconfirmed: true }) }
  // A late receipt from the author leaves an offer already made to the successor as it is.
  // Any earlier offer to the author is over, so an answer to it can't count against this one.
  if (role === "author") entry.offers = Object.fromEntries(Object.entries(entry.offers).filter(([, other]) => other.role !== "author" || other.firstAt > firstAt))
  else delete entry.offers
  if (role !== "author" || entry.waiting === id) delete entry.waiting
  return { ok: true, changed: true, reason: claimed ? "delivery unconfirmed; check status before retrying the draft offer" : "recorded the draft offer's delivery" }
}

/** Only a definitive receipt for the original offer can settle an uncertain delivery. */
export function settleDraft(state, id, session, error) {
  const entry = Object.values(state?.drafts?.seen ?? {}).find(({ last }) => last?.id === id && last.session === session && last.unconfirmed)
  if (!entry || (error && error !== "not delivered")) return { ok: true, changed: false, reason: "no matching draft offer is waiting" }
  delete entry.last.unconfirmed
  if (!error) return { ok: true, changed: true, reason: "confirmed the draft offer's delivery" }
  // Keep the old receipt address until a new attempt is reserved, so late success can still cancel the retry.
  const { holds } = entry.last
  entry.retryOf = id
  entry.offered = entry.offered.filter(key => !holds.includes(key))
  entry.owed = [...new Set([...(entry.owed ?? []), ...holds])]
  entry.offers = { ...entry.offers, [id]: entry.last }
  delete entry.last
  delete entry.checkAt
  return { ok: true, changed: true, reason: "confirmed non-delivery; the next poll checks the draft again before retrying" }
}

export function draftWarnings(state) {
  const live = Object.entries(state.drafts?.seen ?? {}).filter(([, { goneAt }]) => goneAt === undefined)
  const list = (title, items) => items.length ? `, ${title}: ${items.join(", ")}` : ""
  return list("draft offers waiting", live.filter(([, { waiting }]) => waiting)
    .map(([number, { offers, waiting }]) => `#${number} to its ${offers[waiting].role}${offers[waiting].error ? ` (not delivered: ${offers[waiting].error})` : ""}`)) +
    list("draft offers unconfirmed", live.filter(([, { last }]) => last?.unconfirmed)
      .map(([number, { last }]) => `#${number} to its ${last.role} (ask session ${last.session} whether it has ${last.id}; only if the runner confirms it never arrived and can't still arrive, run its original done command with --error "not delivered")`)) +
    list("drafts not offered", live.filter(([, { stuck }]) => stuck).map(([number, { stuck }]) => `#${number} ${stuck}`))
}
