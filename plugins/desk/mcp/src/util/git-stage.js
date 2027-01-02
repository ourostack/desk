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
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { branchLock, fastGitAnswer, hasGitDir, pullStarting, writeGitDir } from "../runtime/fast-refs.js"
import { REBASE_HELD, rebaseDir } from "./rebase.js"
import { GIT_MAX_OUTPUT, budgeted, commitCaptured, detailsAndPath, fitsCommandLine, inScope, operationAnswer, treeLines } from "./cas-commit.js"
import { clearDeadLock, deadLockClearsAt, deskLock, lockIndex, unlockIndex, unownedLockAdvice } from "./index-lock.js"
import { removeWithRetry } from "./remove-retry.js"
import { defaultBranchForPublication, publishCardCommit } from "./main-publish.js"
import { recordToolCommit } from "./tool-commits.js"
import { changedNames, readOnlyEnv, readsWorktreeNames } from "./read-only-git.js"

export { fitsCommandLine }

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

/** `from` without the chat IDs, which installed prepare-commit-msg hooks copy verbatim into the commit. */
export function withoutChatIds({ COPILOT_AGENT_SESSION_ID, AGENCY_SESSION_ID, ...from }) {
  return from
}
const commitEnvironment = () => ({ ...withoutChatIds(process.env), [TOOL_COMMIT_ENV]: "1" })

export const UNMERGED_HELD = "Check the card and index. Git left a conflict during the save, so Desk did not stage or commit it."

function rebasing(root) {
  const dir = writeGitDir(root)
  return rebaseDir(dir) || pullStarting(root, dir)
}

/**
 * Why Desk must not stage or commit in `root` right now, or null when it may. A detached HEAD is always refused. Beyond that, `stateBranch` says what the caller knows:
 * - a branch name: the checkout must be on it (the host configured a state branch);
 * - `null` or `undefined`: no state branch is configured. A checkout on another branch publishes through `util/main-publish.js`, so only the detached-HEAD rule applies here.
 * A Git read that cannot run (a status other than 0, or 1 for a detached HEAD) is not a refusal here: the stage or commit itself then fails and says why.
 */
export function commitBranchRefusal(root, spawnGit, stateBranch) {
  const head = run(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  if (rebasing(root)) return REBASE_HELD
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
// Git names the same lock when the directory isn't writable or the disk is full.
const INDEX_LOCK_EXISTS = /^fatal: Unable to create '(?:.*[/\\])?index\.lock': File exists\b\.?/mu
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

function run(spawnGit, root, args, { useFast = true, ...extra } = {}) {
  const fast = useFast && isRealGit(spawnGit) ? fastGitAnswer(root, args) : null
  if (fast !== null) return fast
  const timeout = extra.timeout ?? (spawnGit.budgeted ? COMMIT_RETRY_TIMEOUT_MS : GIT_TIMEOUT_MS)
  const once = (limit = timeout) => {
    const call = (argv, env) => spawnGit("git", ["-C", root, ...argv], { windowsHide: true, encoding: "utf8", maxBuffer: GIT_MAX_OUTPUT, ...extra, ...(env ? { env } : {}), timeout: limit })
    return readsWorktreeNames(args) ? changedNames(args, call) : call(args, args[0] === "diff" ? readOnlyEnv() : undefined)
  }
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

function indexLockPath(root, spawnGit) {
  const result = (isRealGit(spawnGit) ? fastGitAnswer(root, ["rev-parse", "--git-path", "index.lock"]) : null) ?? spawnGit("git", ["-C", root, "rev-parse", "--git-path", "index.lock"], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  const name = result.status === 0 && !result.error && result.stdout?.trim()
  return name ? path.resolve(root, name) : null
}

const indexOf = (lock) => lock.slice(0, -".lock".length)

/**
 * True when another process holds `root`'s index lock right now. False when Git cannot say.
 * A lock left by a Desk that died during a sync is cleared first, the way the next sync would. Any other lock is left alone.
 */
export function indexLockHeld(root, spawnGit, lock = indexLockPath(root, spawnGit)) {
  if (lock === null || !existsSync(lock)) return false
  clearDeadLock((args, _timeout, env) => spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: { ...process.env, ...env } }), indexOf(lock))
  return existsSync(lock)
}

function waitForIndex(root, spawnGit, deadline, lock) {
  while (indexLockHeld(root, spawnGit, lock)) {
    if (Date.now() >= deadline) return false
    sleepSync(LOCK_RETRY_MS)
  }
  return true
}

// A repair moves HEAD before installing its prepared index. Until then even a
// read of what's staged can mistake the old index for edits to the new HEAD.
export function saveIndexRefusal(root, spawnGit, lock = indexLockPath(root, spawnGit)) {
  if (lock === null) return { reason: "Git did not locate the index lock, so Desk committed nothing. Run git rev-parse --git-path index.lock in the checkout and report its output." }
  if (waitForIndex(root, spawnGit, Date.now() + (yieldsGitLock() ? 0 : LOCK_WAIT_MS), lock)) return null
  return indexRefusal(root, lock)
}

function indexRefusal(root, lock, reason = `Desk could not use the index because of '${lock}': File exists. Nothing was committed.`) {
  const index = indexOf(lock)
  const held = deskLock(index)
  const advice = held ? `The lock names Desk process ${held.pid}. Leave it in place.` : unownedLockAdvice(index)
  return { reason: withBranchLockNamed(root, advice ? `${reason.trim()}\n${advice}` : reason), clearsAt: deadLockClearsAt(index) }
}

/**
 * `stderr` from a save a lock refused, with each lock that is there named, and what to do about it. A busy `index.lock` goes by itself; a branch lock
 * that Desk can't trace to a dead Desk may stay until a person moves it, and nothing is committed until then (#4088).
 */
export function withLocksNamed(root, stderr, spawnGit) {
  if (!LOCK_HELD.test(String(stderr))) return stderr
  const index = indexLockPath(root, spawnGit)
  const advice = index === null ? null : unownedLockAdvice(indexOf(index))
  return withBranchLockNamed(root, advice === null ? stderr : `${String(stderr).trim()}\n${advice}`)
}

function withBranchLockNamed(root, stderr) {
  const found = branchLock(root)
  if (found === null) return stderr
  const next = found.holder === null
    ? "Desk can't tell that whoever made it has finished, so it left it alone. If no Git or Desk is using this checkout, move that file out of the .git folder and save again."
    : `Desk process ${found.holder} took it, and a process with that number is still running, so wait a few seconds and save again. If the lock stays, look up the command process ${found.holder} was started with: if it is Desk's, leave the file there, and if it is anything else, that number was reused, so move the file out of the .git folder.`
  return `${String(stderr).trim()}\nThe branch is locked by '${found.lock}', last changed at ${found.at.toISOString()}, so nothing can be committed until it goes. ${next}`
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

/** Distinguishes a confirmed non-repository from a query that could not answer. */
export function gitRepositoryState(root, spawnGit) {
  let result
  try {
    result = run(spawnGit, root, ["rev-parse", "--is-inside-work-tree"], { useFast: false, env: { ...process.env, LC_ALL: "C", LANGUAGE: "" } })
  } catch (error) {
    result = { error }
  }
  const stdout = String(result?.stdout ?? "").trim()
  const stderr = String(result?.stderr ?? "").trim()
  if (!result?.error && !result?.signal) {
    if (result?.status === 0 && stdout === "true") return { state: "git" }
    if (result?.status === 0 && stdout === "false") return { state: "not_git" }
    if (result?.status === 128 && /^fatal: not a git repository(?:(?: \(or any of the parent directories\))?:| \(or any parent up to mount point [^\r\n]+\)(?:\r?\n|$))/u.test(stderr) && !process.env.GIT_DIR) {
      try {
        if (!hasRepositoryEntry(root)) return { state: "not_git" }
      } catch (error) {
        result = { error }
      }
    }
  }
  const detail = result?.error
    ? `${result.error.code ? `${result.error.code}: ` : ""}${result.error.message || "Git process failed"}`
    : result?.signal ? `Git was terminated by signal ${result.signal}`
      : stderr || (result?.status === 0 ? `unexpected answer ${JSON.stringify(stdout)}` : `Git exited with status ${result?.status ?? "none"} without stderr`)
  return { state: "unreadable", reason: `git could not tell whether this desk is a repository: ${detail}; Desk committed nothing. Preserve the files on disk and read back with commit.route_around.steps step 1, then report the Git output.` }
}

// A broken gitfile or HEAD can make Git's non-repository diagnostic describe a damaged repository instead.
function hasRepositoryEntry(root) {
  let directory = path.resolve(root)
  for (;;) {
    if (lstatSync(path.join(directory, ".git"), { throwIfNoEntry: false }) !== undefined) return true
    const parent = path.dirname(directory)
    if (parent === directory) return false
    directory = parent
  }
}

/**
 * True when any of `relPaths` (relative to `root`) holds unstaged changes to a
 * tracked file (`git diff --name-only`) or an untracked, non-ignored file
 * (`git ls-files --others --exclude-standard`). A failing Git command counts
 * as unstaged work, so a caller refusing on it fails safe.
 */
export function hasUnstagedWork(root, relPaths, spawnGit) {
  for (const args of [
    ["diff", "--name-only", "--", ...relPaths],
    ["ls-files", "--others", "--exclude-standard", "--", ...relPaths],
  ]) {
    const result = run(spawnGit, root, args)
    if (result.status !== 0 || result.stdout.trim() !== "") return true
  }
  return false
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
  return run(spawnGit, root, ["diff", "--cached", "--quiet", "--", ...relPaths]).status === 0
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
  const result = run(spawnGit, root, ["ls-files", "-u", "--", ...relPaths])
  return result.status === 0 && result.stdout.trim() !== ""
}

/**
 * What is staged at `relPaths`, with renames detected: `[{ status, paths }]`, where `status` is git's letter plus a rename's similarity (`R100`, `D`, `A`, `M`)
 * and `paths` is the old and new path of a rename or the one path otherwise. Returns `null` when Git fails, so a caller refusing on it fails safe. `against` compares with that commit or tree instead of HEAD.
 */
export function stagedChanges(root, relPaths, spawnGit, against = null) {
  const result = run(spawnGit, root, ["diff", "--cached", "--no-relative", "-M", "--name-status", "-z", ...(against === null ? [] : [against]), "--", ...relPaths])
  if (result.status !== 0) return null
  const fields = result.stdout.split("\0")
  const changes = []
  for (let i = 0; i < fields.length && fields[i] !== ""; ) {
    const status = fields[i]
    const count = status.startsWith("R") || status.startsWith("C") ? 2 : 1
    changes.push({ status, paths: fields.slice(i + 1, i + 1 + count) })
    i += 1 + count
  }
  return changes
}

/**
 * What is staged at `relPaths`, all read together so an exclusion applies to every one of them: `[{ path, entry }]`, with `path` from the repository's
 * top and `entry` as `mode sha`, or `""` for a deletion. A rename is its deletion and its addition. Null when Git fails. `against` compares with that commit or tree instead of HEAD.
 */
export function stagedEntries(root, relPaths, spawnGit, against = null) {
  const result = run(spawnGit, root, ["diff", "--cached", "--no-relative", "--raw", "--no-abbrev", "--no-renames", "-z", ...(against === null ? [] : [against]), "--", ...relPaths])
  if (result.error || result.status !== 0) return null
  const fields = result.stdout.split("\0")
  const entries = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , sha, status] = fields[i].split(" ")
    entries.push({ path: fields[i + 1], entry: status === "D" ? "" : `${mode} ${sha}` })
  }
  return entries
}

/**
 * What this call has to commit at `relPaths` (`staged`, as `stagedEntries`) and everything staged in the repository (`everything`, as `stagedChanges`), when HEAD was
 * `base` as the call began (`""` for unborn). Another session's commit can land in between. A file this index still holds as `base` did is then that session's change
 * alone, and one HEAD already holds as this index does is already committed, so neither is this call's, and a rename with one such side is only its other side. `against`, there only when HEAD has moved, is `base` as Git can compare it. Null when Git fails.
 */
export function stagedSince(root, relPaths, base, spawnGit) {
  const staged = stagedEntries(root, relPaths, spawnGit)
  const everything = staged === null ? null : stagedChanges(root, [], spawnGit)
  const now = everything === null ? null : headOf(root, spawnGit)
  if (now === null) return null
  if (now === base) return { staged, everything }
  const against = base === "" ? emptyTree(root, spawnGit) : base
  const since = against === null ? null : stagedEntries(root, relPaths, spawnGit, against)
  const all = since === null ? null : stagedChanges(root, [], spawnGit, against)
  if (all === null) return null
  // The entries stay as first read: read again now, the index can already hold that session's version.
  const changed = new Set(since.map((change) => change.path))
  const uncommitted = new Set(everything.flatMap((change) => change.paths))
  return { staged: staged.filter((change) => changed.has(change.path)), everything: all.flatMap((change) => ownSides(change, uncommitted)), against }
}

function ownSides(change, uncommitted) {
  const own = change.paths.filter((file) => uncommitted.has(file))
  if (own.length === change.paths.length) return [change]
  return own.map((file) => ({ status: file === change.paths[0] ? "D" : "A", paths: [file] }))
}

/** The tree with nothing in it, which stands for an unborn branch where Git needs something to compare with, or null when Git fails. */
export function emptyTree(root, spawnGit) {
  const made = run(spawnGit, root, ["mktree"], { input: "" })
  return made.error || made.status !== 0 ? null : String(made.stdout).trim()
}

/** The files at `relPaths` that `git add` would stage, from the repository's top (`prefix` is `root` there), or null when Git fails. A submodule's own dirty files are left out: this repository can't stage them. `submodules: false` leaves submodules out altogether. */
export function unstagedFiles(root, prefix, relPaths, spawnGit, { submodules = true } = {}) {
  const tracked = run(spawnGit, root, ["diff", "--name-only", "--no-relative", "-z", `--ignore-submodules=${submodules ? "dirty" : "all"}`, "--", ...relPaths])
  const untracked = run(spawnGit, root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...relPaths])
  if ([tracked, untracked].some((result) => result.error || result.status !== 0)) return null
  return [...nulList(tracked), ...nulList(untracked).map((file) => prefix + file)]
}

/** Where `root` is in its repository: `""` at the top, else its folder with a trailing `/`. Null when Git cannot say. */
export function repositoryPrefix(root, spawnGit) {
  const result = run(spawnGit, root, ["rev-parse", "--show-prefix"])
  return result.error || result.status !== 0 ? null : result.stdout.replace(/\r?\n$/u, "")
}

/** The index entries at exactly `relPaths`: `[{ mode, sha, stage, path }]`, or `null` when Git fails. A path the index does not hold has no entry. */
export function indexEntries(root, relPaths, spawnGit) {
  return entriesAt(root, relPaths, spawnGit)
}

/** `indexEntries` for `files` by name, however many there are and whatever is in their names. */
function indexFiles(root, files, spawnGit) {
  if (fitsCommandLine(files)) return entriesAt(root, files.map(literalPath), spawnGit)
  const wanted = new Set(files)
  return entriesAt(root, [], spawnGit)?.filter((entry) => wanted.has(entry.path))
}

function entriesAt(root, specs, spawnGit) {
  const result = run(spawnGit, root, ["ls-files", "-s", "-z", "--", ...specs])
  if (result.error || result.status !== 0) return null
  return result.stdout.split("\0").filter(Boolean).map((record) => {
    const [meta, entryPath] = detailsAndPath(record)
    const [mode, sha, stage] = meta.split(" ")
    return { mode, sha, stage, path: entryPath }
  })
}

/**
 * Sets the index to exactly `entries` (`[{ mode, sha, path }]`, with a `stage` above 0 for a file in conflict, paths from the checkout's top, which `root` must be) at their paths, never reading the files there.
 * A refusal for the index lock changed nothing, so it is tried again within the usual wait. True when Git took them.
 */
export function setIndexEntries(root, entries, spawnGit) {
  const input = entries.map(({ mode, sha, stage, path: file }) => `${mode} ${sha}${stage > 0 ? ` ${stage}` : ""}\t${file}\0`).join("")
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
export function headOf(root, spawnGit) {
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
  const tree = run(spawnGit, root, ["ls-tree", "-r", "-z", commit, "--", ...relPaths])
  if (tree?.status !== 0) return null
  return nulList(tree).map((record) => {
    const [meta, entryPath] = detailsAndPath(record)
    const [mode, , sha] = meta.split(" ")
    return `${mode} ${sha}\t${entryPath}`
  }).sort()
}

/**
 * Which of `relPaths` another commit changed between `base` and `now` (HEADs, `""` for unborn): committing over those would undo that commit. A folder counts every file in it,
 * and a file that commit put where one of `relPaths` needs a folder counts too. `expected` (`mode sha\tpath` lines, what this call would commit) leaves out a file that commit
 * left just so; null leaves out nothing. A file changed and then changed back counts when what this checkout holds, `held`, is a version those commits took back, or for any file when `held` is null.
 * Null when Git cannot say.
 */
export function changedBetween(root, relPaths, base, now, expected, spawnGit, { held: here = expected } = {}) {
  if (base === now) return []
  const [old, held] = [base, now].map((commit) => commit === "" ? [] : treeEntries(root, commit, relPaths, spawnGit))
  if (old === null || held === null) return null
  const byPath = (lines) => new Map(lines.map(detailsAndPath).map(([meta, file]) => [file, meta]))
  const [was, is, ours] = [old, held, expected ?? []].map(byPath)
  const changed = [...new Set([...was.keys(), ...is.keys()])].filter((file) => is.get(file) !== was.get(file) && (expected === null || is.get(file) !== ours.get(file)))
  const versions = versionsSince(root, relPaths.map(literalPath), base, now, spawnGit)
  if (versions === null) return null
  const holds = here === null ? null : byPath(here)
  for (const [file, left] of versions) {
    const before = was.get(file) ?? ""
    const own = holds?.get(file) ?? ""
    if ((is.get(file) ?? "") === before && [...left].some((version) => version !== before) && (holds === null || (own !== before && left.has(own)))) changed.push(file)
  }
  const blocking = filesInPlaceOfFolders(root, expected === null ? relPaths : [...ours.keys()], base, now, spawnGit)
  return blocking === null ? null : [...new Set([...changed, ...blocking])].sort()
}

/** Every version (`mode sha`, `""` for a deletion) that each commit between `base` and `now` left of the files at `specs` it changed, by path from `root`. `without` is a commit to leave out. Null when Git cannot say. */
export function versionsSince(root, specs, base, now, spawnGit, without) {
  const found = new Map()
  if (base === now) return found
  const commits = run(spawnGit, root, ["rev-list", base === "" ? now : `${base}..${now}`])
  if (commits.error || commits.status !== 0) return null
  // `git log` would follow the person's settings, which can put signatures among these lines.
  const shown = run(spawnGit, root, ["diff-tree", "--stdin", "-m", "-r", "--root", "--no-commit-id", ...RAW, "--", ...(fitsCommandLine(specs) ? specs : [])], { input: String(commits.stdout).split("\n").filter((commit) => commit !== without).join("\n") })
  if (shown.error || shown.status !== 0) return null
  for (const [file, { entry }] of rawChanges(shown.stdout)) found.set(file, (found.get(file) ?? new Set()).add(entry))
  if (fitsCommandLine(specs)) return found
  const wanted = new Set(specs)
  return new Map([...found].filter(([file]) => wanted.has(literalPath(file))))
}

const RAW = ["--raw", "--no-abbrev", "--no-renames", "--relative", "-z"]

/** `[path, { mode, entry }]` for each change in Git's `--raw -z` output, `entry` being `""` for a deletion. */
function rawChanges(stdout) {
  const fields = String(stdout).split("\0").filter((field) => field !== "")
  return fields.flatMap((field, i) => {
    if (i % 2 === 0) return []
    const [, mode, , sha, status] = fields[i - 1].split(" ")
    return [[field, { mode, entry: status === "D" ? "" : `${mode} ${sha}` }]]
  })
}

/**
 * Where each file at `listing` that a commit between `base` and `now` changed stands: `{ base, head, index, disk }`, each `mode sha`, `""` for no file, or null for something no commit holds, and `versions`, every version those commits left.
 * `flags` is there for a file changed here that Git was told not to look at: the options of `git update-index` that end it, each needing its own call.
 * `keptOut` names what is in the way of a file of theirs that isn't here: a folder at its place, a file where it needs a folder, or the file itself when an ignore rule keeps it from Git. Null when Git cannot say.
 */
export function standingSince(root, listing, base, now, spawnGit) {
  const versions = versionsSince(root, listing, base, now, spawnGit)
  if (versions === null || versions.size === 0) return versions
  const files = [...versions.keys()]
  const fits = fitsCommandLine(files)
  const specs = fits ? files.map(literalPath) : listing
  const trees = [base, now].map((commit) => commit === "" ? [] : treeEntries(root, commit, fits ? files : [], spawnGit))
  const indexed = entriesAt(root, specs, spawnGit)
  const [edited, others, untracked] = [["diff", ...RAW, "--", ...specs], ["ls-files", "--others", "-z", "--", ...specs], ["ls-files", "--others", "--exclude-standard", "-z", "--", ...specs]].map((args) => run(spawnGit, root, args))
  if (trees.includes(null) || indexed === null || [edited, others, untracked].some((result) => result.error || result.status !== 0)) return null
  const [was, is] = trees.map((lines) => new Map(lines.map(detailsAndPath).map(([meta, file]) => [file, meta])))
  const index = new Map(indexed.map((entry) => [entry.path, entry.stage === "0" ? `${entry.mode} ${entry.sha}` : null]))
  const changed = new Map(rawChanges(edited.stdout))
  const loose = new Set(nulList(others))
  const plain = new Set(nulList(untracked))
  const flags = unwatched(root, files, specs, spawnGit)
  if (flags === null) return null
  const mode = (file) => flags.has(file) ? (onDisk(root, file) && !folderAt(root, file, index.get(file)) ? index.get(file)?.split(" ")[0] : "") : changed.has(file) ? (changed.get(file).entry === "" ? "" : changed.get(file).mode) : !index.has(file) && loose.has(file) ? "100644" : undefined
  const hashes = diskHashes(root, files.filter((file) => mode(file)?.startsWith("100")), spawnGit)
  if (hashes === null) return null
  const kept = [...loose].filter((file) => !plain.has(file))
  return new Map(files.map((file) => {
    const left = versions.get(file)
    const sha = hashes.get(file)
    let disk = index.get(file) ?? (index.has(file) ? null : "")
    if (mode(file) === "") disk = ""
    else if (mode(file) !== undefined) disk = sha === undefined ? null : index.has(file) ? `${mode(file)} ${sha}` : [...left, was.get(file) ?? ""].find((version) => version.endsWith(` ${sha}`)) ?? null
    const standing = { base: was.get(file) ?? "", head: is.get(file) ?? "", index: index.has(file) ? index.get(file) : "", disk, versions: left }
    if (flags.has(file) && disk !== standing.index) standing.flags = flags.get(file)
    // Git replaces whatever is in the way of a file it restores, saved or not.
    if (standing.head !== "") {
      const inTheWay = standing.base === "" && !index.has(file) && kept.includes(file) && disk === null || folderAt(root, file, standing.head) ? file : fileAbove(root, file, base, spawnGit)
      if (inTheWay !== null) standing.keptOut = inTheWay
    }
    return [file, standing]
  }))
}

/** What is on disk at `absolute`, links not followed, or undefined for nothing, also when a folder on the way there is a file. */
export function entryOnDisk(absolute) {
  try {
    return lstatSync(absolute, { throwIfNoEntry: false })
  } catch (error) {
    if (error.code === "ENOTDIR") return undefined
    throw error
  }
}

const onDisk = (root, file) => entryOnDisk(path.join(root, file)) !== undefined

/** Whether a folder with anything in it is where the file `entry` (`mode sha`) belongs. A submodule is meant to be one. */
function folderAt(root, file, entry) {
  const absolute = path.join(root, file)
  return !entry?.startsWith("160000") && entryOnDisk(absolute)?.isDirectory() === true && readdirSync(absolute).length > 0
}

/** The files of `files` that Git was told not to look at, so it lists no change to them, each with the options of `git update-index` that end it. One a sparse checkout leaves off the disk is left out. Null when Git fails. */
export function unwatched(root, files, specs, spawnGit) {
  const listed = run(spawnGit, root, ["ls-files", "-v", "-z", "--", ...specs])
  if (listed.error || listed.status !== 0) return null
  const wanted = new Set(files)
  return new Map(nulList(listed).map((line) => [line.slice(2), line[0]])
    .filter(([file, tag]) => wanted.has(file) && /[a-zS]/u.test(tag) && (!/s/iu.test(tag) || onDisk(root, file)))
    .map(([file, tag]) => [file, [...(tag === "S" || tag === "s" ? ["--no-skip-worktree"] : []), ...(tag === "S" ? [] : ["--no-assume-unchanged"])]]))
}

/** The Git blob each of `files` would be stored as, read from disk. A file Git can't read has none. Null when Git can't place `root`. */
function diskHashes(root, files, spawnGit) {
  const found = new Map()
  const lines = files.filter((file) => !/["\r\n]/u.test(file) && entryOnDisk(path.join(root, file))?.isFile())
  if (lines.length === 0) return found
  // Git reads these names from the repository's top, wherever it was started.
  const prefix = repositoryPrefix(root, spawnGit)
  if (prefix === null) return null
  const hashed = run(spawnGit, root, ["hash-object", "--stdin-paths"], { input: lines.map((file) => `${prefix}${file}\n`).join("") })
  const shas = hashed.error || hashed.status !== 0 ? [] : String(hashed.stdout).trim().split(/\r?\n/u)
  if (shas.length === lines.length) lines.forEach((file, i) => found.set(file, shas[i]))
  return found
}

/** The file in this checkout, not held by `base` as it stands here, that is where `file` needs a folder, or null for none. */
function fileAbove(root, file, base, spawnGit) {
  for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
    const found = entryOnDisk(path.join(root, dir))
    if (found === undefined) continue
    if (found.isDirectory()) return null
    const saved = (base === "" ? [] : treeEntries(root, base, [dir], spawnGit) ?? []).map(detailsAndPath).find(([, held]) => held === dir)?.[0]
    if (saved === undefined) return dir
    const staged = entriesAt(root, [literalPath(dir)], spawnGit)?.find((entry) => entry.path === dir)
    const same = (staged === undefined || `${staged.mode} ${staged.sha}` === saved) && diskHashes(root, [dir], spawnGit)?.get(dir) === saved.split(" ")[1]
    return same ? null : dir
  }
  return null
}

/** The index entries at `name` whose text is neither on disk at their path nor held there by any commit HEAD has, as `{ path, sha }`. A nested repository keeps its own commits, so it isn't one. Null when Git cannot say. */
export function onlyStaged(root, name, spawnGit) {
  const [entries, held] = [entriesAt(root, [literalPath(name)], spawnGit), treeEntries(root, "HEAD", [name], spawnGit)]
  const hashes = entries && diskHashes(root, entries.map((entry) => entry.path), spawnGit)
  if ([entries, held, hashes].includes(null)) return null
  const saved = new Set(held)
  const left = entries.filter((entry) => entry.mode !== "160000" && !saved.has(`${entry.mode} ${entry.sha}\t${entry.path}`) && hashes.get(entry.path) !== entry.sha)
  if (left.length === 0) return left
  const versions = versionsSince(root, [literalPath(name)], "", "HEAD", spawnGit)
  return versions && left.filter((entry) => !versions.get(entry.path)?.has(`${entry.mode} ${entry.sha}`))
}

/** The folders of `files` that `now` holds as a file and `base` didn't, or null when Git cannot say. */
function filesInPlaceOfFolders(root, files, base, now, spawnGit) {
  const folders = new Set()
  for (const file of files) for (let dir = path.posix.dirname(file); dir !== "." && dir !== "/" && !dir.endsWith("..") && !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir)
  if (folders.size === 0) return []
  const wanted = [...folders]
  const [old, held] = [base, now].map((commit) => {
    if (commit === "") return []
    const listed = run(spawnGit, root, ["ls-tree", "-z", commit, "--", ...wanted])
    return listed.error || listed.status !== 0 ? null : nulList(listed).map(detailsAndPath).filter(([meta]) => !meta.includes(" tree ")).map(([, file]) => file)
  })
  return old === null || held === null ? null : held.filter((file) => folders.has(file) && !old.includes(file))
}

/** Index entries as sorted `mode sha\tpath` lines, to compare them. */
export const entryLines = (entries) => entries.map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`).sort()
const sameEntries = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Whether a commit of exactly `relPaths` with `message` landed after HEAD was `before` (`""` for unborn), and whether it is still in effect.
 * `expected` is what this call meant to commit at `relPaths`, captured before it was dispatched (sorted `mode sha\tpath` lines; null when it
 * could not be captured). Returns `{ readback, landed }`:
 * - `committed`: a new commit on HEAD has that message, changes only those paths and holds `expected` there, and HEAD holds `expected` there now;
 * - `absent`: HEAD has not moved, or no new commit touches those paths;
 * - `unknown` otherwise (including more than 50 new commits touching those paths, or a merge that itself changed them), and whenever Git cannot answer. When our commit landed but HEAD no longer holds it, `landed` names both
 *   (`{ commit, head }`): it happened, but it is not in effect, so nothing claims completion and nothing replays it. `others` is there when every
 *   new commit that touches these paths was read and none can be this call's: each has another message, or changes other files too. Reads only.
 */
function findLandedCommit(root, relPaths, message, before, expected, spawnGit) {
  const unknown = { readback: "unknown" }
  if (before === null) return unknown
  const after = headOf(root, spawnGit)
  if (after === null) return unknown
  if (after === before) return { readback: "absent" }
  if (after === "") return unknown
  // Only commits that touch these paths count toward the bound, so any number of unrelated commits (or a merge carrying none of them) cannot hide a landed change. `--full-history` keeps every side of a merge; `:(literal)` keeps a path with glob characters literal.
  // Too many paths for a command line: every new commit is read, and each one's files are matched here instead.
  const fits = fitsCommandLine(relPaths)
  const specs = fits ? relPaths.map((p) => `:(literal)${p}`) : []
  const scope = new Set(relPaths)
  const listed = run(spawnGit, root, ["rev-list", `--max-count=${READBACK_LIMIT + 1}`, "--full-history", before === "" ? after : `${before}..${after}`, "--", ...specs])
  if (listed?.status !== 0) return unknown
  const commits = String(listed.stdout).split("\n").map((line) => line.trim()).filter(Boolean)
  if (commits.length > READBACK_LIMIT) return unknown
  let others = true
  let touching = 0
  for (const commit of commits) {
    // `-m` diffs a merge against each parent, so a merge that itself changed these paths counts as touching them; it is then never ours (the whole-commit diff below is empty), and the answer stays unknown.
    const ours = run(spawnGit, root, ["diff-tree", "--root", "-m", "--no-commit-id", "-r", "--name-only", ...(fits ? [] : ["--relative"]), "-z", commit, "--", ...specs])
    // A listed commit that Git cannot show touching the paths is not ours to rule out: unknown, never absent.
    const inside = ours?.status === 0 ? nulList(ours).filter((file) => fits || inScope(scope, file)).length : 0
    if (inside === 0 && !fits && ours?.status === 0) continue
    if (inside === 0) return unknown
    touching += 1
    if (expected === null) return unknown
    const all = run(spawnGit, root, ["diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "-z", commit])
    const body = run(spawnGit, root, ["log", "-1", "--format=%B", commit])
    if (all?.status !== 0 || body?.status !== 0) return unknown
    if (nulList(all).length !== inside || cleanMessage(body.stdout) !== cleanMessage(message)) continue
    const held = treeEntries(root, commit, relPaths, spawnGit)
    if (held === null) return unknown
    if (!sameEntries(held, expected)) {
      others = false
      continue
    }
    const now = commit === after ? held : treeEntries(root, after, relPaths, spawnGit)
    if (now === null) return unknown
    return sameEntries(now, expected) ? { readback: "committed", commit } : { readback: "unknown", landed: { commit, head: after } }
  }
  if (touching === 0) return { readback: "absent" }
  return others ? { ...unknown, others } : unknown
}

export function readBackCommit(root, relPaths, message, before, expected, spawnGit) {
  const { readback, landed, others } = findLandedCommit(root, relPaths, message, before, expected, spawnGit)
  return { readback, ...(landed ? { landed } : {}), ...(others ? { others } : {}) }
}

// A failed commit call's answer: `ok` when the read-back finds it landed and in effect (`readback: "committed"`), so every caller schedules its push; otherwise the failure with its read-back.
// A failure also carries what the call meant to commit (`capture`: the HEAD and branch it read before dispatch and the captured entries),
// so its route can finish exactly that change and never whatever the paths hold later (R2, R3). No capture means no route may commit.
// `made` is set when the call is known to have made a commit object whose effect is uncertain (a branch update cut off, or a
// post-commit hook that moved HEAD): a read-back that finds nothing then says `unknown`, never `absent`.
// A read-back that could not answer is asked once more with three times the room each read had: on a slow machine the commit often did land, and "unknown" is only for a Git that still cannot say.
const patiently = (spawnGit) => (command, args, options) => spawnGit(command, args, { windowsHide: true, ...options, timeout: options.timeout * 3 })

function afterFailedCommit(why, root, relPaths, message, before, expected, spawnGit, branch, made = false) {
  const stderr = withLocksNamed(root, why, spawnGit)
  let answer = findLandedCommit(root, relPaths, message, before, expected, spawnGit)
  if (answer.readback === "unknown" && answer.landed === undefined) answer = findLandedCommit(root, relPaths, message, before, expected, patiently(spawnGit))
  const { readback, landed, commit } = answer
  if (readback === "committed") {
    recordToolCommit(root, process.env, commit)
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
 * is then older than what HEAD holds, and committing it would undo that commit. `theirs` names those files and `now` that HEAD. With `acceptSame`, a file that commit left exactly as captured here doesn't count. `asGitCommit` is `commitCaptured`'s.
 * `comparisonFailed` means Git couldn't say what changed. Never throws on a Git failure.
 */
export function commitIndexPaths(root, relPaths, entries, message, spawnGit, stateBranch, { budgetMs = GIT_TIMEOUT_MS, head, asGitCommit = false, acceptSame = false, checkIndex = false } = {}) {
  const deadline = { at: Date.now() + budgetMs }
  const step = budgeted(spawnGit, deadline)
  const refusal = commitBranchRefusal(root, step, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal, readback: "absent" }
  const base = head ?? headOf(root, step)
  let before = base
  // Keep the branch the caller checked. A switch after the refusal check must not authorize the new branch.
  const branch = stateBranch ?? branchOf(root, step)
  if (before === null || branch === null) return { ok: false, stderr: "Git could not read the branch and HEAD to commit on, so nothing was committed", readback: "absent" }
  // What this call means to commit is exactly `entries` at `relPaths`, and nothing at the paths the index does not hold.
  const expected = entryLines(entries)
  const failed = (reason, made) => {
    // Read-back uses the same budget. Its own timeout cannot turn a refusal into a queued save.
    const timedOut = !made && deadline.timedOut
    const answer = afterFailedCommit(reason, root, relPaths, message, before, expected, step, branch, made)
    if (timedOut && !answer.ok && !answer.landed) answer.timedOut = true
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
  const operation = operationAnswer(step, root, { asGitCommit })
  if (operation) return failed(operation.reason, false)
  // Like a move, hold the non-checkout Desk lock only across the ref update.
  // A check alone would let a repair start while Git prepares that update.
  let lockNote
  const withIndexLock = update => {
    const lock = indexLockPath(root, step)
    const blocked = saveIndexRefusal(root, step, lock)
    if (blocked) return { state: "held", blocked }
    const taken = lockIndex(indexOf(lock), "archiving in this checkout")
    if (taken === "held") return { state: "held", blocked: indexRefusal(root, lock) }
    if (taken !== "locked") return { state: "held", blocked: { reason: `Taking '${lock}' for the branch update returned: ${taken}. Nothing was committed. Leave the lock in place and check the staged files.` } }
    try { return update() } finally {
      try { unlockIndex(indexOf(lock)) } catch (error) {
        lockNote = `Removing '${lock}' returned ${error.code}. Leave the lock in place and restart Desk before the next save.`
      }
    }
  }
  const attempt = () => commitCaptured({ root, paths: relPaths, wanted: expected, head: before, branch, message, spawnGit, env: commitEnvironment(), toolCommit: true, deadline, backgroundPostCommit: isRealGit(spawnGit), asGitCommit, since: base, withIndexLock: checkIndex ? withIndexLock : undefined })
  // Every commit since `base` is compared with `base`, so a repair never names the winning commit as its parent and overwrites it.
  const qualify = (now) => {
    // A completed pull can have restored the captured edits only to the
    // working tree, or left an autostash conflict. Neither is a staged save.
    if (now !== base && relPaths.includes("task.md") && !sameEntries(capturedPaths(root, relPaths, step, indexEntries(root, relPaths, step)), expected))
      return { ok: false, readback: "absent", stderr: "Check the card and index before retrying. They changed during the save, possibly during a Git rebase. Desk did not commit." }
    const theirs = changedBetween(root, relPaths, base, now, acceptSame ? expected : null, step, { held: expected })
    if (theirs === null) return { ...failed("nothing was committed: the Git call that lists what another commit changed failed or was cut off", false), comparisonFailed: true }
    const inHead = sameEntries(now === "" ? [] : treeEntries(root, now, relPaths, step), expected)
    if (theirs.length > 0 && !inHead && !acceptSame) return { ...failed("nothing was committed: another commit changed these paths first", false), overtaken: true, theirs, now }
    // Said outright: this commit was never made or was refused, so there is nothing to read back.
    if (theirs.length > 0 && !inHead) return { ok: false, stderr: "nothing was committed: another commit changed these paths first", readback: "absent", overtaken: true, theirs, now, capture: { before, branch, expected } }
    before = now
    if (inHead) return { ...failed("nothing to commit: HEAD already holds these paths as the index does", false), inHead: true }
    return null
  }
  const first = qualify(head === undefined ? base : headOf(root, step) ?? base)
  if (first !== null) return first
  let answer = attempt()
  // Another writer moved the branch while this commit was being qualified. Nothing was changed, so it is qualified again on the branch as it now is, here, within the same budget, rather than handed back.
  for (let again = 0; !lockNote && answer.state === "held" && answer.moved === true && again < QUALIFY_AGAIN; again += 1) {
    const now = headOf(root, step)
    if (now === null || now === before) break
    const stop = qualify(now)
    if (stop !== null) return stop
    answer = attempt()
  }
  if (answer.state === "finished") {
    recordToolCommit(root, process.env, answer.commit)
    return { ok: true, stderr: "", commit: answer.commit, ...(lockNote ? { lockNote } : {}) }
  }
  if (answer.blocked) return { ok: false, readback: "absent", stderr: answer.blocked.reason, blocked: answer.blocked }
  return failed(lockNote ? `${answer.reason} ${lockNote}` : answer.reason, answer.commit !== undefined && !answer.notDispatched)
}

/**
 * `git add` exactly `relPaths` (relative to `root`); `all: true` adds `-A`, so a deletion in the working tree is staged too,
 * still only at those paths. Returns `{ ok, stderr }`; never throws on a Git failure. A call that runs past `COMMIT_RETRY_TIMEOUT_MS` is
 * killed and reported as `{ ok: false, stderr: "timeout" }`. For an index lock, `clearsAt` is when a stopped Desk's Git can be presumed done (ms), or null to wait for the lock to go.
 * With `refuseUnmerged`, a path Git holds as a conflict is never staged, also when a pull leaves one while this waits for the index.
 */
export function stagePaths(root, relPaths, spawnGit, stateBranch, { all = false, refuseUnmerged = false } = {}) {
  const refusal = commitBranchRefusal(root, spawnGit, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal }
  const deadline = Date.now() + LOCK_WAIT_MS
  if (!yieldsGitLock()) waitForIndex(root, spawnGit, deadline)
  // `--sparse` stages a path a sparse checkout leaves out, such as a screenshot added in a hosted desk that excludes media; on a full checkout it
  // changes nothing, and with `-A` it never stages a left-out file as deleted.
  const add = () => rebasing(root) ? { status: 1, stderr: REBASE_HELD }
    : refuseUnmerged && hasUnmergedPath(root, relPaths, spawnGit) ? { status: 1, stderr: UNMERGED_HELD }
    : run(spawnGit, root, ["add", "--sparse", ...(all ? ["-A"] : []), "--", ...relPaths], { timeout: COMMIT_RETRY_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C", LANGUAGE: "" } })
  let result = add()
  // A writer can take the lock between the check above and the add. `git add` takes the index lock before it reads or filters anything, so an
  // add refused for the lock did nothing: when nothing is staged at these paths it is run again, within the same wait. A refusal that may have
  // landed (something is staged, or Git cannot say) is never redispatched, and any other failure is final.
  // Keep the diagnostic, without trace output or Git's generic suggestion to remove the lock.
  const refused = () => !result.error && result.status !== 0 && INDEX_LOCK_EXISTS.exec(result.stderr)?.[0]
  while (!yieldsGitLock() && refused() && Date.now() < deadline && stagedChanges(root, relPaths, spawnGit)?.length === 0) {
    sleepSync(LOCK_RETRY_MS)
    result = add()
  }
  if (timedOut(result)) return { ok: false, stderr: "timeout" }
  const diagnostic = refused()
  const lock = diagnostic ? indexLockPath(root, spawnGit) : null
  if (lock !== null) {
    const { reason, clearsAt } = indexRefusal(root, lock, diagnostic)
    return { ok: false, stderr: reason, clearsAt }
  }
  return { ok: result.status === 0, stderr: lockHeld(result) ? withBranchLockNamed(root, result.stderr) : result.stderr }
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
function capturedPaths(root, relPaths, spawnGit, entries) {
  if (entries === null || entries.some((entry) => entry.stage !== "0")) return null
  const differs = run(spawnGit, root, ["diff", "--quiet", "--", ...relPaths])
  return differs?.status === 0 ? entryLines(entries) : null
}

/** `rel` as a pathspec for that one file or folder. Git reads some names as patterns, so `[ab].md` would also take in `a.md`. */
export const literalPath = (rel) => (/[*?[\]\\]|^:/u.test(rel) ? `:(literal)${rel}` : rel)

// A path written the way the index spells it (no `./`, no `..`, not absolute): the private-index commit matches paths by that spelling.
const plainRelative = (p) => !path.isAbsolute(p) && path.posix.normalize(p) === p && !p.startsWith("../") && p !== "." && !p.includes("\\")

/**
 * Commits a save's files as they were staged, compared from `base`, the HEAD the save began on. A file another commit changed since then is never committed over:
 * the answer is `overtaken` and names it in `theirs`. Null with an injected runner once nothing stands in the way: its caller then runs `git commit`.
 */
function commitSaved(root, { files, staged, base }, message, spawnGit, stateBranch) {
  const refused = (stderr) => ({ ok: false, stderr, readback: "absent" })
  const beaten = ({ theirs, now }) => ({ ...refused(`another commit changed ${theirs.join(", ")} while Desk was saving, so nothing was committed`), overtaken: true, theirs, now })
  const saving = files.map((path, i) => ({ path, entry: staged[i].entry }))
  const now = headOf(root, spawnGit)
  const theirs = now === null ? null : changedBetween(root, files, base, now, saving.filter(({ entry }) => entry !== "").map(({ path, entry }) => `${entry}\t${path}`), spawnGit)
  if (theirs === null) return refused("nothing was committed because the Git call that lists what other commits changed failed or was cut off; save again")
  if (theirs.length > 0) return beaten({ theirs, now })
  const entries = indexFiles(root, files, spawnGit)
  if (!entries) return refused("nothing was committed because Git's `ls-files` call failed or was cut off; save again")
  const conflicts = [...new Set(entries.filter((entry) => entry.stage !== "0").map((entry) => entry.path))]
  if (conflicts.length > 0) return refused(`Git holds ${conflicts.join(", ")} in conflict, so nothing was committed; resolve the conflict, then save again`)
  const held = new Map(entries.map((entry) => [entry.path, `${entry.mode} ${entry.sha}`]))
  const moved = saving.filter(({ path, entry }) => (held.get(path) ?? "") !== entry).map(({ path }) => path)
  if (moved.length > 0) {
    const hashes = diskHashes(root, files, spawnGit)
    const retrySave = hashes !== null && saving.every(({ path, entry }) => literalPath(path) === path && /^100(?:644|755) /u.test(entry) && hashes.get(path) === entry.split(" ")[1])
    return { ...refused(`Another Git process changed what is staged for ${moved.join(", ")} while Desk was saving. Nothing was committed.`), retrySave }
  }
  if (spawnGit !== spawnSync) return null
  // Outside this one case Desk used to run `git commit` here, so what that allows stays allowed: a hook that stages a file, a revert being finished, an older Git.
  const plain = fitsCommandLine(files) && files.every((file) => plainRelative(file) && held.has(file)) && capturedPaths(root, files.map(literalPath), spawnGit, entries) !== null
  const answer = commitIndexPaths(root, files, entries, message, spawnGit, stateBranch, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head: base, asGitCommit: !plain, acceptSame: true, checkIndex: true })
  return answer.overtaken ? beaten(answer) : answer
}

/**
 * `git commit` exactly `relPaths` (relative to `root`) with `message`, never
 * `-a`/`-A` and never a pattern: the pathspec after `--` names precisely the
 * paths this call commits, so a path another process staged in the same
 * index in the meantime is left staged and untouched, not swept into this
 * commit. Returns `{ ok, stderr }`; never throws on a Git failure. A call
 * that runs past `GIT_TIMEOUT_MS` (a hung commit hook, most often) is killed
 * and reported as `{ ok: false, stderr: "timeout" }`. `keepNewer` names the cards whose newer published version is kept (`publishCardCommit`).
 * `saves`, from a caller whose `relPaths` can hold folders and patterns, is the files it found staged there: `{ files, staged, base, before, listing, folders }`, with `base` the HEAD the call began on, `before` what was staged then, `files` relative to `root` and `listing` every path the caller gave,
 * in the order of `staged` (`stagedEntries`). Exactly those are committed, and nothing is when the index or HEAD no longer holds one of them as read. `folders` is
 * where a publication may put a log that only the default branch has.
 */
export function commitPaths(root, relPaths, message, spawnGit, stateBranch, { keepLocal = false, keepNewer = [], requireUnchanged = false, again = 0, saves = null } = {}) {
  if (rebasing(root)) return { ok: false, stderr: REBASE_HELD, readback: "absent" }
  // Index counts cannot distinguish deliberate deletions from damage. Publication builds from the target tree and
  // checks every change against relPaths; local commits also start from HEAD, not from unrelated index entries.
  // A checkout on another branch (a worktree) publishes the commit to the remote's default branch instead of committing on its own branch.
  if (typeof stateBranch !== "string") {
    const target = defaultBranchForPublication(root, spawnGit)
    if (target !== null) {
      // A folder can't stand in for its files here: publishing it would undo what others published in it since this checkout last took them in.
      if (saves !== null && !fitsCommandLine(saves.files)) return { ok: false, stderr: `these ${saves.files.length} files are too many for one save from a worktree, so nothing was published; save one part of them at a time`, readback: "absent" }
      return publishCardCommit({ root, relPaths: saves?.files ?? relPaths, staged: saves?.staged, asked: saves && { specs: relPaths, listing: saves.listing, folders: saves.folders, before: saves.before }, message, defaultBranch: target, spawnGit, keepLocal, keepNewer, requireUnchanged })
    }
  }
  const refusal = commitBranchRefusal(root, spawnGit, stateBranch)
  if (refusal !== null) return { ok: false, stderr: refusal, readback: "absent" }
  if (saves !== null) {
    const answer = commitSaved(root, saves, message, spawnGit, stateBranch)
    if (answer !== null) return answer
  }
  const before = headOf(root, spawnGit)
  const branch = branchOf(root, spawnGit)
  if (saves !== null && fitsCommandLine(saves.files)) relPaths = saves.files
  const specs = relPaths === saves?.files ? relPaths.map(literalPath) : relPaths
  const entries = indexEntries(root, specs, spawnGit)
  const expected = capturedPaths(root, specs, spawnGit, entries)
  if (keepNewer.length && expected === null)
    return { ok: false, readback: "absent", stderr: "Check the card and index before retrying. Desk could not confirm the staged card after a possible rebase and did not commit." }
  // A real run whose paths are staged and clean commits on a private index with the post-commit hook (Git LFS's whole-tree walk) detached, so a save on a big repository returns at once.
  // A status change also updates ../track.md. Git lists that exact relative
  // name, so the card and its row can share the post-hook branch check.
  const trackRow = p => /^(?:\.\.\/)+track\.md$/u.test(p)
  if (spawnGit === spawnSync && expected !== null && relPaths.every(p => plainRelative(p) || trackRow(p))) {
    // Only when every path is one file the index holds: a folder or a deletion keeps the commit it always had.
    if (entries !== null && relPaths.every((p) => entries.some((entry) => entry.path === p))) {
      const answer = commitIndexPaths(root, relPaths, entries, message, spawnGit, stateBranch, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head: before, asGitCommit: relPaths.some(trackRow) })
      return answer.overtaken && !keepNewer.length && again < QUALIFY_AGAIN ? commitPaths(root, relPaths, message, spawnGit, stateBranch, { again: again + 1 }) : answer
    }
  }
  // The desk's own pre-commit hook (`desk/card-commit-guard.js`) prints a note on a commit that changes a task card unless Desk is the one committing:
  // this is Desk's commit path, so it says so for the git call (and only for that call).
  const env = commitEnvironment()
  branchLock(root) // Asked for what it clears: the lock of a Desk that died.
  const commit = (timeout) => rebasing(root) ? { status: 1, stderr: REBASE_HELD }
    : run(spawnGit, root, ["commit", "-m", message, "--", ...specs], { env, timeout })
  let result = commit()
  // Git takes the index lock before any hook runs, so a commit refused for it did nothing and is made again.
  const lockDeadline = Date.now() + (yieldsGitLock() ? 0 : LOCK_WAIT_MS)
  while (!result.error && result.status !== 0 && INDEX_LOCK_HELD.test(String(result.stderr)) && Date.now() < lockDeadline) {
    indexLockHeld(root, spawnGit) // Asked for what it clears: the lock of a Desk that died.
    sleepSync(LOCK_RETRY_MS)
    result = commit()
  }
  let retried = false
  // A commit cut off by the clock on a slow machine is read back, and when it did not land it is run once more with room to finish, rather than handed back as a failure.
  if (timedOut(result) && readBackCommit(root, relPaths, message, before, expected, spawnGit).readback === "absent" && !indexLockHeld(root, spawnGit)) {
    result = commit(COMMIT_RETRY_TIMEOUT_MS)
    retried = true
  }
  if (!timedOut(result) && result.status === 0) {
    recordToolCommit(root)
    return { ok: true, stderr: result.stderr }
  }
  const answer = afterFailedCommit(commitFailureReason(result, retried), root, relPaths, message, before, expected, spawnGit, branch)
  if (timedOut(result) && answer.readback === "absent") answer.timedOut = true
  return answer
}
