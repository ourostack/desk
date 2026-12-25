// The two body edits `task_update` makes for the agent, so a task card's progress is only ever written through
// Desk's tools: `note` appends a dated line to the card's `## Progress log`, and `next_step` replaces the card's
// recorded `**Next step:**` paragraph. An agent that could edit the card freely once wrote "Push routing
// confirmed ... scenario is handled" into it with no PR and no check (boot acceptance round A); the desk's
// pre-commit hook (desk/card-commit-guard.js) now refuses a hand commit of a card.
//
// Both edits read the body line by line and ignore fenced code blocks, so a marker or heading quoted inside a
// fence is never mistaken for the card's own. Line endings are kept: a card written with CRLF stays CRLF.

const PROGRESS_HEADING = "## Progress log"
const NEXT_STEP_MARKER = "**Next step:**"
const FENCE = /^\s{0,3}(`{3,}|~{3,})/u
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/u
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

/** Where the paragraph that starts at `start` ends: at a blank line, a list item, a heading, a bold label or a fence. */
function paragraphEnd(lines, fenced, start) {
  let end = start + 1
  while (end < lines.length && lines[end].trim() !== "" && !LIST_ITEM.test(lines[end]) && !HEADING.test(lines[end]) && !LABEL_LINE.test(lines[end]) && !fenced[end]) end += 1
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
    const end = paragraphEnd(lines, fenced, index)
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
 * with any list right under it. Returns `{ body, replaced }`: `replaced` is the old step on one line, or null when nothing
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
    index += 1
    while (index < lines.length && lines[index].trim() !== "" && !HEADING.test(lines[index]) && !LABEL_LINE.test(lines[index]) && !fenced[index]) index += 1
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

/**
 * The body with the first `## <heading>` section outside a fenced code block given `markdown` as its content, up to the next `## ` heading (the heading line stays). A card without that section gets it appended.
 * The replacement may not hold a `## ` heading of its own outside a fence, because that would split the section it replaces; only the body is touched, never the frontmatter.
 */
export function replaceSection(body, heading, markdown) {
  const name = typeof heading === "string" ? heading.trim().replace(/^##\s+/u, "").trim() : ""
  if (name === "" || /[\r\n]/u.test(name)) throw Object.assign(new Error("Pass `replace_section.heading` as the name of one `## ` section on a single line: `replace_section.heading` must be the name of one `## ` section on a single line, such as \"Progress log\""), { code: "task_body_pass_replace_section_heading_as" })
  if (/^(?:steps|resources)$/iu.test(name)) throw Object.assign(new Error(`Use the table's own field instead of \`replace_section\`: \`replace_section\` cannot replace the \`## ${name}\` table, because Desk checks every change to it; use the \`${name.toLowerCase() === "steps" ? "step" : "resource"}\` field instead`), { code: "task_body_use_the_table_s_own" })
  if (typeof markdown !== "string" || markdown.trim() === "") throw Object.assign(new Error("Pass the new text in `replace_section.markdown`: `replace_section.markdown` must be the new text of the section, not empty"), { code: "task_body_pass_the_new_text_in" })
  const inner = scan(markdown)
  if (inner.open) throw Object.assign(new Error("Close the code fence in `replace_section.markdown`: `replace_section.markdown` has a code fence that is never closed; close the code fence in replace_section.markdown"), { code: "task_body_close_the_code_fence_in" })
  if (inner.lines.some((line, index) => !inner.fenced[index] && /^## /u.test(line))) throw Object.assign(new Error("Pass one section at a time in `replace_section.markdown`: `replace_section.markdown` must not contain its own `## ` heading; pass one section at a time"), { code: "task_body_pass_one_section_at_a" })
  const { eol, lines, fenced } = scan(body)
  const text = markdown.trim().split(/\r?\n/u)
  const start = lines.findIndex((line, index) => !fenced[index] && line.trimEnd() === `## ${name}`)
  if (start === -1) return appendParagraph(body, [`## ${name}`, "", ...text].join(eol), eol)
  let end = start + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  const tail = end < lines.length ? ["", ...lines.slice(end)] : [""]
  return [...lines.slice(0, start + 1), "", ...text, ...tail].join(eol)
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
    const section = lines.slice(0, first + 1).findLast((line, row) => !fenced[row] && /^## /u.test(line)) ?? ""
    const row = lines.slice(first, last + 1).some((line) => line.trimStart().startsWith("|"))
    if (row && /^## (?:steps|resources)\s*$/iu.test(section)) throw Object.assign(new Error(`task_update: Use \`step\` or \`resource\` for a row of those tables: ${field} is in one; nothing was changed`), { code: "task_body_correct_is_a_table_row" })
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
    const entry = lines[index].replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").trim()
    if (entry !== "") entries.push(entry.length > cap ? `${entry.slice(0, cap - 1)}…` : entry)
  }
  return entries.slice(-count)
}
