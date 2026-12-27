import { withoutFences } from "../desk/card-text.js"

export const REVIEW = "look-again time passed"
export const REVIEW_ONLY = "A passed time is a reminder to check."
export const REVIEW_ACTION = "On each issue, check every due wait. If what it waited for has happened, or it names no issue, event or person to wait for, link what shows it, remove its line and carry on. Otherwise, write what you found and replace that line with a new UTC time: Look again by: YYYY-MM-DDTHH:MMZ."

const validTime = text => {
  if (typeof text !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/u.test(text)) return false
  const at = Date.parse(text)
  return Number.isFinite(at) && new Date(at).toISOString() === text.replace("Z", ":00.000Z")
}

// A marker is live until it is removed. A later comment does not cancel a different hold.
export function issueWaits(issue, comments, login) {
  const times = new Set()
  const waits = {}
  const read = (body, reply = false) => {
    if (!body?.includes("Look again by:")) return
    const visible = withoutFences(body).replace(/<!--[\s\S]*?(?:-->|$)/gu, "")
    const hidden = []
    for (const line of visible.split("\n")) {
      for (const tag of line.matchAll(/<(\/?)(pre|code|blockquote)\b[^>]*>/giu)) {
        const name = tag[2].toLowerCase()
        if (!tag[1]) hidden.push(name)
        else if (hidden.at(-1) === name) hidden.pop()
      }
      if (hidden.length) continue
      const match = /^ {0,3}Look again by:[ \t]*(.*)$/u.exec(line)
      if (!match) continue
      if (reply) waits.replies = true
      const time = match[1].trimEnd()
      if (validTime(time)) times.add(time)
      else waits.problem ??= time ? "invalid" : "missing"
    }
  }
  read(issue.body)
  for (const comment of comments) {
    if (login && comment.user?.login?.toLowerCase() === login.toLowerCase()) read(comment.body, true)
  }
  if (times.size) waits.times = [...times].sort()
  else if (issue.labels?.some(label => /^(?:drain:\s*)?(?:waiting|blocked|on-hold)(?:$|:)/iu.test(label?.name ?? label))) waits.problem ??= "missing"
  return waits
}

export const validTimes = times => Array.isArray(times) && times.length > 0 && times.every(validTime) && new Set(times).size === times.length
export const validWaits = waits => waits && typeof waits === "object" && !Array.isArray(waits) &&
  (waits.times === undefined || validTimes(waits.times)) && [undefined, "invalid", "missing"].includes(waits.problem) &&
  (waits.replies === undefined || waits.replies === true)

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
  for (const [number, marker] of Object.entries(state.seen ?? {})) {
    if (marker.goneAt !== undefined || !marker.lookAgain) continue
    if (marker.lookAgain.problem) warnings.push(`#${number}: ${marker.lookAgain.problem} look-again time`)
    const live = marker.lookAgain.times?.filter(time => state.reviewed?.[number]?.includes(time))
    if (live?.length) unanswered.push(`#${number} (${live.join(", ")})`)
  }
  const invalid = warnings.length ? `, ${warnings.join(", ")}; put a UTC time on its own line, e.g. Look again by: 2026-12-26T22:00Z` : ""
  return invalid + (unanswered.length ? `, unanswered hold reviews: ${unanswered.join(", ")}` : "")
}
