// `task_update`'s `log`: a dated entry appended to `log.md` beside the task card, the cheap way to keep a long record of
// rulings, decisions and evidence pointers in Git. The entry is in the file when the call returns; the detached push worker
// commits it with the entries that follow it (`runtime/append-lane.js`), so ten rapid entries are one commit and one push,
// a call never waits on a publication that is still running, and the server ending does not lose the commit.

import { existsSync, appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import * as path from "node:path"
import { assertCleanContentTarget } from "../desk/content-home.js"
import { deskRelativePath, personPrefix, resolveWriteTarget } from "../util/paths.js"
import { archivedAnswer, findCard, noSuchTask } from "./task-card-file.js"
import { beforeWrite } from "../util/newer-text.js"
import { stagePaths, commitPaths, hasUnstagedWork } from "../util/git-stage.js"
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
const queued = new Map()
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

const pad = (value) => String(value).padStart(2, "0")
const stamp = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`

/** Commits the task's log when it is still as this process last wrote it and the worker hasn't committed it yet, so a move that follows isn't told another session is working there. */
export function commitOwnLog(root, taskDir, spawnGit, env) {
  const file = path.join(taskDir, LOG_FILE)
  if (!written.has(file) || !existsSync(file) || written.get(file) !== digest(file)) return
  const rel = deskRelativePath(root, file)
  // A log that is already staged goes out in one commit with the move that follows.
  if (hasUnstagedWork(root, [rel], spawnGit)) commitDeskLogLocally(root, rel, spawnGit, env)
}

export async function waitForOwnQueuedLog(root, taskDir, spawnGit, { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, maxWaitMs = 35_000 } = {}) {
  const file = path.join(taskDir, LOG_FILE)
  const expected = queued.get(file)
  if (!expected) return
  const until = now() + maxWaitMs
  const rel = deskRelativePath(root, file)
  for (;;) {
    try {
      if (queued.get(file) !== expected || digest(file) !== expected) return
      const status = spawnGit("git", ["-C", root, "status", "--porcelain", "--", rel], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
      if (status.status !== 0 || status.error || status.signal || status.stdout.trim() === "") return
    } catch {
      return
    }
    const remaining = until - now()
    if (remaining <= 0) return
    await sleep(Math.min(250, remaining))
  }
}

/**
 * Prepare the log entry without writing it. The caller checks the card again before applying the returned append.
 */
export async function prepareCardLog({ deskRoot, person, track, slug, text, childSession, admission, search, schedulePush, spawnGit, env, now = new Date() }) {
  if (childSession !== undefined && !(typeof childSession === "string" && /^[\w.:-]{4,128}$/u.test(childSession))) {
    throw Object.assign(new Error("task_update: Pass `child_session` as the child's session id, 4 to 128 letters, digits, dots, colons, dashes or underscores: that is not a session id; nothing was changed"), { code: "task_update_child_session_is_not_a_session_id" })
  }
  const found = await findCard({ deskRoot, person, track, slug })
  if (found === null) throw noSuchTask({ deskRoot, person, track, slug })
  const card = found.file
  const file = await resolveWriteTarget({ deskRoot, person, segments: [...path.relative(personPrefix(deskRoot, person), path.dirname(card)).split(path.sep), LOG_FILE] })
  const rel = deskRelativePath(deskRoot, file)
  assertCleanContentTarget(deskRoot, rel, admission, "task_update", written.get(file))
  const owner = childSession === undefined ? "" : `Child session: ${childSession}\n\n`
  const entry = `\n## ${stamp(now)}\n\n${owner}${text.trim()}\n`
  const exists = existsSync(file)
  const header = `# Log: ${track}/${slug}\n\nAppend-only record for this task, oldest first: rulings, decisions and where the evidence is. Write entries with task_update's \`log\`.\n`
  worktreePublication()?.capture(file, `${exists ? readFileSync(file, "utf8") : header}${entry}`)
  return () => {
    const onGit = !worktreePublication() && beforeWrite(file, { spawnGit })
    const ownWaiting = queued.has(file) && existsSync(file) && queued.get(file) === digest(file)
    const alreadyDirty = onGit && logAlreadyDirty(deskRoot, rel, spawnGit)
    const clean = onGit && (ownWaiting || !alreadyDirty)
    const commitNow = onGit && publicationDeferred(env) && !alreadyDirty
    if (exists) appendFileSync(file, entry)
    else writeFileSync(file, `${header}${entry}`, { flag: "wx" })
    written.set(file, digest(file))
    search?.noteChange(rel)
    const scratch = scratchPathWarning(text, "This entry")
    const base = { ...(scratch === undefined ? {} : { scratch_paths: scratch }), status: "logged", path: rel, ...archivedAnswer({ deskRoot, found, track, slug }) }
    // Deferred publication runs no push worker, so commit this one log now or a same-session task_archive would refuse it.
    // `commit: "committed"` keeps the committer and push markers on a combined card+log result (task.js reduces a log with
    // no `commit` to just its path), so task.js needs no change.
    if (commitNow && commitDeskLogLocally(deskRoot, rel, spawnGit, env)) {
      queued.delete(file)
      return { ...base, commit: "committed", committer: "this_session", desk_push: "deferred" }
    }
    const receipt = onGit ? deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: DESK_LOG_NOTE, logs: true }) : null
    if (clean && receipt?.committer === "background_worker") queued.set(file, written.get(file))
    else queued.delete(file)
    return { ...base, ...(onGit ? { commit: "queued", ...receipt } : {}) }
  }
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
