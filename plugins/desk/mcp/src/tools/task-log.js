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
import { commitFileContent, cleanGitStdout, stagePaths, commitPaths, hasUnstagedWork } from "../util/git-stage.js"
import { beforeWrite } from "../util/newer-text.js"
import { publicationDeferred } from "../runtime/publication-mode.js"
import { scratchPathWarning } from "../desk/scratch-paths.js"
import { deskPushReceipt } from "../runtime/sync-worker.js"
import { holdsOtherText, logHeader, recordLogEntry } from "../runtime/log-entries.js"
import { worktreePublication } from "../runtime/worktree-publication.js"

const GIT_TIMEOUT_MS = 10_000

// Deferred publication starts no push worker, so a batched log entry would never be committed and a same-session
// task_archive would refuse `log.md` as changed or untracked. When Desk owns the file's current bytes (it was clean or
// absent before this entry), commit only this one log locally — never a push, never another task's waiting log. A log
// that was already changed or untracked is left for the operator and archive still refuses it, so nothing is lost.
export function logAlreadyDirty(root, rel, spawnGit) {
  // `--untracked-files=all` overrides a desk's `status.showUntrackedFiles=no`: an existing untracked `log.md` that Git would
  // otherwise hide must still read as dirty, so Desk leaves it for the operator instead of adopting it into a commit.
  const status = spawnGit("git", ["-C", root, "--literal-pathspecs", "status", "--porcelain", "--untracked-files=all", "--", rel], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  return status.status !== 0 || status.stdout.trim() !== ""
}

// Commit exactly `content` (HEAD's log plus Desk's entry, or the header plus entry for a new log) at `rel`, never the live
// working-tree file: another writer's edit to `log.md` around this commit then shows as its own change for archive to refuse,
// and never enters Desk's commit. The commit is parented on `head` (the commit `content` was read from), under `mode` (HEAD's
// own file mode, kept), so a later commit of `rel` is never undone. `commitFileContent` commits the blob locally through the
// private-index core and refreshes the real index entry, so the detached-HEAD refusal, index-lock waits, read-back after a
// timeout and recordToolCommit all apply, the clean file can still archive this session, and it never pushes. Returns
// `{ ok, readback }`: `ok` when the commit is confirmed landed, `readback: "unknown"` when a cut-off outcome is uncertain
// (the entry may already be committed), otherwise a clean failure.
export function commitDeskLogLocally(root, rel, content, spawnGit, { mode = "100644", head } = {}) {
  const scope = path.posix.dirname(rel).split("/").slice(-2).join("/")
  return commitFileContent(root, rel, content, `task_update: log ${scope}`, spawnGit, undefined, { mode, head })
}

// HEAD's own sha, `""` for an unborn branch, or null when Git could not say. Read once so the local commit is parented on exactly it. Reads only.
export function headSha(root, spawnGit) {
  const result = spawnGit("git", ["-C", root, "rev-parse", "--verify", "-q", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  if (result.status === 0) return String(result.stdout).trim()
  return result.status === 1 && String(result.stdout ?? "").trim() === "" ? "" : null
}

// The log at commit `head` (a sha, or `""` for an unborn branch): `{ content, mode }` keeping the file's own mode, `{ absent: true }`
// when Git confirms `head`'s tree has no such path, or `{ error: true }` when Git could not say — never silently a new log, so a
// transient Git error cannot drop every earlier entry. `rel` is forward-slashed for Git. Reads only.
export function headLogAt(root, head, rel, spawnGit) {
  if (head === "") return { absent: true }
  const relFwd = rel.split(path.sep).join("/")
  const tree = spawnGit("git", ["-C", root, "ls-tree", "-z", head, "--", relFwd], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  if (tree.status !== 0) return { error: true }
  const line = String(tree.stdout).split("\0").filter(Boolean)[0]
  if (line === undefined) return { absent: true }
  const mode = line.split("\t")[0].split(" ")[0]
  // `./` starts the path at `root`: without it Git starts at the repository's top folder, which a desk in a subfolder isn't.
  // Read history as raw bytes (no `encoding`, so stdout is a Buffer) and keep it a Buffer: a tracked log with invalid UTF-8 (`93 41 94`)
  // decoded as a string comes back as U+FFFD and re-encodes to different bytes, rewriting earlier history under the new commit (#3460 R5.5).
  // A tracked log can exceed Node's default 1 MiB stdout cap (ENOBUFS at 1,048,577 bytes); give it the same 64 MiB the two `git show` reads
  // in local-recovery.js use (#3460 R7). Over maxBuffer Node truncates stdout and sets `error` while `status` can still be 0, so take the bytes
  // only on a clean run (cleanGitStdout): a cut-off read must leave the entry to the batched queue, never commit HEAD's log with its tail lost.
  const show = spawnGit("git", ["-C", root, "show", `${head}:./${relFwd}`], { windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
  const bytes = cleanGitStdout(show)
  if (bytes === null) return { error: true }
  const content = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes))
  return { content, mode }
}

// True unless Git confirms the log is not ignored, so the local commit does not force a blob in through `hash-object` where
// `git add` would refuse one. `check-ignore -q` exits 1 only on a confirmed non-match; 0 is a match and any other status is a
// timeout or fatal error, and both of those must block the commit rather than pass for "not ignored" on no evidence.
export function logIgnored(root, rel, spawnGit) {
  const result = spawnGit("git", ["-C", root, "check-ignore", "-q", "--", rel], { encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  return result.status !== 1
}

const LOG_FILE = "log.md"
const DESK_LOG_NOTE = "Desk wrote the entry to the log and commits it with the entries that follow within a few seconds as one commit, then pushes once, so run no git for it. Say 'logged', not 'pushed'."
const OTHER_TEXT = "Save this log with desk_save `paths` if its other changes are yours: it also holds uncommitted text Desk did not write. Desk commits only its own entries and leaves that text in the file."
const NOT_RECORDED = "Save this log with desk_save `paths`: the entry is in the file, but Desk could not write to the checkout's Git folder, so nothing will commit it by itself."
// What this process last wrote to each log: a log holding exactly those bytes is Desk's own entry waiting for its commit, not a held draft.
const written = new Map()
// Every text this process added to each log, oldest first, with the function that takes its record back, so a deferred move can tell its own entries from a draft that was there before them.
const added = new Map()
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
// The byte length and SHA-256 of what Desk means the log to hold, taken from the raw bytes (a Buffer, never a UTF-8 string that would fold
// invalid bytes like `93 41 94` to U+FFFD and describe the wrong length) and CRLF-normalised the same way recovery normalises HEAD's blob (a
// latin1 round-trip so invalid bytes pass through unchanged), so recovery can prove a linked worktree's entry reached HEAD regardless of disk (#3460 R6.1).
const logHeadProof = (bytes) => {
  const norm = Buffer.from(bytes.toString("latin1").replace(/\r\n/gu, "\n"), "latin1")
  return { published_log_bytes: norm.length, published_log_sha256: createHash("sha256").update(norm).digest("hex") }
}

const pad = (value) => String(value).padStart(2, "0")
const stamp = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`

/** Commits the task's log when it is still as this process last wrote it and the worker hasn't committed it yet, so a move that follows isn't told another session is working there. */
export function commitOwnLog(root, taskDir, spawnGit, env) {
  const file = path.join(taskDir, LOG_FILE)
  if (!written.has(file) || !existsSync(file) || written.get(file) !== digest(file)) return
  const rel = deskRelativePath(root, file)
  // A log that is already staged goes out in one commit with the move that follows.
  if (!hasUnstagedWork(root, [rel], spawnGit)) return
  if (publicationDeferred(env)) return commitOwnEntries(root, rel, file, spawnGit)
  // The worker would commit the file as it stands, so a move that comes first does too.
  if (stagePaths(root, [rel], spawnGit).ok) commitPaths(root, [rel], `task_update: log ${path.posix.dirname(rel).split("/").slice(-2).join("/")}`, spawnGit)
}

// With publication deferred, only this process's own entries may be committed. The log is HEAD's text plus the last of them, or it also holds
// somebody's draft and stays as it is for the move to refuse.
function commitOwnEntries(root, rel, file, spawnGit) {
  const head = headSha(root, spawnGit)
  const prior = head === null ? { error: true } : headLogAt(root, head, rel, spawnGit)
  if (prior.error) return
  const lines = (bytes) => bytes.toString("latin1").replace(/\r\n/gu, "\n")
  const base = prior.absent ? Buffer.alloc(0) : prior.content
  const onDisk = lines(readFileSync(file))
  const entries = added.get(file)
  const own = (from) => Buffer.from(entries.slice(from).map(({ text }) => text).join(""))
  const first = entries.findIndex((_, i) => lines(base) + lines(own(i)) === onDisk)
  if (first === -1) return
  const answer = commitDeskLogLocally(root, rel, Buffer.concat([base, own(first)]), spawnGit, { mode: prior.absent ? "100644" : prior.mode, head })
  // As in `prepareCardLog`: a later worker must not publish what was committed for this branch only.
  if (answer.ok) for (const { recorded } of entries.slice(first)) recorded?.()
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
  const header = logHeader(track, slug)
  // What Desk means the log to hold after this entry (the file as it is now plus the entry, or the header plus the entry for a new log). Keep
  // two forms: `intended` (a string) is what capture compares against a later utf8 read of the file; `intendedBytes` (raw) is what the proof
  // hashes, so a log with invalid UTF-8 (`93 41 94`) is described by its real bytes, not U+FFFD replacements (#3460). The two agree for valid UTF-8.
  const oldBytes = exists ? readFileSync(file) : Buffer.from(header, "utf8")
  const intended = `${oldBytes.toString("utf8")}${entry}`
  const intendedBytes = Buffer.concat([oldBytes, Buffer.from(entry, "utf8")])
  worktreePublication()?.capture(file, intended)
  return () => {
    // #3764: `beforeWrite` snapshots the log's made-from version before we append, so a later publish tells Desk's own text
    // from another writer's newer text; it also answers whether the log is a `log.md` in a Git checkout. The deferred commit
    // below builds from HEAD's blob (never the live file), so a newer draft on disk never gates it — a divergent working file
    // is handled by `logAlreadyDirty`, not by this snapshot.
    const onGit = !worktreePublication() && beforeWrite(file, { spawnGit })
    const commitNow = onGit && publicationDeferred(env) && !logAlreadyDirty(deskRoot, rel, spawnGit) && !logIgnored(deskRoot, rel, spawnGit)
    // Read HEAD once and read the prior log from that same commit, before the append, so the local commit is HEAD's own bytes
    // plus this entry (never the live file) and is parented on exactly that commit. A Git read that could not say (head null,
    // or prior.error) leaves the entry to the batched queue rather than risk dropping earlier entries or undoing a later commit.
    const head = commitNow ? headSha(deskRoot, spawnGit) : null
    const prior = commitNow && head !== null ? headLogAt(deskRoot, head, rel, spawnGit) : null
    // The exact bytes Desk writes for a deferred queued log — the file as it was just before the append plus this entry (or header plus entry
    // for a new log) — captured so the integrity below hashes what Desk wrote, never a re-read of disk a stale save landing right after the
    // append could have replaced. Read only on the deferred path, so an ordinary log keeps its single read.
    const captureOurBytes = onGit && publicationDeferred(env)
    const beforeAppend = captureOurBytes && exists ? readFileSync(file) : null
    const otherText = onGit && exists && holdsOtherText(deskRoot, rel, spawnGit)
    // Recorded first: the push worker commits only text it can tell is Desk's (`runtime/log-entries.js`).
    const recorded = onGit ? recordLogEntry(deskRoot, rel, exists ? [entry] : [header, entry]) : null
    if (exists) appendFileSync(file, entry)
    else writeFileSync(file, `${header}${entry}`, { flag: "wx" })
    const ourBytes = !captureOurBytes ? null : exists ? Buffer.concat([beforeAppend, Buffer.from(entry)]) : Buffer.from(`${header}${entry}`)
    written.set(file, digest(file))
    added.set(file, [...(added.get(file) ?? []), { text: exists ? entry : `${header}${entry}`, recorded }])
    search?.noteChange(rel)
    const scratch = scratchPathWarning(text, "This entry")
    // A linked worktree publishes the log synchronously; carry the proof of what Desk meant it to hold so recovery can confirm it reached
    // HEAD from HEAD's own blob, never from disk, which a clean filter dropping the entry plus a stale resave could forge (#3460 R6.1).
    const worktreeProof = worktreePublication() ? logHeadProof(intendedBytes) : {}
    const heldText = otherText ? OTHER_TEXT : onGit && !recorded ? NOT_RECORDED : undefined
    const base = { ...(heldText === undefined ? {} : { uncommitted_text: heldText }), ...(scratch === undefined ? {} : { scratch_paths: scratch }), status: "logged", path: rel, ...archivedAnswer({ deskRoot, found, track, slug }), ...worktreeProof }
    // Deferred publication runs no push worker, so commit this one log now or a same-session task_archive would refuse it.
    // Commit HEAD's log plus this entry (or the header plus entry for a new log), never the working-tree bytes: another
    // writer's edit to log.md around this commit then stays on disk, out of the commit, and archive refuses it. `commit:
    // "committed"` keeps the committer and push markers on a combined card+log result (task.js reduces a log with no
    // `commit` to just its path), so task.js needs no change.
    if (commitNow && head !== null && !prior.error) {
      // Buffer.concat so any invalid earlier bytes pass through unchanged, never decoded to and from a string (#3460 R5.5).
      const content = prior.absent ? Buffer.from(`${header}${entry}`) : Buffer.concat([prior.content, Buffer.from(entry)])
      const answer = commitDeskLogLocally(deskRoot, rel, content, spawnGit, { mode: prior.absent ? "100644" : prior.mode, head })
      // `commit_id` (#3460) is the id of the local log commit, so recovery can prove this entry landed from the id, not the text.
      if (answer.ok) {
        // It stays on this branch, as the card does: a later worker must not publish it.
        recorded?.()
        return { ...base, commit: "committed", commit_id: answer.commit_id, committer: "this_session", desk_push: "deferred" }
      }
      // The branch update was cut off and the entry may already be committed: report it unknown, with the created commit's id when one was
      // made (a cut-off before the commit-tree has none), so a successor verifies from the id before retrying.
      if (answer.readback === "unknown") return { ...base, commit: "unknown", ...(answer.commit_id === undefined ? {} : { commit_id: answer.commit_id }), desk_push: "deferred" }
    }
    const receipt = onGit ? deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: DESK_LOG_NOTE, logs: true }) : null
    // A deferred log left queued (the file was already dirty, so Desk made no commit and has no id) still has to be provable at recovery.
    // Alongside the receipt, report the byte length and SHA-256 of the bytes Desk wrote (`ourBytes`, the pre-append file plus this entry), so
    // recovery can confirm our entry is still on disk from the leading bytes, never its text (#3460 point 2). The receipt already marks a
    // deferred log desk_push: "deferred".
    const deferredIntegrity = captureOurBytes
      ? { deferred_bytes: ourBytes.length, deferred_sha256: createHash("sha256").update(ourBytes).digest("hex") }
      : {}
    return { ...base, ...(onGit ? { commit: "queued", ...receipt, ...deferredIntegrity } : {}) }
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
