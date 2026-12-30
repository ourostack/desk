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
// The lines of a wait decide how long the claim they stand in is live, so nobody but its owner may change them there. Lapsed means what `gh ouro-pr status` says.
export const OTHERS_CLAIM = "While a claim under another name stands, its work and its lines are its owner's, even if the wait is over: ask them, start no worker on it, and change nothing in it, because those lines decide how long it stands. A claim with an `ouro-claim` marker lapses two hours after the latest of the claim, a renewal, a push to its pull request and any `Look again by:` time in a claim comment that also has a `Blocked:` or `Waiting for` line. Any other, one with an `ouro-pickup` marker too, lapses by the repository's rule, or after a day without activity from its owner, but no sooner than two hours after a time it waits for. After that you may take out an ended or passed wait, but put any new time in your own comment, or that claim comes back."
export const HOLD_ACTION = "Check each named part against current instructions. Keep the source private. Remove only the time and Hold lines for the part that ended, and its `Blocked:` or `Waiting for` line, unless that line also covers something that still waits. Keep every other wait and carry on only if authorized."
// Only for a drain, like REVIEW_HAND_ON.
export const HOLD_RENEW = "If the claim on the issue is yours and its work may go on, run `gh ouro-pr claim <issue link> --as <your claim's name> --renew` as its worker starts, before you remove any line: once the wait is out, only a renewal keeps the claim. If it refuses, read why: someone else has the issue, or it was released. While another part still waits, leave its time and the `Blocked:` or `Waiting for` line. If the only copy of the work is still with you or its worker, or a model provider refused the work on content grounds, the end of a hold doesn't free it: unless its authorized worker starts now, write a new `Waiting for` line and `Look again by:` time on your claim before you take the ended ones out. For refused work, write `Waiting for its coordinator to hand it on. It isn't free to take.` and start no worker."
export const REVIEW_ONLY = "A passed time is a reminder to check."
export const REVIEW_ACTION = "On each issue, check every due wait against what the issue itself asks for, because a note may ask for more proof than the issue does. A person's stop, an approval that a named person or a written rule requires, another issue this one depends on, a check, run or release that is under way and has to finish first, and a claim that says it isn't free to take all stand until they are lifted, met or finished, whatever the issue asks for. Any other wait is over if what it waited for has happened, can't come, or was never needed: the issue doesn't ask for it and no unfinished work depends on it, something else already shows what the issue asks, or it names no issue, event or person. Then say why in your own comment, but never a private reason, link what shows it if public, remove its time, any `Hold:` line under it and its `Blocked:` or `Waiting for` line, unless that line also covers something that still waits, and name the next step and who does it, or close the issue if everything it asks for is shown and no claim under another name stands. Never swap a finished wait for another look at the same thing. Keep a wait that unfinished work depends on, and one for something the issue does ask for that can still come, such as a test only a real phone can run: write what you found in your own comment, but never a private reason, and replace its time with a new UTC time: Look again by: YYYY-MM-DDTHH:MMZ. Edit it where it stands, even in another agent's note that is no claim, and change nothing there but that wait. A second time elsewhere leaves the first one waking you."
// Only for a drain, which holds its claims with `gh ouro-pr`. A shared pickup has its own markers.
export const REVIEW_HAND_ON = "Check current instructions and act only if authorized. Neither a reminder nor a note that a hold ended gives permission to publish or release a claim. If the claim on the issue is yours, act within two hours of the time, or it lapses. First ask whether everything that is left really has to wait. If the work goes on, run `gh ouro-pr claim <issue link> --as <your claim's name> --renew` as its worker starts, before you remove or change any line: once the wait is out, only a renewal keeps the claim. If it refuses, read why: someone else has the issue, or it was released. If no worker is on it and part of it could start now, here or on another machine, without breaking anybody's stop, a new time alone is the wrong answer: start a worker, renew as it starts, and review the waits of the other parts as below. If you have no machine for one, or will not start one now, hand the issue on: push only if authorized, verify a successor can retrieve the work, write on your claim its commit URL (as `Ready for review: <commit URL>` on its own line if it is finished), what can start now, and what has to wait and what ends that wait, ask whoever takes it to put a time back for that part, remove the passed times and the `waiting` label, which hides the issue from whoever could take it, and run `gh ouro-pr release <issue link> --as <your claim's name>`. If all of it waits for something you follow up yourself, such as an answer you asked for that is still needed, keep the claim and offer the work to nobody: ask again if the answer is late, and set the new time as below. If all of it waits because a person put it on hold or a rule stops everyone, set the new time as below, push only if authorized, verify a successor can retrieve the work and release your claim too, but offer the work to nobody. Start no worker on work a model provider refused on content grounds, and offer it to nobody: keep that claim until someone has taken over, with `Waiting for its coordinator to hand it on. It isn't free to take.` and a new time, keep the refusal off the issue, say there only what is done, what else is left, and which part isn't being worked on and isn't free to take, and privately ask the agent that coordinates the work again. Never take a refusal to a person: if no agent coordinates the work, record it privately. Never release while the only copy of the work is with you or its worker: save it first, and until you can, keep the claim with a `Waiting for` line and a new time too."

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

// A marker is live until it is removed. A later comment does not cancel a different hold.
export function issueWaits(issue, comments, login, previous) {
  const times = new Set()
  const holds = new Map()
  const waits = {}
  const read = (body, reply) => {
    if (!body?.includes("Look again by:") && !body?.includes(NO_PUBLICATION)) return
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
      // Permission is independent of which note holds the clock, or whether the claim can be offered.
      if (reply && line.trimEnd() === LOCAL_REVIEW) (waits.localReviews ??= []).push(reply.id)
      if (reply && line.trimEnd() === NO_PUBLICATION) waits.publicationHeld = true
      const match = /^ {0,3}Look again by:[ \t]*(.*)$/u.exec(line)
      if (!match) continue
      if (reply) waits.replies = true
      const time = match[1].trimEnd()
      if (!validTime(time)) {
        waits.problem ??= time ? "invalid" : "missing"
        continue
      }
      // Only a single scoped reminder can coexist with an active review, even when two times match.
      if (!times.size && reply && lines[index - 1]?.trimEnd() === LOCAL_REVIEW) waits.localReviewTime = reply.id
      else delete waits.localReviewTime
      times.add(time)
      const hold = /^ {0,3}Hold:[ \t]*(.*)$/u.exec(lines[index + 1])
      const key = hold?.[1].trimEnd()
      if (hold && !validHoldKey(key)) waits.invalidHold = true
      else if (hold) {
        holds.set(`${key} ${time}`, { key, time })
        if (key.endsWith(":publish")) waits.publicationHeld = true
      }
      if (reply && legacyPublicationWait(lines[index - 1], lines[index + (hold ? 2 : 1)])) waits.publicationHeld = true
    }
  }
  read(issue.body)
  for (const comment of comments) {
    if (login && comment.user?.login?.toLowerCase() === login.toLowerCase()) read(comment.body, comment)
  }
  if (times.size) {
    waits.times = [...times].sort()
    // Changing a reminder time does not end the same part twice.
    const offered = new Set(previous?.holds?.filter(item => item.offered).map(item => item.key))
    waits.holds = [...holds.values()]
    for (const item of waits.holds) if (offered.has(item.key)) item.offered = true
  } else if (issue.labels?.some(label => /^(?:drain:\s*)?(?:waiting|blocked|on-hold)(?:$|:)/iu.test(label?.name ?? label))) waits.problem ??= "missing"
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
