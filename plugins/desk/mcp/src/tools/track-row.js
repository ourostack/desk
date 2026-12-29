// The one edit `task_update` makes to a track card: when a task's status changes, that task's row in the track's Tasks
// table gets its new `State`. The documented table (`track-card-format`) is
//
//   | Slug | State | Repos | Tracker link | Doing doc |
//   |------|-------|-------|--------------|-----------|
//   | `api-validation-layer` | drafting | ... | ... | ... |
//
// so the row is found by a header that names the `Slug` and `State` columns and a first cell that is the task's slug
// (backticks optional), and only the `State` cell is rewritten, byte for byte elsewhere, line endings kept. A card with
// no such table, or no such row, is left alone: the edit never invents a table, a row or a column.

function cells(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith("|")) return null
  return trimmed.replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "").split(/(?<!\\)\|/u)
}

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/u

/**
 * `trackText` with the `State` cell of `slug`'s row set to `status`, or null when nothing changed (no documented table,
 * no row for the slug, or the cell already says it).
 */
export function setTaskState(trackText, slug, status) {
  const lines = trackText.split(/(?<=\n)/u)
  let slugColumn = -1
  let stateColumn = -1
  let fenced = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s{0,3}(```|~~~)/u.test(line)) fenced = !fenced
    const row = fenced ? null : cells(line)
    if (row === null) {
      slugColumn = -1
      stateColumn = -1
      continue
    }

    const names = row.map((cell) => cell.trim().toLowerCase())
    if (slugColumn === -1 && names.includes("slug") && names.includes("state") && SEPARATOR.test(lines[index + 1] ?? "")) {
      slugColumn = names.indexOf("slug")
      stateColumn = names.indexOf("state")
      index += 1
      continue
    }
    if (slugColumn === -1 || SEPARATOR.test(line) || row.length <= Math.max(slugColumn, stateColumn)) continue
    if (row[slugColumn].trim().replace(/^`+|`+$/gu, "") !== slug) continue
    if (row[stateColumn].trim() === status) return null
    // Splice the original line so the other cells, trailing space and each line ending survive.
    let start = line.indexOf("|") + 1
    for (const cell of row.slice(0, stateColumn)) start += cell.length + 1
    lines[index] = `${line.slice(0, start)} ${status} ${line.slice(start + row[stateColumn].length)}`
    return lines.join("")
  }
  return null
}

// Move only local links in the task's structured row.
export function setTaskArchiveLinks(trackText, slug) {
  const lines = trackText.split(/(?<=\n)/u)
  let slugColumn = -1
  let fenced = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s{0,3}(```|~~~)/u.test(line)) fenced = !fenced
    const row = fenced ? null : cells(line)
    if (row === null) { slugColumn = -1; continue }
    const names = row.map((cell) => cell.trim().toLowerCase())
    if (slugColumn === -1 && names.includes("slug") && names.includes("state") && SEPARATOR.test(lines[index + 1] ?? "")) {
      slugColumn = names.indexOf("slug")
      index += 1
      continue
    }
    if (slugColumn === -1 || row.length <= slugColumn ||
        row[slugColumn].trim().replace(/^`+|`+$/gu, "") !== slug) continue
    const next = line.replace(/(\[[^\]]*\]\()(<[^>\r\n]+>|[^\s)]+)([^)]*\))/gu, (whole, open, href, close) => {
      const angled = href.startsWith("<")
      const raw = angled ? href.slice(1,-1) : href
      const dot = raw.startsWith("./") ? "./" : ""
      const target = raw.slice(dot.length)
      return target.startsWith(`${slug}/`)
        ? `${open}${angled ? "<" : ""}${dot}_archive/${target}${angled ? ">" : ""}${close}` : whole
    })
    if (next === line) return null
    lines[index] = next
    return lines.join("")
  }
  return null
}
