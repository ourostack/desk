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

/**
 * The body with each `{ wrong, right, checked }` replaced where it stands, followed by what the new text was checked against, and the log entry that
 * keeps the old text. `wrong` must match once, outside the `## Steps` and `## Resources` tables, whose rows Desk checks itself.
 */
export function correctBody(body, corrections, date) {
  let text = body
  const entries = corrections.map(({ wrong, right, checked }, index) => {
    const at = text.indexOf(wrong)
    const found = at === -1 ? 0 : text.split(wrong).length - 1
    if (found !== 1) throw Object.assign(new Error(`task_update: Copy \`correct[${index}].wrong\` exactly from the card, long enough to match once: it matches ${found} times; nothing was changed`), { code: "task_body_correct_must_match_once" })
    const { lines, fenced } = scan(text.slice(0, at + wrong.length))
    const headings = lines.filter((line, row) => !fenced[row] && /^## /u.test(line))
    if (/^## (?:steps|resources)\s*$/iu.test(headings.at(-1) ?? "") || /^#/mu.test(wrong)) throw Object.assign(new Error(`task_update: Use \`step\`, \`resource\` or \`replace_section\` for this one: \`correct[${index}].wrong\` is in a Steps or Resources table, or holds a heading; nothing was changed`), { code: "task_body_correct_is_prose_only" })
    text = `${text.slice(0, at)}${right} (checked ${date}: ${checked})${text.slice(at + wrong.length).replace(/^ \(checked \d{4}-\d\d-\d\d: [^\n)]*\)/u, "")}`
    return `Corrected the card, checked against ${checked}.\n\n- Was: ${oneLine(wrong)}\n- Now: ${oneLine(right)}`
  })
  return { body: text, log: entries.join("\n\n") }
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
