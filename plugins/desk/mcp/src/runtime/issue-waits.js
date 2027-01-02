import { withoutFences } from "../desk/card-text.js"

export const REVIEW = "look-again time passed"
const NO_PUBLICATION = "Do not publish."
const LOCAL_REVIEW = `Local review only. ${NO_PUBLICATION}`
// Older reminders lack a marker. A declaration can retire only this reminder's
// earlier wording, never a restriction line, a Hold key or another reminder.
const actor = String.raw`(?:the )?[\w-]+(?: (?:owner|team|lead))?`
const publicationWait = new RegExp(`^(?:publication (?:is |remains |has been |was )?(?:paused|blocked|(?:put )?on hold)(?: by ${actor})?|${actor} (?:(?:has )?(?:paused publication|put publication on hold)|has publication on hold|is holding publication))(?: until [^!?]+)?$`, "iu")
const endedWhen = String.raw`(?: (?:today|yesterday|on (?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{4}-\d\d-\d\d)))?`
// "Is lifted on Monday" may still be ahead, so only the past tense may name a day.
const publicationEnded = new RegExp(`^(?:(?:${actor} (?:(?:has )?(?:lifted|ended)|withdrew) the publication hold|(?:the )?publication hold (?:has (?:been )?|was )?(?:ended|lifted|withdrawn)(?: by ${actor})?)${endedWhen}|${actor} no longer has publication on hold|(?:the )?publication hold is (?:ended|lifted|withdrawn)(?: by ${actor})?|publication is (?:no longer (?:paused|blocked|on hold)|allowed (?:now|again)))$`, "iu")
const publicationCheck = /^[\w-]+ (?:checks|will check) whether [^!?]+ permits? publication$/iu

function legacyPublicationWait(before, after) {
  let held
  for (const line of [before, after]) {
    if (!line || line.trimStart().startsWith(">")) continue
    for (const sentence of line.trim().split(/(?<=[.!?])\s+/u)) {
      if (sentence.endsWith("?")) {
        if (/\bpublication\b/iu.test(sentence) && /\b(?:hold|paused|blocked|permits?)\b/iu.test(sentence)) held = true
        continue
      }
      const statement = sentence.replace(/[.!]$/u, "")
      if (publicationWait.test(statement)) held = true
      else if (publicationEnded.test(statement)) held = false
      else if (publicationCheck.test(statement)) held ??= true
    }
  }
  return held === true
}

const HOLD_REVIEW = "hold ended"
export const HOLD_ACTION = "Check each named part against current instructions. Keep the source private while publication is still held. Remove only the time and Hold lines for the part that ended. Keep every other wait and carry on only if authorized."
export const REVIEW_ONLY = "A passed time is a reminder to check."
// A drain that was told to name a hold's source named its own earlier note, and its workers copied that on for days.
export const HOLD_SOURCE = "A hold needs a source outside you: a named fault or risk, a required check that hasn't passed, a written rule, a person's words (a stop on pushes counts, since the merge line may update the branch), a named test or another agent's run whose result this step needs, or a change that has to merge first. This decides what counts as a stop or a wait everywhere in this message. A stop that a note says a person made, or that speaks as a person and isn't signed by an agent, counts even without a quote or a link, and so does a fault, a detection or a machine to leave alone that a note names and you can't check. Say what you couldn't check, never publish private words to prove it, and keep it if you can't tell. What has no source is a condition that only agents wrote: it asks for an agent's or an unnamed role's approval, qualification, route or evidence, and the notes behind it lead to no person, rule, fault or risk. Repeating it, linking to it or naming an issue or a test in it adds nothing, and that goes for your own notes too. The same goes for an order to others, such as \"keep this branch intact\" or \"do not start\", in a comment that carries an agent's hidden marker or signature and doesn't say a person asked for it: what counts is the fact behind it, as it stands now. In your own notes write facts that can be checked, such as \"#12 isn't merged yet, and this needs it\", never an order. A wait names one thing that can still happen, and it ends when that issue or pull request closes, merged or not. If it closed without merging, its change isn't there to build on: look for what took its place and wait for that instead if the work really needs it. If nothing did, that wait is over, but a person's condition or a rule still stands, and a change the work can't do without has to be built first. A note that waits for \"the parked owner\" is out of date, because a closed session doesn't open again by itself. That wait alone holds nothing unless something newer names somebody, but a person's condition, a rule or a risk in the same note still stands. Correct the note when you next touch the issue. Before you set a new time, look up that it can still end: an issue closes but never merges, and what has already happened or doesn't exist is no wait. Drop such a condition wherever an agent wrote it, in a worker's or another agent's note too: remove its line and its time, change nothing else in a note that isn't yours, and take off the labels that were only for it. Name who or what can end each hold you keep: \"the existing owners\" is nobody. A hold covers only its own step, so let the rest of the work go on. What can only be seen after the merge, or is needed only to close the issue, doesn't hold the merge, but a risk that the merge itself would set off does. Be stricter with a stop on pushing: take one back only if your own records show you set it just to await your own review or go-ahead, or only because an older Desk wake said 'Keep the source private'. Dropping a hold never allows you to start or change a real machine."
export const REVIEW_ACTION = "On each issue, check every due wait. If what it waited for has happened, or it has no source by the rule on holds in this message, link what shows it if public, remove its line and carry on. Otherwise, write what you found in your own comment and replace that line with a new UTC time: Look again by: YYYY-MM-DDTHH:MMZ. If no `Waiting for <one thing>` line stands above it, add one that says what it really waits for, or remove the time. Edit the line where it stands, even in another agent's note, and change nothing there but that wait. If the wait is in a claim, also add a line there beside the new time: `Checked: <what you looked at, and why it still isn't there>`. A second time elsewhere leaves the first one waking you."
// Only for a drain, which holds its claims with `gh ouro-pr`. A shared pickup has its own markers.
// A drain's reminder to chase a worker who has gone used to end in another chase and another reminder, so nobody could start.
const GONE_WORKER = "Leave live work to its owner. A worker other than you is live if `gh ouro-pr status <issue link>` shows their claim as live, if they pushed to it in the last two hours, if a comment of theirs from the last day, other than a claim, says they are on it, or if somebody assigned the issue to them other than through a claim. If you can't read one of these, treat them as live. One sign outweighs those: a worker who wrote that they stopped has stopped, for the part they named, unless they or somebody else have claimed, pushed, commented that they are on it or been assigned since, or you can't tell. Your own claim doesn't count as since, but a worker you started since does while its session runs. A worker you started has stopped once its session has ended. A worker with no sign of life has stopped too, even while you hold the claim yourself. An answer, result or update that only an agent who has stopped could give is not a wait, whoever has the claim now and whatever the note says. Ask nobody for it, neither that agent nor another, even where a guide says to ask first. Don't ask again, and set no new time for it, whatever the steps below say: getting it is the next step of the work. Every other stop or wait still stands, for the part it covers: a person's stop or decision; a rule; a named risk; a date, issue, pull request, release, check or run; an answer from a live agent; an active review; a part a note says isn't free to take; and work saved on only one machine. Get somebody on the rest in this turn. Start a worker that continues the open pull request, or the saved branch once you have checked it can be fetched, and finds out for itself what the old one was asked. Claim and start it in one command, as in https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker. If you can't start one now, write in your own note that nobody is on it, where the saved work is, the step to start with and what still has to wait. Remove the passed time and its `Waiting for` or `Blocked:` line. Only if nothing else waits, also remove the `waiting` label and change `drain: in progress` to `drain: triaged`, so anybody can take it. Ask a person only what a person has to decide."
// Drains claimed first and started the worker in a later step, so after a failed start an issue that nobody was on looked taken for up to 42 minutes.
export const startWorker = name => `gh ouro-pr claim <issue link> --as ${name}-<issue>-<UTC time as MMDDHHMM> --handing-out -- <the command that starts the worker>`
export const REVIEW_HAND_ON = "Check current instructions and act only if authorized. Neither a reminder nor a note that a hold ended gives permission to publish or release a claim. If the claim on the issue is yours, first ask whether everything that is left really has to wait. A test, measurement, design or safer way to roll out that nobody has taken can usually start now. Starting it ends no hold, so tell its worker what still waits and to stop before that. If no worker is on it and part of it could start now, here or on another machine, without breaking anybody's stop, a new time alone is the wrong answer: start a worker for it (see https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker; unless you may not push the work, save it where others can fetch it and release that claim first, because the worker gets its own in the same command), and review the waits of the other parts as below. If you have no machine for one, or will not start one now, hand the issue on: push only if authorized, verify a successor can retrieve the work, write on your claim its commit URL (as `Ready for review: <commit URL>` on its own line if it is finished), what can start now, and what has to wait and what ends that wait, ask whoever takes it to put a time back for that part, remove the passed times and the `waiting` label, which hides the issue from whoever could take it, and run `gh ouro-pr release <issue link> --as <your claim's name>`. If all of it waits for something you follow up yourself, such as an answer a person or a live worker owes you, keep the claim and offer the work to nobody: ask again if the answer is late, and set the new time as below. If all of it waits because a person put it on hold or a rule stops everyone, set the new time as below, push only if authorized, verify a successor can retrieve the work and release your claim too, but offer the work to nobody. Work a model provider refused on content grounds carries on by another route, because a refusal is not a finding that the work breaks a rule. Do not resend or reword the refused request to get it past the check, or hand it to another agent or model to do that. Keep the claim while someone is working, and hand the issue on as above if you stop. On the issue, say what is done, what is left, which part a refusal stopped (without its private details), its category and what happens next. Keep the request ID, the raw request and the reply off it. Tell the agent that coordinates the work too. Never release while the only copy of the work is with you or its worker. " + GONE_WORKER

// A drain dropped a draft's made-up conditions, then set a time to check a conflict resolution nobody was making, under labels that hid the work.
export const PARTLY_HELD = "First see whether only part of the work is held, also when the claim on it was released. The rest is free. When only the merge is held, settling the draft's conflicts with the main branch, with a review and fresh checks, is such a rest. If nobody live is on the rest, setting a new time is the wrong answer, because nobody is making what you would come back to check. Start a worker on it, with the claim in the same command (see https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker). If you won't start one now, write in your note which step to start with, what still has to wait and what ends that, worded like \"Before the merge: CI has to pass\". Then, on the issue only and for waits that only hold that later step, remove each time, passed or still to come, and each line that starts with `Waiting for`, `Waiting on`, `Blocked` or `Blocker` and says nothing else, in another agent's note or claim too, and set no new time. Leave a line that a person wrote or may have written, or that passes on a person's words, with its time and labels: that is a person's stop. Remove the `waiting` label and any other hold label put on only for that step, and change `drain: blocked` or `drain: in progress` to `drain: triaged`. Each of these hides the work from everyone who could take it, and whoever takes it comes to the held step. Never do this to a wait on the pull request, in a `gh ouro-pr wait` comment or its description: there those lines are the merge hold itself, and without them it could merge. This goes before any step below that keeps a label or sets a new time. It is different when a person's stop, a rule or a risk covers the rest as well, when a model provider refused it, when its only copy is on one machine, when somebody live has it, or when you can't tell: then start nobody and keep the time and the labels. A stop on pushing to the draft covers its conflicts too, because whoever settles them has to push."
// A drain wrote "the author retains" eleven minutes after it read that the author's claim was ten hours old, and renewed its own claim on the same work.
export const WHO_HAS_IT = "Before you write that an author, an owner or a worker has, keeps or retains work, look whether they are on it now: `gh ouro-pr status <issue link>` says whether their claim is live or has lapsed. If it has lapsed, don't write that they have it. Write when it lapsed, where the newest version is, what is left, and that anyone may take it over after checking for a newer sign of them. Only a push, comment or assignment newer than the claim's last activity is a sign that they have it now: then write that sign and its time instead. An older comment, even from the last day, was already there when the claim ran out, so give it as what they last said and when, never as proof that they have it. It can still be a reason not to start a worker yet by the rule on live workers, and then say until when. Write that nobody has the work only when that rule finds no sign of them either. Steps that only they would have taken are then the next steps of the work, not a wait. Correct a note of yours that still says they have it. Check the same way before you write, edit or pass on a question to or about a worker. If they have stopped, ask nobody: take the old question out of your note, \"still no answer\" included, and write the same facts in its place. The same goes for a worker of yours: write that one is on it only once its own claim says so, and if its launch failed and no other one runs, correct any note that names it in the same turn. Renew your own claim only while you or a worker you started is doing the work, or while you follow up an answer somebody live owes you. Another agent's worker is no reason to renew it. Otherwise release it, unless the only copy of the work is with you."

export const validHoldName = name => typeof name === "string" && /^[a-z][a-z0-9-]{0,39}$/u.test(name)
export function validHoldKey(key) {
  if (typeof key !== "string") return false
  const parts = key.split(":")
  return parts.length === 2 && parts.every(validHoldName)
}

const validTime = text => {
  if (typeof text !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/u.test(text)) return false
  const at = Date.parse(text)
  return Number.isFinite(at) && new Date(at).toISOString() === text.replace("Z", ":00.000Z")
}

// A reminder to do something elsewhere, saved on an issue anybody may take.
const PICKUP_OPEN = /(?:^|\s)This issue is free for pickup\.\s*$/u

/** What follows `Look again by:` as a UTC time, or undefined. Agents also write a space for the T. A time nobody reads wakes nobody (ourostack/.github#1350). */
export const reviewTime = text => {
  const time = text.trimEnd().replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d)(?:Z| UTC)$/u, "$1T$2Z")
  return validTime(time) ? time : undefined
}

// Each visible `Look again by:` line, with the `Hold:` line directly below it when there is one, and the lines around the two. A `Hold:` line anywhere else is loose. A line that restricts publication stands by itself.
function waitLines(body) {
  const found = []
  if (!/Look again by:|Hold:|Do not publish\./u.test(body ?? "")) return found
  const visible = withoutFences(body).replace(/<!--[\s\S]*?(?:-->|$)/gu, "")
  const hidden = []
  const lines = visible.split("\n")
  for (const [index, line] of lines.entries()) {
    for (const tag of line.matchAll(/<(\/?)(pre|code|blockquote)\b[^>]*>/giu)) {
      const name = tag[2].toLowerCase()
      if (!tag[1]) hidden.push(name)
      else if (hidden.at(-1) === name) hidden.pop()
    }
    if (hidden.length) continue
    const match = /^ {0,3}Look again by:[ \t]*(.*)$/u.exec(line)
    if (!match) {
      if ([LOCAL_REVIEW, NO_PUBLICATION].includes(line.trimEnd())) found.push({ restriction: line.trimEnd() })
      if (/^ {0,3}Hold:/u.test(line) && !/^ {0,3}Look again by:/u.test(lines[index - 1] ?? "")) found.push({ loose: true })
      continue
    }
    const time = reviewTime(match[1])
    if (!time) {
      found.push({ problem: match[1].trim() ? "invalid" : "missing" })
      continue
    }
    const key = /^ {0,3}Hold:[ \t]*(.*)$/u.exec(lines[index + 1])?.[1].trimEnd()
    found.push({ time, index, before: lines[index - 1], after: lines[index + (key === undefined ? 1 : 2)], ...(key !== undefined && (validHoldKey(key) ? { key } : { invalidHold: true })) })
  }
  return found
}

/** Read the old, complete Markdown, not just the hunk (which may start inside a fence). */
export function priorReviewEdit(diff, body) {
  const current = body.split(/\r?\n/u)
  const old = []
  const removed = new Set()
  let at = 0
  let end = 0
  let oldEnd = 0
  let hunk = false
  for (const line of diff.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line)
    if (header) {
      if (at !== end || old.length !== oldEnd) return null
      const oldCount = Number(header[2] ?? 1)
      const count = Number(header[4] ?? 1)
      const start = Number(header[3]) - (count ? 1 : 0)
      if (start < at || start + count > current.length) return null
      old.push(...current.slice(at, start))
      if (old.length !== Number(header[1]) - (oldCount ? 1 : 0)) return null
      oldEnd = old.length + oldCount
      at = start
      end = start + count
      hunk = true
    } else if (hunk && /^[ +\-]/u.test(line)) {
      const kind = line[0]
      const text = line.slice(1)
      if (kind !== "-" && (at >= end || current[at++] !== text)) return null
      if (kind === "-") removed.add(old.length)
      if (kind !== "+") old.push(text)
    } else if (hunk && line !== "\\ No newline at end of file") return null
  }
  if (!hunk || at !== end || old.length !== oldEnd) return null
  old.push(...current.slice(at))
  const previous = old.join("\n")
  const indexed = withoutFences(previous).replace(/<!--[\s\S]*?(?:-->|$)/gu, comment => comment.replace(/[^\n]/gu, ""))
  return { body: previous, removedTime: waitLines(indexed).some(wait =>
    wait.time && !wait.key && !wait.invalidHold && removed.has(wait.index)) }
}

const ownComment = (comment, login) => Boolean(login) && comment.user?.login?.toLowerCase() === login.toLowerCase()

const waitLabel = /^(?:drain:\s*)?(?:waiting|blocked|on-hold)(?:$|:)/iu
const labelled = (item, pattern) => (item.labels ?? []).some(label => pattern.test(label?.name ?? label))
const waitLabels = item => (item.labels ?? []).map(label => label?.name ?? label).filter(name => waitLabel.test(name))

// Local review is the narrower permission when more than one limit applies.
export const publicationLimit = limits => limits.includes(LOCAL_REVIEW) ? LOCAL_REVIEW : limits.find(Boolean)

/** A time with no hold part stands until someone removes it. Waiting labels need the item's hold history to interpret. */
export function draftWaits(item, comments, login, priorRestriction) {
  const lines = [item.body, ...comments.filter(comment => ownComment(comment, login)).map(comment => comment.body)].flatMap(waitLines)
  return {
    holds: [...new Set(lines.flatMap(({ key }) => key ?? []))].sort(),
    other: lines.some(({ key, restriction }) => !key && !restriction) || labelled(item, /^drain:\s*needs /iu),
    restriction: publicationLimit([priorRestriction, ...lines.map(line => line.restriction)]),
    labels: waitLabels(item),
  }
}

// A marker is live until it is removed. A later comment does not cancel a different hold.
export function issueWaits(issue, comments, login, previous, progress) {
  const times = new Set()
  const holds = new Map()
  const labels = waitLabels(issue)
  const waits = {}
  let waiting = false
  const read = (body, reply) => {
    for (const { time, key, problem, invalidHold, loose, restriction, before, after } of waitLines(body)) {
      if (restriction) {
        // Permission is independent of which note holds the clock, or whether the claim can be offered.
        if (!reply) continue
        if (restriction === LOCAL_REVIEW) (waits.localReviews ??= []).push(reply.id)
        else waits.publicationHeld = true
        // Later polls then read every comment, or the next one from somebody else would lose the restriction.
        waits.replies = true
        continue
      }
      if (loose) continue
      if (reply) waits.replies = true
      if (problem) {
        waits.problem ??= problem
        continue
      }
      // Only a single scoped reminder can coexist with an active review, even when two times match.
      if (!times.size && reply && before?.trimEnd() === LOCAL_REVIEW) waits.localReviewTime = reply.id
      else delete waits.localReviewTime
      times.add(time)
      if (invalidHold) waits.invalidHold = true
      if (key) {
        holds.set(`${key} ${time}`, { key, time })
        if (key.endsWith(":publish")) waits.publicationHeld = true
      }
      if (key || invalidHold || !PICKUP_OPEN.test(after ?? "")) waiting = true
      if (reply && legacyPublicationWait(before, after)) waits.publicationHeld = true
    }
  }
  read(issue.body)
  for (const comment of comments) {
    if (ownComment(comment, login) || progress?.has(comment)) read(comment.body, comment)
  }
  if (times.size) {
    waits.times = [...times].sort()
    if (!waiting) waits.pickupOpen = true
    // Changing a reminder time does not end the same part twice.
    const offered = new Set(previous?.holds?.filter(item => item.offered).map(item => item.key))
    waits.holds = [...holds.values()]
    for (const item of waits.holds) if (offered.has(item.key)) item.offered = true
  } else if (labels.length) waits.problem ??= "missing"
  // A missing list in an older inventory says nothing about removal. An empty one records that we saw the label go.
  if (labels.length || previous?.labels || previous?.holds?.length || previous?.problem === "missing") waits.labels = labels
  return waits
}

// Older inventories kept only the times. An empty holds list means the poll checked those lines.
export const needsWaitInventory = entry => entry.goneAt === undefined && (!entry.lookAgain || (entry.lookAgain.times && !entry.lookAgain.holds))

export function waitsForHold(states, hold, drains) {
  if (!drains.length || drains.length !== Object.keys(states).length) return null
  const waits = []
  for (const { repo } of drains) {
    const state = states[repo]
    if (!state?.seeded || !state.syncedAt || !state.lastOkAt || state.refresh || state.seedRemaining || state.reviewChecks ||
        state.lastErrorCode || state.lastOkAt !== state.lastPollAt || state.hold) return null
    let open = 0
    for (const [number, marker] of Object.entries(state.seen)) {
      if (!marker) return null
      if (marker.goneAt !== undefined) continue
      open++
      if (needsWaitInventory(marker) || !validWaits(marker.lookAgain)) return null
      for (const { key, time, offered } of marker.lookAgain.holds ?? []) {
        if (key.startsWith(`${hold}:`)) waits.push({ issue: `${repo}#${number}`, key, time, offered: Boolean(offered) })
      }
    }
    if (open !== state.openCount) return null
  }
  return { hold, waits }
}

export const validTimes = times => Array.isArray(times) && times.length > 0 && times.every(validTime) && new Set(times).size === times.length
export const validWaits = waits => waits && typeof waits === "object" && !Array.isArray(waits) &&
  (waits.times === undefined || validTimes(waits.times)) && [undefined, "invalid", "missing"].includes(waits.problem) &&
  (waits.invalidHold === undefined || waits.invalidHold === true) &&
  (waits.holds === undefined || (Array.isArray(waits.holds) && waits.holds.every(item =>
    validHoldKey(item?.key) && waits.times?.includes(item.time) && (item.offered === undefined || item.offered === true)))) &&
  (waits.replies === undefined || waits.replies === true)

export const reviewReason = why => why === REVIEW || why === HOLD_REVIEW
export const hasReview = event => Boolean(event.lookAgain || event.endedHolds)

// A claim and a reminder can share a delivery, but losing the claim does not settle the reminder.
export function remainingReview(event) {
  if (!hasReview(event)) return
  const review = { ...event, why: event.lookAgain ? REVIEW : HOLD_REVIEW }
  delete review.firstClaim
  delete review.carryOn
  return review
}

export const reviewKeys = event => [...(event?.lookAgain ?? []), ...(event?.endedHolds ?? [])]
export const liveReviews = (keys, waits) => keys.filter(key => waits?.times?.includes(key) || waits?.holds?.some(item => item.key === key))

// Keep the existing UTC receipt and retry clock separate from one-shot hold endings.
export function setReviews(event, keys) {
  const times = keys.filter(validTime)
  const holds = keys.filter(validHoldKey)
  if (times.length) event.lookAgain = times
  else delete event.lookAgain
  if (holds.length) event.endedHolds = holds
  else delete event.endedHolds
  if (reviewReason(event.why)) event.why = times.length ? REVIEW : HOLD_REVIEW
}

export const holdText = event => event.endedHolds ? `${HOLD_REVIEW}: ${event.endedHolds.join(", ")}` : ""

export function recordReviewOffer(state, number, times, at) {
  state.reviewOffers ??= {}
  const offers = state.reviewOffers[number] ??= {}
  for (const time of times) offers[time] = at
}

// Keep clocks only for live lines. For an older observer's offers, take the best
// available delivery time once, before unrelated wakes move lastWakeAt.
export function recoverReviewOffers(state, pickups, now) {
  for (const [number, reviewed] of Object.entries(state.reviewed ?? {})) {
    const marker = state.seen[number]
    const live = marker?.goneAt === undefined ? marker?.lookAgain?.times : undefined
    const offers = state.reviewOffers?.[number]
    if (offers) {
      for (const time of Object.keys(offers)) if (!live?.includes(time)) delete offers[time]
      if (!Object.keys(offers).length) delete state.reviewOffers[number]
    }
    // Only a verified read of the pickup's marked comment can recover its confirmation time.
    const missing = live?.filter(time => offers?.[time] === undefined && reviewed.includes(time) && !pickups?.[number]?.lookAgain?.includes(time))
    if (!missing?.length) continue
    const at = Date.parse(pickups?.[number]?.offeredAt ?? state.lastWakeAt)
    recordReviewOffer(state, number, missing, Number.isFinite(at) ? at : now)
  }
}

export function waitWarnings(state) {
  const warnings = []
  const unanswered = []
  const invalidHolds = []
  for (const [number, marker] of Object.entries(state.seen ?? {})) {
    if (marker.goneAt !== undefined || !marker.lookAgain) continue
    if (marker.lookAgain.invalidHold) invalidHolds.push(`#${number}: invalid hold`)
    if (marker.lookAgain.problem) warnings.push(`#${number}: ${marker.lookAgain.problem} look-again time`)
    const live = marker.lookAgain.times?.filter(time => state.reviewed?.[number]?.includes(time))
    if (live?.length) unanswered.push(`#${number} (${live.join(", ")})`)
  }
  const invalid = warnings.length ? `, ${warnings.join(", ")}; put a UTC time on its own line, e.g. Look again by: 2026-12-26T22:00Z` : ""
  const holds = invalidHolds.length ? `, ${invalidHolds.join(", ")}; put Hold: h7:build directly below the UTC time` : ""
  return invalid + holds + (unanswered.length ? `, unanswered hold reviews: ${unanswered.join(", ")}` : "")
}
