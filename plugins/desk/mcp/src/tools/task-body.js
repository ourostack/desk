// The two body edits `task_update` makes for the agent, so a task card's progress is only ever written through
// Desk's tools: `note` appends a dated line to the card's `## Progress log`, and `next_step` replaces the card's
// recorded `**Next step:**` paragraph. An agent that could edit the card freely once wrote "Push routing
// confirmed ... scenario is handled" into it with no PR and no check (boot acceptance round A); the desk's
// pre-commit hook (desk/card-commit-guard.js) points a hand commit of a card here.
//
// Both edits read the body line by line and ignore fenced code blocks, so a marker or heading quoted inside a
// fence is never mistaken for the card's own. Line endings are kept: a card written with CRLF stays CRLF.

import { askedFor, askedLines } from "../desk/card-text.js"

const PROGRESS_HEADING = "## Progress log"
const NEXT_STEP_MARKER = "**Next step:**"
const FENCE = /^\s{0,3}(`{3,}|~{3,})/u
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/u
const DATED_LIST_ITEM = new RegExp(`${LIST_ITEM.source}\\d{4}-\\d{2}-\\d{2}\\b`, "u")
const HEADING = /^#{1,6}\s/u
const LABEL_LINE = /^\*\*[^*\n]+:\*\*/u

/** One logical line: a note or next step never carries the line breaks that would split a bullet or paragraph. */
function oneLine(text) {
  return text.trim().replace(/\s*\r?\n\s*/gu, " ")
}

/** The body's lines, its line ending, and which lines sit inside a fenced code block (fence lines included). */
export function scan(body) {
  const eol = body.includes("\r\n") ? "\r\n" : "\n"
  const lines = body.split(/\r?\n/u)
  const fenced = []
  let open = null
  for (const line of lines) {
    const match = FENCE.exec(line)
    if (open === null) {
      fenced.push(match !== null)
      if (match !== null) open = match[1]
    } else {
      fenced.push(true)
      if (match !== null && match[1][0] === open[0] && match[1].length >= open.length && line.trim() === match[1]) open = null
    }
  }
  return { eol, lines, fenced, open: open !== null }
}

function appendParagraph(body, paragraph, eol) {
  const trimmed = body.replace(/\s+$/u, "")
  return `${trimmed === "" ? "" : `${trimmed}${eol}${eol}`}${paragraph}${eol}`
}

/** Replacing stops at any list. Finishing also clears a wait list, but never the dated notes appended below it. */
function paragraphEnd(lines, fenced, start, listBoundary) {
  let end = start + 1
  while (end < lines.length && lines[end].trim() !== "" && !listBoundary.test(lines[end]) && !HEADING.test(lines[end]) && !LABEL_LINE.test(lines[end]) && !fenced[end]) end += 1
  return end
}

/**
 * The body with its `**Next step:**` paragraph replaced by `text`: the first marker outside a fenced code block is
 * replaced and any later ones are dropped. A card with none gets the paragraph appended.
 */
export function replaceNextStep(body, text) {
  const { eol, lines, fenced } = scan(body)
  const paragraph = `${NEXT_STEP_MARKER} ${oneLine(text)}`
  const out = []
  let replaced = false
  for (let index = 0; index < lines.length;) {
    if (fenced[index] || !lines[index].startsWith(NEXT_STEP_MARKER)) {
      out.push(lines[index])
      index += 1
      continue
    }
    const end = paragraphEnd(lines, fenced, index, LIST_ITEM)
    if (!replaced) {
      out.push(paragraph)
      replaced = true
      index = end
    } else {
      // A duplicate goes, with the blank line that separated it (never the trailing newline sentinel at EOF).
      index = end < lines.length - 1 && lines[end].trim() === "" ? end + 1 : end
    }
  }
  return replaced ? out.join(eol) : appendParagraph(body, paragraph, eol)
}

/** What a finished card's next step says, so an old wait never outlives the work. */
export const FINISHED_NEXT_STEP = "None. This task is done and waits on nobody."
/** What it says once finished work is sent back, until the agent sets the real one. */
export const REOPENED_NEXT_STEP = "Sent back. Work out what is still wrong, then set the next step."

/**
 * A finishing card: a next step it still carries, such as a wait for someone's answer, gives way to `FINISHED_NEXT_STEP`,
 * with its wait list. Returns `{ body, replaced }`: `replaced` is the old step on one line, or null when nothing
 * changed. A card with no next step gets none.
 */
export function finishNextStep(body) {
  const { eol, lines, fenced } = scan(body)
  const kept = []
  const old = []
  for (let index = 0; index < lines.length;) {
    if (fenced[index] || !lines[index].startsWith(NEXT_STEP_MARKER)) {
      kept.push(lines[index])
      index += 1
      continue
    }
    const start = index
    index = paragraphEnd(lines, fenced, start, DATED_LIST_ITEM)
    if (old.length === 0) kept.push(`${NEXT_STEP_MARKER} ${FINISHED_NEXT_STEP}`)
    old.push(lines.slice(start, index).join(" ").slice(NEXT_STEP_MARKER.length).trim())
  }
  const replaced = oneLine(old.join(" "))
  return old.length === 0 || replaced === FINISHED_NEXT_STEP ? { body, replaced: null } : { body: kept.join(eol), replaced }
}

/** The body of a card whose finished work comes back: `FINISHED_NEXT_STEP` would now be false, so it gives way to `REOPENED_NEXT_STEP`. */
export function reopenNextStep(body) {
  const { eol, lines, fenced } = scan(body)
  return lines.map((line, index) => (!fenced[index] && line === `${NEXT_STEP_MARKER} ${FINISHED_NEXT_STEP}` ? `${NEXT_STEP_MARKER} ${REOPENED_NEXT_STEP}` : line)).join(eol)
}

const ASKED_AGAIN = /^Asked for again on \d{4}-\d\d-\d\d: see why it isn't done, or what didn't hold, before going on\.\s*/u

/** A card's next step once somebody asks for its outcome again. Asked again later, the sentence is replaced, not stacked. */
export function askedAgainStep(step, date) {
  const rest = (step ?? "").trim().replace(ASKED_AGAIN, "")
  return [`Asked for again on ${date}: see why it isn't done, or what didn't hold, before going on.`, rest === FINISHED_NEXT_STEP ? "" : rest].filter(Boolean).join(" ")
}

/**
 * The body with `- <date>: <note>` added at the end of its `## Progress log` section (the first such heading outside
 * a fenced code block); the section is created at the end of the card when it is missing.
 */
export function appendProgressNote(body, text, date) {
  const { eol, lines, fenced } = scan(body)
  const bullet = `- ${date}: ${oneLine(text)}`
  const heading = lines.findIndex((line, index) => !fenced[index] && line.trim() === PROGRESS_HEADING)
  if (heading === -1) return appendParagraph(body, `${PROGRESS_HEADING}${eol}${eol}${bullet}`, eol)
  let end = heading + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  let last = end - 1
  while (last > heading && lines[last].trim() === "") last -= 1
  const spacer = last === heading ? [""] : []
  return [...lines.slice(0, last + 1), ...spacer, bullet, ...lines.slice(last + 1)].join(eol)
}

const ASKED_HEADING = /^##[ \t]+Asked for[ \t]*$/iu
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

/** The body with `items` added at the end of its `## Asked for` section, which is created at the end of the card when it is missing. */
export function appendAsked(body, items) {
  const { eol, lines, fenced } = scan(body)
  const heading = lines.findIndex((line, index) => !fenced[index] && ASKED_HEADING.test(line))
  if (heading === -1) return appendParagraph(body, ["## Asked for", "", ...items].join(eol), eol)
  let end = heading + 1
  while (end < lines.length && (fenced[end] || !/^##?[ \t]/u.test(lines[end]))) end += 1
  let last = end - 1
  while (last > heading && lines[last].trim() === "") last -= 1
  const spacer = !fenced[last] && LIST_ITEM.test(lines[last]) ? [] : [""]
  const rest = lines.slice(last + 1)
  return [...lines.slice(0, last + 1), ...spacer, ...items, ...(rest.length > 0 ? rest : [""])].join(eol)
}

const TABLE_HEADINGS = ["Steps", "Resources"]

/**
 * The body with the first `## <heading>` section outside a fenced code block given `markdown` as its content, up to the next `## ` heading (the heading line stays). A card without that section gets it appended.
 * The replacement may not hold a `## ` heading of its own outside a fence, because that would split the section it replaces; only the body is touched, never the frontmatter.
 */
export function replaceSection(body, heading, markdown) {
  const name = typeof heading === "string" ? heading.trim().replace(/^##\s+/u, "").trim() : ""
  if (name === "" || /[\r\n]/u.test(name)) throw Object.assign(new Error("Pass `replace_section.heading` as the name of one `## ` section on a single line: `replace_section.heading` must be the name of one `## ` section on a single line, such as \"Progress log\""), { code: "task_body_pass_replace_section_heading_as" })
  if (typeof markdown !== "string" || markdown.trim() === "") throw Object.assign(new Error("Pass the new text in `replace_section.markdown`: `replace_section.markdown` must be the new text of the section, not empty"), { code: "task_body_pass_the_new_text_in" })
  const inner = scan(markdown)
  if (inner.open) throw Object.assign(new Error("Close the code fence in `replace_section.markdown`: `replace_section.markdown` has a code fence that is never closed; close the code fence in replace_section.markdown"), { code: "task_body_close_the_code_fence_in" })
  if (inner.lines.some((line, index) => !inner.fenced[index] && /^## /u.test(line))) throw Object.assign(new Error("Pass one section at a time in `replace_section.markdown`: `replace_section.markdown` must not contain its own `## ` heading; pass one section at a time"), { code: "task_body_pass_one_section_at_a" })
  const { eol, lines, fenced } = scan(body)
  const text = markdown.trim().split(/\r?\n/u)
  // Desk finds these two tables by their exact heading, so either is written that way however it was asked for.
  const title = TABLE_HEADINGS.find((item) => item.toLowerCase() === name.toLowerCase())
  const headingAt = (matches) => lines.findIndex((line, index) => !fenced[index] && matches(line.trimEnd()))
  const exact = headingAt((line) => line === `## ${name}`)
  // A heading that differs only in case is the same section, not a second one.
  const start = exact !== -1 ? exact : headingAt((line) => line.toLowerCase() === `## ${name}`.toLowerCase())
  if (start === -1) return appendParagraph(body, [`## ${title ?? name}`, "", ...text].join(eol), eol)
  let end = start + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  const tail = end < lines.length ? ["", ...lines.slice(end)] : [""]
  return [...lines.slice(0, start), title === undefined ? lines[start] : `## ${title}`, "", ...text, ...tail].join(eol)
}

const CLOSERS = "[.,;:!?)\\]\"'`*_]*"
const STAMP = new RegExp(`^(${CLOSERS}) \\(checked \\d{4}-\\d\\d-\\d\\d: (?:[^()\\n]|\\([^()\\n]*\\))*\\)`, "u")
const PROSE_END = new RegExp(`^${CLOSERS}(?=\\s|$)`, "u")

/**
 * The body with each `{ wrong, right, checked }` replaced where it stands, and the log entry that keeps the old text. In prose the new text says what it
 * was checked against; inside code, a link or a table it doesn't, because the mark would break them, and the log says it. `wrong` must match once.
 */
export function correctBody(body, corrections, date) {
  const { eol, lines, fenced } = scan(body)
  const edits = corrections.map((item, index) => {
    const field = `\`correct[${index}].wrong\``
    const [wrong, right] = [item.wrong, item.right].map((text) => text.trim().split(/\r?\n/u).join(eol))
    const checked = oneLine(item.checked)
    const found = body.split(wrong).length - 1
    if (found !== 1) throw Object.assign(new Error(`task_update: Copy ${field} exactly from the card's body, long enough to match once: it matches ${found} times (the title and other frontmatter are set with \`frontmatter\`); nothing was changed`), { code: "task_body_correct_must_match_once" })
    if (/^#{1,6}\s/mu.test(`${wrong}\n${right}`)) throw Object.assign(new Error(`task_update: Use \`replace_section\` to change a heading: ${field} or its \`right\` holds one; nothing was changed`), { code: "task_body_correct_holds_a_heading" })
    const at = body.indexOf(wrong)
    const end = at + wrong.length
    const first = body.slice(0, at).split("\n").length - 1
    const last = first + wrong.split("\n").length - 1
    const row = lines.slice(first, last + 1).some((line) => line.trimStart().startsWith("|"))
    const rest = body.slice(end)
    const old = STAMP.exec(rest)
    const close = old?.[1] ?? PROSE_END.exec(rest)?.[0]
    const before = body.slice(body.lastIndexOf("\n", at - 1) + 1, at)
    const inCode = fenced[last] || (`${before}${right}${close ?? ""}`.split("`").length - 1) % 2 === 1
    const stamp = close === undefined || row || inCode ? "" : ` (checked ${date}: ${checked})`
    return { at, end: end + (old?.[0].length ?? close?.length ?? 0), text: `${right}${close ?? ""}`.replace(/[,;:]?$/u, (mark) => `${stamp}${mark}`), log: `- Was: ${oneLine(wrong)}\n- Now: ${oneLine(right)} (checked: ${checked})` }
  })
  let text = body
  let from = Infinity
  for (const edit of [...edits].sort((left, right) => right.at - left.at)) {
    if (edit.end > from) throw Object.assign(new Error(`task_update: Pass the \`correct\` items that touch each other as one: two of them cover the same text; nothing was changed`), { code: "task_body_corrections_overlap" })
    text = `${text.slice(0, edit.at)}${edit.text}${text.slice(edit.end)}`
    from = edit.at
  }
  return { body: text, log: ["Corrected the card.", ...edits.map((edit) => edit.log)].join("\n\n") }
}

/** Today's date in the operator's own time zone, `YYYY-MM-DD`. */
export function localDate(now = new Date()) {
  const two = (value) => String(value).padStart(2, "0")
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}

/**
 * The last `count` entries of the card's `## Progress log` section (the first such heading outside a fenced code
 * block), oldest first: each list item is one entry, trimmed of its bullet and cut to `cap` characters with an
 * ellipsis. A card with no such section has no entries.
 */
export function recentProgress(body, count, cap) {
  const { lines, fenced } = scan(body)
  const heading = lines.findIndex((line, index) => !fenced[index] && line.trim() === PROGRESS_HEADING)
  if (heading === -1) return []
  const entries = []
  for (let index = heading + 1; index < lines.length && (fenced[index] || !/^## /u.test(lines[index])); index += 1) {
    if (fenced[index] || !LIST_ITEM.test(lines[index])) continue
    const entry = lines[index].replace(LIST_ITEM, "").trim()
    if (entry !== "") entries.push(entry.length > cap ? `${entry.slice(0, cap - 1)}…` : entry)
  }
  return entries.slice(-count)
}
