// What a person asks for, as open items for a card's `## Asked for`. task-body.js adds them to the card; it stays free of imports because the eval harness copies that file alone.

import { askedFor, askedLines } from "../desk/card-text.js"
import { oneLine } from "./task-body.js"

const ZONED = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z| ?[+-]\d\d:?\d\d)$/u
const utcMinute = (time) => `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`

/** One ask as an open item for `## Asked for`, dated so `askedFor` reads when it was asked. A time with an offset is written in UTC, because that reader knows no offsets; any other stays as the caller wrote it. */
export function askedItem({ words, who, at }, now = new Date()) {
  const given = at === undefined ? "" : oneLine(at)
  const zoned = ZONED.test(given) ? new Date(given.replace(" ", "T").replace(" ", "")) : null
  const when = given === "" ? utcMinute(now) : zoned !== null && !Number.isNaN(zoned.getTime()) ? utcMinute(zoned) : given
  return `- [ ] **${[when, who && oneLine(who)].filter(Boolean).join(", ")}:** ${oneLine(words)}`
}

/** Whether an `askedItem` line says when it was asked, in a way Desk can read and not ahead. Dates in the person's words don't count. */
export const saysWhen = (item) => askedLines(`## Asked for\n${/^- \[ \] \*\*.*?:\*\*/u.exec(item)?.[0] ?? ""}`)[1].own > 0

const HOUR = 60 * 60 * 1000
/** Whether `content` already has this ask, as the first try of a call that stopped halfway leaves it. The same words from longer ago are a new ask. */
export function askedJustNow(content, item, timed, now = Date.now()) {
  const words = item.slice(item.indexOf(":** ") + 4)
  return askedLines(content, now).some(({ line, open, at }) => open && (timed ? line === item : line.endsWith(words) && at >= now - HOUR))
}

/** What a folded card brings as asks, each with the date it had there: its own open items, or the person's quoted words, or its title when the person started it. An agent's own card brings none, so its words never pass for a person's. */
export function asksOf({ data, content }, title) {
  const lines = askedLines(content)
  const made = new Date(data.created ?? NaN).getTime()
  const dated = (words, at) => askedItem({ words, at: at > 0 ? new Date(at).toISOString() : undefined })
  const open = lines.filter((line) => line.open)
  if (open.length > 0) {
    return open.map(({ line, own, at }) => {
      const words = line.replace(/^\s*[-*+] \[ \][ \t]*/u, "").trim()
      return own > 0 ? `- [ ] ${words}` : dated(words, at || made)
    })
  }
  const { quotes } = askedFor(content)
  if (quotes.length > 0) return [dated(`"${quotes.join(" ")}"`, Math.max(0, ...lines.filter(({ line }) => /^\s*>/u.test(line)).map(({ at }) => at)) || made)]
  return data.initiated_by === "operator" ? [dated(title, made)] : []
}
