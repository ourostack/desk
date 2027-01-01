// `task_update`'s `log`: a dated entry appended to `log.md` beside the task card, the cheap way to keep a long record of
// rulings, decisions and evidence pointers in Git. The entry is in the file when the call returns; the detached push worker
// commits it with the entries that follow it (`runtime/append-lane.js`), so ten rapid entries are one commit and one push,
// a call never waits on a publication that is still running, and the server ending does not lose the commit.

import { existsSync, appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { chatPlace, ensurePlace, newPlace, savePlace, logOccurrence } from "../desk/record-place.js"
import { updateFileSync } from "../util/update-file.js"
import * as path from "node:path"
import { assertCleanContentTarget } from "../desk/content-home.js"
import { readResources } from "../desk/resources.js"
import { readSteps } from "../desk/steps.js"
import { deskRelativePath, personPrefix, resolveWriteTarget } from "../util/paths.js"
import { archivedAnswer, findCard, noSuchTask } from "./task-card-file.js"
import { beforeWrite } from "../util/newer-text.js"
import { isGitRepository, stagePaths, commitPaths, hasUnstagedWork } from "../util/git-stage.js"
import { publicationDeferred, withPublicationMode } from "../runtime/publication-mode.js"
import { scratchPathWarning } from "../desk/scratch-paths.js"
import { deskPushReceipt } from "../runtime/sync-worker.js"
import { commitWaitingLogs } from "../runtime/append-lane.js"
import { logHeader, logPlaces, otherTextState, recordLogEntry, rememberLogEntry, stagedOnlyState } from "../runtime/log-entries.js"
import { worktreePublication } from "../runtime/worktree-publication.js"

// A call that is already deferred stays deferred, whatever `env` says.
const inPublicationMode = (env, run) => publicationDeferred() ? run() : withPublicationMode(env, run)

/**
 * Commits the entries Desk recorded for the one log at `rel`, on this branch and without a push. Deferred publication starts no push worker,
 * so nothing else would commit them and a `task_archive` in the same session would refuse the log. True once HEAD holds them.
 */
export function commitDeskLogLocally(root, rel, spawnGit, env = process.env) {
  return inPublicationMode(env, () => commitWaitingLogs(root, spawnGit, { only: rel }) === "committed")
}

const LOG_FILE = "log.md"
/** Queues the commit of an entry an earlier call wrote to `file`, as the call that wrote it would have. */
export function commitLogEntry({ deskRoot, file, spawnGit, schedulePush, env = process.env }) {
  if (!isGitRepository(path.dirname(file), spawnGit)) return {}
  if (publicationDeferred(env) && commitDeskLogLocally(deskRoot, deskRelativePath(deskRoot, file), spawnGit, env)) return { commit: "committed", desk_push: "deferred" }
  return { commit: "queued", ...deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: DESK_LOG_NOTE, logs: true }) }
}

const DESK_LOG_NOTE = "Desk wrote the entry to the log and commits it with the entries that follow within a few seconds as one commit, then pushes once, so run no git for it. Say 'logged', not 'pushed'."
const OTHER_TEXT = "Save this log with desk_save `paths` if its other changes are yours: it also holds uncommitted text Desk did not write. Desk commits only its own entries and leaves that text in the file."
const NOT_RECORDED = "Save this log with desk_save `paths`: the entry is in the file, but Desk could not write to the checkout's Git folder, so nothing will commit it by itself."
// What this process last wrote to each log: a log holding exactly those bytes is Desk's own entry waiting for its commit, not a held draft.
const written = new Map()
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

const pad = (value) => String(value).padStart(2, "0")
const stamp = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`

const asDeskWroteIt = (file) => written.has(file) && existsSync(file) && written.get(file) === digest(file)

/** Commits the task's log when it is still as this process last wrote it and the worker hasn't committed it yet, so a move that follows isn't told another session is working there. */
export function commitOwnLog(root, taskDir, spawnGit, env) {
  const file = path.join(taskDir, LOG_FILE)
  if (!asDeskWroteIt(file)) return
  const rel = deskRelativePath(root, file)
  // A log that is already staged goes out in one commit with the move that follows.
  if (!hasUnstagedWork(root, [rel], spawnGit)) return
  // Desk's entries can't go out alone from a log whose rename is staged, so when that commit is refused the whole file is tried.
  if (publicationDeferred(env) && commitDeskLogLocally(root, rel, spawnGit, env)) return
  // This commits the whole file, so one that also holds somebody's draft, or may, stays as it is and the move refuses it.
  // The draft can be in the file or only in Git's index, where committing the file would replace it.
  if (![otherTextState, stagedOnlyState].every((state) => state(root, rel, spawnGit) === false)) return
  const places = logPlaces(root, rel, spawnGit)
  if (places === null) return
  inPublicationMode(env, () => stagePaths(root, [rel, ...places], spawnGit).ok && commitPaths(root, [rel, ...places], `task_update: log ${path.posix.dirname(rel).split("/").slice(-2).join("/")}`, spawnGit))
}

/** The card's own words as part of a log entry. Headings turn bold, since they would read as entries of their own. Only the tables Desk itself reads go, with their heading; any other text or table under them stays. */
export function wordsOf(content) {
  const { lines, fenced, table: steps } = readSteps(content)
  const tables = [steps, readResources(content).table].filter(Boolean)
  const headings = tables.map(({ head }) => lines.findLastIndex((line, index) => index < head && !fenced[index] && /^## /u.test(line)))
  return lines.flatMap((line, index) => {
    if (headings.includes(index) || tables.some(({ head, end }) => index >= head && index < end)) return []
    return fenced[index] ? line : line.replace(/^#{1,6}\s+(.*?)\s*$/u, "**$1**")
  }).join("\n").replace(/\n{3,}/gu, "\n\n").trim()
}

/** A step in words: its name and whatever it says beyond pending. */
export function stepWords({ id, state, repo, depends_on, evidence }) {
  const said = [state !== "pending" && state, repo !== null && `in ${repo}`, depends_on.length > 0 && `after ${depends_on.join(", ")}`, evidence].filter(Boolean)
  return said.length > 0 ? `${id} (${said.join("; ")})` : id
}

/**
 * Steps of an ask that goes on a card: `steps` for a card with none. A card that has steps gets none by itself, since one under another name is usually the same one again.
 * Then `told` is the log's line about them, and `answer` names them with the call that adds one. `target` is the card, as a call names it.
 */
export function stepsFor(content, asked, target) {
  const there = readSteps(content)
  if (asked.length === 0) return { steps: [] }
  if (!there.found || there.rows?.length === 0) return { steps: asked }
  const other = asked.find(({ id }) => !there.rows?.some((row) => row.id === id))
  const add = other ? ` If one is really new, add it: task_update ${JSON.stringify({ ...target, step: { id: other.id, depends_on: [] } })}.` : ""
  return {
    steps: [],
    told: `Steps it came with, not added to this task's own: ${asked.map(stepWords).join("; ")}.`,
    answer: { steps_not_added: `${asked.map(({ id }) => id).join(", ")}: in the log only, because this task has steps of its own and the same one often comes under another name. If one of its steps failed, put it back with \`step\`.${add}` },
  }
}

/**
 * Prepare the log entry without writing it. The caller checks the card again before applying the returned append.
 */
export async function prepareCardLog({ deskRoot, person, track, slug, text, childSession, admission, search, schedulePush, spawnGit, env, now = new Date(), logCompanions = [] }) {
  if (childSession !== undefined && !(typeof childSession === "string" && /^[\w.:-]{4,128}$/u.test(childSession))) {
    throw Object.assign(new Error("task_update: Pass `child_session` as the child's session id, 4 to 128 letters, digits, dots, colons, dashes or underscores: that is not a session id; nothing was changed"), { code: "task_update_child_session_is_not_a_session_id" })
  }
  const found = await findCard({ deskRoot, person, track, slug })
  if (found === null) throw noSuchTask({ deskRoot, person, track, slug })
  const card = found.file
  const file = await resolveWriteTarget({ deskRoot, person, segments: [...path.relative(personPrefix(deskRoot, person), path.dirname(card)).split(path.sep), LOG_FILE] })
  const rel = deskRelativePath(deskRoot, file)
  const place = await chatPlace(env, deskRoot)
  assertCleanContentTarget(deskRoot, rel, admission, "task_update", written.get(file))
  const owner = childSession === undefined ? "" : `Child session: ${childSession}\n\n`
  const id = randomUUID()
  const entry = `\n## ${stamp(now)}\n\n<!-- desk-log-id: ${id} -->\n\n${owner}${text.trim()}\n`
  const header = logHeader(track, slug)
  worktreePublication()?.capture(file, `${existsSync(file) ? readFileSync(file, "utf8") : header}${entry}`)
  const write = (expectedCard) => {
    // A new live namesake can shadow an archive between selecting the card and preparing its log.
    if (expectedCard !== undefined && card !== expectedCard) {
      throw Object.assign(new Error("task_update: Remove `log` and put the readback in the card's `note` or resource `details`. The log would go to another card with the same name. Nothing was changed."), { code: "task_update_resource_log_target" })
    }
    const onGit = !worktreePublication() && beforeWrite(file, { spawnGit })
    // Read again: another chat may have started the log since this entry was prepared.
    const exists = existsSync(file)
    const lane = worktreePublication()
    const append = () => exists ? appendFileSync(file, entry) : writeFileSync(file, `${header}${entry}`, { flag: "wx" })
    // Which copy of this text the entry is, so an identical one keeps its own writer.
    const copy = (whole) => logOccurrence(whole, entry)
    const commitNow = onGit && publicationDeferred(env)
    let [otherText, recorded] = [false, null]
    const texts = exists ? [entry] : [header, entry]
    if (onGit || lane) {
      const after = `${exists ? readFileSync(file, "utf8") : header}${entry}`
      const occurrence = copy(after)
      if (onGit) {
        otherText = exists && otherTextState(deskRoot, rel, spawnGit) === true
        const made = newPlace(place, file, "log", { part: entry, occurrence })
        // Recorded first: the push worker commits only text it can tell is Desk's (`runtime/log-entries.js`).
        recorded = recordLogEntry(deskRoot, rel, texts, { place: made, occurrence })
        // A branch that publishes to the default branch stages its entry with the card and records nothing.
        if (!recorded) rememberLogEntry(deskRoot, rel, texts)
        try {
          append()
        } catch (error) {
          recorded?.takeBack()
          throw error
        }
        // The worker writes it from the record when this process stops first.
        if (recorded && made && ensurePlace(file, made)) recorded.placed()
      } else {
        rememberLogEntry(deskRoot, rel, texts)
        append()
        logCompanions.push(...savePlace(place, file, "log", { part: entry, occurrence, lane }))
      }
    } else {
      // No checkout or worker. The swap returns this writer's bytes even if another writer appends before we read the file again.
      let started = false
      const whole = updateFileSync(file, (current) => {
        started = current == null
        return `${current ?? header}${entry}`
      }, { mode: 0o666, newestWins: true })
      // Git may only have been too slow to say this is a checkout, and the text is Desk's all the same.
      rememberLogEntry(deskRoot, rel, started ? [header, entry] : [entry])
      savePlace(place, file, "log", { part: entry, occurrence: logOccurrence(whole.toString(), entry) })
    }
    written.set(file, digest(file))
    search?.noteChange(rel)
    const scratch = scratchPathWarning(text, "This entry")
    const heldText = otherText ? OTHER_TEXT : onGit && !recorded ? NOT_RECORDED : undefined
    const base = { ...(heldText === undefined ? {} : { uncommitted_text: heldText }), ...(scratch === undefined ? {} : { scratch_paths: scratch }), status: "logged", path: rel, ...archivedAnswer({ deskRoot, found, track, slug }) }
    // Deferred publication runs no push worker, so commit this one log now or a same-session task_archive would refuse it.
    // `commit: "committed"` keeps the committer and push markers on a combined card+log result (task.js reduces a log with
    // no `commit` to just its path), so task.js needs no change.
    // That commit can hold an earlier waiting entry and not this one, when another writer has just put back a copy of the log without it.
    if (commitNow && commitDeskLogLocally(deskRoot, rel, spawnGit, env) && recorded?.finished()) {
      return { ...base, commit: "committed", committer: "this_session", desk_push: "deferred" }
    }
    const receipt = onGit ? deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: DESK_LOG_NOTE, logs: true }) : null
    return { ...base, ...(onGit ? { commit: "queued", ...receipt } : {}) }
  }
  return Object.assign(write, { entry: { part: "log", file, id } })
}

const ENTRY = /^## (\d{4}-\d\d-\d\d \d\d:\d\d)\s*$/u
const LATEST_CHARS = 240

/**
 * What a successor reads first about a task's log: where it is, how many entries it holds and the newest one's start, or
 * undefined when the task has no log. `card` is the card's file.
 */
export function logSummary(deskRoot, card) {
  const file = path.join(path.dirname(card), LOG_FILE)
  let lines
  try {
    lines = readFileSync(file, "utf8").split(/\r?\n/u)
  } catch {
    return undefined
  }
  const at = lines.flatMap((line, index) => (ENTRY.test(line) ? [index] : []))
  const last = at.at(-1)
  const body = last === undefined ? "" : lines.slice(last + 1).filter(line => !/^<!-- desk-log-id:.* -->$/u.test(line)).join(" ").replace(/\s+/gu, " ").trim()
  const text = body.length > LATEST_CHARS ? `${body.slice(0, LATEST_CHARS).trimEnd()} ...` : body
  return {
    path: deskRelativePath(deskRoot, file),
    entries: at.length,
    ...(last === undefined ? {} : { latest: `${ENTRY.exec(lines[last])[1]}: ${text}` }),
    note: "Read this log before asking the operator for a ruling or redoing work; it is the record a successor resumes from, not a host checkpoint.",
  }
}
