import { createHash } from "node:crypto"
import { withoutFences } from "../desk/card-text.js"
import { hasReview, issueWaits, remainingReview, reviewTime } from "./issue-waits.js"

export const CARRY = "carry on"
export const RELEASED = "released"
export const releasedWork = marker => Boolean(marker?.released) && !marker.releaseHeld && marker.goneAt === undefined
// `marker.pull` is the last answer about the claim's pull requests: the merged ones' names once none is open, or true when a wake
// found one that keeps the claim out, until the claim is read again. A claim that names a pull request stays out until it merged.
const mergedPull = marker => typeof marker.pull === "string" ? marker.pull : undefined
const inPull = marker => marker.pull === true || Boolean(marker.pulls && !mergedPull(marker))
export const carriable = marker => Boolean(marker.claim) && !inPull(marker)
const mergeDue = marker => Boolean(mergedPull(marker)) && !marker.claim.waiting && !marker.notifiedMerges?.includes(marker.pull)
export const claimDue = marker => carriable(marker) &&
  (mergeDue(marker) || Boolean(marker.claim.handoff && !marker.notifiedHandoffs?.includes(marker.claim.handoff)))
export const claimOwner = drain => drain?.claimAs && JSON.stringify([drain.account.toLowerCase(), drain.claimAs, drain.session])
/** A drain claims each start of a worker under a name of its own, `<claimAs>-<issue>-<MMDDHHMM>`, so a worker that turns up late from a failed start is refused. */
export const ownClaimName = (claimAs, name) => Boolean(claimAs) && typeof name === "string" &&
  (name === claimAs || (name.startsWith(`${claimAs}-`) && /^\d+-\d{8}(?:-\d+)?$/u.test(name.slice(claimAs.length + 1))))
const DAY_MS = 24 * 3_600_000
export const offeredDaily = claim => Boolean(claim?.accepted || claim?.waiting || claim?.merged)
// A blocked or waiting claim is never news in itself.
export const offersNow = marker => carriable(marker) && !marker.claim.waiting
// Every wake carries the other claims. These rest for a day once delivered. An edit offers an accepted one
// again at once. One that says it is blocked or waiting rests for a day after an edit too. A merge ends the rest once.
export function claimAtRest(marker, now) {
  const { claim, dailyOffer: last } = marker
  if (!(offeredDaily(claim) || mergedPull(marker)) || mergeDue(marker)) return false
  const offered = last?.id === claim.id && last.at === claim.at ? Date.parse(last.offeredAt) : -Infinity
  return now - Math.max(offered, claim.waiting ? Date.parse(claim.at) : -Infinity) < DAY_MS
}

// A claim nobody has renewed for two hours may have lost its worker. Only a fresh check of its open pull requests' last push can say
// whether it has, so it is a candidate until then. A wait, a local review or a publication hold keeps it out.
const claimLapsing = (marker, now) => Boolean(marker.claim) && !marker.claimUnread && !marker.claim.waiting && !marker.claim.localReview &&
  !marker.claim.publicationHeld && now - Date.parse(marker.renewedAt) > LAPSE_MS

const restricted = waits => Boolean(waits?.localReviews?.length || waits?.publicationHeld || waits?.holds?.some(hold => hold.key.endsWith(":publish")))
// Released work comes back on every poll until somebody takes it. While its notes still hold publication, once a day is enough: only a part the hold doesn't cover could start.
export const releaseRests = ({ released, dailyOffer: last, lookAgain }, now) => restricted(lookAgain) &&
  last?.id === released.id && last.at === released.at && now - Date.parse(last.offeredAt) < DAY_MS

const held = /^drain:\s*needs /iu
const paused = /^(?:blocked(?: by)?|blocker|waiting (?:on|for))(?:[:. ]|$)/imu
const released = /^claim released(?:[:. ]|$)/imu
const pullLine = /^(?:pull request|PR):? (?:#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:[:., ].*|$)/gimu
const pullLink = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/giu
const pullRef = /(?<![\w/.-])([\w.-]+\/[\w.-]+)?#(\d+)\b/gu
// Every pull request the claim says carries its work, as `owner/name#number`.
const pullsNamed = (repo, ...texts) => [...new Set(texts.flatMap(text => [...text.matchAll(pullLine)]).flatMap(([line]) =>
  [...line.replace(pullLink, " $1#$2 ").matchAll(pullRef)].map(([, where, id]) => `${where ?? repo}#${id}`.toLowerCase())))]
const accepted = /^review accepted\b/imu
const claimed = /^\s*<!-- ouro-claim: ([a-zA-Z0-9_.-]+) -->\s*$/gmu
export const DRAIN_STATUS_MARKER = "<!-- ouro-drain-status -->"
/** A named drain's request or answer to somebody ends with its named marker, unindented: anywhere else, the marker may be a quote in an answer. */
export const signedRequest = body => /(?:^|\n)<!-- ouro-drain-status: [\w.-]+ -->\s*$/u.test(withoutFences(body))
export const statusNames = body => [...withoutFences(body).matchAll(/^[ \t]*<!-- ouro-(?:drain-status|claim): ([\w.-]+) -->[ \t]*\r?$/gmu)].map(match => match[1])

const release = /^\s*<!-- ouro-claim-release: ([a-zA-Z0-9_.-]+) -->\s*$/gmu
const takenFrom = /^Taken over by \S+ from ([a-zA-Z0-9_.-]+): /u
const LAPSE_MS = 2 * 3_600_000
const handingOut = /^(?:Claimed by [\w.-]+: b|B)eing handed to a worker, which has yet to say it has started\./mu
const HANDOUT_MS = 30 * 60_000
const LOOK_MS = 3_600_000

// From when a wait keeps a claim only by the rules of keptWaits, as waits_strict_from in tools/ouro-pr/ouro-pr.sh in ourostack/.github. One written before keeps the issue out as it did.
export const STRICT_FROM = Date.parse("2027-01-03T18:00:00Z")
// The ways to say what the work waits for: `Waiting for #12`, `Blocked by PR #12`, `- Waiting for <link>`. One of the words people use instead counts the same.
const WAITS = String.raw`^(?:[-*+] +)?(?:blocked(?: by| on)?|blocker|waiting (?:for|on)):? +`
const WAITS_FOR = new RegExp(WAITS + String.raw`(?:(?:the )?(?:issue|pr|pull request|run) )?(?:\[[^\]]*\]\(|<)?(?:https://github\.com/([\w.-]+/[\w.-]+)/(issues|pull|actions/runs)/|([\w.-]+/[\w.-]+)?#)(\d+)(?=$|[\s).,;:>'’])`, "iu")
// A link to a part of a run or a pull request, such as a job or the changed files, names the whole. One to a comment on an issue names no issue to wait for.
const PART_OF = /(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:actions\/runs\/\d+(?=[/?#])|pull\/\d+(?=\/(?:files|changes|checks|commits)\b)))[/?#][^\s).,;>]*/iu
const WAITS_UNTIL = new RegExp(WAITS + String.raw`(a (?:release|person|date)|something outside github): *\S`, "iu")

/** What one text of a claim says it waits for, until when, and what was checked. */
// A commitment to implement is work, not a commitment to review or a quoted example.
const WORKS = /^I(?:(?: have|['’]ve)? started| am|['’]m) (?:implementing|building|working on) (?:this\b|it\b|the fix\b)/imu
function claimWait(text, at) {
  const lines = withoutFences(text).split(/\r?\n/u)
  const asked = lines.filter(line => /^ {0,3}Look again by:/u.test(line))
  const times = asked.map(line => /:[ \t]*(.*)$/u.exec(line)[1]).map(reviewTime).filter(Boolean).map(time => Date.parse(time))
  // Before the rule, a time nobody can read held the issue too, as a wait without one did.
  const why = lines.find(line => WAITS_FOR.test(line.replace(PART_OF, "$1")) || WAITS_UNTIL.test(line)) ?? lines.find(line => paused.test(line)) ?? (times.length ? "" : asked[0] ?? "")
  const [, linked, kind, named, number] = WAITS_FOR.exec(why.replace(PART_OF, "$1")) ?? []
  const thing = number && { kind: kind?.toLowerCase() === "actions/runs" ? "run" : "issue", repo: (linked ?? named ?? "").toLowerCase(), number: Number(number) }
  const branch = lines.filter(line => /^(?:Saved )?Branch:|\/tree\//iu.test(line)).join("\n")
  const pull = lines.filter(line => /^(?:pull request|PR):? /iu.test(line)).join("\n")
  return { at: Date.parse(at), ...(why ? { why } : {}), ...(pull ? { pull } : {}), ...((why && !times.length) || asked.length > times.length ? { timeless: true } : {}), ...(branch ? { branch } : {}), ...(!why && times.length && !/(?:^|\s)This issue is free for pickup\.\s*$/mu.test(lines.slice(lines.findLastIndex(line => /^ {0,3}Look again by:/u.test(line))).join("\n")) ? { time: Math.max(...times) } : {}), ...(WORKS.test(withoutFences(text)) ? { works: true } : {}), until: why && times.length ? Math.max(...times) : 0, counts: Boolean(thing) || WAITS_UNTIL.test(why),
    checks: lines.filter(line => /^ {0,3}Checked: *\S/u.test(line)), ...(thing ? { thing } : {}) }
}

/** When the wait in a claim's text ends, or 0 when it keeps nothing. One from before the rule has the two hours after its time that it had. */
export function waitEnds(text, at) {
  const wait = claimWait(text, at)
  return wait.at < STRICT_FROM ? wait.until && wait.until + LAPSE_MS : wait.counts ? wait.until : 0
}

/** The waits that may keep a holder's claims, by the rules `gh ouro-pr` and the PR clock follow: the first line names one thing, and a later
 * time counts only with a "Checked:" line these claims never had. A thing is still to be looked at: it counts only while it's open. */
const FOR_GOOD = 8.64e15 // the last time a date can be
// A wait from before the rule keeps the terms it had for as long as its own lines stay as they were, whatever else the text says since.
// Adding to a claim can move its notes to a newer claim, so any earlier text with the same lines will do.
// One that is changed after the start keeps its old time, or the new one if that is sooner, until it's taken out.
function keptWaits(claims) {
  let most = 0 // the time earned so far: a later one needs a new "Checked:" line, also when it waits for something else
  const checked = new Set()
  const waits = []
  const texts = claims.flatMap(claim => claim.texts.map((text, i, all) => ({ ...text, lost: claim.lost, next: all[i + 1]?.at, after: all.slice(i + 1) })))
  const lostOld = claims.some(claim => claim.lost && claim.made < STRICT_FROM)
  const olds = new Set()
  const linesOf = ({ why, until, time = 0, timeless }) => JSON.stringify([why, until, time, timeless])
  const isOld = text => text.at < STRICT_FROM || olds.has(linesOf(text))
  for (const text of texts.sort((a, b) => a.at - b.at)) {
    const { at, why, until: written, time = 0, timeless, counts, checks, thing, lost, after } = text
    const old = isOld(text)
    if (old && (why || time)) olds.add(linesOf(text))
    // Before the rule, a time alone kept the issue too.
    let until = written || (old ? time : 0)
    if (old) most = Math.max(most, until)
    else if (until && counts && (!most || until <= most || checks.some(line => !checked.has(line)))) most = until
    for (const line of checks) checked.add(line)
    let next = text.next
    let sooner = Infinity
    if (old && after.length && !isOld(after[0])) {
      const gone = after.find(later => isOld(later) || !(later.why || later.time))
      for (const later of after.slice(0, gone ? after.indexOf(gone) : undefined)) sooner = Math.min(sooner, later.until || later.time || Infinity)
      next = gone?.at
      until = Math.min(until, sooner)
    }
    // Before the rule, a wait that gave no time, or one nobody can read, held until somebody took it away or gave it one.
    if (old && timeless) {
      const end = Math.min(sooner, next ?? FOR_GOOD)
      waits.push({ at, until: end, most: end, ...(sooner < FOR_GOOD ? { grace: LAPSE_MS } : {}), ...(next ? { next } : { lasting: true }), ...(lost ? { lost } : {}) })
    }
    // One that may have stood since before the rule, when nobody can read what one of its holder's comments said then.
    if (!old && lostOld && !text.next && (written || time || timeless)) {
      const end = written || time || FOR_GOOD
      waits.push({ at, until: end, most: end, grace: LAPSE_MS, lasting: true, lost: true })
    }
    // What an earlier text waited for shows only whether the claim still stood when the next one was written.
    if (until && (counts || old)) {
      waits.push({ at, until, most, ...(next ? { next } : {}), ...(old ? { grace: LAPSE_MS } : thing ? { thing } : {}), ...(lost ? { lost } : {}) })
    }
  }
  // A newer, shorter wait doesn't cut short one from before the rule that still stands.
  // Each time is judged by what counted when it was written: a later "Checked:" line doesn't make it count after all.
  return waits.map(({ most: then, until, ...wait }) => ({ ...wait, until: Math.min(until, then, wait.next || wait.lasting || wait.grace ? then : most) }))
}

// `gh ouro-pr` can keep a claim as a commit in refs/ouro-claims/<issue> of the issue's repository, because GitHub can refuse new comments.
// commit_claims in tools/ouro-pr/ouro-pr.sh in ourostack/.github is the reader these rules follow.
const commitId = /^[0-9a-f]{40}$/u
const aboutClaim = /^ouro-claim (says|withdraws) ([0-9a-f]{40})(?:\n([\s\S]*))?$/u
const REF_ID = 12

/** Whether an issue's claims have a commit the drain hasn't judged. While GitHub refuses the list, the last one stands, so what was judged against it isn't judged again. */
export const claimsMoved = ({ refs, unlisted }, number, marker) => {
  const ref = refs[number]
  if (unlisted && ref && marker?.claimListed === ref) return false
  return ref ? !marker?.claimRef?.startsWith(ref) : Boolean(marker?.claimRef || marker?.claimUnread)
}

/** Which claims in git count for an issue the list has a commit for, or null when that isn't known and the next poll should ask again.
 * `answer` is what its commits said, if they could be read. While GitHub refuses the list, that can last, so the claims the drain last read stand in: `unread` says the list had named a newer commit than those, so somebody else can have the issue by now, and `stale` that there can be newer ones the list never named. */
export function claimsToJudge({ refs, unlisted }, number, before, answer) {
  const has = start => answer?.ids.some(id => id.startsWith(start))
  // An answer without the commit the list names is older than the list, so it doesn't say who has the issue now.
  if (has(refs[number]) && (!unlisted || !before?.claimRef || has(before.claimRef))) {
    const { unjudged } = before ?? {}
    const firstAt = unjudged ? answer.ids.findIndex(id => id.startsWith(unjudged.claims)) : answer.ids.indexOf(before?.claimRef)
    // A history that no longer has the commit seen first, or a record that doesn't name it, can't say what came after it.
    const judged = unjudged && firstAt < 0 ? answer.ids.length : firstAt
    return {
      replies: answer.claims.map(claim => ({ ...claim, isNew: claim.changed > judged })),
      marker: { claimRef: answer.ids.at(-1), claimListed: refs[number], keptClaims: answer.claims },
    }
  }
  if (!unlisted) return null
  const { claimRef, claimListed, claimUnread, keptClaims = [] } = before ?? {}
  const unread = claimListed === refs[number] ? claimUnread : !claimRef?.startsWith(refs[number])
  return {
    replies: keptClaims.map(claim => ({ ...claim, isNew: false })),
    marker: { ...(claimRef ? { claimRef } : {}), claimListed: refs[number], keptClaims, ...(unread ? { claimUnread: true } : {}) },
    unread,
    stale: true,
  }
}

/** The newest claim commit of every issue in the repository that has one, by number, in one request. GitHub doesn't move an issue's own time for a claim commit, so this is how a drain hears of one. */
export async function readClaimRefs(get, repo, etag, stop) {
  const answer = await get(`/repos/${repo}/git/matching-refs/ouro-claims/`, { etag, stop }).catch(error => {
    // GitHub's answer for a repository without commits.
    if (error.status === 409) return { body: [] }
    throw error
  })
  if (answer.notModified) return answer
  const found = answer.body.map(({ ref, object }) => [/^refs\/ouro-claims\/(\d+)$/u.exec(ref)?.[1], object.sha.slice(0, REF_ID)])
  return { refs: Object.fromEntries(found.filter(([number]) => number)), etag: answer.etag }
}

/** For a wake and for `status`: that GitHub won't list a repository's claim commits, such as to a token that may read issues but not code. */
export const claimsUnlisted = (repo, state) => state?.claimRefs?.unlisted
  ? `the claims kept in git in ${repo} can't be read (${state.claimRefs.unlisted}), so an issue can have an owner Desk doesn't see`
  : ""

// Only what an earlier text of a claim waited for and had checked is kept of it.
const earlierWaits = ({ was = [], body, updated_at }) => [...was, claimWait(body, updated_at)]

/** Claim commits, newest first as GitHub lists them, in the form of comments. Only someone who can write to the repository can push one. `order` is a claim's place among them, and `changed` that of the commit its text comes from. */
function keptClaims(repo, commits) {
  let kept = []
  for (const [order, { id, login, at, message }] of commits.toReversed().entries()) {
    if (!commitId.test(id) || !login || Number.isNaN(Date.parse(at)) || typeof message !== "string") throw Object.assign(new Error("Wait for the next poll: GitHub gave a claim commit without its id, author, date or text."), { code: "drains_claims_unread" })
    const [, does, on, text = ""] = aboutClaim.exec(message) ?? []
    if (does === "withdraws") kept = kept.filter(claim => claim.id !== on)
    else if (does) kept = kept.map(claim => {
      if (claim.id !== on) return claim
      // A correction and the next ready line can both arrive between polls.
      const saved = claim.body.includes("Saved copy:") && checkpointOf(repo, { comment: claim, text: withoutFences(claim.body).trimEnd() }).savedAt
      return { ...claim, body: text, updated_at: at, changed: order, textId: id, was: earlierWaits(claim), ...(saved ? { lastSaved: saved } : {}) }
    })
    else kept.push({ id, order, changed: order, user: { login }, author_association: "MEMBER", body: message, created_at: at, updated_at: at })
  }
  return { claims: kept, ids: commits.map(({ id }) => id).reverse() }
}

/** The claim commits of each issue, by number: its claims, and every commit's ID, oldest first. Each new text for a claim is a commit too, so an old claim can have more than a page of them after it. An issue whose claims could not be read is left out: that is never the same as having none. When GitHub's limit is why, `refused` on the answer says so. With `once`, an issue GraphQL doesn't answer for isn't asked about again over REST. */
export async function readKeptClaims({ graphql, all, affordable, unlessRefused }, repo, numbers, once) {
  const [owner, name] = repo.split("/")
  const out = new Map()
  const keep = (number, nodes, commitOf) => {
    try {
      out.set(number, keptClaims(repo, nodes.map(commitOf)))
    } catch {
      // Left out, and so asked again.
    }
  }
  if (affordable()) {
    const fields = numbers.map(number => `i${number}: object(expression: "refs/ouro-claims/${number}") { ... on Commit { history(first: 100) { pageInfo { hasNextPage } nodes { oid message committedDate author { name user { login } } } } } }`)
    const answer = await graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, { owner, name }, { allowPartial: true }).catch(unlessRefused(null))
    const failed = answer && aliasFailures(answer.errors)
    for (const number of failed && answer.data.repository ? numbers : []) {
      const found = answer.data.repository[`i${number}`]
      if (failed.has(`i${number}`) || found === undefined || (found && (!Array.isArray(found.history?.nodes) || found.history.pageInfo?.hasNextPage !== false))) continue
      keep(number, found?.history.nodes ?? [], ({ oid, message, committedDate, author }) => ({ id: oid, message, at: committedDate, login: author?.user?.login ?? author?.name }))
    }
  }
  for (const number of once ? [] : numbers.filter(number => !out.has(number))) {
    // On its first page 404 is an issue without claims, and 409 a repository without commits.
    const commits = await all(`/repos/${repo}/commits?sha=refs/ouro-claims/${number}`, true).catch(error => {
      if (error.code === "drains_rate_limited") out.refused = error
      return [404, 409].includes(error.status) && error.page === 1 ? [] : unlessRefused(null)(error)
    })
    if (out.refused) break
    if (Array.isArray(commits)) keep(number, commits, ({ sha, commit, author }) => ({ id: sha, message: commit?.message, at: commit?.committer?.date, login: author?.login ?? commit?.author?.name }))
  }
  return out
}

function issueStops(issue, comments, progress, bodySource, peer = false, judged = new Set()) {
  const stops = new Map()
  let drainWait = false
  let releaseBodyCheck = false
  const sources = [{ body: issue.body, user: bodySource && { login: bodySource.login }, id: "body", updated_at: bodySource?.at },
    ...comments].sort((a, b) => (Date.parse(a.updated_at) || 0) - (Date.parse(b.updated_at) || 0) || a.id - b.id)
  for (const source of sources) {
    const author = source.id !== "body" && source.created_at !== source.updated_at
      ? undefined : source.user?.login?.toLowerCase()
    const hidden = []
    const lines = withoutFences(source.body ?? "").replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split("\n")
    for (const [index, line] of lines.entries()) {
      for (const tag of line.matchAll(/<(\/?)(pre|code|blockquote)\b[^>]*>/giu)) {
        const name = tag[2].toLowerCase()
        if (!tag[1]) hidden.push(name)
        else if (hidden.at(-1) === name) hidden.pop()
      }
      if (hidden.length || /^\s*>/u.test(line)) continue
      if (/^(?:(?:the|my|this) (?:hold|stop) (?:is |has been )?(?:lifted|ended|removed)|I (?:lift|end|remove) (?:my|the|this) (?:hold|stop))\b/iu.test(line.trim())) {
        if (progress.has(source)) continue
        if (!bodySource && [...stops.keys()].some(key => key.startsWith("body:"))) releaseBodyCheck = true
        const own = author ? [...stops].filter(([, login]) => login === author) : []
        if (own.length === 1) stops.delete(own[0][0])
      } else if (/^(?:(?:Please )?stop(?:[.!:]|$| (?:all work|work(?:ing)?|this (?:issue|work))\b)|Do not (?:work|start|continue|resume)(?:[.!:]|$| (?:on this issue|this work|until|yet|work(?:ing)?)\b))/iu.test(line.trim()) ||
          (peer && /^(?:Please )?pause(?:d)?(?:[.!:]|$| (?:all work|work|this issue|until|by)\b)/iu.test(line.trim()))) {
        stops.set(`${source.id}:${index}`, author)
      } else if (paused.test(line)) {
        if (judged.has(source)) continue
        if (progress.has(source)) drainWait = true
        else stops.set(`${source.id}:${index}`, author)
      }
    }
  }
  return { held: stops.size > 0, drainWait, releaseBodyCheck }
}

// `gh ouro-pr` adds a comment or a commit for every claim, renewal, takeover and release, so an issue can hold several claims.
// Whose stands follows its rules (tools/ouro-pr/ouro-pr.sh in ourostack/.github, claim_status): the first claim, until
// its owner releases it, a takeover names it, or another comes over two hours after it. Returns the claims its owner
// has made since taking the issue. Only a new claim takes a released issue back: an edit to the old one is a note.
// `displaced` has, for each name that lost the issue and hasn't had it since, its claim and the one that took it.
function standingClaims(claims, comments, whose = name => name) {
  const releases = comments.flatMap(comment => [...(comment.body?.includes("<!-- ouro-claim-release:") ? withoutFences(comment.body).matchAll(release) : [])]
    .map(([, name]) => ({ comment, name, release: true })))
  if (claims.length === 1 && !releases.length) return { claims }
  const at = ({ comment }) => Date.parse(comment.created_at)
  const events = [...claims, ...releases]
  if (events.some(event => Number.isNaN(at(event)))) return { claims: [] }
  let held = []
  let released
  let releasedNotes
  const displaced = new Map()
  for (const event of events.sort((a, b) => at(a) - at(b) || (a.comment.order ?? -1) - (b.comment.order ?? -1) || a.comment.id - b.comment.id)) {
    const last = held.at(-1)
    if (event.release) {
      if (last?.name === event.name) {
        releasedNotes = held.findLast(item => item.text.endsWith(DRAIN_STATUS_MARKER))
        held = []
        released = event.comment
      }
    } else if (last?.name === event.name) held.push(event)
    else if (!last || at(event) - at(last) > LAPSE_MS || takenFrom.exec(event.text)?.[1] === last.name) {
      if (last) displaced.set(whose(last.name), { lost: last.comment, taken: event.comment })
      displaced.delete(whose(event.name))
      held = [event]
      released = undefined
    }
  }
  return { claims: held, released, releasedNotes, displaced }
}

// What `gh ouro-pr` writes when this drain claims, renews, takes over or releases an issue is the drain's own doing.
export const ownClaimComment = (comment, login, claimAs) => Boolean(claimAs) &&
  comment.user?.login?.toLowerCase() === login.toLowerCase() &&
  /^(?:Claimed|Claim renewed|Taken over|Released) by /u.test(comment.body) &&
  [...comment.body.matchAll(/^<!-- ouro-claim(?:-release)?: ([\w.-]+) -->\s*$/gmu)].some(([, name]) => ownClaimName(claimAs, name))

// A takeover kept in git leaves this on the issue for whoever had it.
const tookOver = /^For [\w.-]+: [\w.-]+ took this issue over from you\b/u
const takenBack = /^This claim was taken back: another session has the issue\.\s*$/mu
/** What `gh ouro-pr` writes when anybody takes, renews or loses a claim. A release, or a claim that asks for a review, needs somebody. */
export function takesIssue(drain, comment) {
  const text = withoutFences(comment.body)
  if (!trustedIssueNotes(drain, [comment]).has(comment)) return false
  return tookOver.test(text) || /^(?:Claimed|Claim renewed|Taken over) by /u.test(text) &&
    (takenBack.test(text) || [...text.matchAll(claimed)].length > 0) && !/^Ready for review:/mu.test(text)
}

const byDrain = drain => reply => reply.user?.login?.toLowerCase() === drain.account.toLowerCase()
function claimsIn(drain, everyComment) {
  const owned = byDrain(drain)
  // Anybody can comment on a public issue, so a claim or release counts only from the repository's own people, as in `gh ouro-pr`.
  // The drain's own account always counts: GitHub can call it NONE. `gh ouro-pr` makes that exception for one fixed account.
  const comments = everyComment.filter(comment => owned(comment) || (comment.user && ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association)))
  const claims = []
  // GitHub names no author once an account is deleted. Such a claim still counts, and such a release doesn't, so neither makes work look free.
  for (const comment of everyComment.filter(comment => !comment.user || comments.includes(comment))) {
    if (!comment.body?.includes("<!-- ouro-claim:")) continue
    const text = withoutFences(comment.body).trimEnd()
    for (const [, name] of text.matchAll(claimed)) claims.push({ comment, text, name })
  }
  return { comments, claims }
}

const progressNotes = (comments, claims) => new Set([
  ...claims.map(item => item.comment).filter(comment => comment.user),
  ...comments.filter(comment => /(?:^|\n)<!-- ouro-drain-status -->$/u.test(withoutFences(comment.body ?? "").trimEnd())),
])

export function drainProgress(drain, replies) {
  const { comments, claims } = claimsIn(drain, replies)
  return progressNotes(comments, claims)
}

export const trustedIssueNotes = (drain, replies) => new Set(claimsIn(drain, replies).comments)

/** Separate progress about one part of the work from a stop on the issue itself. */
export function readIssuePickup(drain, issue, everyComment, waits, bodySource) {
  const { comments, claims } = claimsIn(drain, everyComment)
  const history = standingClaims(claims, comments)
  const notes = progressNotes(comments, claims)
  const pause = issueStops(issue, everyComment, notes, bodySource)
  const reason = pause.held || waits.labels?.length || issue.labels?.some(label => held.test(label?.name ?? label)) ? "on hold" :
    waits.problem || (waits.times && !waits.pickupOpen) ? "waiting" :
    history.claims.length ? "claimed" :
    !Array.isArray(issue.assignees) ? "assignment unknown" : issue.assignees.length ? "assigned" : undefined
  return { ...pause, reason, notes }
}

const MERGE_KEEPER = "ouro-merge-keeper[bot]"
export const ACTIVITY_PAGE = 100
/** The pushes to a branch that show work, from a page of GitHub's record of them: their times, and with `more` the time before which there may be others.
 * Undefined when the page can't say. The merge keeper updates branches by itself, so its pushes show nothing about the worker. `gh ouro-pr` counts the same way. */
export function workPushes(activity) {
  if (!Array.isArray(activity)) return undefined
  const times = activity.filter(item => item?.activity_type !== "branch_deletion" && item?.actor?.login !== MERGE_KEEPER).map(item => Date.parse(item?.timestamp))
  const more = activity.length < ACTIVITY_PAGE ? 0 : Date.parse(activity.at(-1)?.timestamp)
  return times.some(Number.isNaN) || Number.isNaN(more) ? undefined : { times, more }
}

// GitHub commits the keeper's merges for it. A worker who amends one is its committer, and that's work.
export const byMergeKeeper = ({ author, commit }) => (author?.login === MERGE_KEEPER || commit?.author?.name === MERGE_KEEPER) &&
  ["GitHub", MERGE_KEEPER].includes(commit?.committer?.name)

/** Who holds the claim now, from the claims in comments and in git. A push keeps a claim alive as a renewal does. */
export function liveClaim(drain, everyComment, pushedAt, now) {
  const { comments, claims } = claimsIn(drain, everyComment)
  const { claims: held } = standingClaims(claims, comments)
  if (!held.length) return null
  const renewed = Date.parse(held.at(-1).comment.created_at)
  if (now - Math.max(renewed, pushedAt || 0) > LAPSE_MS) return null
  return { name: held[0].name }
}

/** The claim that stands, whatever its age: when its owner took the issue and last renewed it. */
export function standingClaim(drain, everyComment) {
  const { comments, claims } = claimsIn(drain, everyComment)
  const { claims: held } = standingClaims(claims, comments)
  const [since, renewed] = [held[0], held.at(-1)].map(item => Date.parse(item?.comment.created_at))
  return held.length ? { since, renewed } : null
}

export const claimLasts = (from, now) => now - from <= LAPSE_MS

/** Whether nobody has the issue, by the claims and releases on it. */
export function isFree(drain, everyComment) {
  const { comments, claims } = claimsIn(drain, everyComment)
  return !standingClaims(claims, comments).claims.length
}

/** The claim that took the issue from this drain, while somebody else has it. When both are comments, the issue's own comments tell it. */
export function lostTo(drain, everyComment) {
  const { comments, claims } = claimsIn(drain, everyComment)
  const history = standingClaims(claims, comments, name => ownClaimName(drain.claimAs, name) ? drain.claimAs : name)
  const { lost, taken } = (history.claims.length && history.displaced?.get(drain.claimAs)) || {}
  return taken && [lost, taken].some(({ id }) => commitId.test(id)) ? taken : undefined
}

// GitHub can stamp a comment up to two seconds after the issue update from the same write.
export const withinIssueTime = (at, issueTime) => Date.parse(at) - Date.parse(issueTime) <= 2_000
// A claim commit doesn't move the issue's own time.
const provable = ({ id, updated_at: at }, issue) => commitId.test(id) || (Number.isSafeInteger(id) && id > 0 && withinIssueTime(at, issue.updated_at))

// The parenthesis closing a Markdown link isn't part of the ref. Pairs inside it are.
function branchPath(text) {
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "(") depth++
    if (text[at] === ")" && --depth < 0) return text.slice(0, at)
  }
  return text
}

/** Branches named in a handoff, as owner/repo#branch. */
export const branchesIn = (repo, texts) => texts.flatMap(text => [
  ...[...text.matchAll(/^(?:Saved )?Branch:[ \t]+`?(?!https?:\/\/)(?:refs\/heads\/)?([^\s`]+)`?/gimu)].map(([, ref]) => `${repo}#${ref}`),
  ...[...text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/tree\/([^\s`?#>\[]+)/giu)].map(([, where, ref]) => `${where}#${branchPath(ref)}`),
])

// A peer's claim is neither our own work nor a release. Keep its clock even when GitHub
// never changes the issue again. A worker's claim wins a race with its own hand-out.
// What a claim itself waits for is judged by its own rules, and counts only for whoever has the issue, so it's left out of what keeps
// the issue from everybody. A hold in it still does, wherever it stands, and so does a time in anybody else's note.
const hasTime = ({ until, time }) => until || time
function waitsElsewhere(drain, issue, claims, replies, waits) {
  // One from before the rule that gives no time still holds as it did, because nothing says when it ends.
  const timed = claims.filter(item => Date.parse(item.comment.updated_at) >= STRICT_FROM || hasTime(claimWait(item.text, item.comment.updated_at)))
  const judged = new Set(timed.map(item => item.comment))
  return { judged, hold: timed.some(({ text }) => /^ {0,3}Hold:/mu.test(text)),
    others: judged.size ? issueWaits(issue, replies.filter(reply => !judged.has(reply)), drain.account, undefined, trustedIssueNotes(drain, replies)) : waits }
}

function peerClaim(drain, issue, history, claims, replies, progress, waits, bodySource) {
  const { comment } = history.at(-1)
  const login = comment.user?.login?.toLowerCase()
  const { judged, hold, others } = waitsElsewhere(drain, issue, claims, replies, waits)
  if (hold) return null
  if (!login || issue.state !== "open" || !Array.isArray(issue.assignees) || !Array.isArray(issue.labels) ||
      issue.assignees.some(who => who?.login?.toLowerCase() !== login) ||
      issue.labels.some(label => held.test(label?.name ?? label) || /^(?:drain:\s*)?(?:paused|hold)\b/iu.test(label?.name ?? label)) ||
      waits.labels?.length || others.problem || (others.times && !others.pickupOpen) || restricted(waits) ||
      history.some(({ text, comment }) => !comment.user || !provable(comment, issue) ||
        !(Date.parse(comment.created_at) <= Date.parse(comment.updated_at)) || (!judged.has(comment) && paused.test(text)) || released.test(text))) return null
  const pause = issueStops(issue, replies, progress, bodySource, true, judged)
  if (pause.held || pause.drainWait) return null
  let first = 0
  for (let i = 1; i < history.length; i++) {
    if (handingOut.test(history[i].text) && Date.parse(history[i].comment.created_at) - Date.parse(history[i - 1].comment.created_at) > LAPSE_MS) first = i
  }
  const since = Date.parse(history[first].comment.created_at)
  const current = history.slice(first)
  const texts = current.map(item => item.text)
  let unstarted = texts.every(text => handingOut.test(text))
  const renewed = Date.parse(comment.created_at)
  const own = ({ thing }) => thing?.kind === "issue" && thing.number === issue.number && (!thing.repo || thing.repo === drain.repo.toLowerCase())
  const named = text => ({ ...text, counts: text.counts && !own(text), ...(text.thing ? { thing: { ...text.thing, repo: text.thing.repo || drain.repo.toLowerCase() } } : {}) })
  // GitHub lists only a comment's newest text. One edited since it was made needs the earlier ones, to tell whether the claim still stood then.
  const edited = ({ id, node_id: node, created_at: made, updated_at: last }) => !commitId.test(id) && Date.parse(last) > Date.parse(made) ? { late: node ?? "", made: Date.parse(made) } : {}
  const said = history.map(({ comment, text }) => ({ texts: [...(comment.was ?? []), claimWait(text, comment.updated_at)].map(text => named(text)), ...edited(comment) }))
  const notes = []
  const reworded = []
  const links = new Set()
  const trusted = trustedIssueNotes(drain, replies)
  for (const reply of replies) {
    if (Date.parse(reply.updated_at) < since) continue
    const claims = history.some(({ comment }) => comment === reply || comment.id === reply.id)
    // A worker can link its branch in any comment since the claim, as for `gh ouro-pr`.
    const linking = !claims && trusted.has(reply) && Date.parse(reply.created_at) >= since
    if (linking) {
      const linked = withoutFences(reply.body).split("\n").filter(line => line.includes("/tree/"))
      for (const ref of branchesIn(drain.repo, linked)) if (ref.toLowerCase().startsWith(`${drain.repo.toLowerCase()}#`)) links.add(ref)
    }
    if (!WORKS.test(withoutFences(reply.body))) {
      // It may have said so before it was edited.
      const { late, made } = claims ? {} : edited(reply)
      if (late) reworded.push({ late, made, at: Date.parse(reply.updated_at), ...(linking ? { linking } : {}) })
      continue
    }
    unstarted = false
    if (!claims) notes.push({ ...(linking ? { linking } : {}), texts: [claimWait(reply.body, reply.updated_at)], ...edited(reply) })
  }
  const replied = [...said, ...notes].flatMap(({ texts }) => texts.filter(({ works }) => works).map(({ at }) => at))
  const last = replied.sort((a, b) => a - b).reduce((at, next) => next > at && next <= at + LAPSE_MS ? next : at, renewed)
  const due = last + (unstarted ? HANDOUT_MS : LAPSE_MS + 1)
  const branches = [...new Set(branchesIn(drain.repo, [...texts, ...said.flatMap(({ texts }) => texts.map(({ branch = "" }) => branch))]))]
  const shown = branchesIn(drain.repo, texts)
  const replaced = branches.filter(ref => !shown.includes(ref))
  const pulls = pullsNamed(drain.repo, ...texts.map(text => text.replace(/[ \t]+/gu, " ")))
  const assignment = issue.assignees.length ? { login, claims: current.map(item => Date.parse(item.comment.created_at)),
    earlier: claims.filter(item => item.comment.user?.login?.toLowerCase() === login).map(item => Date.parse(item.comment.created_at)).filter(at => at < since) } : undefined
  const kept = keptWaits(said)
  const report = current.findLast(item => item.text.endsWith(DRAIN_STATUS_MARKER))
  const savedAt = report && checkpointOf(drain.repo, report).savedAt
  // Pull requests that an earlier text of a claim kept in git named. A comment's earlier texts are read only when they matter.
  const former = pullsNamed(drain.repo, ...said.flatMap(({ texts }) => texts.map(({ pull = "" }) => pull))).filter(name => !pulls.includes(name))
  return { id: comment.id, since, renewed, due, assignment, branches, pulls, ...(unstarted ? { unstarted } : {}), ...(replied.length ? { replied } : {}), ...(kept.length ? { waits: kept } : {}),
    ...(replaced.length ? { replaced } : {}), ...(former.length ? { former } : {}), ...(notes.length ? { notes } : {}), ...(links.size ? { links: [...links] } : {}), ...(reworded.length ? { reworded: reworded.slice(-50) } : {}), ...(reworded.length > 50 ? { dropped: Math.max(...reworded.slice(0, -50).map(({ at }) => at)) } : {}),
    ...([...said, ...notes].some(({ late }) => late !== undefined) ? { said } : {}), ...(savedAt ? { savedAt } : {}), repo: drain.repo.toLowerCase(), number: issue.number }
}

/** Until when another worker's claim stands, by its pushes, its worker's words and its waits. Each counts only while the claim stands: one that comes after it
 * has run out is often somebody else's, and only a claim brings it back. So this walks over them in order with two ends: the claim surely stands until
 * `sure`, and until `may` if what couldn't be read kept it. With `all`, it reads everything that could have kept it. */
async function standsUntil(peer, pushes, now, { endedAt, textsOf, morePushes }, all) {
  const signs = []
  const claims = [...(peer.said ?? []), ...(peer.notes ?? [])]
  // A link that was edited away counted while it was there. In an ordinary comment only one to this repository does.
  const linked = []
  const link = ({ linking }, texts) => { if (linking) linked.push(...branchesIn(peer.repo, texts.map(({ branch = "" }) => branch.split("\n").filter(line => line.includes("/tree/")).join("\n"))).filter(ref => ref.toLowerCase().startsWith(`${peer.repo}#`))) }
  let waits = peer.waits ?? []
  let pages = pushes
  const recent = ({ times, more }) => [more, ...times].some(at => at + LAPSE_MS >= now)
  if (all || (peer.said && (waits.some(({ until, grace = 0 }) => until + grace >= now) || pushes.some(recent) || (peer.replied ?? []).some(at => at + LAPSE_MS >= now)))) {
    const own = ({ thing }) => thing?.kind === "issue" && thing.number === peer.number && (!thing.repo || thing.repo === peer.repo)
    const reworded = all ? peer.reworded ?? [] : []
    const earlier = await textsOf([...claims, ...reworded].flatMap(({ late }) => late === undefined ? [] : [late]))
    const whole = claims.map(claim => {
      if (claim.late === undefined) return claim
      const newest = claim.texts.at(-1)
      const texts = earlier.get(claim.late)
      if (!texts) {
        // It may have said anything until it was edited.
        signs.push({ at: claim.made, to: newest.at + LAPSE_MS, maybe: true })
        return { ...claim, lost: true }
      }
      return { texts: [...texts.map(({ body, at }) => claimWait(body, at)).map(text => ({ ...text, counts: text.counts && !own(text), ...(text.thing ? { thing: { ...text.thing, repo: text.thing.repo || peer.repo } } : {}) })), newest] }
    })
    if (peer.said) waits = keptWaits(whole.slice(0, peer.said.length))
    for (const { at, works } of whole.flatMap(({ texts }) => texts)) if (works && at > peer.renewed) signs.push({ at, to: at + LAPSE_MS, works })
    for (const [i, note] of claims.entries()) link(note, whole[i].texts)
    for (const note of reworded) {
      const { late, made, at } = note
      const texts = earlier.get(late)
      if (!texts) signs.push({ at: made, to: at + LAPSE_MS, maybe: true })
      const words = (texts ?? []).map(({ body, at }) => claimWait(body, at))
      link(note, words)
      for (const text of words) if (text.works && text.at > peer.renewed) signs.push({ at: text.at, to: text.at + LAPSE_MS, works: true })
    }
    if (all) {
      // More notes were edited than are kept, and one of the first may have said so.
      if (peer.dropped) signs.push({ at: peer.since, to: peer.dropped + LAPSE_MS, maybe: true })
      const branches = branchesIn(peer.repo ?? "", whole.slice(0, peer.said?.length ?? 0).flatMap(({ texts }) => texts.map(({ branch = "" }) => branch)))
      pages = [...pushes, ...await morePushes([...new Set([...branches, ...linked, ...(peer.links ?? [])])].filter(ref => !peer.branches.includes(ref)),
        [...new Set([...(peer.former ?? []), ...pullsNamed(peer.repo ?? "", ...whole.slice(0, peer.said?.length ?? 0).flatMap(({ texts }) => texts.map(({ pull = "" }) => pull)))])].filter(name => !peer.pulls.includes(name)))]
    }
  }
  const worked = pages.some(({ times }) => times.some(at => at >= peer.since)) || signs.some(({ works }) => works)
  const counted = pages.filter(({ times, more }) => worked || more >= peer.since || times.some(at => at >= peer.since))
  for (const at of [...(peer.replied ?? []), ...counted.flatMap(({ times }) => times)]) if (at > peer.renewed) signs.push({ at, to: at + LAPSE_MS })
  // A full page says nothing of the pushes before its oldest entry.
  for (const { more } of counted) if (more) signs.push({ at: 0, to: more + LAPSE_MS, maybe: true })
  for (const { at, until, next, grace = 0, thing, lost } of waits) signs.push({ at, to: Math.min(until + (thing ? LAPSE_MS : grace), next ?? Infinity), until, grace, next, thing, maybe: lost })
  // A hand-out nobody has started on is anybody's after half an hour, but what is written on it meanwhile counts all the same.
  const base = peer.unstarted && !worked ? peer.renewed + HANDOUT_MS - 1 : peer.renewed + LAPSE_MS
  let [sure, may, sureEnd, mayEnd, open] = [peer.renewed + LAPSE_MS, peer.renewed + LAPSE_MS, base, base, false]
  for (const { at, to, until, grace, next, thing, maybe } of signs.sort((a, b) => a.at - b.at)) {
    // A wait written before the rule keeps what it had, even when the claim had run out by then.
    const early = until !== undefined && at < STRICT_FROM
    if ((at > may && !early) || to <= sureEnd) continue
    let end = to
    let unsure = maybe
    let running = false
    if (thing) {
      const { ended, error } = await endedAt(thing)
      // What it waited for can end early. Its worker then has two hours to go on.
      if (error) unsure = true
      else if (ended < until) end = Math.min(ended + LAPSE_MS, next ?? Infinity)
      else {
        end = Math.min(until + grace, next ?? Infinity)
        running = ended === undefined && !next
      }
    }
    may = Math.max(may, end)
    mayEnd = Math.max(mayEnd, end)
    if (unsure || (at > sure && !early)) continue
    sure = Math.max(sure, end)
    if (end > sureEnd) [sureEnd, open] = [end, running]
  }
  return { sure: sureEnd, may: mayEnd, open }
}

/** Sets when another worker's claim is due. Before it's said to have run out, everything that could have kept it is read once, such as the pushes to pull
 * requests that have closed since. When that leaves it open, this throws, and the claim is looked at again within the hour, as is one that waits for a thing
 * that's still open. `endedAt` says when a thing ended, or undefined while it's open, `textsOf` gives comments' earlier texts, and `morePushes` the pushes
 * to those pull requests and to other branches. */
export async function settleDue(peer, pushes, now, { endedAt, textsOf, morePushes }) {
  const things = new Map()
  const texts = new Map()
  const once = {
    endedAt: async thing => {
      const key = `${thing.kind} ${thing.repo}#${thing.number}`
      if (!things.has(key)) things.set(key, await endedAt(thing).then(ended => ({ ended }), error => {
        if (!error.looked || error.status === 401 || error.code === "drains_gh_token_refused") throw error
        return { error }
      }))
      return things.get(key)
    },
    textsOf: async ids => {
      const unread = ids.filter(id => !texts.has(id))
      if (unread.length) {
        const found = await textsOf(unread)
        for (const id of unread) texts.set(id, found?.get(id))
      }
      return texts
    },
    morePushes,
  }
  let end = await standsUntil(peer, pushes, now, once)
  if (now > end.may) end = await standsUntil(peer, pushes, now, once, true)
  const { sure, may, open } = end
  if (now <= sure) peer.due = open ? Math.min(sure + 1, now + LOOK_MS) : sure + 1
  else if (now <= may) {
    peer.due = Math.min(may + 1, now + LOOK_MS)
    throw Object.assign(new Error("Look again within the hour: GitHub didn't give everything that says whether this claim still stands."), { code: "drains_claim_unverified" })
  } else peer.due = sure + 1
}

// Notes go above the claim marker on a comment, and below it with `gh ouro-pr claim --says`.
function checkpointOf(repo, { comment, text }) {
  if (!text.endsWith(DRAIN_STATUS_MARKER)) return {}
  const ending = text.split("\n").filter(line => line.trim())
  const report = ending.at(-2)?.startsWith("<!-- ouro-claim:") || !commitId.test(comment.id) ? ending.at(-3) : ending.at(-2)
  const [, kind, copy] = /^(Ready for review|Saved copy): (.+)$/u.exec(report) ?? []
  const link = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/([a-f0-9]{40})$/u.exec(copy)
  if (link?.[1].toLowerCase() !== repo.toLowerCase() && !/^coordinator verified transfer [a-f0-9]{64}$/u.test(copy)) return {}
  // --says puts the next step in a new commit without changing the claim id.
  const notes = commitId.test(comment.id) && commitId.test(comment.textId) ? comment.textId : comment.id
  return kind === "Saved copy" ? { savedAt: notes, copy } : { readyAt: notes, copy }
}

// Only a live claim identifies the drain. Several drains can post with the same GitHub login.
export function readClaim(drain, issue, everyComment, waits, bodySource) {
  const owned = byDrain(drain)
  const { comments, claims } = claimsIn(drain, everyComment)
  const history = standingClaims(claims, comments)
  if (history.released) {
    const comment = history.released
    if (!provable(comment, issue) || !(Date.parse(comment.created_at) <= Date.parse(comment.updated_at))) return { claimed: true }
    const pause = issueStops(issue, everyComment, progressNotes(comments, claims), bodySource)
    const releaseHeld = issue.state !== "open" || !Array.isArray(issue.assignees) || issue.assignees.length > 0 ||
      (waits.times && !waits.pickupOpen) || waits.problem || waits.labels?.length || pause.held || issue.labels?.some(label => held.test(label?.name ?? label))
    const notes = history.releasedNotes
    const savedAt = notes && provable(notes.comment, issue) && checkpointOf(drain.repo, notes).savedAt
    return { claimed: true, released: { id: comment.id, at: comment.updated_at, createdAt: comment.created_at }, ...(savedAt ? { savedAt } : {}),
      ...(releaseHeld ? { releaseHeld: true } : {}), ...(pause.releaseBodyCheck ? { releaseBodyCheck: true } : {}) }
  }
  const holder = history.claims.at(-1)
  if (drain.claimAs && holder && !ownClaimName(drain.claimAs, holder.name)) {
    return { claimed: true, peer: peerClaim(drain, issue, history.claims, claims, everyComment, progressNotes(comments, claims), waits, bodySource) }
  }
  if (!claims.some(item => owned(item.comment))) return {}
  // A held or competing claim isn't ours to advance, but isn't a new assignment either.
  const assigned = { claimed: true }
  const standing = history.claims.filter(item => ownClaimName(drain.claimAs, item.name) && owned(item.comment))
  // A renewal says nothing about the work, so the drain's own marked record comes before it.
  const peers = new Set(claims.filter(item => !ownClaimName(drain.claimAs, item.name)).map(item => item.comment))
  const { comment, text } = standing.findLast(item => item.text.endsWith(DRAIN_STATUS_MARKER)) ?? standing.at(-1) ?? {}
  if (!comment || released.test(text)) return assigned
  // Only legacy claim-only footers need a separate progress report. A generic status cannot replace
  // the named drain's own marked report, even when both were posted with the same GitHub login.
  let latest = comment
  if (!text.endsWith(DRAIN_STATUS_MARKER)) {
    for (const reply of comments) {
      if (owned(reply) && !peers.has(reply) && reply.body?.trimEnd().endsWith(DRAIN_STATUS_MARKER) &&
          statusNames(reply.body).every(name => ownClaimName(drain.claimAs, name)) && Date.parse(reply.updated_at) > Date.parse(latest.updated_at)) latest = reply
    }
  }
  const body = withoutFences(latest.body)
  if (!provable(latest, issue) || released.test(body)) return assigned
  const { savedAt, readyAt, copy } = latest === comment ? checkpointOf(drain.repo, { comment, text }) : {}
  if (savedAt) assigned.savedAt = savedAt
  if (issue.labels?.some(label => held.test(label.name ?? label))) return assigned

  // Without a time to look again, nothing else brings a blocked or waiting claim back.
  const waiting = paused.test(text) || paused.test(body)
  if (waits.problem && !waiting) return assigned
  // Keep a pointer to older work even when it cannot prove a handoff. Never copy comment prose or arbitrary URLs.
  const claim = { id: latest.id, at: latest.updated_at }
  const local = waits.localReviews?.includes(comment.id)
  if (waits.times && (!local || waiting || waits.localReviewTime !== comment.id)) return assigned
  if (waiting) {
    claim.waiting = true
    if (waits.localReviews?.length || waits.publicationHeld) claim.publicationHeld = true
  } else if (local) {
    if (!text.endsWith(DRAIN_STATUS_MARKER) || waits.invalidHold || accepted.test(text) || /^Ready for review:/mu.test(text)) return assigned
    claim.localReview = true
    if (waits.times || waits.publicationHeld) claim.publicationHeld = true
  } else if (waits.localReviews?.length || waits.publicationHeld) return assigned
  else if (!savedAt && accepted.test(body)) claim.accepted = true
  if (savedAt) claim.savedAt = savedAt
  const link = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/([a-f0-9]{40})(?!\w)/u.exec(copy || body)
  if (!claim.localReview && !claim.publicationHeld && link?.[1].toLowerCase() === drain.repo.toLowerCase()) claim.commit = link[2]
  if (readyAt && !waiting) {
    if (!claim.commit && readyAt !== claim.id) claim.transferAt = readyAt
    const identity = [drain.claimAs, claim.id, copy]
    if (comment.lastSaved) identity.push(comment.lastSaved)
    claim.handoff = createHash("sha256").update(JSON.stringify(identity)).digest("hex")
  }
  const pulls = pullsNamed(drain.repo, text, body)
  return { ...assigned, claim, ...(pulls.length ? { pulls } : {}), ...(standing[0].comment.created_at ? { claimedAt: standing[0].comment.created_at } : {}),
    ...(history.claims.at(-1).comment.created_at ? { renewedAt: history.claims.at(-1).comment.created_at } : {}) }
}

export const claimSource = (repo, number, id) => `https://github.com/${repo}/${commitId.test(id) ? `commit/${id}` : `issues/${number}#issuecomment-${id}`}`

export function claimText(repo, event, span, reason) {
  const { number, carryOn: { id, at, commit, handoff, savedAt, transferAt, accepted, waiting, localReview, publicationHeld, merged, unread, lapsed } } = event
  const source = claimSource(repo, number, savedAt ?? commit ?? transferAt ?? id)
  const age = span(Date.parse(event.seenAt) - Date.parse(at))
  const news = reason ? `; ${reason}` : ""
  const state = waiting ? "blocked or waiting, with no time to look again"
    : lapsed ? `claim lapsed with ${lapsed.split(",").join(" and ")} open: check the issue and PR for active work, waits, holds, reviews and work saved only locally. If clear, get someone on that same PR now, without asking the old worker`
      : merged && !handoff ? "" : savedAt ? "finish the work left on the claim" : accepted && !merged ? "accepted, needs a pull request" : handoff ? "review the handoff" : "check the handoff"
  const doubt = unread && "its newest claim can't be read, so check who has it"
  const step = localReview || publicationHeld
    ? [doubt, localReview && "local review only; do not publish", merged && "merged, issue still open", waiting && state].filter(Boolean).join("; ")
    : [doubt, merged && "merged, issue still open: finish what's left, or close it", state].filter(Boolean).join("; ")
  return `#${number} (${step}; quiet ${age}${news}) ${source}`
}

// An unscoped error leaves the whole query uncertain. A field error invalidates just its alias.
export function aliasFailures(errors, pattern = /^i\d+$/u) {
  const failed = new Set()
  for (const error of errors) {
    const alias = Array.isArray(error?.path) && error.path[0] === "repository" && typeof error.path[1] === "string" && pattern.test(error.path[1]) ? error.path[1] : null
    if (!alias) return null
    failed.add(alias)
  }
  return failed
}

const PULL_STATES = new Set(["OPEN", "CLOSED", "MERGED"])
// A line can also mention an issue, which is no pull request: its state is absent and counts for nothing.
// A pull request GitHub will not show us could still be open, so it keeps the claim out. Any other failed read is null: ask again.
const pullState = (pull, error) => error ? (["NOT_FOUND", "FORBIDDEN"].includes(error.type) ? "OPEN" : null) : pull?.__typename === "Issue" ? undefined : PULL_STATES.has(pull?.state) ? pull.state : null
const PULL_HEAD = " isDraft headRefName headRepository { nameWithOwner }"

// What the claim's pull requests say about it: true while one is open, the merged ones' names once none is, false when there are
// none, null when a read failed. Closed is not merged: a claim that names only closed ones stays out, as it always has.
function pullAnswer(named, linked, claimedAt) {
  const states = [...named.map(pull => pull.state), ...linked.map(pull => pull.state)]
  if (states.includes("OPEN")) return true
  if (states.includes(null)) return null
  // One that merged before this claim was taken is an earlier fix, not this claim's work, unless the claim names it.
  const merged = [...named, ...linked.filter(pull => !(Date.parse(pull.mergedAt) < Date.parse(claimedAt)))].filter(pull => pull.state === "MERGED")
  return merged.length ? [...new Set(merged.map(pull => pull.name))].sort().join(",") : named.length > 0
}

// Linked pull requests closed without merging are not in GitHub's list, which is how they always were left out.
function linkedPulls({ totalCount, nodes }) {
  const listed = (nodes ?? []).map(pull => ({ name: `${pull?.repository?.nameWithOwner}#${pull?.number}`.toLowerCase(), state: pullState(pull) ?? "OPEN", mergedAt: pull?.mergedAt, pull }))
  return listed.length < totalCount ? [...listed, { state: "OPEN" }] : listed
}

export async function checkClaims(graphql, repo, candidates, account, batchSize, affordable, deferred) {
  const [owner, name] = repo.split("/")
  const result = new Map()
  result.open = new Map()
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize)
    const named = [...new Set(batch.flatMap(item => item.pulls ?? []))]
    const timed = new Set(batch.filter(item => item.lapse).flatMap(item => item.pulls ?? []))
    const pullFields = named.map((pull, index) => {
      const [where, id] = pull.split("#")
      const [pullOwner, pullRepo] = where.split("/")
      return ` q${index}: repository(owner: ${JSON.stringify(pullOwner)}, name: ${JSON.stringify(pullRepo)}) { issueOrPullRequest(number: ${id}) { __typename ... on PullRequest { state${timed.has(pull) ? PULL_HEAD : ""} } } }`
    }).join("")
    const fields = batch.map(({ number, claim, lapse }) => {
      const commit = claim.handoff && claim.commit ? `c${number}: object(oid: ${JSON.stringify(claim.commit)}) { ... on Commit { oid } }` : ""
      return `i${number}: issue(number: ${number}) { number state updatedAt closedByPullRequestsReferences(first: 100) { totalCount nodes { number state mergedAt repository { nameWithOwner }${lapse ? PULL_HEAD : ""} } } } ${commit}`
    })
    let answer
    try {
      if (!affordable()) throw Object.assign(new Error("Wait for GitHub's quota to reset before checking the claims."), { code: "drains_rate_limited" })
      answer = await graphql(`query($owner: String!, $name: String!) { viewer { login } repository(owner: $owner, name: $name) { ${fields.join(" ")} }${pullFields} }`, { owner, name }, { allowPartial: true })
    } catch (error) {
      if (error.status === 401) throw error
      for (const { number } of candidates.slice(start)) deferred.push({ number, message: error.message, code: error.code })
      break
    }
    const { data, errors } = answer
    if (data?.viewer?.login?.toLowerCase() !== account.toLowerCase() || errors.some(error => error.path?.[0] === "viewer")) {
      throw Object.assign(new Error("Check the polling account before resuming its claims."), { code: "drains_claim_account" })
    }
    const ofPull = error => typeof error?.path?.[0] === "string" && /^q\d+$/u.test(error.path[0])
    const failed = aliasFailures(errors.filter(error => !ofPull(error)), /^[ic]\d+$/u)
    const states = new Map(named.map((name, index) => {
      const pull = data[`q${index}`]?.issueOrPullRequest
      const error = errors.find(error => ofPull(error) && error.path[0] === `q${index}`)
      return [name, { name, state: pullState(pull, error), pull: error ? null : pull }]
    }))
    for (const { number, updatedAt, claim, pulls = [], claimedAt, lapse, peer } of batch) {
      const issue = data.repository?.[`i${number}`]
      const count = issue?.closedByPullRequestsReferences?.totalCount
      const listed = Number.isSafeInteger(count) && count >= 0 ? linkedPulls(issue.closedByPullRequestsReferences) : null
      const references = pulls.map(name => states.get(name))
      const answer = listed ? pullAnswer(references, listed, claimedAt) : null
      // A merge or a lapsed PR is worth telling even when a later checkpoint isn't on GitHub.
      if ((typeof answer === "string" || (lapse && answer === true)) && claim.commit && failed && !failed.has(`c${number}`) && claim.handoff && data.repository?.[`c${number}`]?.oid !== claim.commit) {
        delete claim.commit
        delete claim.handoff
      }
      if (!failed || failed.has(`i${number}`) || failed.has(`c${number}`) ||
          issue?.number !== number || issue.state !== "OPEN" || Date.parse(issue.updatedAt) !== Date.parse(updatedAt) ||
          answer === null || (answer !== true && claim.handoff && claim.commit && data.repository[`c${number}`]?.oid !== claim.commit)) {
        deferred.push({ number, code: "drains_claim_unverified", message: "Check the issue, linked PRs and saved commit before resuming this claim." })
      } else if (peer) {
        const { nodes } = issue.closedByPullRequestsReferences
        if (pulls.some(name => states.get(name).state === null) || nodes?.length !== count ||
            nodes.some(pull => !PULL_STATES.has(pull?.state) || !Number.isSafeInteger(pull.number) || !pull.repository?.nameWithOwner)) {
          deferred.push({ number, code: "drains_claim_unverified", message: "Check all linked pull requests before offering this claim." })
        } else {
          // One that has closed since the claim counts for the pushes it had.
          const linked = linkedPulls(issue.closedByPullRequestsReferences).filter(pull => pull.state === "OPEN" || Date.parse(pull.mergedAt) >= claim.since).map(pull => pull.name)
          // A number the claim names can be an issue's, which has no branch.
          result.set(number, [...linked, ...pulls.filter(name => states.get(name).state !== undefined)])
        }
      } else {
        result.set(number, answer)
        if (lapse && answer === true) {
          // One open PR suppresses an ordinary handoff, but a lapse needs proof for *every* PR.
          const open = [...references, ...listed].filter(ref => ref.state === "OPEN" || ref.state === null)
          if (open.length) result.open.set(number, open)
        }
      }
    }
  }
  return result
}

/** A merge changes nothing on the issue it leaves open, so a quiet drain has to ask. Six reads an hour for each batch of claims is little of GitHub's hourly 5,000, and a merge is noticed within ten minutes. */
const PULL_CHECK_MS = 10 * 60_000

// Ask what became of the claims' pull requests, and leave the answer on each marker. A merge found here makes the claim due,
// so the next poll reads the claim again, checks it like any other and offers it. `limit` keeps a slow answer from costing this
// poll its wake. Only a merge is kept: every wake asks again about the rest.
export async function checkPulls(api, drain, state, now, affordable, limit) {
  const claims = Object.entries(state.seen).filter(([, marker]) => marker.claim && marker.goneAt === undefined)
  if (!claims.length) {
    delete state.pullCheck
    return
  }
  const last = state.pullCheck
  if (now - Date.parse(last?.triedAt) < PULL_CHECK_MS) return
  const triedAt = new Date(now).toISOString()
  const left = []
  const lapses = new Set(state.pending.filter(event => event.carryOn?.lapsed).map(event => event.number))
  let answers = new Map()
  let timer
  const stop = new AbortController()
  const slow = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("Wait ten minutes for Desk to check again: GitHub took too long to answer."), { code: "drains_pulls_timeout" }))
      stop.abort()
    }, limit)
  })
  try {
    // The saved commit matters only to an offer, which checks it again.
    answers = await Promise.race([slow, api.claimChecks(drain.repo, claims.map(([key, { updatedAt, claim, pulls, claimedAt }]) =>
      ({ number: Number(key), updatedAt, claim: { id: claim.id }, pulls, claimedAt, lapse: lapses.has(Number(key)) })), drain.account, () => !stop.signal.aborted && affordable(), left, stop.signal)])
  } catch (error) {
    left.push({ message: error.message })
  } finally {
    clearTimeout(timer)
  }
  for (const [number, answer] of answers) savePull(state.seen[number], typeof answer === "string" ? answer : answer && state.seen[number].pull === true)
  // A merge during the branch check supersedes the open-PR instruction. Keep
  // independent news; the normal merge path verifies and delivers the merge once.
  state.pending = state.pending.filter(event => {
    if (!event.carryOn?.lapsed) return true
    const open = answers.open?.get(event.number)
    const checked = event.carryOn.lapsed.split(",")
    if (open?.every(({ name, pull }) => pull?.state === "OPEN" && checked.includes(name))) {
      event.carryOn.lapsed = [...new Set(open.map(ref => ref.name))].sort().join(",")
      return true
    }
    delete event.carryOn
    return event.why !== CARRY
  })
  state.pullCheck = { triedAt, ...(left.length ? { ...(last?.at ? { at: last.at } : {}), error: left[0].message } : { at: triedAt }) }
}

function savePull(marker, answer) {
  if (answer) marker.pull = answer
  else delete marker.pull
}

/** For `status`: claims whose pull request has merged while the issue is open, and when Desk last could not tell. */
export function pullWarning(state, span, now, staleAfter) {
  const claims = Object.entries(state.seen ?? {}).filter(([, marker]) => marker.claim && marker.goneAt === undefined)
  if (!claims.length) return ""
  const merged = claims.filter(([, marker]) => mergedPull(marker)).map(([key]) => `#${key}`)
  const { at, error } = state.pullCheck ?? {}
  const stale = !(now - Date.parse(at) < staleAfter)
  const checked = at ? `last checked ${span(now - Date.parse(at))} ago` : "not checked yet"
  return `${merged.length ? `, pull request merged but issue still open: ${merged.join(", ")}` : ""}${error || stale ? `, claims' pull requests ${checked}${error ? ` (${error})` : ""}` : ""}`
}

/** Mark news on an issue whose notes hold publication, whether or not this drain claims issues. */
export function markLocalOnly(state, events) {
  for (const event of events) {
    if (restricted(state.seen[event.number]?.lookAgain)) event.localOnly = true
    else delete event.localOnly
  }
}

// Only a new, explicit checkpoint is news on its own. Every real wake also carries the outstanding
// claims, including ones from before checkpoint reporting, except those at rest. Keep them in the same delivery and ack.
export async function includeClaims(api, drain, state, previous, deferred, now, desk, affordable, verifyLapses) {
  const left = new Set(deferred.map(item => item.number))
  const pending = new Map(state.pending.map(event => [event.number, event]))
  const claims = []
  for (const [key, marker] of Object.entries(state.seen)) {
    const lapse = !state.claimRefs?.unlisted && claimLapsing(marker, now)
    if (!(carriable(marker) || lapse) || marker.goneAt !== undefined) continue
    const { claim, updatedAt, pulls, claimedAt } = marker
    const number = Number(key)
    if (!lapse && !pending.has(number) && claimAtRest(marker, now)) continue
    claims.push({ number, updatedAt, claim, pulls, claimedAt, due: claimDue(marker), ...(lapse ? { lapse } : {}) })
  }
  if (!state.pending.some(event => !event.waitForRead) && !claims.some(item => item.due)) return
  const checks = claims.filter(item => !left.has(item.number))
  let linked
  if (checks.length) {
    try {
      linked = await api.claimChecks(drain.repo, checks, drain.account, affordable, deferred)
    } catch (error) {
      for (const { number } of checks) deferred.push({ number, message: error.message, code: error.code })
      if (error.code === "drains_claim_account" || error.status === 401) {
        // Fence the entire delivery, but still save the first sighting of an existing claim below.
        for (const [number, event] of pending) pending.set(number, { ...event, waitForRead: true })
      }
    }
  }
  const lapsed = linked?.open?.size ? await verifyLapses(linked.open, LAPSE_MS) : new Map()
  for (const item of claims) {
    const { number } = item
    if (!linked?.has(number)) continue
    const marker = state.seen[number]
    savePull(marker, linked.get(number))
    item.checked = true
    item.due = claimDue(marker)
    item.lapsed = lapsed.get(number)
    const event = pending.get(number)
    if (!carriable(marker) && [CARRY, "new issue"].includes(event?.why)) {
      const review = remainingReview(event)
      if (review) pending.set(number, review)
      else pending.delete(number)
    }
  }
  // A lost delivery does not turn accompanying context into independent work. Rebuild the batch
  // from live triggers before adding context, even when a PR has superseded the original trigger.
  const trigger = [...pending.values()].some(event => !event.waitForRead && !carriable(state.seen[event.number])) ||
    claims.some(({ number, due, checked }) => ((due && !claimAtRest(state.seen[number], now)) || pending.has(number)) && checked && carriable(state.seen[number]))
  const offers = []
  for (const { number, updatedAt, claim: noted, due, checked, lapsed } of claims) {
    if (!carriable(state.seen[number]) && !lapsed) continue
    const merged = mergedPull(state.seen[number])
    const claim = { ...noted, ...(merged ? { merged } : {}), ...(state.seen[number].claimUnread ? { unread: true } : {}), ...(lapsed ? { lapsed } : {}) }
    const old = previous.get(number)
    const event = pending.get(number)
    if (!event && !lapsed && claimAtRest(state.seen[number], now)) continue
    if (!event && !trigger && !due) continue
    // A status refresh is not a new operation. Preserve the exact original offer until delivery.
    const same = old?.carryOn.id === claim.id && old.carryOn.commit === claim.commit && old.carryOn.handoff === claim.handoff &&
      old.carryOn.savedAt === claim.savedAt && old.carryOn.transferAt === claim.transferAt &&
      old.carryOn.accepted === claim.accepted && old.carryOn.waiting === claim.waiting &&
      old.carryOn.localReview === claim.localReview && old.carryOn.publicationHeld === claim.publicationHeld &&
      old.carryOn.merged === claim.merged && old.carryOn.unread === claim.unread && old.carryOn.lapsed === claim.lapsed
    const carryOn = same ? old.carryOn : claim
    // Only the current poll knows which reminders survived. Never restore one from a failed delivery.
    const current = event ?? (same && !hasReview(old) && old)
    const offer = current ? { ...current }
      : { number, title: state.seen[number].title, updatedAt, seenAt: new Date(now).toISOString(), why: CARRY }
    if (offer.why === "new issue") offer.why = CARRY
    if (!claim.handoff && [CARRY, "new issue"].includes(event?.why)) offer.firstClaim = true
    offer.carryOn = carryOn
    if (!checked) offer.waitForRead = true
    else {
      delete offer.waitForRead
      if ((!same || old.waitForRead) && !event) state.history.push(desk ? { ...offer, desk } : offer)
    }
    offers.push(offer)
    pending.delete(number)
  }
  // A PR or release can suppress the claim. Its restrictions still apply to news between reminders.
  markLocalOnly(state, pending.values())
  offers.sort((a, b) => Number(Boolean(b.carryOn.handoff)) - Number(Boolean(a.carryOn.handoff)) || Date.parse(a.carryOn.at) - Date.parse(b.carryOn.at))
  state.pending = [...offers, ...pending.values()]
}
