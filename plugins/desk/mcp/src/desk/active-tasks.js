// activeTasks — the read-only active-task listing desk_status serves as
// `active_tasks`, which desk:session-start renders in its status blocks, with every name redacted.
//
// Why it exists: the session-start scan used to glob task cards by hand and
// echo each folder name, and a folder named after a prompt that held a
// password put that password in the chat and the transcript (M4-7-F4,
// 2026-09-27). This listing redacts a track, task or desk name that carries a
// secret's value to `<redacted segment>`, and a title that does to
// `<redacted title>` (src/util/redact.js), so the status block never has to
// judge a name itself. It counts what it redacted so the agent can say so.
//
// Layout (directory-structure): `<track>/<task>/task.md`, skipping `_` and `.`
// folders (so `_archive/` and `_planning/` are never read). In a crew
// workspace, each `desks/<alias>/` subtree is listed the same way and each
// task carries its `desk`. A task is active when its status is not `done` or
// `cancelled`; within a track, tasks sort by `updated`, newest first, and
// tracks by their newest task. Each card is read through one bounded read of
// at most 64 KiB, and parsed with the doctor's frontmatter parser, so the
// listing adds little to desk_status's time budget. The folder, card and
// cleanup-index reads are asynchronous: on Windows a single file read can
// wait on an antivirus scan for over 100 ms, and desk_status runs this on
// the Desk session's event loop, which must keep answering tool calls
// meanwhile. It is served from the
// Desk MCP server rather than a script so hosts that gate shell commands do
// not prompt for it at every session start.

import { bodyWaitsForHold, holdWaits, waitsForHold } from "./hold-waits.js"
import { open, readdir } from "node:fs/promises"
import * as path from "node:path"
import { loadFrontmatterParser } from "./organization.js"
import { LABEL_LINE, nextStepText, withoutFences } from "./card-text.js"
import { redactCredentialLikeText, redactName, redactTitle, REDACTED_SEGMENT, REDACTED_TITLE } from "../util/redact.js"
import { shownPauseReason } from "./pause-reason.js"
import { folderHandle } from "./handles.js"
import { TERMINAL_STATES } from "./lifecycle.js"
import { readSteps, splitCells, summarizeSteps } from "./steps.js"
import { dueResources, openResources, readResources } from "./resources.js"
import { cardFiles, readCleanupIndex } from "./cleanup-index.js"
import { scratchCardNote, scratchPathCount } from "./scratch-paths.js"

const TERMINAL_STATUSES = new Set(TERMINAL_STATES)
const MAX_CARD_BYTES = 64 * 1024
// gray-matter in the server, so nested fields such as `repos` are read.
const parseFrontmatter = loadFrontmatterParser()

async function listDirs(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

// The card's `**Next step:**` paragraph (task-body.js writes it), one line, redacted like any other text, or null.
export function nextStepOf(content) {
  const line = nextStepText(content)
  return line === null ? null : redactCredentialLikeText(line)
}

const BLOCKER_LABELS = "(?:blockers?|waiting on|blocked on|blocked by)"
const BLOCKER_LINE = new RegExp(`^(?:\\*\\*${BLOCKER_LABELS}:?\\*\\*:?|${BLOCKER_LABELS}:)[ \\t]*(.*)$`, "iu")
const BLOCKER_HEADING = new RegExp(`^#{1,6}[ \\t]+${BLOCKER_LABELS}[ \\t]*:?[ \\t]*$`, "iu")
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/u
const NOTHING = /^(?:none|n\/a|na|nil|no blockers?|nothing|-|—)\.?$/iu

// A card line without its blockquote and list markers.
const bare = (line) => line.trim().replace(/^>\s*/u, "").replace(LIST_MARKER, "")

const nonBlank = (lines, start) => {
  let index = start
  while (index < lines.length && lines[index].trim() === "") index += 1
  return index
}

// The lines from `start` that continue one paragraph: it ends at a blank line, a heading, a list item or the next `**Label:**` line.
function paragraphFrom(lines, start) {
  const out = []
  for (let index = start; index < lines.length; index += 1) {
    const raw = lines[index]
    const line = raw.trim().replace(/^>\s*/u, "")
    if (line === "" || /^#{1,6}\s/u.test(line) || LIST_MARKER.test(line) || LABEL_LINE.test(raw)) break
    out.push(line)
  }
  return out.join(" ")
}

// The text of a `## Blockers` section: its list items joined with "; ", or its first paragraph when it has no list.
function sectionText(lines, start) {
  let end = start
  while (end < lines.length && !/^#{1,6}\s/u.test(lines[end])) end += 1
  const body = lines.slice(start, end)
  const items = []
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index].trim().replace(/^>\s*/u, "")
    if (!LIST_MARKER.test(line)) continue
    const item = [line.replace(LIST_MARKER, "")]
    while (index + 1 < body.length && body[index + 1].trim() !== "" && !LIST_MARKER.test(body[index + 1].trim().replace(/^>\s*/u, ""))) {
      index += 1
      item.push(body[index].trim().replace(/^>\s*/u, ""))
    }
    items.push(item.join(" "))
  }
  if (items.length > 0) return items.map((item) => item.trim()).filter((item) => !NOTHING.test(item.replace(/\s+/gu, " ").trim()) && item.trim() !== "").join("; ")
  return paragraphFrom(body, nonBlank(body, 0))
}

// Why the card says the task is blocked, one line, redacted like any other text, or null. Cards record it as a
// `## Blocker`, `## Blockers` (a list) or `## Waiting on` section, or as a `**Blocker:**` / `Waiting on:` line, which may
// sit in a list item or a blockquote (task-lifecycle: the transition to `blocked` writes a "Blocker" / "Waiting on" line with
// the specific reason). "None" and "n/a" mean no blocker. Fenced code is skipped.
export function blockerOf(content) {
  const lines = withoutFences(content).split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = bare(lines[index])
    let text = null
    if (BLOCKER_HEADING.test(lines[index].trim())) {
      text = sectionText(lines, index + 1)
    } else {
      const inline = BLOCKER_LINE.exec(line)
      // The reason is on the label's line (a wrapped reason continues below it) or, when the line holds only the label, below it.
      if (inline !== null) text = [inline[1], paragraphFrom(lines, inline[1] === "" ? nonBlank(lines, index + 1) : index + 1)].join(" ")
    }
    const clean = text === null ? "" : redactCredentialLikeText(text.replace(/\s+/gu, " ").trim())
    if (clean !== "" && !NOTHING.test(clean)) return clean
  }
  return null
}

// A table row that starts with a date or has a cell that says it is done tells what happened. "Finished worktrees" is a thing, not a state.
const DATED_CELL = /^\d{4}-\d\d-\d\d/u
const DONE_CELL = /^(?:\[x\]|[✅✔☑]|(?:done|finished|completed?|cancelled|dropped|delivered|merged|removed)(?=\s*(?:$|[,;.(–—]|-\s|\d|(?:on|in|at|by|yesterday|today)\b)))/iu
const unmarked = (cell) => cell.replace(/[*`]/gu, "").trim()
// A resource row whose terminal column says the resource is gone or somebody else's. In a person's own words part of it can still wait ("removed here; the branch stays until the hold lifts"), and then the row is open.
const ENDED = /^(?:removed-and-absent|named transfer)\b/iu
const ENDED_IN_WORDS = /^(?:removed|deleted|gone|handed (?:over|off|to)|transferred|given to|passed to|taken over)\b/iu
const rowEnded = (terminal) => ENDED.test(unmarked(terminal)) || (ENDED_IN_WORDS.test(unmarked(terminal)) && !bodyWaitsForHold(terminal))

// The first line below the next step that waits for a hold: a heading such as `## When the hold lifts`, a rule such as "The hold applies: delete nothing", in a sentence or a table, or an open `## Resources` row. `## Steps` and `## Resources` have readers of their own, so their tables are skipped here. Dated entries and log sections, with everything under them, say what happened, so they are skipped.
function holdLineOf(content, truncated) {
  const found = (text) => ({ hold_line: redactCredentialLikeText(text) })
  let logLevel = Infinity
  let datedIndent = Infinity
  let ownReader = false
  for (const raw of withoutFences(content).split(/\r?\n/u)) {
    const [, marks, heading] = /^(#{2,4})\s+(.+?)\s*$/u.exec(raw) ?? []
    if (heading !== undefined) {
      datedIndent = Infinity
      if (marks.length === 2) ownReader = heading === "Steps" || heading === "Resources"
      if (marks.length <= logLevel) logLevel = /\b(?:log|history)\b/iu.test(heading) ? marks.length : Infinity
      if (waitsForHold(heading)) return found(`Section "${heading}"`)
      continue
    }
    const line = bare(raw)
    const indent = raw.search(/\S/u)
    if (indent === -1 || indent > datedIndent) continue
    datedIndent = /^\**\d{4}-\d\d-\d\d/u.test(line) ? indent : Infinity
    if (logLevel !== Infinity || datedIndent !== Infinity) continue
    const cells = line.startsWith("|") ? splitCells(line).map(unmarked).filter((cell) => cell !== "") : null
    if (cells !== null && (ownReader || cells.some((cell, index) => DONE_CELL.test(cell) || (index === 0 && DATED_CELL.test(cell))))) continue
    const text = cells?.join("; ") ?? line
    if (bodyWaitsForHold(text)) return found(text)
  }
  const row = (readResources(content, { truncated }).rows ?? []).find(({ intended, terminal }) => !rowEnded(terminal) && bodyWaitsForHold(`${intended}; ${terminal}`))
  return row === undefined ? {} : found(`Resources, ${row.identity}: ${row.intended}; ${row.terminal}`)
}

// The card's `## Steps` table as a compact summary (steps.js), or nothing when it has none, has no rows or is left as prose.
// The table sits right after `## Outcome`, so it is inside the bounded read of a card that is long below it.
export function stepsOf(content, truncated) {
  const { rows } = readSteps(content, { truncated })
  if (rows === undefined || rows.length === 0) return {}
  const summary = summarizeSteps(rows)
  return { steps: { ...summary, blocked: summary.blocked.map(({ id, reason }) => ({ id, reason: redactCredentialLikeText(reason) })) } }
}

// Boot shows counts only. Never include a resource identity or an evidence path in the listing.
function cleanupOf(content, truncated, status, cardDir, archived = false) {
  const due = dueResources(content, { status, truncated, cardDir, archived })
  const result = {}
  if (due.length) result.cleanup_due_count = due.length
  for (const item of due) {
    // Only a missing checkout has one, so a folder never gets advice about Git registration.
    if (item.evidence_status === undefined) continue
    result.checkout_evidence ??= { verified: 0, missing: 0, unknown: 0 }
    result.checkout_evidence[item.evidence_status] += 1
  }
  if (status === "validating" && openResources(content, { truncated }).length) result.cleanup_review = true
  return result
}

// How many paths into a session folder or a temp folder the card names: they die with the session, so a successor loses what they point at.
function scratchOf(content) {
  const count = scratchPathCount(content)
  return count === 0 ? {} : { scratch_paths: count, scratch_fix: scratchCardNote(count) }
}

// The finished or archived cards this machine's cleanup index lists that still have rows due. A card still unfinished is left out: the scan above counts it.
async function finishedCleanup(deskRoot, env) {
  const out = []
  for (const rel of await readCleanupIndex(deskRoot, env)) {
    for (const { file, archived_track, archived_task } of cardFiles(deskRoot, rel)) {
      const card = await readCardData(file)
      if (card === null) continue
      const status = asText(card.data.status)
      const archived = archived_track || archived_task
      if (!archived && !TERMINAL_STATUSES.has(status)) continue
      const { cleanup_due_count: due, ...extra } = cleanupOf(card.content, card.truncated, status, path.dirname(file), archived)
      if (due) out.push({ card: rel.split(/[\\/]/u).map(redactName).join("/"), due, archived_track, archived_task, ...extra })
    }
  }
  return out
}

// Boot names this many finished cards; the rest are counted ("and N more"), never left out of the totals.
const FINISHED_SHOWN = 20

// The card's first 64 KiB as text, or null when the card is missing or unreadable.
async function readCardText(filePath) {
  let file
  try {
    file = await open(filePath, "r")
  } catch {
    return null
  }
  try {
    const buffer = Buffer.alloc(MAX_CARD_BYTES)
    const { bytesRead } = await file.read(buffer, 0, MAX_CARD_BYTES, 0)
    const truncated = bytesRead === MAX_CARD_BYTES
    return { text: buffer.toString("utf8", 0, bytesRead), truncated, filePath, ...(truncated ? { size: (await file.stat()).size } : {}) }
  } finally {
    await file.close()
  }
}

const TAIL_CHUNK = 64 * 1024
const NEXT_STEP_START = /^\*\*Next step:\*\*/u
const NEXT_STEP_SNIPPET = 8 * 1024

/**
 * The next step of a card longer than the first read, found by reading the rest of the file in chunks for the `**Next step:**` line alone (outside fenced code); null when there is none.
 * Nothing but that paragraph is kept, so a card of any length costs a read, not a parse.
 */
async function tailNextStep(raw) {
  let file
  try {
    file = await open(raw.filePath, "r")
  } catch {
    /* istanbul ignore next -- the card was readable a moment ago; it can only vanish between the two reads, which a test cannot time. */
    return null
  }
  try {
    // The head's last line may be cut; scanning restarts at its first byte, with the fence state of the whole lines before it.
    const cut = raw.text.lastIndexOf("\n") + 1
    let fence = null
    for (const line of raw.text.slice(0, cut).split(/\r?\n/u)) fence = fenceAfter(fence, line)
    let position = Buffer.byteLength(raw.text.slice(0, cut))
    let carry = ""
    let carryStart = position
    const buffer = Buffer.alloc(TAIL_CHUNK)
    while (position < raw.size) {
      const { bytesRead } = await file.read(buffer, 0, TAIL_CHUNK, position)
      /* istanbul ignore next -- the card shrank between the size check and this read. */
      if (bytesRead === 0) break
      // latin1 keeps one character per byte, so offsets stay byte offsets; the marker is ASCII.
      const lines = (carry + buffer.toString("latin1", 0, bytesRead)).split("\n")
      position += bytesRead
      carry = lines.pop()
      let offset = carryStart
      for (const line of lines) {
        const bare = line.replace(/\r$/u, "")
        if (fence === null && NEXT_STEP_START.test(bare)) {
          const snippet = Buffer.alloc(NEXT_STEP_SNIPPET)
          const read = await file.read(snippet, 0, NEXT_STEP_SNIPPET, offset)
          return nextStepOf(snippet.toString("utf8", 0, read.bytesRead))
        }
        fence = fenceAfter(fence, bare)
        offset += Buffer.byteLength(line, "latin1") + 1
      }
      carryStart = offset
    }
    if (fence === null && NEXT_STEP_START.test(carry.replace(/\r$/u, ""))) {
      const snippet = Buffer.alloc(NEXT_STEP_SNIPPET)
      const read = await file.read(snippet, 0, NEXT_STEP_SNIPPET, carryStart)
      return nextStepOf(snippet.toString("utf8", 0, read.bytesRead))
    }
    return null
  } catch {
    /* istanbul ignore next -- a read error on a card opened a moment ago; no portable test can cause one. */
    return null
  } finally {
    await file.close()
  }
}

// The fence a line leaves open (its opening run), given the fence open before it; null when none.
function fenceAfter(open, line) {
  const fence = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
  if (open === null) return fence === null ? null : fence[1]
  return fence !== null && fence[1][0] === open[0] && fence[1].length >= open.length && line.trim() === fence[1] ? null : open
}

// null for a card that was not read; `{ data: {}, content: "" }` when its frontmatter is malformed.
function parseCard(raw) {
  if (raw === null) return null
  try {
    const parsed = parseFrontmatter(raw.text)
    return { data: parsed.data, content: parsed.content, truncated: raw.truncated, raw }
  } catch {
    return { data: {}, content: "" }
  }
}

const readCardData = async (filePath) => parseCard(await readCardText(filePath))

// How many cards of a track are open at once. A whole track at once would need one file descriptor per card, and a card that fails to open reads as absent.
const CARD_READS = 16

// The raw cards of `files`, in the order given.
async function readCardTexts(files) {
  const texts = []
  for (let start = 0; start < files.length; start += CARD_READS) {
    texts.push(...await Promise.all(files.slice(start, start + CARD_READS).map(readCardText)))
  }
  return texts
}

function asText(value) {
  if (value instanceof Date) return value.toISOString()
  return typeof value === "string" ? value : null
}

// Newest `updated` first; a task with no `updated` sorts last.
function byUpdatedDesc(a, b) {
  return updatedKey(b).localeCompare(updatedKey(a))
}

function updatedKey(task) {
  return task.updated ?? ""
}

// The card's code repositories, so session start and status need not open the
// card: each entry's name, local path and mode, redacted like any other text.
export function shownRepos(repos) {
  if (!Array.isArray(repos)) return []
  return repos
    .filter((repo) => repo !== null && typeof repo === "object")
    .map((repo) => {
      const shown = {}
      for (const field of ["name", "local_path", "mode"]) {
        if (typeof repo[field] === "string") shown[field] = redactCredentialLikeText(repo[field])
      }
      return shown
    })
}

async function scanDesk(deskRoot, scanRoot, desk, counts, includePauseReason) {
  const tracks = []
  for (const trackName of await listDirs(scanRoot)) {
    if (desk === null && trackName === "desks") continue
    const trackDir = path.join(scanRoot, trackName)
    const tasks = []
    const taskNames = await listDirs(trackDir)
    // A track's cards are read a few at a time, then parsed and used in folder order.
    const texts = await readCardTexts(taskNames.map((taskName) => path.join(trackDir, taskName, "task.md")))
    for (const [index, taskName] of taskNames.entries()) {
      const card = parseCard(texts[index])
      if (card === null) continue
      const { data, content, truncated, raw } = card
      const status = asText(data.status)
      if (TERMINAL_STATUSES.has(status)) continue
      const slug = redactName(taskName)
      const title = asText(data.title)
      const shownTitle = title === null ? null : redactTitle(title)
      const pause = includePauseReason && status === "paused" ? shownPauseReason(data.pause_reason) : undefined
      if (slug === REDACTED_SEGMENT) counts.names += 1
      if (shownTitle === REDACTED_TITLE) counts.titles += 1
      tasks.push({
        ...(desk === null ? {} : { desk }),
        slug,
        handle: folderHandle("task", deskRoot, path.join(trackDir, taskName)),
        title: shownTitle,
        status: status === null ? null : redactName(status),
        ...(pause && { pause_reason: pause }),
        updated: asText(data.updated),
        repos: shownRepos(data.repos),
        next_step: nextStepOf(content) ?? (truncated && raw?.size !== undefined ? await tailNextStep(raw) : null),
        ...(truncated && raw?.size !== undefined ? { card_kb: Math.round(raw.size / 1024) } : {}),
        blocker: blockerOf(content),
        ...holdLineOf(content, truncated),
        ...stepsOf(content, truncated),
        ...cleanupOf(content, truncated, status, path.join(trackDir, taskName)),
        ...scratchOf(content),
      })
    }
    if (tasks.length === 0) continue
    tasks.sort(byUpdatedDesc)
    const track = redactName(trackName)
    if (track === REDACTED_SEGMENT) counts.names += 1
    tracks.push({ ...(desk === null ? {} : { desk }), track, handle: folderHandle("track", deskRoot, trackDir), tasks })
  }
  return tracks
}

/**
 * activeTasks(deskRoot) -> Promise<{ tracks, task_count, track_count, redacted }>
 *
 * `tracks`: `[{ desk?, track, handle, tasks: [{ desk?, slug, handle, title, status, updated, repos, next_step }] }]`,
 * where `next_step` is the card's `**Next step:**` paragraph on one line, in full, or null, `blocker` is why the card says the task is blocked (a `## Blocker` section or a `Blocker:` line) on one line, or null,
 * where `repos` is `[{ name?, local_path?, mode? }]`, and `steps` (only on a card with a readable `## Steps` table) is `{ total, delivered, ready: [id], blocked: [{ id, reason }] }`, dropped steps not counted, and `cleanup_due_count` (only when some) is how many of its `## Resources` rows are due for cleanup.
 * `cleanup` (only when some rows are due): `{ items, cards, finished: [{ card, due, archived_track, archived_task }], more }` (`finished` lists the first 20; `more` counts the rest), over the unfinished cards above and the finished or archived cards this machine's cleanup index lists (./cleanup-index.js); `finished` names the latter.
 * `cleanup_review` flags validating tasks with resources to account for. `checkout_evidence` counts local file checks for missing checkouts on a task or finished entry.
 * a task's `hold_line` (only when it has one): the first heading, rule (in a sentence or a table) or open resource row in its body that waits for a hold.
 * `waiting_for_hold` (only when some do): the unfinished cards that wait for a hold, in their own words (./hold-waits.js).
 * a task's `scratch_paths` and `scratch_fix` (only when its card names paths in a session or temp folder): how many, and the fix to read first.
 * `handle`: the folder's stable handle (./handles.js), which task_update and
 * track_update take in place of a name, so a redacted folder can be renamed.
 * `redacted`: `{ names, titles }`, how many names and titles were hidden.
 */
export async function activeTasks(deskRoot, { env = process.env, includePauseReason = false } = {}) {
  const counts = { names: 0, titles: 0 }
  const tracks = await scanDesk(deskRoot, deskRoot, null, counts, includePauseReason)
  for (const alias of await listDirs(path.join(deskRoot, "desks"))) {
    const desk = redactName(alias)
    if (desk === REDACTED_SEGMENT) counts.names += 1
    tracks.push(...await scanDesk(deskRoot, path.join(deskRoot, "desks", alias), desk, counts, includePauseReason))
  }
  tracks.sort((a, b) => byUpdatedDesc(a.tasks[0], b.tasks[0]))
  const live = tracks.flatMap((track) => track.tasks.map((task) => task.cleanup_due_count ?? 0)).filter((count) => count > 0)
  const everyFinished = await finishedCleanup(deskRoot, env)
  const finished = everyFinished.slice(0, FINISHED_SHOWN)
  const items = live.reduce((sum, count) => sum + count, 0) + everyFinished.reduce((sum, entry) => sum + entry.due, 0)
  return {
    tracks,
    task_count: tracks.reduce((sum, track) => sum + track.tasks.length, 0),
    track_count: tracks.length,
    redacted: counts,
    ...holdWaits(tracks),
    ...(items === 0 ? {} : { cleanup: { items, cards: live.length + everyFinished.length, finished, more: everyFinished.length - finished.length } }),
  }
}
