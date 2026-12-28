// What an edit left in a card's `## Steps` or `## Resources` table that Desk can't read. A table it can't read at all is said each time the table changes; the rest once, by the call that did it.

import { scan } from "../tools/task-body.js"
import { readResources, rowKey } from "./resources.js"
import { readSteps, splitCells } from "./steps.js"

const TABLES = [
  { name: "Steps", read: readSteps, use: "which steps are ready", key: (row) => row.id },
  { name: "Resources", read: readResources, use: "what needs cleaning up", key: (row) => rowKey(row.identity) },
]

function sectionOf(body, name) {
  const { lines, fenced } = scan(body)
  const start = lines.findIndex((line, index) => !fenced[index] && line.trim() === `## ${name}`)
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && !fenced[index] && /^## /u.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join("\n").trimEnd()
}

// How many rows of this table stand below a line that isn't one. A table with other columns is somebody's own, so its lines don't count.
function rowsBelow({ table, lines, fenced }) {
  const isRow = (index) => index < table.sectionEnd && !fenced[index] && lines[index].trim().startsWith("|")
  const cells = (index) => splitCells(lines[index])
  let count = 0
  for (let index = table.end; index < table.sectionEnd; index += 1) {
    if (!isRow(index)) continue
    let end = index
    while (isRow(end)) end += 1
    const headed = isRow(index + 1) && cells(index + 1).every((cell) => /^:?-+:?$/u.test(cell))
    if (!headed) count += end - index
    else if (cells(index).join("|") === cells(table.head).join("|")) count += end - index - 2
    index = end
  }
  return count
}

function problems({ name, read, use, key }, body, hadRows) {
  const { rows, reason, table, lines, fenced, sectionEnd } = read(body)
  // Prose with no table is how a section starts, so it is worth a word only when it took a table's place.
  if (reason !== undefined) return sectionEnd !== undefined && !hadRows ? [] : [`Fix the \`## ${name}\` table with \`replace_section\`: Desk can't read it, because ${reason}, so it can't say ${use}.`]
  const notes = []
  const below = rowsBelow({ table, lines, fenced })
  if (below > 0) notes.push(`Make the \`## ${name}\` table one block again with \`replace_section\`: Desk stops reading at the first line that isn't a row, so it misses ${below} row${below === 1 ? "" : "s"} below that.`)
  const wide = rows.filter((row) => splitCells(lines[row.line]).length > table.width).map((row) => JSON.stringify(key(row)))
  if (wide.length > 0) notes.push(`Write a \`|\` inside a cell as \`\\|\` in the \`## ${name}\` table: ${wide.join(", ")} has more cells than the header, so Desk misses the last of them.`)
  const repeated = [...new Set(rows.map(key).filter((id, index, all) => all.indexOf(id) !== index))]
  if (repeated.length > 0) notes.push(`Keep one row for each resource in \`## ${name}\`: ${repeated.map((id) => JSON.stringify(id)).join(", ")} is there more than once, and \`resource\` changes only the first.`)
  return notes
}

/** The notes for the tables in `after` that this call changed: what Desk can't read in them now. */
export function tableNotes(before, after) {
  return TABLES.flatMap((table) => {
    if (sectionOf(before, table.name) === sectionOf(after, table.name)) return []
    const hadRows = table.read(before).rows !== undefined
    const known = hadRows ? problems(table, before, true) : []
    return problems(table, after, hadRows).filter((note) => !known.includes(note))
  })
}
