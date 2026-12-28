// Git staging helpers shared by the tools that write track and task cards
// (M4-5 fix round 4).
//
// The one-time tidy makes many moves and edits and commits once, at the end.
// To tell the tidy's own earlier steps apart from another session's work,
// every Desk tool the tidy uses stages what it writes. So on a Git desk:
//   - staged changes are this tidy's in-flight work, and never block a move;
//   - unstaged changes to tracked files, and untracked files that are not
//     ignored, belong to someone else, and do.
//
// `spawnGit` is an injectable seam over `node:child_process`'s `spawnSync`,
// for tests only; real callers never pass it.

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { fastGitAnswer, hasGitDir } from "../runtime/fast-refs.js"
import { GIT_MAX_OUTPUT, budgeted, commitCaptured, detailsAndPath, operationAnswer, treeLines } from "./cas-commit.js"
import { defaultBranchForPublication, publishCardCommit } from "./main-publish.js"
import { isPathContained } from "./paths.js"
import { recordToolCommit } from "./tool-commits.js"

// A `git show` of a blob can exceed maxBuffer: Node then truncates stdout and sets `error` (ENOBUFS) while `status` can still be 0 (seen on
// some machines), so a status-only check would read a cut-off blob as a whole one and drop its tail (#3460). Return the stdout bytes only on
// a clean run — no error, no signal, status 0 — and null otherwise, so a cut-off, killed or failed read counts as no evidence, not content.
export function cleanGitStdout(run) {
  return !run.error && run.signal == null && run.status === 0 ? run.stdout : null
}

// Bounds every git call so a hung hook or a held lock can never block a tool
// call indefinitely. Git hooks stay enabled — disabling them is not this
// module's call to make; a hook that runs long simply times out like any
// other slow git command and is reported the same way a stage or commit
// failure is.
const GIT_TIMEOUT_MS = 10_000
// A commit gets one retry with this long after a first attempt the clock cut off; an index commit qualifies again at most this many times inside its one budget.
export const COMMIT_RETRY_TIMEOUT_MS = 60_000
export const QUALIFY_AGAIN = 3
const TOOL_COMMIT_ENV = "DESK_TOOL_COMMIT" // the same name `desk/card-commit-guard.js` exports; card_commit_guard.test.js checks they match

/**
 * Why Desk must not stage or commit in `root` right now, or null when it may. A detached HEAD is always refused. Beyond that, `stateBranch` says what the caller knows:
 * - a branch name: the checkout must be on it (the host configured a state branch);
 * - `null` or `undefined`: no state branch is configured. A checkout on another branch publishes through `util/main-publish.js`, so only the detached-HEAD rule applies here.
 * A Git read that cannot run (a status other than 0, or 1 for a detached HEAD) is not a refusal here: the stage or commit itself then fails and says why.
 */
export function commitBranchRefusal(root, spawnGit, stateBranch) {
  const head = run(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  const status = head?.status
  if (status !== 0 && status !== 1) return null
  const found = status === 0 ? String(head.stdout ?? "").trim() : ""
  if (found === "") return "Desk did not write: the desk checkout is on a detached HEAD. Switch it to a branch and try again."
  // Without a configured state branch, a checkout on another branch publishes its commits to the remote's default branch (util/main-publish.js).
  if (typeof stateBranch !== "string" || found === stateBranch) return null
  return `Desk did not write: the desk checkout is on branch \`${found}\`, and Desk writes only on \`${stateBranch}\`. Switch the checkout to \`${stateBranch}\` and try again.`
}

// Another Git process (often Desk's own background loop committing an improvement card) can hold the desk's index or a ref lock
// for a moment. Staging waits for an observed index lock before dispatch; a failed mutation is never redispatched,
// because its hooks or filters may already have taken effect, unless Git refused it for the index lock, which it takes before them. Desk's background writers run with DESK_GIT_YIELD=1 and never wait.
export const LOCK_WAIT_MS = 3000
export const LOCK_RETRY_MS = 50
const LOCK_HELD = /Unable to create '[^']*\.lock'|\.lock': File exists|cannot lock ref/u
const INDEX_LOCK_HELD = /Unable to create '[^']*index\.lock'/u
export const YIELD_ENV = "DESK_GIT_YIELD"

/** True when this process is one of Desk's background writers, which give way to a person's writes. */
export function yieldsGitLock() {
  return process.env[YIELD_ENV] === "1"
}

function lockHeld(result) {
  return result?.status !== 0 && LOCK_HELD.test(String(result?.stderr))
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const READ_ONLY = new Set(["symbolic-ref", "rev-parse", "diff", "ls-files", "check-ignore", "ls-tree", "rev-list", "diff-tree", "log"])
const LOCK_RETRY_READS = new Set(["symbolic-ref", "rev-parse", "diff", "ls-files"])

const isRealGit = (spawnGit) => spawnGit === spawnSync || spawnGit.real === spawnSync

// A card path Git would read as a pattern — a glob character (`[ab]`, `*`, `?`), a backslash, or a leading `:` (pathspec magic) — can
// stage another card or none; `:(literal)` makes Git take it verbatim so the card still commits. A plain path is passed unchanged (#3460).
const PATHSPEC_MAGIC = /[*?[\]\\]/u
const isPattern = (p) => PATHSPEC_MAGIC.test(p) || p.startsWith(":")
const literal = (relPaths) => relPaths.map((p) => (isPattern(p) ? `:(literal)${p}` : p))

/**
 * What one typed desk_save path stages, as `[{ path, entry }]`: the real path relative to `root`, and its index entry as `mode sha`, or `""`
 * for a staged deletion. A pattern stays a pattern, and a rename is its deletion and its addition. Null unless Git's whole answer arrived.
 */
export function capturedChanges(root, typed, spawnGit) {
  const listed = cleanGitStdout(run(spawnGit, root, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--relative", "-z", "--", typed]))
  if (listed === null) return null
  const fields = listed.split("\0")
  return fields.slice(0, -1).flatMap((meta, i) => {
    if (i % 2 === 1) return []
    const [, mode, , sha, status] = meta.split(" ")
    return [{ path: fields[i + 1], entry: status === "D" ? "" : `${mode} ${sha}` }]
  })
}

// The paths a typed save publishes: a plain file or folder as typed (a folder carries its deleted children), and each pattern replaced by the
// files it staged, since publication reads paths literally (#3460).
function publicationPaths(root, relPaths, captured) {
  const patterns = relPaths.filter(isPattern)
  const plain = relPaths.filter((p) => !patterns.includes(p))
  const named = plain.map((p) => path.resolve(root, p))
  const matched = new Set(patterns.flatMap((p) => captured.get(p).map((change) => change.path)))
  return [...plain, ...[...matched].filter((p) => !named.some((dir) => isPathContained(dir, path.resolve(root, p))))]
}

function run(spawnGit, root, args, extra = {}) {
  const fast = isRealGit(spawnGit) ? fastGitAnswer(root, args) : null
  if (fast !== null) return fast
  const timeout = extra.timeout ?? (spawnGit.budgeted ? COMMIT_RETRY_TIMEOUT_MS : GIT_TIMEOUT_MS)
  const once = (limit = timeout) => spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", maxBuffer: GIT_MAX_OUTPUT, ...extra, timeout: limit })
  let result = once()
  if (READ_ONLY.has(args[0]) && timedOut(result) && !spawnGit.budgeted) return once(timeout * 3)
  if (!LOCK_RETRY_READS.has(args[0]) || result?.error || yieldsGitLock()) return result
  const deadline = Date.now() + LOCK_WAIT_MS
  while (!result?.error && lockHeld(result) && Date.now() < deadline) {
    sleepSync(LOCK_RETRY_MS)
    result = once()
  }
  return result
}

/** True when another Git process holds `root`'s index lock right now. False when Git cannot say. */
export function indexLockHeld(root, spawnGit) {
  const result = (isRealGit(spawnGit) ? fastGitAnswer(root, ["rev-parse", "--git-path", "index.lock"]) : null) ?? spawnGit("git", ["-C", root, "rev-parse", "--git-path", "index.lock"], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  return result.status === 0 && existsSync(path.resolve(root, String(result.stdout).trim()))
}

/** True when `result` (a `spawnSync`-shaped return value) is `spawnGit` reporting its own timeout kill. */
function timedOut(result) {
  return Boolean(result?.error) && result.error.code === "ETIMEDOUT"
}

/** What the clock cut off, in words: the Git call, the error and signal it ended with, and the budgets it was given. Starts with "timeout" for anyone who reads the reason by that word. */
function cutOffWords(result, retried) {
  const error = `${result.error.code}: ${result.error.message}`
  return `timeout: git commit was cut off by the clock (${error}; signal ${result.signal ?? "none"}; exit status ${result.status ?? "none"}) after ${retried ? `its ${GIT_TIMEOUT_MS} ms attempt and its ${COMMIT_RETRY_TIMEOUT_MS} ms retry` : `${GIT_TIMEOUT_MS} ms`}, so whether it landed rests on the read-back`
}

function commitFailureReason(result, retried) {
  if (timedOut(result)) return cutOffWords(result, retried)
  const stderr = String(result.stderr ?? "")
  if (stderr.trim() !== "") return stderr
  if (result.error) return `git commit failed (${result.error.code ? `${result.error.code}: ` : ""}${result.error.message || "Git process failed"})`
  if (result.signal) return `git commit was terminated by signal ${result.signal}`
  return `git commit exited with status ${result.status ?? "none"} without stderr`
}

/** True when `root` is inside a Git work tree. A failing or missing `git` means no. */
export function isGitRepository(root, spawnGit) {
  let result
  try {
    result = run(spawnGit, root, ["rev-parse", "--is-inside-work-tree"])
  } catch {
    return false
  }
  return result.status === 0 && result.stdout.trim() === "true"
}

/**
 * True when any of `relPaths` (relative to `root`) holds unstaged changes to a
 * tracked file (`git diff --name-only`) or an untracked, non-ignored file
 * (`git ls-files --others --exclude-standard`). A failing Git command counts
 * as unstaged work, so a caller refusing on it fails safe.
 */
export function hasUnstagedWork(root, relPaths, spawnGit, { pattern = false } = {}) {
  const specs = pattern ? relPaths : literal(relPaths)
  for (const args of [
    ["diff", "--name-only", "--", ...specs],
    ["ls-files", "--others", "--exclude-standard", "--", ...specs],
  ]) {
    const result = run(spawnGit, root, args)
    if (result.status !== 0 || result.stdout.trim() !== "") return true
  }
  return false
}

/** The files a typed save of `typed` would stage, relative to `root`, or null when Git could not list them all. A submodule's own dirty files are left out: this repository can't stage them. */
export function unstagedFiles(root, typed, spawnGit) {
  const files = []
  for (const args of [
    ["diff", "--name-only", "--relative", "-z", "--ignore-submodules=dirty", "--", ...typed],
    ["ls-files", "--others", "--exclude-standard", "-z", "--", ...typed],
  ]) {
    const listed = cleanGitStdout(run(spawnGit, root, args))
    if (listed === null) return null
    files.push(...listed.split("\0").filter(Boolean))
  }
  return files
}

/**
 * `hasUnstagedWork`, looked at again for a moment while it says yes: another Desk call may be between writing the file and committing it, and a
 * call that gave up then would leave its own change uncommitted. Changes that stay belong to somebody else.
 */
export function keepsUnstagedWork(root, relPaths, spawnGit) {
  const deadline = Date.now() + (yieldsGitLock() ? 0 : LOCK_WAIT_MS)
  while (hasUnstagedWork(root, relPaths, spawnGit)) {
    if (Date.now() >= deadline) return true
    sleepSync(LOCK_RETRY_MS)
  }
  return false
}

/** True when HEAD holds what is staged at `relPaths`, whoever committed it. */
export function headHoldsStaged(root, relPaths, spawnGit) {
  return run(spawnGit, root, ["diff", "--cached", "--quiet", "--", ...literal(relPaths)]).status === 0
}

/**
 * Why a path with nothing to commit was not saved, or `null` when it is genuinely unchanged: `ignored` (an untracked path an ignore rule
 * covers, so Git never holds its bytes) or `not_in_git` (untracked and not ignored, such as a path that does not exist). A path Git tracks
 * is the only unchanged one. Only Git's documented answers count (`ls-files --error-unmatch`: 0 tracked, 1 not tracked; `check-ignore`:
 * 0 ignored, 1 not ignored); a launch error, timeout, signal or any other status is `unknown`, never a confident answer.
 */
export function whyNotSaved(root, relPath, spawnGit) {
  const answer = (result, yes, no) => result?.error || typeof result?.status !== "number" ? "unknown" : result.status === 0 ? yes : result.status === 1 ? no : "unknown"
  const spec = relPath === "" ? "." : relPath
  const tracked = answer(run(spawnGit, root, ["ls-files", "--error-unmatch", "--", `:(literal)${spec}`]), "tracked", "untracked")
  if (tracked === "tracked") return null
  if (tracked === "unknown") return "unknown"
  if (relPath === "") return "not_in_git"
  const ignored = answer(run(spawnGit, root, ["check-ignore", "-q", "--no-index", "--", relPath]), "ignored", "not_in_git")
  return ignored
}

/**
 * Ignored untracked paths under directory `relPath` (relative to `root`, `""` for the repository root), or `null` when Git cannot say.
 * Collapses an ignored directory to one `dir/` entry and drops untracked parent directories that Git also expanded into their ignored files.
 */
export function ignoredUnder(root, relPath, spawnGit) {
  const spec = relPath === "" ? "." : `:(literal)${relPath}`
  const result = run(spawnGit, root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", spec])
  if (result?.error || result?.status !== 0) return null
  const raw = nulList(result)
  const leaves = raw.filter((entry) => !entry.endsWith("/") || !raw.some((other) => other !== entry && other.startsWith(entry)))
  return relPath === "" ? leaves.filter((entry) => !entry.startsWith(".state/")) : leaves
}

/**
 * Whether Git holds any of `relPaths` as a conflict (unmerged index entries): staging such a path marks the conflict resolved with its
 * markers still in the file. `false` when Git cannot say, so the caller's own stage or commit reports Git's failure.
 */
export function hasUnmergedPath(root, relPaths, spawnGit) {
  const result = run(spawnGit, root, ["ls-files", "-u", "--", ...literal(relPaths)])
  return result.status === 0 && result.stdout.trim() !== ""
}

/**
 * What is staged at `relPaths`, with renames detected: `[{ status, paths }]`, where `status` is git's letter plus a rename's similarity (`R100`, `D`, `A`, `M`)
 * and `paths` is the old and new path of a rename or the one path otherwise. Returns `null` when Git fails, so a caller refusing on it fails safe.
 */
export function stagedChanges(root, relPaths, spawnGit, { pattern = false } = {}) {
  const result = run(spawnGit, root, ["diff", "--cached", "-M", "--name-status", "-z", "--", ...(pattern ? relPaths : literal(relPaths))])
  const listed = cleanGitStdout(result)
  if (listed === null) return null
  const fields = listed.split("\0")
  const changes = []
  for (let i = 0; i < fields.length && fields[i] !== ""; ) {
    const status = fields[i]
    const count = status.startsWith("R") || status.startsWith("C") ? 2 : 1
    changes.push({ status, paths: fields.slice(i + 1, i + 1 + count) })
    i += 1 + count
  }
  return changes
}

/** The index entries at exactly `relPaths`: `[{ mode, sha, stage, path }]`, or `null` when Git fails. A path the index does not hold has no entry. */
export function indexEntries(root, relPaths, spawnGit) {
  // A card whose track or task name holds a glob character (`[ab]`) is read verbatim with `:(literal)`, so its index entry is never another
  // card's; a plain path is passed unchanged. `GIT_LITERAL_PATHSPECS` can't do this here: it would also disable the magic in the `:(literal)`
  // pathspecs other reads in this file already pass, making Git find nothing for them (#3460).
  const result = run(spawnGit, root, ["ls-files", "-s", "-z", "--", ...literal(relPaths)])
  if (result.error || result.status !== 0) return null
  return result.stdout.split("\0").filter(Boolean).map((record) => {
    const [meta, entryPath] = detailsAndPath(record)
    const [mode, sha, stage] = meta.split(" ")
    return { mode, sha, stage, path: entryPath }
  })
}

/**
 * Sets the index to exactly `entries` (`[{ mode, sha, path }]`, paths from the checkout's top, which `root` must be) at their paths, never reading the files there.
 * A refusal for the index lock changed nothing, so it is tried again within the usual wait. True when Git took them.
 */
export function setIndexEntries(root, entries, spawnGit) {
  const input = entries.map(({ mode, sha, path: file }) => `${mode} ${sha}\t${file}\0`).join("")
  const deadline = Date.now() + (yieldsGitLock() ? 0 : LOCK_WAIT_MS)
  for (;;) {
    const result = run(spawnGit, root, ["update-index", "-z", "--index-info"], { input })
    if (!result.error && result.status === 0) return true
    if (!INDEX_LOCK_HELD.test(String(result.stderr)) || Date.now() >= deadline) return false
    sleepSync(LOCK_RETRY_MS)
  }
}

// #561: a commit Git was killed for (a post-commit hook such as Git LFS's outlasting GIT_TIMEOUT_MS) or reported as failed can
// still have landed. The failed dispatch is never repeated (a commit's hooks may already have run); HEAD is read back once instead.
const READBACK_LIMIT = 50

/** HEAD's full hash, `""` for an unborn branch, or null when Git cannot say. A read; `run`'s timeout and lock retries apply. */
function headOf(root, spawnGit) {
  const result = run(spawnGit, root, ["rev-parse", "--verify", "-q", "HEAD"])
  if (result?.error) return null
  if (result?.status === 0) return String(result.stdout).trim()
  return result?.status === 1 && String(result?.stdout ?? "").trim() === "" ? "" : null
}

// Git's own message clean-up, near enough to compare: trailing spaces off each line, runs of blank lines folded, ends trimmed.
const cleanMessage = (text) => String(text).split("\n").map((line) => line.replace(/\s+$/u, "")).join("\n").replace(/\n{3,}/gu, "\n\n").trim()

function nulList(result) {
  return String(result.stdout).split("\0").filter(Boolean)
}

/** The entries `commit`'s tree holds at `relPaths`, as sorted `mode sha\tpath` lines, or null when Git cannot say. */
function treeEntries(root, commit, relPaths, spawnGit) {
  if (spawnGit === spawnSync || spawnGit.real === spawnSync) return treeLines(spawnGit, root, commit, relPaths)
  const tree = run(spawnGit, root, ["ls-tree", "-r", "-z", commit, "--", ...literal(relPaths)])
  if (tree?.status !== 0) return null
  return nulList(tree).map((record) => {
    const [meta, entryPath] = detailsAndPath(record)
    const [mode, , sha] = meta.split(" ")
    return `${mode} ${sha}\t${entryPath}`
  }).sort()
}

const entryLines = (entries) => entries.map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`).sort()
const sameEntries = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Whether a commit of exactly `relPaths` with `message` landed after HEAD was `before` (`""` for unborn), and whether it is still in effect.
 * `expected` is what this call meant to commit at `relPaths`, captured before it was dispatched (sorted `mode sha\tpath` lines; null when it
 * could not be captured). Returns `{ readback, landed }`:
 * - `committed`: a new commit on HEAD has that message, changes only those paths and holds `expected` there, and HEAD holds `expected` there now;
 * - `absent`: HEAD has not moved, or no new commit touches those paths;
 * - `unknown` otherwise (including more than 50 new commits touching those paths, or a merge that itself changed them), and whenever Git cannot answer. When our commit landed but HEAD no longer holds it, `landed` names both
 *   (`{ commit, head }`): it happened, but it is not in effect, so nothing claims completion and nothing replays it. Reads only.
 */
function findLandedCommit(root, relPaths, message, before, expected, spawnGit, { pattern }) {
  const unknown = { readback: "unknown" }
  if (before === null) return unknown
  const after = headOf(root, spawnGit)
  if (after === null) return unknown
  if (after === before) return { readback: "absent" }
  if (after === "") return unknown
  // The paths these reads carry stay as the caller meant them: a card route's own path is taken literally (`:(literal)`, so a card
  // named `[ab]/task.md` never matches `a/task.md`), while a typed desk_save pattern keeps its glob. Only commits that touch these paths
  // count toward the bound, so any number of unrelated commits (or a merge carrying none of them) cannot hide a landed change. `--full-history` keeps every side of a merge.
  const specs = pattern ? relPaths : literal(relPaths)
  const listed = run(spawnGit, root, ["rev-list", `--max-count=${READBACK_LIMIT + 1}`, "--full-history", before === "" ? after : `${before}..${after}`, "--", ...specs])
  if (listed?.status !== 0) return unknown
  const commits = String(listed.stdout).split("\n").map((line) => line.trim()).filter(Boolean)
  if (commits.length > READBACK_LIMIT) return unknown
  for (const commit of commits) {
    // `-m` diffs a merge against each parent, so a merge that itself changed these paths counts as touching them; it is then never ours (the whole-commit diff below is empty), and the answer stays unknown.
    const ours = run(spawnGit, root, ["diff-tree", "--root", "-m", "--no-commit-id", "-r", "--name-only", "-z", commit, "--", ...specs])
    // A listed commit that Git cannot show touching the paths is not ours to rule out: unknown, never absent.
    const inside = ours?.status === 0 ? nulList(ours).length : 0
    if (inside === 0) return unknown
    if (expected === null) return unknown
    const all = run(spawnGit, root, ["diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "-z", commit])
    const body = run(spawnGit, root, ["log", "-1", "--format=%B", commit])
    if (all?.status !== 0 || body?.status !== 0) return unknown
    if (nulList(all).length !== inside || cleanMessage(body.stdout) !== cleanMessage(message)) continue
    const held = treeEntries(root, commit, relPaths, spawnGit)
    if (held === null) return unknown
    if (!sameEntries(held, expected)) continue
    const now = commit === after ? held : treeEntries(root, after, relPaths, spawnGit)
    if (now === null) return unknown
    return sameEntries(now, expected) ? { readback: "committed", commit } : { readback: "unknown", landed: { commit, head: after } }
  }
  return commits.length === 0 ? { readback: "absent" } : unknown
}

export function readBackCommit(root, relPaths, message, before, expected, spawnGit, { pattern = false } = {}) {
  const { readback, landed } = findLandedCommit(root, relPaths, message, before, expected, spawnGit, { pattern })
  return landed ? { readback, landed } : { readback }
}

// A failed commit call's answer: `ok` when the read-back finds it landed and in effect (`readback: "committed"`), so every caller schedules its push; otherwise the failure with its read-back.
// A failure also carries what the call meant to commit (`capture`: the HEAD and branch it read before dispatch and the captured entries),
// so its route can finish exactly that change and never whatever the paths hold later (R2, R3). No capture means no route may commit.
// `made` is set when the call is known to have made a commit object whose effect is uncertain (a branch update cut off, or a
// post-commit hook that moved HEAD): a read-back that finds nothing then says `unknown`, never `absent`.
// A read-back that could not answer is asked once more with three times the room each read had: on a slow machine the commit often did land, and "unknown" is only for a Git that still cannot say.
const patiently = (spawnGit) => (command, args, options) => spawnGit(command, args, { windowsHide: true, ...options, timeout: options.timeout * 3 })

function afterFailedCommit(stderr, root, relPaths, message, before, expected, spawnGit, branch, made, { pattern = false } = {}) {
  let answer = findLandedCommit(root, relPaths, message, before, expected, spawnGit, { pattern })
  if (answer.readback === "unknown" && answer.landed === undefined) answer = findLandedCommit(root, relPaths, message, before, expected, patiently(spawnGit), { pattern })
  const { readback, landed, commit } = answer
  if (readback === "committed") {
    recordToolCommit(root, process.env, commit)
    // `commit` lets the caller refresh the real index to the entry that landed; the public callers (commitPaths, commitFileContent) strip it so their result is unchanged.
    return { ok: true, stderr, readback, commit }
  }
  const capture = before !== null && expected !== null && branch ? { before, branch, expected } : null
  return { ok: false, stderr, readback: made && readback === "absent" ? "unknown" : readback, ...(landed ? { landed } : {}), ...(capture ? { capture } : {}) }
}

/** The branch HEAD is on, or null for a detached HEAD or when Git cannot say. A read. */
function branchOf(root, spawnGit) {
  const head = run(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  const name = head?.status === 0 ? String(head.stdout ?? "").trim() : ""
  return name === "" ? null : name
}

/**
 * Commits exactly what the index holds at `relPaths` (`entries`, from `indexEntries` for the same paths), never what the working tree holds there, and only on
 * the HEAD it read (#632). It builds a private index from that HEAD with the real index's entry for each path (and every leaf HEAD holds under a folder path
 * that the index no longer does removed), runs the hooks git commit runs, makes the commit on that HEAD, and moves the branch by one compare-and-swap from it:
 * another writer's commit landing at any point in between makes Git refuse, so it stands and nothing of this call's is committed over it. That is
 * `cas-commit.js`'s `commitCaptured`, the core the hand finish uses, here with Desk's own commit marker and one total `GIT_TIMEOUT_MS` budget for the whole
 * commit, every read before and after it and the read-back after a failure included: a Git call the budget leaves no room for is not run, and an answer it
 * leaves unread is `unknown`. While a merge, cherry-pick, revert or rebase is in progress it commits nothing. A pre-commit hook that changes the tree Desk
 * judged holds the commit (what the hook wrote stays written); one that writes only to the working tree does not. The real index is untouched, so other staged work stays staged,
 * and a later edit to a file in the working tree can never ride along. Returns `{ ok, stderr }`, and on a failure the read-back and capture
 * (`afterFailedCommit`), with `overtaken` when another commit changed these paths after `head`, the HEAD `entries` were read on: what was captured
 * is then older than what HEAD holds, and committing it would undo that commit. Never throws on a Git failure.
 */
export function commitIndexPaths(root, relPaths, entries, message, spawnGit, stateBranch, { budgetMs = GIT_TIMEOUT_MS, head } = {}) {
  const deadline = { at: Date.now() + budgetMs }
  const step = budgeted(spawnGit, deadline)
  const refusal = commitBranchRefusal(root, step, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal, readback: "absent" }
  let before = head ?? headOf(root, step)
  const branch = branchOf(root, step)
  if (before === null || branch === null) return { ok: false, stderr: "Git could not read the branch and HEAD to commit on, so nothing was committed", readback: "absent" }
  // What this call means to commit is exactly `entries` at `relPaths`, and nothing at the paths the index does not hold.
  const expected = entryLines(entries)
  const failed = (reason, made, madeCommitId) => {
    const base = afterFailedCommit(reason, root, relPaths, message, before, expected, step, branch, made)
    // R4.1 (#3460): when the commit object was made but its ref update was cut off ("unknown"), carry its id so a caller (commitFileContent)
    // can check later whether it in fact landed. `made` is only ever passed true together with that id, so a clean failure carries none.
    const answer = made ? { ...base, commit: madeCommitId } : base
    if (answer.readback !== "unknown") return answer
    const stripped = reason.replace(/^nothing was committed:\s*/u, "")
    if (stripped !== reason) {
      const readbackNote = Date.now() >= deadline.at
        ? `Desk did not move ${branch}, and no time remained to read back HEAD, so the commit read-back is unknown: read back before anything else`
        : `Desk did not move ${branch}, but HEAD could not be confirmed unchanged, so the commit read-back is unknown: read back before anything else`
      return { ...answer, stderr: `${stripped}; ${readbackNote}` }
    }
    return Date.now() >= deadline.at ? { ...answer, stderr: `${reason}; the commit's time budget ran out before the result could be read back, so its read-back is unknown: read back before anything else` } : answer
  }
  const operation = operationAnswer(step, root)
  if (operation) return failed(operation.reason, false)
  if (sameEntries(before === "" ? [] : treeEntries(root, before, relPaths, step), expected)) return { ...failed("nothing to commit: HEAD already holds these paths as the index does", false), inHead: true }
  let answer = commitCaptured({ root, paths: relPaths, wanted: expected, head: before, branch, message, spawnGit, env: { ...process.env, [TOOL_COMMIT_ENV]: "1" }, toolCommit: true, deadline, backgroundPostCommit: isRealGit(spawnGit) })
  // Another writer moved the branch while this commit was being qualified. Nothing was changed, so it is qualified again on the branch as it now is, here, within the same budget, rather than handed back.
  for (let again = 0; answer.state === "held" && answer.moved === true && again < QUALIFY_AGAIN; again += 1) {
    const now = headOf(root, step)
    if (now === null || now === before) break
    const theirs = treeEntries(root, now, relPaths, step)
    const overtaken = theirs === null || !sameEntries(theirs, before === "" ? [] : treeEntries(root, before, relPaths, step))
    const inHead = sameEntries(theirs, expected)
    // A repair must still compare against the last safe parent. Naming the winning commit would let the repair overwrite it.
    if (overtaken && !inHead) return { ...failed("nothing was committed: another commit changed these paths first", false), overtaken }
    before = now
    if (inHead) return { ...failed("nothing to commit: HEAD already holds these paths as the index does", false), inHead }
    answer = commitCaptured({ root, paths: relPaths, wanted: expected, head: before, branch, message, spawnGit, env: { ...process.env, [TOOL_COMMIT_ENV]: "1" }, toolCommit: true, deadline, backgroundPostCommit: isRealGit(spawnGit) })
  }
  if (answer.state === "finished") {
    recordToolCommit(root, process.env, answer.commit)
    return { ok: true, stderr: "", commit: answer.commit }
  }
  return failed(answer.reason, answer.commit !== undefined, answer.commit)
}

/** The empty tree's object id for this repository (its own hash algorithm), or null when Git could not say. A read. */
function emptyTree(root, spawnGit) {
  const result = run(spawnGit, root, ["mktree"], { input: "" })
  return result?.status === 0 ? String(result.stdout).trim() : null
}

/**
 * The real index's staged entry for one path (`<mode> <sha> <stage>\t<path>`, or `""` when the index holds no entry there), or
 * `null` when Git could not read the index. A read; literal pathspec, index only, never the file's bytes.
 */
function indexEntryOf(root, rel, spawnGit) {
  const listed = run(spawnGit, root, ["--literal-pathspecs", "ls-files", "-s", "--", rel])
  return listed?.status === 0 ? String(listed.stdout) : null
}

/** `<mode> <sha>` of a `git ls-files -s` entry (`indexEntryOf`), or `""` when the path is absent (the empty entry). Index stage ignored. */
function indexModeBlob(entry) {
  if (entry === "") return ""
  const [mode, sha] = entry.split("\t")[0].split(" ")
  return `${mode} ${sha}`
}

/**
 * The first parent of `commit`'s `<mode> <sha>` for one path `rel`, `""` when the parent (or a root commit with no parent) has no such
 * path, or `null` when Git could not read it. The parent is read from the commit itself, so it does not depend on the caller's `head`.
 * Reads only; literal pathspec.
 */
function parentEntryOf(root, rel, commit, spawnGit) {
  const parents = run(spawnGit, root, ["rev-list", "--parents", "-n", "1", commit])
  if (parents?.status !== 0) return null
  const ids = String(parents.stdout).trim().split(/\s+/u)
  if (ids.length <= 1) return "" // a root commit: the path is absent in its (empty) parent
  const listed = run(spawnGit, root, ["--literal-pathspecs", "ls-tree", ids[1], "--", rel])
  if (listed?.status !== 0) return null
  const line = String(listed.stdout).split("\n").filter(Boolean)[0]
  if (line === undefined) return ""
  const [mode, , sha] = line.split("\t")[0].split(" ")
  return `${mode} ${sha}`
}

/**
 * Move the real index for the one path `newCommit` changed from its parent up to `newCommit`'s version, so the committed file
 * does not keep reading as a staged change and block a same-session archive — `commitIndexPaths` commits through a private index
 * and leaves the real index untouched. `read-tree -m <parent> <newCommit>` is a two-way merge Git refuses if the index diverged
 * from the parent at any changed path (another writer staged that path, its mode included), so a concurrent stage is never
 * overwritten and the index is left for archive to refuse. `-i` leaves the working tree, and because the merge reads trees, no
 * on-disk line is ever re-added. `--refresh` (no path, so it still never re-adds from disk) then restores stat for entries that
 * match the working tree and leaves one that differs — a line appended after the commit — as its own change.
 *
 * The base is read with `rev-list --parents -n 1 <newCommit>`, which lists the commit and its parents in one read. Only a commit
 * Git confirms has no parents is a root commit merged against the empty tree; a lookup that fails (Git could not read the commit)
 * leaves the index untouched, never falling back to the empty tree — doing so would let the two-way merge drop a staged deletion
 * of some other file. Never throws.
 */
export function refreshIndexEntry(root, newCommit, spawnGit) {
  const parents = run(spawnGit, root, ["rev-list", "--parents", "-n", "1", newCommit])
  if (parents?.status !== 0) return
  const ids = String(parents.stdout).trim().split(/\s+/u)
  const base = ids.length > 1 ? ids[1] : emptyTree(root, spawnGit)
  if (base === null) return
  const merged = run(spawnGit, root, ["read-tree", "-i", "-m", base, newCommit])
  if (merged?.status !== 0) return
  run(spawnGit, root, ["update-index", "-q", "--refresh"])
}

/**
 * Commit exactly `content` at one file `rel` (relative to `root`), on the HEAD it is told to (`head`, so the commit is parented
 * on exactly the commit its content was read from and a later commit of `rel` is never undone) and by one compare-and-swap, never
 * what the working tree or the index holds there. It writes `content` as a blob through `hash-object` (with `--path` so the
 * path's clean filter and line-ending rules apply, matching what `git add` would store) under `mode` (HEAD's own mode for the
 * file, kept), and commits that blob with the same private-index core `commitIndexPaths` uses, so the detached-HEAD refusal, the
 * index-lock waits and the read-back after a timeout all apply. A later edit to the working-tree file — by this process or
 * another writer, before or after this call — can never ride along, and shows as its own change for archive to refuse. On a
 * confirmed commit it refreshes the real index entry so the clean file can still archive this session. Returns
 * `commitIndexPaths`'s `{ ok, ... }`, with `readback: "unknown"` when a cut-off branch update leaves the outcome uncertain.
 * Never throws on a Git failure.
 */
export function commitFileContent(root, rel, content, message, spawnGit, stateBranch, { mode = "100644", head } = {}) {
  const blob = spawnGit("git", ["-C", root, "hash-object", "-w", "--path", rel, "--stdin"], { input: content, encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  const sha = blob?.status === 0 ? String(blob.stdout).trim() : ""
  if (sha === "") return { ok: false, stderr: `git hash-object could not write the log blob: ${blob?.stderr ?? "no output"}`, readback: "absent" }
  // R6.2 (#3460): `--path` applies this path's clean filter (working-tree-encoding, eol) to `content`. But `content` already holds HEAD's
  // stored blob bytes for the earlier entries, so a working-tree-encoding — or a stored CRLF under eol=crlf — would be converted a second
  // time, rewriting those earlier bytes in the new commit (café's `c3 a9` → `c3 83 c2 a9`). Hash the same bytes without `--path` and commit
  // only on positive proof the filter is a no-op: a successful hash that equals the `--path` id. Anything else — the ids differ (the filter
  // transforms our bytes), the second hash fails, or it times out — declines before advancing the branch and leaves the entry queued for a
  // later session, rather than risk committing corrupted history on an unproven check. A plain log (no filter, or only CRLF the content does
  // not contain) hashes the same both ways and still commits.
  const verbatim = spawnGit("git", ["-C", root, "hash-object", "--stdin"], { input: content, encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS })
  if (!(verbatim?.status === 0 && String(verbatim.stdout).trim() === sha)) {
    return { ok: false, stderr: "could not prove the path's clean filter leaves the earlier log bytes unchanged; left queued for a later session", readback: "absent" }
  }
  const entries = [{ mode, sha, stage: "0", path: rel }]
  // The path's real-index entry just before the compare-and-swap moves the branch. commitIndexPaths uses a private index and never
  // touches the real one, so this is the baseline the refresh below is safe to fast-forward from.
  const priorEntry = indexEntryOf(root, rel, spawnGit)
  const answer = commitIndexPaths(root, [rel], entries, message, spawnGit, stateBranch, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head })
  // R4.2 (#3460): refresh the real index only when the path's index entry just before the ref moved matched the commit's parent — both
  // absent, or the same mode and blob. refreshIndexEntry's two-way merge (`read-tree -m <parent> <commit>`) resolves a path that is
  // nothing in the index and nothing in the parent to "use the commit", so a deletion of a NEW log (one the parent lacks) staged in that
  // window would be undone. When the index already diverged from the parent — a new log someone staged, a staged deletion — the merge is
  // not safe to run, so it is skipped and that staged state stands for archive to refuse. A log staged with exactly what we committed
  // matches the parent only when the parent already held it (a tracked log); a new log staged with our content differs from the (absent)
  // parent, so the refresh is skipped, but the index already holds our blob, so the folder is clean without it. The second read
  // (`nowEntry === priorEntry`) is kept, so a concurrent change between the reads still skips the refresh. Known limit (#3460 R5.4): if
  // another writer stages a new log and then removes it from the index before this refresh runs, Desk cannot tell that from a log that was
  // never staged — the refresh adds the log and archive can then succeed. A single staged deletion is kept.
  if (answer.ok && priorEntry !== null) {
    const nowEntry = indexEntryOf(root, rel, spawnGit) // null (an unreadable index) is never === priorEntry, so the refresh is skipped then too
    const parentEntry = parentEntryOf(root, rel, answer.commit, spawnGit)
    if (nowEntry === priorEntry && parentEntry !== null && indexModeBlob(priorEntry) === parentEntry) refreshIndexEntry(root, answer.commit, spawnGit)
  }
  // R4.1 (#3460): recovery proves the log landed from this id, so return it as `commit_id`. It is the created commit even when the ref
  // update was cut off ("unknown"); absent only on a clean failure. The rest of the result is unchanged for every other caller.
  const { commit, ...result } = answer
  return commit === undefined ? result : { ...result, commit_id: commit }
}

/**
 * `git add` exactly `relPaths` (relative to `root`); `all: true` adds `-A`, so a deletion in the working tree is staged too,
 * still only at those paths. Returns `{ ok, stderr }`; never throws on a Git failure. A call that runs past `COMMIT_RETRY_TIMEOUT_MS` is
 * killed and reported as `{ ok: false, stderr: "timeout" }`.
 */
export function stagePaths(root, relPaths, spawnGit, stateBranch, { all = false, pattern = false } = {}) {
  const refusal = commitBranchRefusal(root, spawnGit, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal }
  const deadline = Date.now() + LOCK_WAIT_MS
  if (!yieldsGitLock()) {
    while (indexLockHeld(root, spawnGit) && Date.now() < deadline) sleepSync(LOCK_RETRY_MS)
  }
  // `--sparse` stages a path a sparse checkout leaves out, such as a screenshot added in a hosted desk that excludes media; on a full checkout it
  // changes nothing, and with `-A` it never stages a left-out file as deleted.
  // A card's own path is taken literally so an `[ab]` name never stages another card; a pattern someone typed into desk_save stays a pattern (#3460/#2680).
  const add = () => run(spawnGit, root, ["add", "--sparse", ...(all ? ["-A"] : []), "--", ...(pattern ? relPaths : literal(relPaths))], { timeout: COMMIT_RETRY_TIMEOUT_MS })
  let result = add()
  // A writer can take the lock between the check above and the add. `git add` takes the index lock before it reads or filters anything, so an
  // add refused for the lock did nothing: when nothing is staged at these paths it is run again, within the same wait. A refusal that may have
  // landed (something is staged, or Git cannot say) is never redispatched, and any other failure is final.
  while (!yieldsGitLock() && !result?.error && lockHeld(result) && Date.now() < deadline && stagedChanges(root, relPaths, spawnGit)?.length === 0) {
    sleepSync(LOCK_RETRY_MS)
    result = add()
  }
  if (timedOut(result)) return { ok: false, stderr: "timeout" }
  return { ok: result.status === 0, stderr: result.stderr }
}

// A sparse-checkout pattern that matches every file under one folder, with Git's pattern characters escaped. `/dir/` alone would not: an exclusion
// such as `!*.png` matches the file itself, so it wins over a pattern that only matches its folder.
const folderPattern = (rel) => `/${rel.split(path.sep).join("/").replace(/[\\*?[\]!#]/gu, "\\$&").replace(/ $/u, "\\ ")}/**`

/**
 * On a non-cone sparse checkout (a hosted desk leaves media out), brings `dirs` (absolute, under `root`) wholly into the checkout, left-out files
 * included, until `releaseFromCheckout` takes them out again: a tool that hashes, moves and stages a whole folder then sees what Git holds there. Git
 * fetches a partial clone's missing blobs as it writes them. Returns the patterns it added: none on a full or cone-mode checkout, or when Git or the
 * pattern file cannot be read, and then the tool runs as before. Never throws. The pattern file is read and rewritten in one synchronous step, so
 * writers in other processes can only lose an added line in that instant; the cost is disk (a folder stays on disk until the gateway's next
 * start sets the patterns again), never a commit.
 */
export function includeInCheckout(root, dirs, spawnGit) {
  try {
    const file = sparsePatternFile(root, spawnGit)
    const top = file === null ? null : run(spawnGit, root, ["rev-parse", "--show-toplevel"])
    if (top === null || top.status !== 0) return []
    const physical = realpathSync(root)
    const added = dirs.map((dir) => folderPattern(path.relative(String(top.stdout).trim(), path.join(physical, path.relative(root, dir)))))
    writeFileSync(file, `${readFileSync(file, "utf8").replace(/\n?$/u, "\n")}${added.join("\n")}\n`)
    run(spawnGit, root, ["sparse-checkout", "reapply"])
    return added
  } catch {
    return []
  }
}

/** Takes the patterns `includeInCheckout` added back out, so the folders' left-out files leave the disk again. A no-op with none; never throws. */
export function releaseFromCheckout(root, added, spawnGit) {
  try {
    const file = added.length === 0 ? null : sparsePatternFile(root, spawnGit)
    if (file === null) return
    const lines = readFileSync(file, "utf8").split("\n")
    for (const pattern of added) {
      const at = lines.lastIndexOf(pattern)
      if (at !== -1) lines.splice(at, 1)
    }
    writeFileSync(file, lines.join("\n"))
    run(spawnGit, root, ["sparse-checkout", "reapply"])
  } catch {
    // The folders stay on disk until the patterns are next set; nothing else depends on this.
  }
}

// The sparse-checkout pattern file of the checkout at `root` when non-cone sparse checkout is on, or null.
function sparsePatternFile(root, spawnGit) {
  if (isRealGit(spawnGit) && !process.env.GIT_DIR && !process.env.GIT_COMMON_DIR && !process.env.GIT_WORK_TREE && !hasGitDir(root)) return null
  if (String(run(spawnGit, root, ["config", "--get", "core.sparseCheckout"]).stdout).trim() !== "true") return null
  // A cone-mode checkout takes folder patterns only; this one's own `/dir/**` lines would turn cone matching off.
  if (String(run(spawnGit, root, ["config", "--get", "core.sparseCheckoutCone"]).stdout).trim() !== "false") return null
  const file = String(run(spawnGit, root, ["rev-parse", "--path-format=absolute", "--git-path", "info/sparse-checkout"]).stdout).trim()
  return file !== "" && existsSync(file) ? file : null
}

/**
 * What `git commit -- <relPaths>` is about to commit, captured before it is dispatched (R4, 0972 on #625): the index entries at those paths, as sorted
 * `mode sha\tpath` lines, when the working tree there matches the index (the case for every Desk caller, which stages first). Null when it does not or
 * Git cannot say: then the commit would take working-tree bytes this read did not hash, so a read-back can never call it committed. Reads only.
 */
function capturedPaths(root, relPaths, spawnGit, entries, { pattern }) {
  if (entries === null || entries.some((entry) => entry.stage !== "0")) return null
  const differs = run(spawnGit, root, ["diff", "--quiet", "--", ...(pattern ? relPaths : literal(relPaths))])
  return differs?.status === 0 ? entryLines(entries) : null
}

// A path written the way the index spells it (no `./`, no `..`, not absolute): the private-index commit matches paths by that spelling.
const plainRelative = (p) => !path.isAbsolute(p) && path.posix.normalize(p) === p && !p.startsWith("../") && p !== "." && !p.includes("\\")

/**
 * The nearest ancestor of `root` under which every path in `relPaths` is index-spelled (plainRelative), with the paths rebased to it:
 * `{ root, relPaths }`. Null when a path has no such spelling, such as the folder itself. A status change saves the card and its
 * track card (`../track.md`); from the card folder that sibling is not index-spelled, so the id-returning fast path would be skipped and
 * the commit would return no id (#3460). Re-rooting to the shared ancestor (here the track folder) keeps the exact same files and index
 * entries and lets the fast path return the commit's id. `root` stays in the same repository, so the branch and HEAD read at the caller's
 * own `root` still apply.
 */
function fastRoot(root, relPaths) {
  const up = Math.max(...relPaths.map((p) => /^(?:\.\.\/)*/u.exec(path.posix.normalize(p))[0].length / 3))
  const base = up === 0 ? root : path.resolve(root, "../".repeat(up))
  const rebased = relPaths.map((p) => path.relative(base, path.resolve(root, p)).split(path.sep).join("/"))
  return rebased.every(plainRelative) ? { root: base, relPaths: rebased } : null
}

/**
 * `git commit` exactly `relPaths` (relative to `root`) with `message`, never
 * `-a`/`-A` and never a pattern: the pathspec after `--` names precisely the
 * paths this call commits, so a path another process staged in the same
 * index in the meantime is left staged and untouched, not swept into this
 * commit. Returns `{ ok, stderr }`; never throws on a Git failure. A call
 * that runs past `GIT_TIMEOUT_MS` (a hung commit hook, most often) is killed
 * and reported as `{ ok: false, stderr: "timeout" }`. `keepNewer` names the cards whose newer published version is kept (`publishCardCommit`).
 * `captured` (typed path to its `capturedChanges`) marks the paths as typed by someone, so a pattern stays a pattern, and publication sends exactly
 * those staged files. `deletions` commits a path the index no longer holds on the private index too, so a move's commit returns its id.
 */
export function commitPaths(root, relPaths, message, spawnGit, stateBranch, { keepLocal = false, keepNewer = [], again = 0, captured = null, deletions = false } = {}) {
  const pattern = captured !== null
  // Index counts cannot distinguish deliberate deletions from damage. Publication builds from the target tree and
  // checks every change against relPaths; local commits also start from HEAD, not from unrelated index entries.
  // A checkout on another branch (a worktree) publishes the commit to the remote's default branch instead of committing on its own branch.
  if (typeof stateBranch !== "string") {
    const target = defaultBranchForPublication(root, spawnGit)
    if (target !== null) {
      return publishCardCommit({ root, relPaths: pattern ? publicationPaths(root, relPaths, captured) : relPaths, message, defaultBranch: target, spawnGit, keepLocal, keepNewer, captured: pattern ? relPaths.flatMap((p) => captured.get(p)) : [] })
    }
  }
  const refusal = commitBranchRefusal(root, spawnGit, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal, readback: "absent" }
  const before = headOf(root, spawnGit)
  const branch = branchOf(root, spawnGit)
  const entries = indexEntries(root, relPaths, spawnGit)
  const expected = capturedPaths(root, relPaths, spawnGit, entries, { pattern })
  // A real run whose paths are staged and clean commits on a private index with the post-commit hook (Git LFS's whole-tree walk) detached, so a save on a big repository returns at once.
  // A `../track.md` sibling in `relPaths` (a status change saves the track card with the card) is not index-spelled from `root`, so the fast
  // path commits from the shared ancestor where both are — keeping the same files and index entries and returning the commit's id (#3460).
  const fast = spawnGit === spawnSync ? fastRoot(root, relPaths) : null
  if (fast !== null) {
    const fastEntries = fast.root === root ? entries : indexEntries(fast.root, fast.relPaths, spawnGit)
    const fastExpected = fast.root === root ? expected : capturedPaths(fast.root, fast.relPaths, spawnGit, fastEntries, { pattern })
    // Only when every path is one file the index holds, or a deletion the caller names: a folder keeps the commit it always had.
    if (fastExpected !== null && fastEntries !== null && fast.relPaths.every((p) => fastEntries.some((entry) => entry.path === p) || (deletions && !fastEntries.some((entry) => entry.path.startsWith(`${p}/`))))) {
      const answer = commitIndexPaths(fast.root, fast.relPaths, fastEntries, message, spawnGit, stateBranch, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head: before })
      if (answer.overtaken && again < QUALIFY_AGAIN) return commitPaths(root, relPaths, message, spawnGit, stateBranch, { again: again + 1, captured, deletions })
      // commitIndexPaths carries the commit id it made; return it on success so task.js's desk_commit is that commit, not whatever HEAD
      // holds when task.js reads it (a branch switched in between would otherwise hand back another commit's id) (#3460). A failure strips it.
      const { commit, ...result } = answer
      return answer.ok ? answer : result
    }
  }
  // The desk's own pre-commit hook (`desk/card-commit-guard.js`) prints a note on a commit that changes a task card unless Desk is the one committing:
  // this is Desk's commit path, so it says so for the git call (and only for that call).
  const env = { ...process.env, [TOOL_COMMIT_ENV]: "1" }
  // A card's own path is taken literally so an `[ab]` name never commits another card; a pattern someone typed into desk_save stays a pattern (#3460/#2680).
  const commitSpec = pattern ? relPaths : literal(relPaths)
  let result = run(spawnGit, root, ["commit", "-m", message, "--", ...commitSpec], { env })
  // Git takes the index lock before any hook runs, so a commit refused for it did nothing and is made again.
  const lockDeadline = Date.now() + (yieldsGitLock() ? 0 : LOCK_WAIT_MS)
  while (!result.error && result.status !== 0 && INDEX_LOCK_HELD.test(String(result.stderr)) && Date.now() < lockDeadline) {
    sleepSync(LOCK_RETRY_MS)
    result = run(spawnGit, root, ["commit", "-m", message, "--", ...commitSpec], { env })
  }
  let retried = false
  // A commit cut off by the clock on a slow machine is read back, and when it did not land it is run once more with room to finish, rather than handed back as a failure.
  if (timedOut(result) && readBackCommit(root, relPaths, message, before, expected, spawnGit, { pattern }).readback === "absent" && !indexLockHeld(root, spawnGit)) {
    result = run(spawnGit, root, ["commit", "-m", message, "--", ...commitSpec], { env, timeout: COMMIT_RETRY_TIMEOUT_MS })
    retried = true
  }
  if (!timedOut(result) && result.status === 0) {
    recordToolCommit(root)
    return { ok: true, stderr: result.stderr }
  }
  // A read-back-confirmed commit (`readback: "committed"`, `ok: true`) carries its id; return the answer whole so the caller (task.js's
  // `desk_commit`) names that commit rather than reading HEAD, which a branch switched in between would misreport (#3460). A failure carries no id.
  return afterFailedCommit(commitFailureReason(result, retried), root, relPaths, message, before, expected, spawnGit, branch, false, { pattern })
}
