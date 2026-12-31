// The worktrees and branches a task's agents create, and the folders they set aside for later, recorded as rows of the card's `## Resources` table, and the
// reminder that a row is due for cleanup (`unpushed-work.js` reads the same rows for commits no remote has). Desk checks
// local paths only. It never removes anything or calls the network.
//
// The table is the six-column contract in the task-lifecycle skill (ms-desk's recovery guard parses its columns, so
// their names and order are never changed here). This slice writes it on task.md; an iteration's doing.md is not written.
// A row is keyed by its identity. Desk reminds about `worktree:<absolute path>`, `branch:<owner/repo>#<name>` and
// `folder:<machine>:<absolute path>`, whose machine makes the same path on two machines two rows; a row with any other identity (a host resource, a process) is recorded in the caller's words and never reminded about.
//
// Due: a row whose terminal-disposition cell is empty is due when the step that owns it (`step <id>` in the owning
// column) is delivered or dropped, or when the card is done or cancelled. Desk's step states carry no pull request
// state yet, so "its pull request closed unmerged" is reached through the step being dropped, not read here.
// Retaining a resource replaces those deadlines with an explicit review date and/or step. A missing checkout
// needs a readback on its owning host even before that review is due.

import { lstatSync } from "node:fs"
import { hostname as localHostname } from "node:os"
import * as path from "node:path"
import { scan } from "../tools/task-body.js"
import { isValidIsoDay } from "./freshness.js"
import { TERMINAL_STATES } from "./lifecycle.js"
import { readSteps, SETTLED, SEPARATOR, splitCells, underProse } from "./steps.js"

const RESOURCE_FIELDS = ["identity", "step", "intended", "evidence", "disposition", "details", "review_on", "trigger_step", "checkout_host", "migrate"]
const MIGRATION_FIELDS = ["identity", "owner", "writers", "intended", "evidence", "terminal"]
const RETAINED = /^retained-with-trigger(?:\s*:|$)/iu
const PENDING = "[pending] "
// Only the structured prefix is a schedule. Dates and step names in the owner's prose are not triggers.
const SCHEDULE = /^retained-with-trigger: \[(?:review_on=(\d{4}-\d{2}-\d{2}))?(?: ?trigger_step=([a-z0-9-]+))?(?: ?checkout_host=([A-Za-z0-9._-]+))?\](?: |$)/u
const HEADING = "## Resources"
// The contract's columns, in its order.
const COLUMNS = [
  "Exact resource / generation identity",
  "Owning task / attempt / generation",
  "Active writers / consumers",
  "Intended disposition",
  "Evidence pointer",
  "Terminal disposition details",
]
const [IDENTITY, OWNER, WRITERS, INTENDED, POINTER, TERMINAL] = COLUMNS.map((_, index) => index)
// `owner/repo`, or an Azure DevOps `org/project/repo`.
const BRANCH = /^branch:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,2})#(\S+)$/u
// One letter is a Windows drive whose machine was left out, so it is no machine.
const FOLDER = /^folder:([^\s:/\\]{2,}):(.+)$/u
const KINDS = "`worktree:<absolute path>`, `branch:<owner/repo>#<name>` and `folder:<machine>:<absolute path>`"
// Home networks add these to a machine's own name, sometimes two (`nas.home.lan`). All come off at once, so a name read back from a row stays the same. Any other domain stays, because it can be all that tells two machines apart.
const machineName = (name) => name.toLowerCase().replace(/(?:\.(?:local|lan|home))+$/u, "")
const firstLabel = (name) => /^[\d.]+$/u.test(name) ? name : name.split(".")[0]
const EMPTY = /^(?:—|-)?$/u
const STEP_OWNER = /^step ([a-z0-9]+(?:-[a-z0-9]+)*)$/u
const oneLine = (value) => value.replace(/\s*\r?\n\s*/gu, " ").trim()

// An absolute path without its trailing separators, or null for anything else.
function absolutePath(text) {
  const where = text.replace(/[\\/]+$/u, "")
  return where !== "" && (path.isAbsolute(where) || path.win32.isAbsolute(where)) ? where : null
}

/** The identity as Desk keeps it, or null when it is no typed form: a worktree's absolute path (trailing separators dropped), a branch of `owner/repo`, or a machine's folder. */
export function canonicalIdentity(identity) {
  if (typeof identity !== "string") return null
  const text = oneLine(identity)
  if (text.startsWith("worktree:")) {
    const where = absolutePath(text.slice("worktree:".length))
    return where === null ? null : `worktree:${where}`
  }
  const folder = FOLDER.exec(text)
  if (folder !== null) {
    const where = absolutePath(folder[2])
    const machine = machineName(folder[1])
    return where === null || machine.length < 2 ? null : `folder:${machine}:${where}`
  }
  return BRANCH.test(text) ? text : null
}

// The name a row is found by: the typed form where there is one, otherwise the text as given.
export const rowKey = (identity) => canonicalIdentity(identity) ?? (typeof identity === "string" ? oneLine(identity) : "")

/**
 * The card body's resources table: `{ found: false }` when there is none, `{ found: true, reason }` when there is one
 * Desk cannot read, or `{ found: true, rows, table }` where each row is `{ identity, owner, intended, evidence, terminal, line }`
 * (cells trimmed and unescaped). `truncated` says the body is only the start of the card (boot's bounded read).
 */
export function readResources(body, { truncated = false } = {}) {
  const { eol, lines, fenced } = scan(body)
  const heading = lines.findIndex((line, index) => !fenced[index] && line.trim() === HEADING)
  if (heading === -1) return { found: false, lines, eol, fenced }
  let end = heading + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  const unreadable = (reason) => ({ found: true, reason, lines, eol, fenced })
  const head = lines.findIndex((line, index) => index > heading && index < end && !fenced[index] && line.trim().startsWith("|"))
  if (head === -1) return { ...unreadable("there is no table under the heading"), sectionEnd: end }
  const names = splitCells(lines[head]).map((cell) => cell.toLowerCase())
  const col = COLUMNS.map((name) => names.indexOf(name.toLowerCase()))
  const missing = COLUMNS.filter((_, index) => col[index] === -1)
  if (missing.length > 0) return unreadable(`the table has no ${missing.map((name) => JSON.stringify(name)).join(", ")} column`)
  if (head + 1 >= end || !SEPARATOR.test(lines[head + 1].trim())) return unreadable("the table has no separator row under its header")
  const rows = []
  let line = head + 2
  for (; line < end && !fenced[line] && lines[line].trim().startsWith("|"); line += 1) {
    const cells = splitCells(lines[line])
    const cell = (index) => cells[col[index]] ?? ""
    rows.push({ identity: cell(IDENTITY), owner: cell(OWNER), intended: cell(INTENDED), evidence: cell(POINTER), terminal: cell(TERMINAL), line })
  }
  if (truncated && lines.slice(line).every((text) => text.trim() === "")) return unreadable("the card was cut at the read limit inside the table")
  return { found: true, rows, table: { head, end: line, col, width: names.length, sectionEnd: end }, lines, eol, fenced }
}

// A row as one table line: its own cells are kept (including any past the header's width), and a `|` in any cell is escaped on the way out.
const rowLine = (set, cells, col, width) => {
  const out = Array.from({ length: Math.max(width, cells.length) }, (_, index) => cells[index] ?? "")
  for (const [index, value] of set) out[col[index]] = value
  return `| ${out.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`
}
const rawCells = (line) => line.trim().replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "").split(/(?<!\\)\|/u)

// The index just past the section that starts at the first heading `match` accepts, or -1 when the card has none.
function afterSection({ lines, fenced }, match) {
  const start = lines.findIndex((line, index) => !fenced[index] && match(line.trim()))
  if (start === -1) return -1
  let at = start + 1
  while (at < lines.length && (fenced[at] || !/^## /u.test(lines[at]))) at += 1
  return at
}

const newTable = (rowText) => [`| ${COLUMNS.join(" | ")} |`, `|${COLUMNS.map(() => "---").join("|")}|`, rowText]

// A new section goes right after `## Steps`, else after `## Outcome`, else at the end of the body.
function withNewSection(read, rowText) {
  const { lines } = read
  const at = [afterSection(read, (line) => line === "## Steps"), afterSection(read, (line) => /^##\s+outcome\s*$/iu.test(line))].find((index) => index !== -1) ?? lines.length
  const before = lines.slice(0, at)
  while (before.length > 0 && before.at(-1).trim() === "") before.pop()
  const after = lines.slice(at)
  return [...before, ...(before.length > 0 ? [""] : []), HEADING, "", ...newTable(rowText), ...(after.length > 0 ? ["", ...after] : [""])]
}

// Migration uses explicit source columns, keeps their raw cells, and leaves unassigned columns after the standard six.
function migrateResources(body, mapping, refuse) {
  if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping)) refuse("Pass `resource.migrate` as an object mapping all six fields to existing column names or null", { code: "resources_pass_resource_migrate_as_an" })
  const unknown = Object.keys(mapping).filter((key) => !MIGRATION_FIELDS.includes(key))
  if (unknown.length > 0) refuse(`Remove the unknown fields from \`resource.migrate\`: ${unknown.join(", ")}`, { code: "resources_remove_the_unknown_fields_from" })
  if (MIGRATION_FIELDS.some((key) => !Object.hasOwn(mapping, key))) refuse(`Add all six fields to \`resource.migrate\`: ${MIGRATION_FIELDS.join(", ")}`, { code: "resources_add_all_six_fields_to" })
  for (const key of MIGRATION_FIELDS) {
    if (mapping[key] !== null && (typeof mapping[key] !== "string" || mapping[key].trim() === "" || /[\r\n\0]/u.test(mapping[key]))) refuse(`Name an existing column in \`resource.migrate.${key}\`, or null for an absent column`, { code: "resources_name_an_existing_column_in" })
  }
  if (mapping.identity === null) refuse("Set `resource.migrate.identity` to an existing column; it cannot be null", { code: "resources_set_resource_migrate_identity_to" })
  const { lines, eol, fenced } = scan(body)
  const headings = lines.flatMap((line, index) => !fenced[index] && line.trim() === HEADING ? [index] : [])
  if (headings.length === 0) refuse("Leave out `resource.migrate`, or add a `## Resources` section: resource.migrate found no `## Resources` section", { code: "resources_leave_out_resource_migrate_or" })
  if (headings.length > 1) refuse("Keep one `## Resources` section: resource.migrate found more than one `## Resources` section", { code: "resources_keep_one_resources_section_resource" })
  const heading = headings[0]
  let end = heading + 1
  while (end < lines.length && (fenced[end] || !/^## /u.test(lines[end]))) end += 1
  const head = lines.findIndex((line, index) => index > heading && index < end && !fenced[index] && line.trim().startsWith("|"))
  if (head === -1) refuse("Add a table under `## Resources`, or leave out `resource.migrate`: it found no table there", { code: "resources_add_a_table_under_resources" })
  const names = splitCells(lines[head])
  const lower = names.map((name) => name.toLowerCase())
  for (const [index, name] of names.entries()) {
    if (name === "" || lower.indexOf(lower[index]) !== index) refuse(`Give every column of the \`## Resources\` table its own non-empty name: resource.migrate found an empty or duplicate column ${JSON.stringify(name)}`, { code: "resources_give_every_column_of_the" })
  }
  const separator = splitCells(lines[head + 1] ?? "")
  if (separator.length !== names.length || separator.some((cell) => !/^:?-+:?$/u.test(cell))) refuse("Add a separator cell for every header column of the table: resource.migrate needs one for each", { code: "resources_add_a_separator_cell_for" })
  let stop = head + 2
  for (; stop < end && !fenced[stop] && lines[stop].trim().startsWith("|"); stop += 1) {
    const cells = splitCells(lines[stop])
    if (cells.length !== names.length) refuse(`Give the row at body line ${stop + 1} as many cells as the header: it has a different number`, { code: "resources_give_the_row_at_body_2" })
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) refuse("Keep one table under `## Resources`: resource.migrate found more than one table under `## Resources`", { code: "resources_keep_one_table_under_resources_2" })
  }
  if (lines.some((line, index) => index >= stop && index < end && !fenced[index] && line.trim().startsWith("|"))) refuse("Keep one table under `## Resources`: resource.migrate found more than one table under `## Resources`", { code: "resources_keep_one_table_under_resources" })
  const canonical = COLUMNS.map((name) => lower.indexOf(name.toLowerCase()))
  const complete = canonical.every((index) => index !== -1)
  const sources = complete ? canonical : MIGRATION_FIELDS.map((key, index) => {
    const source = mapping[key]
    if (canonical[index] !== -1) {
      if (source === null || source.trim().toLowerCase() !== COLUMNS[index].toLowerCase()) refuse(`Name the existing ${JSON.stringify(COLUMNS[index])} column in \`resource.migrate.${key}\`: it must keep the existing ${JSON.stringify(COLUMNS[index])} column`, { code: "resources_name_the_existing_column_in" })
      return canonical[index]
    }
    if (source === null) return -1
    const at = lower.indexOf(source.trim().toLowerCase())
    if (at === -1) refuse(`Name a column of this table in resource.migrate: ${JSON.stringify(source)} is not a column of this table`, { code: "resources_name_a_column_of_this" })
    return at
  })
  const used = sources.filter((index) => index !== -1)
  if (new Set(used).size !== used.length) refuse("Name one field per column in resource.migrate: it maps one column to more than one field", { code: "resources_name_one_field_per_column" })
  const identities = new Set()
  for (let at = head + 2; at < stop; at += 1) {
    const value = splitCells(lines[at])[sources[IDENTITY]]
    if (EMPTY.test(value)) refuse(`Give the row at body line ${at + 1} a resource identity: it has no resource identity`, { code: "resources_give_the_row_at_body" })
    const identity = canonicalIdentity(value)
    if (identity !== null && identities.has(identity)) refuse(`Remove or rename the repeated identity ${JSON.stringify(identity)}: resource.migrate found it more than once`, { code: "resources_remove_or_rename_the_repeated" })
    if (identity !== null) identities.add(identity)
  }
  if (complete) return body
  const extra = names.flatMap((_, index) => used.includes(index) ? [] : [index])
  const rawNames = rawCells(lines[head])
  lines[head] = `|${[...COLUMNS.map((name) => ` ${name} `), ...extra.map((index) => rawNames[index])].join("|")}|`
  for (let at = head + 1; at < stop; at += 1) {
    const cells = rawCells(lines[at])
    const empty = at === head + 1 ? "---" : "  "
    lines[at] = `|${[...sources.map((index) => index === -1 ? empty : cells[index]), ...extra.map((index) => cells[index])].join("|")}|`
  }
  return lines.join(eol)
}

// What the row says became of the resource, as `<disposition>: <details>`. One given without the other joins the half the row already has; an empty disposition takes a wrong one back.
const ENDED = /^(removed-and-absent|named transfer|retained-with-trigger)(?:: |$)/u
function terminalOf(cell, disposition, details) {
  if (disposition === undefined && !details) return cell
  // A readback without a disposition is still open, even if its prose looks like a disposition.
  if (details && !disposition && (disposition === "" || EMPTY.test(cell) || cell.startsWith(PENDING))) return PENDING + details
  if (cell.startsWith(PENDING) && disposition && !details) return `${disposition}: ${cell.slice(PENDING.length)}`
  const old = EMPTY.test(cell) ? "" : cell
  const oldDisposition = ENDED.exec(old)?.[1]
  // A details-only edit changes the owner's words, not the review schedule.
  const prefix = SCHEDULE.exec(old)?.[0]
  if (prefix && disposition === undefined && details) return `${prefix.trimEnd()} ${details}`
  if (details) return [disposition ?? oldDisposition ?? (old.includes(": ") || old === details ? "" : old), details].filter(Boolean).join(": ")
  if (!disposition || old === "") return disposition
  if (oldDisposition === undefined) return `${disposition}: ${old}`
  return oldDisposition === disposition ? old : disposition
}

// Another open row for the same folder on a machine whose name starts the same, such as `mac` and `mac.example.com`: perhaps one machine, perhaps two.
function openAlike(rows, identity) {
  const [, machine, where] = FOLDER.exec(canonicalIdentity(identity) ?? "") ?? []
  if (machine === undefined) return undefined
  return rows.filter(needsFollowUp).map((row) => canonicalIdentity(row.identity)).find((other) => {
    const folder = FOLDER.exec(other ?? "")
    return folder !== null && folder[2] === where && firstLabel(folder[1]) === firstLabel(machine)
  })
}

/**
 * The body with one resource row added or updated, and what it now says: `{ body, row, notes }`, where `notes` say what Desk won't do
 * for this row or what its readers will miss. `taskRef` (`<track>/<slug>`) names the owner of a new row that has no `step`. Refuses,
 * changing nothing, for a resource with no name or a table Desk cannot read.
 */
export function applyResource(body, input, tool, taskRef) {
  const refuse = (message, { code }) => { throw Object.assign(new Error(`${tool}: ${message}; no resource was changed.`), { code }) }
  const unknown = Object.keys(input).filter((key) => !RESOURCE_FIELDS.includes(key))
  if (unknown.length > 0) refuse(`Remove the unknown field${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `\`${key}\``).join(", ")}; it takes ${RESOURCE_FIELDS.map((key) => `\`${key}\``).join(", ")}`, { code: "resources_remove_the_unknown_field_unknown" })
  const identity = rowKey(input.identity)
  if (EMPTY.test(identity)) refuse("Pass `identity`, what the resource is: `worktree:<absolute path>`, `branch:<owner/repo>#<name>`, `folder:<machine>:<absolute path>`, or any other name for something else", { code: "resources_pass_an_identity" })
  const text = (field) => (input[field] === undefined ? undefined : typeof input[field] === "string" ? oneLine(input[field]) : refuse(`Pass \`${field}\` as text`, { code: "resources_pass_as_text" }))
  const [step, intended, evidence, disposition, details, reviewOn, triggerStep, checkoutHost] = ["step", "intended", "evidence", "disposition", "details", "review_on", "trigger_step", "checkout_host"].map(text)
  if (evidence !== undefined && EMPTY.test(evidence)) refuse("Give `resource.evidence` a proof location, or omit it to keep the existing pointer", { code: "resources_empty_evidence" })
  if ((reviewOn !== undefined || triggerStep !== undefined) && disposition !== "retained-with-trigger") refuse("Use `review_on` and `trigger_step` only with `retained-with-trigger` and its details", { code: "resources_schedule_without_retention" })
  if (reviewOn !== undefined && !isValidIsoDay(reviewOn)) refuse("Set `review_on` to a calendar date in YYYY-MM-DD format (UTC)", { code: "resources_invalid_review_date" })
  if (checkoutHost !== undefined && (disposition !== "retained-with-trigger" || !canonicalIdentity(identity)?.startsWith("worktree:") || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(checkoutHost))) {
    refuse("Set `checkout_host` only for a retained-with-trigger worktree. Give the hostname where you confirmed the checkout, for example build-2", { code: "resources_invalid_checkout_host" })
  }
  if (triggerStep !== undefined && !(readSteps(body).rows ?? []).some(row => row.id === triggerStep)) refuse(`Name a step of this card's \`## Steps\` table in \`trigger_step\`: ${JSON.stringify(triggerStep)} is not a step of this card`, { code: "resources_name_a_step_of_this" })
  if (input.migrate !== undefined) body = migrateResources(body, input.migrate, refuse)
  const read = readResources(body)
  if (read.found && read.rows === undefined && read.sectionEnd === undefined) refuse(`Repeat this resource write with \`resource.migrate: {identity, owner, writers, intended, evidence, terminal}\` for a legacy table, naming each existing source column, or null only for an absent column (identity must name a column): the \`## Resources\` table on this card is left as prose because ${read.reason}, so ${identity} cannot be written there. Desk preserves other columns and prose and refuses ambiguous or malformed tables`, { code: "resources_repeat_this_resource_write_with" })
  const existing = (read.rows ?? []).find((row) => rowKey(row.identity) === identity)
  const terminal = terminalOf(existing?.terminal ?? "", disposition, details)
  const notes = []
  const reminded = canonicalIdentity(identity) !== null
  if (!reminded && existing === undefined) notes.push(`Clean up ${JSON.stringify(identity)} without a reminder: Desk reminds only about ${KINDS} (this machine is \`${machineName(localHostname())}\`). It is recorded as you named it.`)
  const alike = existing === undefined ? openAlike(read.rows ?? [], identity) : undefined
  if (alike !== undefined) notes.push(`Use ${alike} instead if it is the same machine as in ${identity}: both rows are now on this card, and each keeps its own reminder until it is settled. Desk can't tell from the names.`)
  if (disposition && terminal === disposition) notes.push(`Add \`details\` for ${identity}: how you checked it is gone, who took it over, or why it stays and what ends that. The row only says ${JSON.stringify(terminal)}.`)
  if (step !== undefined && reminded && !(readSteps(body).rows ?? []).some((row) => row.id === step)) notes.push(`Name a step on this card in \`step\` if one owns ${identity}: ${JSON.stringify(step)} isn't one, so its cleanup comes due only when the task ends.`)
  // A disposition may be the only permitted edit to an archived row. Keep the original identity and untouched cells.
  const writesTerminal = disposition !== undefined || details !== undefined
  const set = existing && writesTerminal ? [] : [[IDENTITY, identity]]
  if (step !== undefined) set.push([OWNER, `step ${step}`])
  else if (existing === undefined) set.push([OWNER, `task ${taskRef}`])
  if (existing === undefined) set.push([WRITERS, "—"])
  if (evidence !== undefined || existing === undefined) set.push([POINTER, evidence ?? "—"])
  if (intended !== undefined) set.push([INTENDED, intended])
  else if (existing === undefined) set.push([INTENDED, "—"])
  // An empty disposition takes a wrong one back, so the row can come due again.
  if (writesTerminal) {
    const schedule = []
    if (reviewOn !== undefined) schedule.push(`review_on=${reviewOn}`)
    if (triggerStep !== undefined) schedule.push(`trigger_step=${triggerStep}`)
    if (checkoutHost !== undefined) schedule.push(`checkout_host=${checkoutHost}`)
    if (schedule.length) {
      const reason = terminal.slice((SCHEDULE.exec(terminal) ?? ENDED.exec(terminal))[0].length)
      set.push([TERMINAL, `retained-with-trigger: [${schedule.join(" ")}] ${reason}`.trimEnd()])
    } else set.push([TERMINAL, terminal])
  }
  let out
  if (read.rows === undefined) {
    const rowText = rowLine(set, [], Object.fromEntries(COLUMNS.map((_, index) => [index, index])), COLUMNS.length)
    out = read.found ? underProse(read, newTable(rowText)) : withNewSection(read, rowText)
  } else {
    const lines = [...read.lines]
    const { col, width, end } = read.table
    if (existing === undefined) lines.splice(end, 0, rowLine(set, [], col, width))
    else if (input.migrate === undefined && !writesTerminal) lines[existing.line] = rowLine(set, splitCells(lines[existing.line]), col, width)
    else {
      const line = lines[existing.line]
      const cells = splitCells(line)
      const raw = line.split(/(?<!\\)\|/u)
      const changes = set.filter(([index, value]) => cells[col[index]] !== value)
      for (const [index, value] of changes) raw[col[index] + 1] = ` ${value.replaceAll("|", "\\|")} `
      if (changes.length > 0) lines[existing.line] = raw.join("|")
    }
    out = lines
  }
  const written = readResources(out.join(read.eol)).rows
  // A code fence left open above the table hides it, so the row would be written where Desk can't read it.
  if (written === undefined) refuse(`Close the code fence that is left open in the card's body, with \`replace_section\` on the section it starts in: everything below it reads as code, so ${identity} would be lost there`, { code: "resources_close_the_code_fence" })
  const now = written.find((row) => rowKey(row.identity) === identity)
  return { body: out.join(read.eol), row: { identity, owner: now.owner, intended: now.intended, ...(evidence !== undefined && { evidence: now.evidence }), disposition: EMPTY.test(now.terminal) ? "" : now.terminal }, created: existing === undefined, notes }
}

// A value as one shell word: single-quoted, with each `'` written as `'\''`.
export const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const ACTIONS = {
  worktree: (where) => `For an app-created worker checkout, only the coordinator that started it checks whether to archive the session (see \`coordinating-lanes\`). Never remove that checkout yourself. For a worktree you created yourself, if nothing uses it and it holds no uncommitted changes, unpushed commits or unique ignored files, run \`git worktree remove ${shellQuote(where)}\` from its repository. Record removed-and-absent with the readback, or named transfer or retained-with-trigger if it stays`,
  branch: (name, repo) => `in your clone of ${repo}: if its pull request is merged (\`gh pr view\` says MERGED), delete the local branch with \`git branch -d ${shellQuote(name)}\` and the remote branch with \`git push origin --delete ${shellQuote(name)}\`, then record resource disposition removed-and-absent with the readback as details. If it must stay, record named transfer or retained-with-trigger instead`,
}
const REVIEW = "Check the recorded trigger, owner, evidence and active users. If it must stay, renew retained-with-trigger with a review_on date. A reminder does not authorize removal."
const STALE = (where, evidence) => `stale row: ${where} is not on this machine. Check the path and Git registration on the owning host. Local evidence file: ${evidence}. Check other copies and record what survived or is missing in details. Use removed-and-absent only after confirming absence there. If confirmed elsewhere, renew retained-with-trigger with checkout_host and review_on.`
const FOLDER_ACTION = (where, machine) => `on ${machine}: if ${shellQuote(where)} holds no unsaved work and nothing is using it, remove it; then record resource disposition removed-and-absent with the readback as details. If it must stay, record named transfer or retained-with-trigger instead`
const FOLDER_STALE = (where) => `stale row: ${where} is missing here, on the machine its row names. A drive that isn't connected looks the same. Record resource disposition removed-and-absent only once you know it was deleted, with how you checked as details. If somebody moved it, record the new place as its own row first`

const needsFollowUp = (row) => EMPTY.test(row.terminal) || row.terminal.startsWith(PENDING) || RETAINED.test(row.terminal)

/** Keep future reviews indexed even when there is nothing due today. `undecided` leaves out what somebody has already decided to keep. */
export function openResources(body, { truncated = false, undecided = false } = {}) {
  const read = readResources(body, { truncated })
  return (read.rows ?? []).filter(row => undecided ? EMPTY.test(row.terminal) : needsFollowUp(row)).map(row => canonicalIdentity(row.identity)).filter(identity => identity !== null)
}

/** The `task_update` or `task_archive` answer fields for a card's due rows: nothing when there are none. */
export function cleanupAnswer(due) {
  if (due.length === 0) return {}
  return {
    cleanup_due: due.map(({ identity, why, action, stale, evidence_status }) => ({ identity, why, action, ...(stale ? { stale: true, evidence_status } : {}) })),
    cleanup_note: "Desk removes nothing. Check ownership, evidence and release of writers before cleanup. If only cleanup must wait, record retained-with-trigger with owner, reason and review_on. Finish verified work with task_update and its delivery evidence.",
  }
}

// Only ENOENT means absent. An inaccessible path or an unexpected file type is not an absence check.
function localEntry(file) {
  try {
    return lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return null
  }
}

function checkoutExists(where) {
  if (!path.isAbsolute(where) || /^[\\/]{2}/u.test(where)) return null
  const entry = localEntry(where)
  if (entry === undefined) return false
  return entry?.isDirectory() ? true : null
}

// Only verify the presence of a nonempty file that travels with the card. Don't follow links, read its
// contents or infer that evidence was lost everywhere from the absence of one checkout.
function evidenceStatus(pointer, cardDir, missingCheckout) {
  if (pointer.startsWith(`${missingCheckout}${path.sep}`) && !pointer.split(/[\\/]/u).includes("..")) return "missing"
  if (!cardDir || !pointer.startsWith("./") || pointer.toLowerCase() === "./task.md") return "unknown"
  const parts = pointer.slice(2).split("/")
  if (parts.some(part => !part || part === "." || part === ".." || /[\\:\0]/u.test(part))) return "unknown"
  let file = cardDir
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part)
    const entry = localEntry(file)
    if (entry === undefined) return "missing"
    if (index === parts.length - 1) return entry?.isFile() && entry.size > 0 ? "verified" : "unknown"
    if (!entry?.isDirectory()) return "unknown"
  }
}

function reviewReasons(date, id, steps, today, ended, ownerSettled) {
  const trigger = steps.find(step => step.id === id)
  const why = []
  const scheduled = isValidIsoDay(date)
  if (scheduled && date <= today) why.push(`review due ${date} UTC`)
  if (trigger && SETTLED.includes(trigger.state)) why.push(`step ${id} is ${trigger.state}`)
  // A prose-only trigger cannot be inferred from the card. An unfinished step on a closed card cannot wake it later.
  if (!scheduled && !why.length && (ended || (!trigger && ownerSettled))) why.push("review the recorded trigger; no automatic review is pending")
  return why
}

/** Compute reminders from the card, not the date the machine indexed it. */
export function dueResources(body, { status, archived = false, truncated = false, exists = checkoutExists, today = new Date().toISOString().slice(0, 10), cardDir, hostname }) {
  const read = readResources(body, { truncated })
  if (read.rows === undefined) return []
  const steps = readSteps(body, { truncated }).rows ?? []
  const ended = archived || TERMINAL_STATES.includes(status)
  const due = []
  for (const row of read.rows) {
    const identity = canonicalIdentity(row.identity)
    if (identity === null || !needsFollowUp(row)) continue
    const step = steps.find((item) => item.id === STEP_OWNER.exec(row.owner)?.[1])
    const settled = step !== undefined && SETTLED.includes(step.state)
    const retained = RETAINED.test(row.terminal)
    const [, date, id, host] = SCHEDULE.exec(row.terminal) ?? []
    const why = retained ? reviewReasons(date, id, steps, today, ended, settled)
      : [...(settled ? [`step ${step.id} is ${step.state}`] : []), ...(ended ? [archived ? "the card is archived" : `the task is ${status}`] : [])]
    const branch = BRANCH.exec(identity)
    const folder = FOLDER.exec(identity)
    const where = branch?.[2] ?? folder?.[2] ?? identity.slice("worktree:".length)
    const here = hostname ?? localHostname()
    // Only a folder's own machine can say that it is gone.
    const elsewhere = folder !== null ? folder[1] !== machineName(here) : host && host.toLowerCase() !== here.toLowerCase()
    const present = branch !== null ? true : elsewhere ? null : exists(where)
    const stale = present === false
    if (stale && !why.length) why.push(`the ${folder === null ? "checkout" : "folder"} is missing here`)
    if (!why.length) continue
    const evidence = stale && folder === null ? evidenceStatus(row.evidence, cardDir, where) : undefined
    let action
    if (stale) action = folder === null ? STALE(where, evidence) : FOLDER_STALE(where)
    else if (present === null && folder === null) action = "Desk cannot verify this checkout here. Check the path, registration and evidence on the owning host before recording a disposition."
    else if (present === null && !elsewhere) action = `Desk can't tell whether ${where} is still a folder here. Look at it before recording a disposition.`
    else if (retained || row.terminal.startsWith(PENDING)) action = REVIEW
    else action = branch !== null ? ACTIONS.branch(where, branch[1]) : folder !== null ? FOLDER_ACTION(where, folder[1]) : ACTIONS.worktree(where)
    due.push({ identity, why: why.join(" and "), action, stale, ...(evidence && { evidence_status: evidence }), ...(retained && { retained: true }) })
  }
  return due
}
