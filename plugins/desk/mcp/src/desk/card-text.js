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

/** What people asked for: `open` are the unticked items under `## Asked for`, `quotes` their quoted words there and under `## Outcome`. */
export function askedFor(content) {
  const asked = sectionOf(content, "Asked for")
  const found = (text, line) => [...text.matchAll(line)].map((match) => match[1].trim())
  return { open: found(asked, /^\s*[-*+] \[ \][ \t]*(.*)$/gmu), quotes: found(`${sectionOf(content, "Outcome")}\n${asked}`, /^\s*>[ \t]*(.+)$/gmu) }
}
