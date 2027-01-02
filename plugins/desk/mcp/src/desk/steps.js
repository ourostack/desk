// The `## Steps` table on a task card: an outcome that takes several pieces of work keeps them as rows of one table on
// one card, and Desk reads which are ready from it.
//
// Columns `Step | Depends on | Repo | State | Evidence`, in any order, with any extra columns left alone. The heading is
// `## Steps`; Desk puts it right after `## Outcome` (or at the top of the body) and ignores a copy inside a code fence.
// Cells are trimmed, states are case-insensitive, and `—`, `-` and an empty cell mean none. Step names are short
// kebab-case and never renamed. A table Desk cannot read (a missing column, a bad name, a cycle ...) is left as prose:
// `readSteps` says why, and `applyStep` refuses to write to it, so nothing else about the card is blocked.
//
// Only task_update and task_create write the table (tools/task.js); boot and desk_status read it
// (desk/active-tasks.js), and replace_section can rewrite it. A caller may set any state. Where a step has a GitHub PR or a delegated card, Desk
// reads `in review`, `merged` and `delivered` from it (desk/step-delivery.js), and `setDerived` writes what it read over what was set.

import { isDeepStrictEqual } from "node:util"
import { scan } from "../tools/task-body.js"
import { isDerivable } from "./step-delivery.js"
import { readWait } from "./waits.js"
import { findPullRequests } from "../tools/delivery-gate.js"
import { extractMarkdownLinks } from "../util/markdown-links.cjs"

const STEP_STATES = ["pending", "in progress", "blocked", "in review", "merged", "delivered", "dropped"]
const DERIVED_STATES = ["in review", "merged", "delivered"]
const STEP_FIELDS = ["id", "state", "depends_on", "repo", "evidence", "reason", "expect", "dependents_ok"]
const NEEDS_REASON = ["blocked", "dropped"]
const NO_REASON = "no reason given"
export const SETTLED = ["delivered", "dropped"]
const HEADING = "## Steps"
const COLUMNS = ["Step", "Depends on", "Repo", "State", "Evidence"]
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const ID_LIMIT = 40
const NONE = /^(?:—|-)?$/u
export const SEPARATOR = /^\|?[\s:|-]*-[\s:|-]*$/u

export const splitCells = (line) =>
  line.trim().replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "").split(/(?<!\\)\|/u).map((cell) => cell.replace(/\\\|/gu, "|").trim())
const oneLine = (value) => value.replace(/\s*\r?\n\s*/gu, " ").trim()
const orNone = (value) => (value === "" || value === null ? "—" : value)

function checkRows(rows) {
  const byId = new Map()
  for (const [index, row] of rows.entries()) {
    const name = row.id === "" ? `row ${index + 1}` : `step ${JSON.stringify(row.id)}`
    if (!ID.test(row.id) || row.id.length > ID_LIMIT) return `${name} needs a short kebab-case name (lowercase words joined by hyphens, at most ${ID_LIMIT} characters)`
    if (byId.has(row.id)) return `${name} appears twice`
    if (!STEP_STATES.includes(row.state)) return `${name} has state ${JSON.stringify(row.state)}; it must be one of ${STEP_STATES.join(", ")}`
    byId.set(row.id, row)
  }
  for (const row of rows) {
    const unknown = row.depends_on.find((id) => !byId.has(id))
    if (unknown !== undefined) return `step ${JSON.stringify(row.id)} depends on ${JSON.stringify(unknown)}, which is not a step`
  }
  const done = new Set()
  const walk = (row, path) => {
    if (path.includes(row.id)) return [...path.slice(path.indexOf(row.id)), row.id]
    if (done.has(row.id)) return null
    for (const id of row.depends_on) {
      const cycle = walk(byId.get(id), [...path, row.id])
      if (cycle !== null) return cycle
    }
    done.add(row.id)
    return null
  }
  for (const row of rows) {
    const cycle = walk(row, [])
    if (cycle !== null) return `steps depend on each other in a circle: ${cycle.join(" -> ")}`
  }
  return null
}

/**
 * The card body's steps table: `{ found: false }` when there is none, `{ found: true, reason }` when there is one Desk
 * cannot read (`reason` says why; the table stays prose), or `{ found: true, rows, table }` where each row is
 * `{ id, depends_on, repo, state, evidence, line }` and `table` locates it for a write. `truncated` says the body is only the start of the card (boot's bounded read): a table that runs to its end may be missing rows, so it is not read.
 */
export function readSteps(body, { truncated = false } = {}) {
  const { eol, lines, fenced } = scan(body)
  const heading = lines.findIndex((line, index) => !fenced[index] && line.trim() === HEADING)
  if (heading === -1) return { found: false, lines, eol, fenced }
  let end = heading + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  const unreadable = (reason) => ({ found: true, reason, lines, eol, fenced })
  const head = lines.findIndex((line, index) => index > heading && index < end && !fenced[index] && line.trim().startsWith("|"))
  if (head === -1) return { ...unreadable("there is no table under the heading"), sectionEnd: end }
  const names = splitCells(lines[head]).map((cell) => cell.toLowerCase())
  const col = Object.fromEntries(COLUMNS.map((name) => [name, names.indexOf(name.toLowerCase())]))
  const missing = COLUMNS.filter((name) => col[name] === -1)
  if (missing.length > 0) return unreadable(`the table has no ${missing.join(", ")} column`)
  if (head + 1 >= end || !SEPARATOR.test(lines[head + 1].trim())) return unreadable("the table has no separator row under its header")
  const rows = []
  let line = head + 2
  for (; line < end && !fenced[line] && lines[line].trim().startsWith("|"); line += 1) {
    const cells = splitCells(lines[line])
    const cell = (name) => cells[col[name]] ?? ""
    const depends = cell("Depends on")
    rows.push({
      id: cell("Step"),
      depends_on: NONE.test(depends) ? [] : depends.split(",").map((id) => id.trim()),
      repo: NONE.test(cell("Repo")) ? null : cell("Repo"),
      state: cell("State").toLowerCase(),
      evidence: NONE.test(cell("Evidence")) ? "" : cell("Evidence"),
      line,
    })
  }
  if (truncated && lines.slice(line).every((text) => text.trim() === "")) return unreadable("the card was cut at the read limit inside the table")
  const reason = checkRows(rows)
  return reason === null ? { found: true, rows, table: { head, end: line, col, width: names.length, sectionEnd: end }, lines, eol, fenced } : unreadable(reason)
}

const byId = (rows) => new Map(rows.map((row) => [row.id, row]))
const droppedDependency = id => `depends on ${id}, which was dropped`

function stepsText({ lines, fenced }) {
  const pipe = index => !fenced[index] && lines[index]?.trim().startsWith("|")
  let inside = false
  let head = -1
  return lines.filter((line, index) => {
    if (!fenced[index] && (line.trim() === HEADING || /^## /u.test(line))) {
      inside = line.trim() === HEADING
      head = -1
      return inside
    }
    if (!inside) return false
    if (head === -1 && pipe(index)) head = index
    if (head === -1) return false
    // A damaged separator between the header and the rows is still part of the table.
    if (index === head + 1 && (SEPARATOR.test(line.trim()) || pipe(index + 1))) return true
    // A contiguous row can still carry all the step cells after losing its opening pipe.
    inside = pipe(index) || (!fenced[index] && !line.trim().startsWith("**Next step:**") && splitCells(line).length >= COLUMNS.length)
    return inside
  }).join("\n")
}

// Git's line union can keep two versions of one step, or repeat an unchanged neighbour of an edit.
// Merge the raw rows by name and let Git merge only the surrounding prose. Re-read the result because
// two valid edits can together introduce a dependency cycle.
export function mergeStepTables({ base, ours, theirs, newerIsOurs, union }) {
  const bodies = [base, ours, theirs]
  const sides = bodies.map(body => readSteps(body))
  const tables = sides.filter(side => side.found)
  const ambiguous = side => side.lines.filter((line, index) => !side.fenced[index] && line.trim() === HEADING).length !== 1
  // An unreadable table is ordinary prose when the edits are elsewhere on the card.
  if (!tables.length || tables.some(side => !side.rows || ambiguous(side))) {
    if (new Set(sides.map(stepsText)).size !== 1) return null
    return { body: union(base, ours, theirs), earlier: [] }
  }
  const header = side => side.lines[side.table.head]
  const columns = splitCells(header(tables[0]).toLowerCase())
  if (new Set(columns).size !== columns.length || tables.some(side => header(side) !== header(tables[0]))) return null
  const [before, left, right] = sides.map(side => new Map((side.rows ?? []).map(row => [row.id, side.lines[row.line]])))
  const [newer, older] = newerIsOurs ? [left, right] : [right, left]
  // Step writes never remove a row. A missing row might mean a hand deletion or rename.
  for (const id of before.keys()) if (!newer.has(id) || !older.has(id)) return null
  const rows = new Map(newer)
  const earlier = []
  for (const [id, line] of older) {
    if (!newer.has(id) || newer.get(id) === before.get(id)) rows.set(id, line)
    else if (line !== before.get(id) && line !== newer.get(id)) earlier.push(line)
  }
  const prose = sides.map(({ lines, table, rows, eol }, index) => {
    if (!table) return bodies[index]
    lines.splice(table.head + 2, rows.length)
    return lines.join(eol)
  })
  const merged = readSteps(union(...prose))
  if (merged.rows?.length !== 0 || ambiguous(merged) || header(merged) !== header(tables[0])) return null
  merged.lines.splice(merged.table.end, 0, ...rows.values())
  const body = merged.lines.join(merged.eol)
  const result = readSteps(body).rows
  if (!result) return null
  // A drop can also block its dependents. Never take that block alone when a different edit won the dependency.
  const final = byId(result)
  const earlierSide = newerIsOurs ? sides[2] : sides[1]
  for (const { id, state } of earlierSide.rows ?? []) {
    if (state !== "dropped" || final.get(id).state === "dropped") continue
    if (result.some(row => row.state === "blocked" && row.depends_on.includes(id) && rows.get(row.id) !== before.get(row.id)
      && cellOf(row).why === droppedDependency(id))) return null
  }
  return { body, earlier }
}

/** The ids of the pending steps whose every dependency is delivered or dropped. */
export function readyOf(rows) {
  const known = byId(rows)
  return rows.filter((row) => row.state === "pending" && row.depends_on.every((id) => SETTLED.includes(known.get(id).state))).map((row) => row.id)
}

const stillWaiting = (row, repo, finished = new Set()) => {
  const now = Date.now()
  const { waits } = readWait(row.evidence, row.repo ?? repo)
  return waits?.some(({ at, by, ref }) => (at ?? by ?? Infinity) > now && (!ref || !finished.has(`https://github.com/${ref.toLowerCase()}`)))
}

// Evidence may change during refresh. Only apply a delivery check to the exact reference it checked.
export function stepAdvice(rows, { deliveredCards, blocks }, repo, runs = []) {
  const known = byId(rows)
  const unconfirmed = (row) => {
    if (row.state === "delivered" && blocks.get(row.id) === row.evidence) return true
    return row.state !== "dropped" && TASK_REF.test(row.evidence) &&
      (row.state !== "delivered" || deliveredCards.get(row.id) !== row.evidence)
  }
  const ready = new Set(readyOf(rows))
  const waiting = []
  // A cancelled run may have a replacement. Only count fresh answers for the whole run.
  const finished = new Set(runs.filter(run => run.status === "completed" && !["cancelled", "unavailable"].includes(run.conclusion) && !run.note && !run.kind).map(run => run.url))
  for (const row of rows) {
    if (row.state !== "pending") continue
    if (stillWaiting(row, repo, finished) || unconfirmed(row) || row.depends_on.some((id) => unconfirmed(known.get(id)))) {
      ready.delete(row.id)
      continue
    }
    if (ready.has(row.id)) continue
    const open = row.depends_on.filter((id) => !SETTLED.includes(known.get(id).state))
    if (open.every((id) => known.get(id).state === "merged")) {
      waiting.push({ step: row.id, merged: open })
    }
  }
  return { ready, waiting }
}

/** Match step names in prose and link labels, not destinations or titles. */
export function nextStepGaps(advice, nextStep) {
  if (advice.ready.size === 0 && advice.waiting.length === 0) return null
  const text = nextStep ?? ""
  let prose = ""
  let from = 0
  for (const { start, uses } of extractMarkdownLinks(text).links) {
    prose += text.slice(from, start)
    from = uses[0].end
  }
  prose += text.slice(from)
  const named = new Set(prose.toLowerCase().replace(/\bhttps?:\/\/[^\s<>`]+/gu, " ").match(/[a-z0-9-]+/gu))
  const ready = [...advice.ready].filter((id) => !named.has(id))
  const waiting = advice.waiting.filter(({ step }) => !named.has(step))
  if (ready.length === 0 && waiting.length === 0) return null
  return {
    ...(ready.length > 0 && { ready }),
    ...(waiting.length > 0 && { waiting_for_delivery: waiting }),
  }
}

/** A compact summary for boot and desk_status: the steps that count (not dropped), how many are delivered, what is ready, how many are moving (in progress, in review or merged), what is blocked and why. */
export function summarizeSteps(rows) {
  const counted = rows.filter((row) => row.state !== "dropped")
  return {
    total: counted.length,
    delivered: counted.filter((row) => row.state === "delivered").length,
    ready: readyOf(rows),
    moving: rows.filter((row) => ["in progress", "in review", "merged"].includes(row.state)).length,
    blocked: rows.filter((row) => row.state === "blocked").map((row) => ({ id: row.id, reason: row.evidence })),
  }
}

const describeRow = (row) => `${row.id}: state ${row.state}, depends on ${row.depends_on.join(", ") || "nothing"}, repo ${row.repo ?? "none"}, evidence ${row.evidence || "none"}`

// A row as one table line. `cells` are the line's own cells (as read, unescaped), kept as they are, including any past the header's width; a `|` in any cell is escaped on the way out.
const rowLine = (row, cells, col, width) => {
  const out = Array.from({ length: Math.max(width, cells.length) }, (_, index) => cells[index] ?? "")
  out[col.Step] = row.id
  out[col["Depends on"]] = orNone(oneLine(row.depends_on.join(", ")))
  out[col.Repo] = orNone(row.repo === null ? null : oneLine(row.repo))
  out[col.State] = row.state
  out[col.Evidence] = orNone(oneLine(row.evidence))
  return `| ${out.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`
}

const TASK_REF = /^task:\S+$/u
// The body with `table` placed at the end of a section that has prose but no table yet.
export const underProse = ({ lines, sectionEnd }, table) => {
  const before = lines.slice(0, sectionEnd)
  while (before.at(-1).trim() === "") before.pop()
  const after = lines.slice(sectionEnd)
  return [...before, "", ...table, ...(after.length > 0 ? ["", ...after] : [""])]
}

// A reason is written ahead of the step's evidence, so a PR link survives a step being blocked or dropped: `reason (was: <evidence>)`.
const withReason = (reason, evidence) => (evidence === "" || evidence === reason ? reason : `${reason} (was: ${evidence})`)
const isLink = (text) => /^(?:https?:\/\/|task:)\S+$/u.test(text)
const HOLDS_LINK = /https?:\/\/\S/u

// Where the last `(was: ...)` of a cell opens, or -1: the bracket its closing one belongs to, since a reason or the evidence can hold brackets of its own.
function wasAt(text) {
  if (!text.endsWith(")")) return -1
  let depth = 0
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (text[index] === ")") depth += 1
    else if (text[index] === "(" && (depth -= 1) === 0) return text.startsWith("(was: ", index) ? index : -1
  }
  return text.indexOf("(was: ")
}

// What a step's evidence cell says: why it is blocked or dropped, and the evidence it has. A cell that is only a link or a `task:` reference is evidence; a reason with a link in it is both.
function cellOf(row) {
  if (row === undefined || !NEEDS_REASON.includes(row.state)) return { why: "", proof: row?.evidence ?? "" }
  const text = row.evidence
  const at = wasAt(text)
  if (at !== -1) return { why: text.slice(0, at).trim(), proof: text.slice(at + "(was: ".length, -1) }
  return isLink(text) ? { why: "", proof: text } : { why: text, proof: HOLDS_LINK.test(text) ? text : "" }
}

function newTable(rows) {
  const head = `| ${COLUMNS.join(" | ")} |`
  const col = Object.fromEntries(COLUMNS.map((name, index) => [name, index]))
  return [HEADING, "", head, `|${COLUMNS.map(() => "---").join("|")}|`, ...rows.map((row) => rowLine(row, [], col, COLUMNS.length))]
}

// A new table goes right after the `## Outcome` section, or at the top of the body when the card has none.
function withNewTable({ lines, fenced }, rows) {
  const outcome = lines.findIndex((line, index) => !fenced[index] && /^##\s+outcome\s*$/iu.test(line.trim()))
  let at = lines.length
  if (outcome === -1) at = 0
  else for (let index = outcome + 1; index < lines.length; index += 1) if (!fenced[index] && /^## /u.test(lines[index])) { at = index; break }
  const before = lines.slice(0, at)
  while (before.length > 0 && before.at(-1).trim() === "") before.pop()
  const after = lines.slice(at)
  while (after.length > 0 && after[0].trim() === "") after.shift()
  return [...before, ...(before.length > 0 ? [""] : []), ...newTable(rows), ...(after.length > 0 ? ["", ...after] : [""])]
}

// A step's repo as the card spells it: `owner/name` and `name` are the same repo unless Desk knows the card's under another owner. A repo that fits none of the card's, or more than one, stays as given.
function cardRepoName(repo, repos, prVerdict) {
  if (repo === null || repos.includes(repo)) return repo
  const wanted = repo.toLowerCase()
  const same = /^[^/]+\/[^/]+$/u.test(repo) ? (name) => prVerdict(name, repo) === "match" : (name) => name.toLowerCase().split("/").at(-1) === wanted
  const fits = [...new Set(repos.filter(same))]
  return fits.length === 1 ? fits[0] : repo
}

/**
 * The body with one step row added or changed, and what it said: `{ body, row, blocked, ready, notes, reopened }`, where `notes` say what would make the row more use to its readers, `reopened` is the note for a settled step this call moved (or null), and `blocked` lists the
 * dependents a drop blocked and `ready` the steps this change made ready. `repos` is the card's repo names; `prVerdict(repo, prRepo)` says "match", "other_owner", "mismatch" or "unknown" for a PR's `owner/name` against a repo of the card. Refuses, naming the row
 * and changing nothing, only for a step Desk cannot place in a table it can read back, or one that isn't in the state the caller said it `expect`s.
 */
export function applyStep(body, input, tool, repos, prVerdict) {
  const refuse = (message, { code }) => { throw Object.assign(new Error(`${tool}: ${message}; no step was changed.`), { code }) }
  const names = (value, field) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) refuse(`Pass \`${field}\` as a list of step names; step ${JSON.stringify(input.id)} gave something else`, { code: "steps_pass_as_a_list_of" })
    return value.map((item) => item.trim())
  }
  const unknown = Object.keys(input).filter((key) => !STEP_FIELDS.includes(key))
  if (unknown.length > 0) refuse(`Remove the unknown field${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `\`${key}\``).join(", ")}; it takes ${STEP_FIELDS.map((key) => `\`${key}\``).join(", ")}`, { code: "steps_remove_the_unknown_field_unknown" })
  const id = typeof input.id === "string" ? input.id.trim() : ""
  const named = `step ${JSON.stringify(id)}`
  const read = readSteps(body)
  if (read.found && read.rows === undefined && read.sectionEnd === undefined) refuse(`Fix the \`## Steps\` table with \`replace_section\`, in this same call if you like: Desk can't read it because ${read.reason}, so ${named} has nowhere to go`, { code: "steps_fix_the_steps_table_by" })
  const rows = read.rows ?? []
  const existing = rows.find((row) => row.id === id)
  if (input.expect !== undefined && (existing === undefined || existing.state !== String(input.expect).trim().toLowerCase())) {
    refuse(`Read the card, then retry with the step's current state in \`expect\`: ${named} is not as you last saw it (expect ${JSON.stringify(input.expect)}); now ${existing === undefined ? "there is no such step" : describeRow(existing)}`, { code: "steps_read_the_card_then_retry" })
  }
  const notes = []
  const state = input.state === undefined ? (existing?.state ?? "pending") : String(input.state).trim().toLowerCase()
  const changed = existing === undefined || state !== existing.state
  // Said only if the step stays reopened: Desk may read it as delivered again in the same call.
  const reopened = existing !== undefined && SETTLED.includes(existing.state) && changed && input.expect === undefined
    ? { from: existing.state, note: `Set ${named} back to ${existing.state} if another session settled it: this call moved it from ${existing.state} to ${state}.${existing.evidence === "" ? "" : ` Its evidence said ${JSON.stringify(existing.evidence)}.`}` }
    : null
  const text = (field) => {
    const value = Array.isArray(input[field]) && input[field].every((item) => typeof item === "string") ? input[field].join(", ") : input[field]
    if (typeof value === "string") return oneLine(value)
    if (value !== undefined && value !== null) notes.push(`Pass \`${field}\` as text: ${named} got something else, so it wasn't recorded.`)
    return ""
  }
  const [saidWhy, given] = [text("reason"), text("evidence")]
  const waits = NEEDS_REASON.includes(state)
  const cell = cellOf(existing)
  // A line of text given as evidence says why; a link doesn't, so it is kept behind the reason.
  const evidenceSaysWhy = waits && saidWhy === "" && given !== "" && !isLink(given) && (changed || [NO_REASON, ""].includes(cell.why))
  const reason = evidenceSaysWhy ? given : saidWhy
  const proof = evidenceSaysWhy || given === "" ? cell.proof : given
  let evidence
  if (waits) {
    // A blocked step that is dropped, or the other way round, keeps the reason it has.
    const why = reason || cell.why || (changed ? NO_REASON : "")
    if (why === NO_REASON && changed) notes.push(`Say why with \`reason\`: ${named} is ${state} and the card doesn't say why, so the next reader can't tell what would move it.`)
    evidence = why === "" ? proof : withReason(why, proof)
  } else if (reason === "" || proof.includes(reason)) evidence = proof
  else if (proof === "") evidence = reason
  else if (TASK_REF.test(proof)) {
    evidence = proof
    notes.push(`Put the reason in \`note\` or \`log\`: ${named} follows its own card, and a \`task:\` reference has to stand alone in its evidence.`)
  } else if (findPullRequests(reason).some((pr) => !proof.includes(pr.url))) {
    evidence = proof
    notes.push(`Put the reason in \`note\` or \`log\`: it names another pull request, and in the evidence of ${named} Desk would read that one's state as this step's.`)
  } else evidence = `${proof}; ${reason}`
  // Desk reads in review, merged and delivered where it can (a GitHub pull request, a delegated card); elsewhere (an Azure DevOps pull request, a commit) the agent's word stands.
  if (input.state !== undefined && DERIVED_STATES.includes(state) && changed) {
    if (evidence === "") notes.push(`Add \`evidence\` to ${named}, such as the pull request or commit: it is ${state} and the card doesn't show what proves it.`)
    else if (!isDerivable(evidence)) notes.push(`Keep the state of ${named} current yourself: Desk can't read ${state} from this evidence, only from a GitHub pull request or a \`task:\` card.`)
  }
  const depends = input.depends_on === undefined ? existing?.depends_on ?? [] : names(input.depends_on, "depends_on")
  let repo = existing?.repo ?? null
  if (input.repo !== undefined) repo = NONE.test(String(input.repo).trim()) ? null : String(input.repo).trim()
  repo = cardRepoName(repo, repos, prVerdict)
  if (state === "blocked" && given && !evidenceSaysWhy && evidence !== given && readWait(given, repo ?? repos[0]).waits) {
    notes.push(`For ${named}, put the \`Waits for\` sentence in \`reason\` with task_update. Desk saved this evidence as history, not as a wait.`)
  }
  if (repo !== null && repo !== existing?.repo && !repos.includes(repo)) notes.push(`Add ${JSON.stringify(repo)} to the card's \`frontmatter.repos\` if this work happens there: ${named} names it, and the card lists ${repos.join(", ") || "no repos"}.`)
  // A PR outside the step's repo is usually a copied link (the match `done-evidence.js` makes for done evidence: the repo's recorded name or its clone's remotes). A repo with no GitHub identity Desk can match says nothing.
  if (repo !== null && (given !== "" || repo !== existing?.repo) && !waits) {
    for (const pr of findPullRequests(proof)) if (prVerdict(repo, pr.repo) === "mismatch") notes.push(`Check the link: ${named} is in repo ${JSON.stringify(repo)}, and its pull request ${pr.url} is in ${pr.repo}. Correct \`evidence\` or \`repo\` if one is wrong.`)
  }
  const row = { line: existing?.line, id, depends_on: depends, repo, state, evidence }
  const next = existing === undefined ? [...rows, row] : rows.map((item) => (item === existing ? row : item))
  // Dropping a step blocks the live steps that depend on it, unless the call says they are still valid.
  const blocked = []
  if (state === "dropped" && changed && existing !== undefined) {
    const stillValid = input.dependents_ok === undefined ? [] : names(input.dependents_ok, "dependents_ok")
    for (const [index, item] of next.entries()) {
      if (!item.depends_on.includes(id) || !["pending", "in progress"].includes(item.state) || stillValid.includes(item.id)) continue
      next[index] = { ...item, state: "blocked", evidence: withReason(droppedDependency(id), item.evidence) }
      blocked.push(item.id)
    }
  }
  const invalid = checkRows(next)
  if (invalid !== null) refuse(invalid, { code: "steps_invalid_step_input" })
  let out
  if (!read.found) out = withNewTable(read, next)
  else if (read.rows === undefined) out = underProse(read, newTable(next).slice(2))
  else {
    const lines = [...read.lines]
    const { col, width, end } = read.table
    const touched = next.filter((item, index) => item.line !== undefined && item !== rows[index])
    for (const item of touched) lines[item.line] = rowLine(item, splitCells(lines[item.line]), col, width)
    if (existing === undefined) lines.splice(end, 0, rowLine(row, [], col, width))
    out = lines
  }
  const before = readyOf(rows)
  const changedWait = existing?.state === "pending" && existing.evidence !== evidence && stillWaiting(existing, repos[0]) &&
    !isDeepStrictEqual(readWait(existing.evidence, existing.repo ?? repos[0]).waits, readWait(evidence, repo ?? repos[0]).waits)
  const ready = readyOf(next).filter(item => !before.includes(item) || (item === id && changedWait))
  // A code fence left open above the table hides it, so the step would be written where Desk can't read it.
  if (readSteps(out.join(read.eol)).rows === undefined) refuse(`Close the code fence that is left open in the card's body, with \`replace_section\` on the section it starts in: everything below it reads as code, so ${named} would be lost there`, { code: "steps_close_the_code_fence" })
  return { body: out.join(read.eol), row, blocked, notes, reopened, ready }
}

/**
 * The body with derived states written: `changes` maps a step name to `{ state, evidence }`, the evidence the state was derived from.
 * A row whose evidence is no longer that, or whose state is already the derived one, is left as it is. Returns `{ body, written }`
 * (the names changed); a table Desk cannot read is returned untouched.
 */
export function setDerived(body, changes) {
  const read = readSteps(body)
  if (read.rows === undefined) return { body, written: [] }
  const lines = [...read.lines]
  const written = []
  for (const row of read.rows) {
    const change = changes.get(row.id)
    if (change === undefined || change.evidence !== row.evidence || change.state === row.state) continue
    lines[row.line] = rowLine({ ...row, state: change.state }, splitCells(lines[row.line]), read.table.col, read.table.width)
    written.push(row.id)
  }
  return { body: lines.join(read.eol), written }
}
