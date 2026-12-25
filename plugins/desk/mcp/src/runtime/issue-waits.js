import { withoutFences } from "../desk/card-text.js"

export const REVIEW = "look-again time passed"
export const REVIEW_ONLY = "Review only: a passed time does not lift a hold."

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

export function dueTimes(marker, reviewed, now) {
  if (marker.goneAt !== undefined || !marker.lookAgain?.times) return []
  return marker.lookAgain.times.filter(time => Date.parse(time) <= now && !reviewed?.includes(time))
}

export function waitWarnings(state) {
  const warnings = []
  for (const [number, marker] of Object.entries(state.seen ?? {})) {
    if (marker.goneAt === undefined && marker.lookAgain?.problem) warnings.push(`#${number}: ${marker.lookAgain.problem} look-again time`)
  }
  return warnings.length ? `, ${warnings.join(", ")}; put a UTC time on its own line, e.g. Look again by: 2026-12-26T22:00Z` : ""
}
