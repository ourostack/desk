// Pure card-text readers with no imports, so a light caller can use them without the listing's redaction and cleanup graph.

// The card's text with fenced code blocks blanked, so a marker quoted inside a fence is never mistaken for the card's own.
export function withoutFences(content) {
  let open = null
  return content
    .split(/\r?\n/u)
    .map((line) => {
      const fence = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
      if (open === null) {
        if (fence === null) return line
        open = fence[1]
        return ""
      }
      if (fence !== null && fence[1][0] === open[0] && fence[1].length >= open.length && line.trim() === fence[1]) open = null
      return ""
    })
    .join("\n")
}

// A line that starts a new labelled field (`**Label:** ...`) ends the paragraph before it.
export const LABEL_LINE = /^\s*(?:>\s*)?(?:[-*+]\s+)?\*\*[^*\n]+:\*\*/u

// The card's `**Next step:**` paragraph (task-body.js writes it) as one unredacted line, or null.
export function nextStepText(content) {
  const match = /^\*\*Next step:\*\*[ \t]*(.*(?:\n(?![ \t]*\n|[ \t]*(?:[-*+]|\d+[.)])\s|#{1,6}\s|\*\*[^*\n]+:\*\*).+)*)/mu.exec(withoutFences(content))
  if (match === null) return null
  const line = match[1].replace(/\s+/gu, " ").trim()
  return line === "" ? null : line
}


const sectionOf = (content, heading) => new RegExp(String.raw`^##[ \t]+${heading}[ \t]*$([\s\S]*?)(?=^##?[ \t]|$(?![\s\S]))`, "imu").exec(withoutFences(content))?.[1] ?? ""

const DATED = /\b(\d{4}-\d\d-\d\d|\d{1,2} [A-Z][a-z]{2,8} \d{4})(?:,? ?T?(\d{1,2}:\d\d)(?::\d\d(?:\.\d+)?)?(?: ?([AaPp][Mm])\b)?(?: ?(Z|UTC)\b)?)?/gu
/** The first date in `line` that isn't ahead, in milliseconds, or 0. People write their own time, so that's how one without a Z is read. */
const dateIn = (line, now) => [...line.matchAll(DATED)].map(([, day, time = "00:00", half = "", zone = ""]) => Date.parse(`${day} ${time} ${half} ${zone && "UTC"}`)).find((at) => at <= now) ?? 0

/** The lines under `## Asked for`, each with when it was asked: its own date, or that of the last dated line above it that isn't an item. `open` is true for an unticked item. */
export function askedLines(content, now = Date.now()) {
  let above = 0
  return sectionOf(content, "Asked for").split("\n").map((line) => {
    const item = /^\s*[-*+] \[(.)\]/u.exec(line)
    const own = dateIn(line, now)
    if (!item) above = own || above
    return { line, open: item?.[1] === " ", own, at: own || above }
  })
}

/** What people asked for: `open` are the unticked items under `## Asked for`, `quotes` their quoted words there and under `## Outcome`.
 * `on` is when the newest open item was asked, in milliseconds, or 0: its own date, or that of the last dated line above it, such as `- **28 December 2026, 7:38pm, Robin:** "..."`. */
export function askedFor(content, now = Date.now()) {
  const asked = sectionOf(content, "Asked for")
  const found = (text, line) => [...text.matchAll(line)].map((match) => match[1].trim())
  const on = Math.max(0, ...askedLines(content, now).filter(({ open }) => open).map(({ at }) => at))
  return { on, open: found(asked, /^\s*[-*+] \[ \][ \t]*(.*)$/gmu), quotes: found(`${sectionOf(content, "Outcome")}\n${asked}`, /^\s*>[ \t]*(.+)$/gmu) }
}
