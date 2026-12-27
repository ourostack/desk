// `task_update`'s `log`: a dated entry appended to `log.md` beside the task card, the cheap way to keep a long record of
// rulings, decisions and evidence pointers in Git. The entry is in the file when the call returns; the detached push worker
// commits it with the entries that follow it (`runtime/append-lane.js`), so ten rapid entries are one commit and one push,
// a call never waits on a publication that is still running, and the server ending does not lose the commit.

import { existsSync, appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { chatPlace, savePlace } from "../desk/record-place.js"
import { queuePlace } from "../runtime/log-places.js"
import * as path from "node:path"
import { assertCleanContentTarget } from "../desk/content-home.js"
import { deskRelativePath, resolveWriteTarget } from "../util/paths.js"
import { pathExists } from "../util/fm.js"
import { beforeWrite } from "../util/newer-text.js"
import { stagePaths, commitPaths } from "../util/git-stage.js"
import { publicationDeferred, withPublicationMode } from "../runtime/publication-mode.js"
import { scratchPathWarning } from "../desk/scratch-paths.js"
import { deskPushReceipt } from "../runtime/sync-worker.js"
import { worktreePublication } from "../runtime/worktree-publication.js"

const GIT_TIMEOUT_MS = 10_000

// Deferred publication starts no push worker, so a batched log entry would never be committed and a same-session
// task_archive would refuse `log.md` as changed or untracked. When Desk owns the file's current bytes (it was clean or
// absent before this entry), commit only this one log locally — never a push, never another task's waiting log. A log
// that was already changed or untracked is left for the operator and archive still refuses it, so nothing is lost.
export function logAlreadyDirty(root, rel, spawnGit) {
  const status = spawnGit("git", ["-C", root, "status", "--porcelain", "--", rel], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  return status.status !== 0 || status.stdout.trim() !== ""
}

// Commit through stagePaths/commitPaths, not raw git, so the detached-HEAD refusal, the index-lock waits and the
// read-back of a commit that landed despite a timeout all apply, and recordToolCommit is called for us. Under deferred
// publication defaultBranchForPublication returns null, so commitPaths commits locally and never pushes; wrap it in
// withPublicationMode, as task-signoff does, so a direct call whose deferral is in env still stays local.
export function commitDeskLogLocally(root, rel, spawnGit, env = process.env) {
  const scope = path.posix.dirname(rel).split("/").slice(-2).join("/")
  const run = () => stagePaths(root, [rel], spawnGit).ok && commitPaths(root, [rel], `task_update: log ${scope}`, spawnGit).ok === true
  return publicationDeferred() ? run() : withPublicationMode(env, run)
}

const LOG_FILE = "log.md"
const DESK_LOG_NOTE = "Desk wrote the entry to the log and commits it with the entries that follow within a few seconds as one commit, then pushes once, so run no git for it. Say 'logged', not 'pushed'."
// What this process last wrote to each log: a log holding exactly those bytes is Desk's own entry waiting for its commit, not a held draft.
const written = new Map()
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

const pad = (value) => String(value).padStart(2, "0")
const stamp = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`

// The occurrence of identical entries belongs to their actual append order.
// An empty directory is an exclusive claim across processes, not a Git file.
function withLogTurn(file, append) {
  const lock = `${file}.append-lock`
  const deadline = Date.now() + GIT_TIMEOUT_MS
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if (error.code !== "EEXIST" || Date.now() >= deadline) {
        throw Object.assign(new Error(`task_update: Check for another writer and verify write access to the log folder. Creating log.md.append-lock returned ${error.code}, so Desk did not append the entry. Retry once the lock is free.`), { cause: error, code: "task_update_log_busy" })
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try {
    return append()
  } finally {
    rmdirSync(lock)
  }
}

/**
 * Prepare the log entry without writing it. The caller checks the card again before applying the returned append.
 */
export async function prepareCardLog({ deskRoot, person, track, slug, text, childSession, admission, search, schedulePush, spawnGit, env, now = new Date(), logCompanions = [] }) {
  if (childSession !== undefined && !(typeof childSession === "string" && /^[\w.:-]{4,128}$/u.test(childSession))) {
    throw Object.assign(new Error("task_update: Pass `child_session` as the child's session id, 4 to 128 letters, digits, dots, colons, dashes or underscores: that is not a session id; nothing was changed"), { code: "task_update_child_session_is_not_a_session_id" })
  }
  const card = await resolveWriteTarget({ deskRoot, person, segments: [track, slug, "task.md"] })
  if (!(await pathExists(card))) {
    throw Object.assign(new Error(`task_update: Check the track and slug, then try again: task does not exist at ${deskRelativePath(deskRoot, card)}`), { code: "task_update_task_does_not_exist_at" })
  }
  const file = await resolveWriteTarget({ deskRoot, person, segments: [track, slug, LOG_FILE] })
  const rel = deskRelativePath(deskRoot, file)
  const place = await chatPlace(env, deskRoot)
  assertCleanContentTarget(deskRoot, rel, admission, "task_update", written.get(file))
  const owner = childSession === undefined ? "" : `Child session: ${childSession}\n\n`
  const entry = `\n## ${stamp(now)}\n\n${owner}${text.trim()}\n`
  const exists = existsSync(file)
  const header = `# Log: ${track}/${slug}\n\nAppend-only record for this task, oldest first: rulings, decisions and where the evidence is. Write entries with task_update's \`log\`.\n`
  worktreePublication()?.capture(file, `${exists ? readFileSync(file, "utf8") : header}${entry}`)
  return () => withLogTurn(file, () => {
    const exists = existsSync(file)
    const onGit = !worktreePublication() && beforeWrite(file, { spawnGit })
    if (place.status === "known") {
      const occurrence = exists ? readFileSync(file, "utf8").replaceAll("\r\n", "\n").split(entry.replaceAll("\r\n", "\n")).length : 1
      const queue = onGit ? queuePlace : undefined
      logCompanions.push(...savePlace(place, file, "log", { part: entry, occurrence, lane: worktreePublication(), queue }))
    }
    const commitNow = onGit && publicationDeferred(env) && !logAlreadyDirty(deskRoot, rel, spawnGit)
    if (exists) appendFileSync(file, entry)
    else writeFileSync(file, `${header}${entry}`, { flag: "wx" })
    written.set(file, digest(file))
    search?.noteChange(rel)
    const scratch = scratchPathWarning(text, "This entry")
    const base = { ...(scratch === undefined ? {} : { scratch_paths: scratch }), status: "logged", path: rel }
    // Deferred publication runs no push worker, so commit this one log now or a same-session task_archive would refuse it.
    // `commit: "committed"` keeps the committer and push markers on a combined card+log result (task.js reduces a log with
    // no `commit` to just its path), so task.js needs no change.
    if (commitNow && commitDeskLogLocally(deskRoot, rel, spawnGit, env)) {
      return { ...base, commit: "committed", committer: "this_session", desk_push: "deferred" }
    }
    const receipt = onGit ? deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: DESK_LOG_NOTE, logs: true }) : null
    return { ...base, ...(onGit ? { commit: "queued", ...receipt } : {}) }
  })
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
  const body = last === undefined ? "" : lines.slice(last + 1).join(" ").replace(/\s+/gu, " ").trim()
  const text = body.length > LATEST_CHARS ? `${body.slice(0, LATEST_CHARS).trimEnd()} ...` : body
  return {
    path: deskRelativePath(deskRoot, file),
    entries: at.length,
    ...(last === undefined ? {} : { latest: `${ENTRY.exec(lines[last])[1]}: ${text}` }),
    note: "Read this log before asking the operator for a ruling or redoing work; it is the record a successor resumes from, not a host checkpoint.",
  }
}
