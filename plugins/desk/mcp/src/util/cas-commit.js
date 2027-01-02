// The commit core Desk's hand finish uses (moved here unchanged from finish-commit.js): it publishes exactly a captured change
// on exactly the HEAD that was qualified, through a tree of its own, Git's own hooks, `git commit-tree` and one compare-and-swap
// `git update-ref` of the branch. What it does and why is described at the top of finish-commit.js; it stays the one place
// that knows how, so every caller that needs a commit published only against a qualified parent shares it.

import { spawn, spawnSync } from "node:child_process"
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { fastGitAnswer, pullStarting } from "../runtime/fast-refs.js"
import { stoppable } from "../runtime/spawn-git-sync.js"
import { TOOL_COMMIT_ENV } from "../desk/card-commit-guard.js"
import { REBASE_HELD, rebaseDir } from "./rebase.js"

const GIT_TIMEOUT_MS = 10_000
// Node keeps 1 MB of a command's output by default and reports a longer answer as a failure; a list of some ten thousand files is longer than that.
const GIT_MAX_OUTPUT = 64 * 1024 * 1024
// The finish runs from a shell, not inside a tool call, and a slow hook is what left the commit unfinished: the one commit
// dispatch gets room for it. A dispatch cut off still ends in the read-back below, never in a second dispatch.
const COMMIT_TIMEOUT_MS = 600_000
const ZERO = "0".repeat(40)
const HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
// What a Git older than 2.36 says to `git hook run`.
const NO_HOOK_RUN = /'hook' is not a git command/u

// Without `--missing-ok`, a partial clone downloads every file it lacks, which is the whole desk, before it writes the tree.
const WRITE_TREE = ["write-tree", "--missing-ok"]

/** Whether `files` fit on one Git command line beside its options: Windows takes 32,767 characters in all, macOS about a million with the environment. */
const fitsCommandLine = (files, platform = process.platform) => files.reduce((sum, file) => sum + file.length + 12, 0) < (platform === "win32" ? 24_000 : 400_000)

const isRealGit = (spawnGit) => spawnGit === spawnSync || spawnGit.real === spawnSync

function git(spawnGit, root, args, { env, input, timeout } = {}) {
  const limit = timeout ?? (spawnGit.budgeted ? COMMIT_TIMEOUT_MS : GIT_TIMEOUT_MS)
  const answer = (isRealGit(spawnGit) ? fastGitAnswer(root, args, input, env) : null) ?? spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", maxBuffer: GIT_MAX_OUTPUT, timeout: limit, env, input })
  const ok = !answer.error && answer.status === 0
  const stderr = String(answer.stderr ?? "").trim() || (ok ? "" : answer.error
    ? `${answer.error.code ? `${answer.error.code}: ` : ""}${answer.error.message || "Git process failed"}`
    : answer.signal ? `Git terminated by signal ${answer.signal}` : `Git exited with status ${answer.status} without stderr`)
  return { ok, status: answer.status, cut: Boolean(answer.error || answer.signal), timedOut: answer.error?.code === "ETIMEDOUT", notRun: answer === NOT_RUN, skipped: answer.skipped === true, stdout: String(answer.stdout ?? ""), stderr }
}

/** A record Git lists as `details<tab>path`, as `[details, path]`. The path may hold tabs of its own, so only the first one ends the details. */
function detailsAndPath(record) {
  const tab = record.indexOf("\t")
  return [record.slice(0, tab), record.slice(tab + 1)]
}

// A tree named by its hash never changes, so a save that reads the same tree twice asks Git once.
let lastTree = { key: "", lines: [] }

const memoKey = (root, commit, paths) => `${root}\0${commit}\0${paths.join("\0")}`

// For a list too long for one command line: every entry is read, and only those at `paths` are kept.
function keepsPaths(paths) {
  const scope = new Set(paths)
  return (line) => inScope(scope, detailsAndPath(line)[1])
}

function treeLines(spawnGit, root, commit, paths, failure = {}) {
  const memo = isRealGit(spawnGit)
  const key = memoKey(root, commit, paths)
  if (memo && lastTree.key === key) return [...lastTree.lines]
  const fits = fitsCommandLine(paths)
  const tree = git(spawnGit, root, ["ls-tree", "-r", "-z", commit, "--", ...(fits ? paths : [])])
  if (!tree.ok) {
    failure.stderr = tree.stderr
    return null
  }
  const lines = tree.stdout.split("\0").filter(Boolean).map((record) => {
    const [meta, entryPath] = detailsAndPath(record)
    const [mode, , sha] = meta.split(" ")
    return `${mode} ${sha}\t${entryPath}`
  }).filter(fits ? () => true : keepsPaths(paths)).sort()
  if (memo) lastTree = { key, lines }
  return [...lines]
}

/**
 * Writes the tree `from` holds ("" for none) once `changes` are made: `[path, "<mode> <sha>"]`, or null to remove that file. Only the folders a
 * change is in are read and written, so one save costs the same on a desk of any size. Returns `{ tree }` ("" for a folder `inside` another with nothing left in it), or `{ failure }`.
 */
function writeTree(run, from, changes, inside = false) {
  const listed = from === "" ? { ok: true, stdout: "" } : run(["ls-tree", "-z", "--full-tree", from])
  if (!listed.ok) return { failure: `git ls-tree failed: ${listed.stderr}` }
  const entries = new Map(listed.stdout.split("\0").filter(Boolean).map(detailsAndPath).map(([meta, name]) => [name, meta]))
  const folders = new Map()
  for (const [file, entry] of changes) {
    const [name, ...rest] = file.split("/")
    if (rest.length > 0) folders.set(name, [...(folders.get(name) ?? []), [rest.join("/"), entry]])
    else if (entry !== null) entries.set(name, entry.replace(" ", entry.startsWith("160000") ? " commit " : " blob "))
    else if (!entries.get(name)?.includes(" tree ")) entries.delete(name)
  }
  for (const [name, own] of folders) {
    const [, type, sha] = (entries.get(name) ?? "").split(" ")
    // A file that takes a folder's place comes with that folder's files removed.
    if (type !== "tree" && own.every(([, entry]) => entry === null)) continue
    const written = writeTree(run, type === "tree" ? sha : "", own, true)
    if (written.failure !== undefined) return written
    if (written.tree === "") entries.delete(name)
    else entries.set(name, `040000 tree ${written.tree}`)
  }
  if (inside && entries.size === 0) return { tree: "" }
  const made = run(["mktree", "-z", "--missing"], [...entries].map(([name, meta]) => `${meta}\t${name}\0`).join(""))
  return made.ok ? { tree: made.stdout.trim() } : { failure: `git mktree failed: ${made.stderr}` }
}

// A two-tree merge changes just these entries under Git's index lock. A different
// staged version, even one that arrived after the last read-back, stops the merge.
export function indexMerge(spawnGit, root, before, after) {
  const run = (args, input) => git(spawnGit, root, args, { input })
  const trees = [before, after].map(lines => writeTree(run, "", lines.map(line => detailsAndPath(line).reverse())).tree)
  return trees.every(Boolean) ? ["read-tree", "-i", "-m", ...trees] : null
}

// What git commit refuses to commit partially, or commits with more than one parent (0972 #4 on ae1395e4). The finish makes a
// one-parent commit of a few paths, so while any of these is in progress it holds and moves nothing.
const OPERATIONS = [["MERGE_HEAD", "a merge"], ["CHERRY_PICK_HEAD", "a cherry-pick"], ["REVERT_HEAD", "a revert"], ["sequencer", "a cherry-pick or revert sequence"], ["rebase-merge", "a rebase"], ["rebase-apply", "a rebase or git am"]]

// The ones `git commit -- <paths>` itself refuses. It commits during a revert, which that commit then closes, and while a `git am` waits.
const STOPS_GIT_COMMIT = new Set(["MERGE_HEAD", "CHERRY_PICK_HEAD"])

const ABSOLUTE = "--path-format=absolute"

/** Where Git keeps each of `names`, as absolute paths in `files`, with the rest of Git's answer. */
function gitPaths(spawnGit, root, names) {
  const ask = (...format) => {
    const answer = git(spawnGit, root, ["rev-parse", ...format, ...names.flatMap((name) => ["--git-path", name])])
    const printedBack = format.length > 0 && answer.stdout.startsWith(ABSOLUTE)
    // One name's path is kept whole, because a folder's name can hold a line break.
    return { ...answer, printedBack, files: names.length === 1 ? [answer.stdout.replace(/\r?\n$/u, "")] : answer.stdout.split(/\r?\n/u).filter(Boolean) }
  }
  const found = ask(ABSOLUTE)
  if (!found.ok || !found.printedBack) return found
  // A Git older than 2.31 prints the option back as if it were a name, and its paths start from the folder it ran in.
  const plain = ask()
  return { ...plain, files: plain.files.map((file) => path.resolve(realpathSync(root), file)) }
}

/** The Git operation in progress in this checkout, `null` for none, or a held/unknown answer when it holds or cannot be read. `asGitCommit` counts only those that stop `git commit -- <paths>`. */
function operationAnswer(spawnGit, root, { asGitCommit = false } = {}) {
  const { ok, files } = gitPaths(spawnGit, root, OPERATIONS.map(([name]) => name))
  if (!ok || files.length !== OPERATIONS.length) return { state: "unknown", reason: "Git could not say whether a merge, cherry-pick, revert or rebase is in progress" }
  const gitDir = path.dirname(files[0])
  if (rebaseDir(gitDir) || pullStarting(root, gitDir)) return held(REBASE_HELD)
  const inProgress = OPERATIONS.filter((_, i) => existsSync(files[i]))
  const found = inProgress.find(([name]) => !asGitCommit || STOPS_GIT_COMMIT.has(name))
  return found ? held(`${found[1]} is in progress in this checkout; git commit has its own rules for it, so Desk does not finish the change by hand and nothing was committed`) : null
}

/** Closes the revert a commit has just finished, as `git commit` does; left open, it would stop every later save. A sequence with more commits to revert keeps its list. */
function closeRevert(spawnGit, root) {
  const { ok, files: [reverting, todo] } = gitPaths(spawnGit, root, ["REVERT_HEAD", "sequencer/todo"])
  if (!ok || !existsSync(reverting)) return
  // Remembers how a conflict was resolved, where the person has Git do that. Closing the revert forgets it.
  git(spawnGit, root, ["rerere"])
  const more = existsSync(todo) && readFileSync(todo, "utf8").trim().includes("\n")
  git(spawnGit, root, more ? ["update-ref", "-d", "REVERT_HEAD"] : ["revert", "--quit"])
  // Clears the finished revert's message, which the next `git commit` would otherwise open with.
  git(spawnGit, root, ["merge", "--quit"])
}

/**
 * `hooked`, the tree a pre-commit hook left, with every file another commit changed between `since` and `head` put back as `head` has it. A hook such as `git add -u` stages
 * this checkout's files, which can be older than that commit. Files at the captured `scope` stay as the hook left them. Returns `{ tree }` or `{ failure }`.
 */
function keepOthers(run, { since, head, tree, hooked, scope }) {
  const names = (...args) => {
    const listed = run(args)
    return listed.ok ? listed.stdout.split("\0").filter(Boolean) : null
  }
  const theirs = since === "" ? names("ls-tree", "-r", "-z", "--full-tree", "--name-only", head) : names("diff-tree", "-r", "-z", "--name-only", "--no-renames", since, head)
  const staged = theirs === null ? null : names("diff-tree", "-r", "-z", "--name-only", "--no-renames", tree, hooked)
  if (staged === null) return { failure: "the Git call that compares what the pre-commit hook staged with what another commit changed failed or was cut off" }
  const [changed, captured] = [new Set(theirs), new Set(scope)]
  const undone = new Set(staged.filter((file) => changed.has(file) && !inScope(captured, file)))
  if (undone.size === 0) return { tree: hooked }
  const listed = names("ls-tree", "-r", "-z", "--full-tree", tree)
  if (listed === null) return { failure: "the Git call that lists the files another commit changed failed or was cut off" }
  const kept = listed.filter((line) => undone.has(detailsAndPath(line)[1]))
  const none = "0".repeat(tree.length)
  const put = run(["update-index", "--add", "--replace", "-z", "--index-info"], [...[...undone].map((file) => `0 ${none}\t${file}`), ...kept].map((line) => `${line}\0`).join(""))
  const made = put.ok ? run(WRITE_TREE) : put
  return made.ok ? { tree: made.stdout.trim() } : { failure: `Git could not keep the files another commit changed: ${made.stderr}` }
}

/**
 * HEAD's hash; `""` only on positive proof that `branch` is unborn (HEAD does not resolve, with no error, and Git lists no such
 * branch); null for anything else, which callers answer `unknown` (0972 #5 on ae1395e4).
 */
function headOf(spawnGit, root, branch) {
  const read = git(spawnGit, root, ["rev-parse", "--verify", "-q", "HEAD"])
  if (read.ok) return read.stdout.trim()
  if (read.cut || !/^1$/u.test(String(read.status)) || read.stdout.trim() !== "") return null
  const listed = git(spawnGit, root, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])
  return listed.ok && listed.stdout.trim() === "" ? "" : null
}

// A cut-off-shaped answer for a step the time budget left no room for: it was never run, so nothing it does can have happened.
const NOT_RUN = { status: null, signal: null, stdout: "", stderr: "the time budget was spent before this step, so it was not run", error: { code: "ETIMEDOUT" } }

/**
 * `spawnGit` held to one total time budget ending at `deadline.at` (a `Date.now()` time): each call gets what is left, or no more
 * than it asked for, and a call with nothing left is not run. `deadline` null means no budget: `spawnGit` itself.
 */
function budgeted(spawnGit, deadline) {
  if (deadline === null) return spawnGit
  const bounded = (command, args, options) => {
    const left = deadline.at - Date.now()
    const result = left <= 0 ? NOT_RUN : stoppable(spawnGit)(command, args, { ...options, windowsHide: true, timeout: Math.min(options.timeout, left) })
    deadline.timedOut = result.error?.code === "ETIMEDOUT"
    return result
  }
  bounded.real = spawnGit.real ?? spawnGit
  bounded.budgeted = true
  return bounded
}

// Runs one hook file through Git's own shell, for a Git older than 2.36: an alias starts in the checkout's top folder, as a hook does, and finds a shell on Windows too.
const RUN_HOOK_FILE = ["-c", `alias.desk-hook-file=!f() { "$DESK_HOOK_FILE" "$@"; }; f`, "desk-hook-file"]

/** The hook `file` Git would run for `name`, null when there is none it would run, or `failed`, Git's own answer, when it can't say. */
function hookFile(spawnGit, root, name) {
  const found = gitPaths(spawnGit, root, [`hooks/${name}`])
  if (!found.ok) return { failed: { ...found, unplaced: true } }
  const [file] = found.files
  try {
    // On Windows this only asks whether the file is there.
    accessSync(file, fsConstants.X_OK)
    return { file }
  } catch {
    return { file: null }
  }
}

/** `writeTree` for thousands of files, whose folders would each cost two Git calls: one private index takes them all. */
function wideTree(run, head, { entries, gone }) {
  const seed = head === "" ? { ok: true } : run(["read-tree", head])
  if (!seed.ok) return { failure: `git read-tree failed: ${seed.stderr}` }
  const none = "0".repeat(entries[0]?.sha.length ?? head.length)
  const listed = run(["update-index", "-z", "--index-info"], [...gone.map((file) => `0 ${none}\t${file}\0`), ...entries.map(({ path: file, meta }) => `${meta}\t${file}\0`)].join(""))
  if (!listed.ok) return { failure: `git update-index failed: ${listed.stderr}` }
  const made = run(WRITE_TREE)
  return made.ok ? { tree: made.stdout.trim() } : { failure: `git write-tree failed: ${made.stderr}` }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const held = (reason, extra = {}) => ({ state: "held", reason, ...extra })

/**
 * Reads the checked-out branch from `git symbolic-ref --short -q HEAD`, separating a branch (`branch`),
 * a positively detached HEAD (`detached`, exit 1 without cut-off), a budget-skipped call (`not_run`),
 * and any other Git read failure (`unreadable`, carrying `stderr`).
 */
function readCurrentBranch(spawnGit, root) {
  const read = git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  if (read.ok) {
    const branch = read.stdout.trim()
    return branch === "" ? { state: "unreadable", stderr: "git symbolic-ref returned an empty branch name" } : { state: "branch", branch }
  }
  if (read.notRun) return { state: "not_run", stderr: read.stderr }
  if (!read.cut && read.status === 1) return { state: "detached" }
  return { state: "unreadable", stderr: read.stderr }
}

function verifyBranch(spawnGit, root, branch, phase) {
  const current = readCurrentBranch(spawnGit, root)
  if (current.state === "not_run") return held("nothing was committed: the commit's time budget ran out before the branch was moved")
  if (current.state === "unreadable") return { state: "unknown", reason: `git symbolic-ref could not read HEAD ${phase}: ${current.stderr}; the branch was not moved` }
  if (current.state === "detached") return held(`nothing was committed: the checkout left ${branch} ${phase} (HEAD is now detached)`)
  if (current.branch !== branch) return held(`nothing was committed: the checkout left ${branch} ${phase} (HEAD is now on ${current.branch})`)
  return null
}

/**
 * The one commit of exactly `wanted` at `paths` on exactly `head` of `branch`. Two options a caller other than the hand finish
 * needs, both off by default so the hand finish is unchanged: `toolCommit` keeps Desk's own commit marker in what Git and the
 * hooks see (a Desk tool's commit, which the card guard lets through), and `deadline` holds every Git call it makes, the reads
 * after the branch update included, to one total time budget ending then (see `budgeted`), in place of each step's own bound.
 * `asGitCommit` is for a change that `git commit -- <paths>` used to make: what a pre-commit hook stages is committed too, and a Git
 * without `git hook run` still runs the repository's hooks. `since` is the HEAD that change began on, so nothing a hook stages undoes a commit made after it.
 */
function commitCaptured({ root, paths, wanted, head, branch, message, spawnGit: unbudgeted, env, toolCommit, deadline = null, backgroundPostCommit = false, asGitCommit = false, since = head, checkWorktree, withIndexLock }) {
  const spawnGit = budgeted(unbudgeted, deadline)
  const bound = deadline === null ? `the ${COMMIT_TIMEOUT_MS / 1000} s bound` : "the end of the commit's time budget"
  const prefixRead = git(spawnGit, root, ["rev-parse", "--show-prefix"])
  if (!prefixRead.ok) return { state: "unknown", reason: "Git could not place these paths in the repository" }
  // Only the line ending goes: a folder name can start with a space.
  const prefix = prefixRead.stdout.replace(/\r?\n$/u, "")
  const full = (p) => path.posix.join(prefix, p)
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-finish-"))
  try {
    const { [TOOL_COMMIT_ENV]: _dropped, ...rest } = env
    const own = { ...(toolCommit ? env : rest), GIT_INDEX_FILE: path.join(dir, "index") }
    const refEnv = toolCommit ? env : undefined
    const kept = new Set(wanted.map((line) => detailsAndPath(line)[1]))
    // A captured path can be a folder (a save or a move names folders): every leaf HEAD holds under it that the capture does
    // not keep is removed, so a deleted or renamed file does not survive from HEAD (0972 #1 on ae1395e4).
    const headLeaves = head === "" ? [] : treeLines(spawnGit, root, head, paths)
    if (headLeaves === null) return { state: "unknown", reason: "Git could not read HEAD's entries at these paths" }
    const gone = [...new Set([...paths, ...headLeaves.map((line) => detailsAndPath(line)[1])])].filter((p) => !kept.has(p))
    const run = (args, input) => git(spawnGit, root, args, { env: own, input })
    const change = { entries: wanted.map(detailsAndPath).map(([meta, p]) => ({ path: full(p), meta, sha: meta.split(" ")[1], stage: 0 })), gone: gone.map(full) }
    const written = !fitsCommandLine(paths) ? wideTree(run, head, change) : writeTree(run, head, [...change.gone.map((p) => [p, null]), ...change.entries.map((entry) => [entry.path, entry.meta])])
    if (written.failure !== undefined) return held(`nothing was committed: ${written.failure}`)
    const { tree } = written
    // Read again before running anything: the tree is HEAD plus this change, so it is right only on that HEAD.
    const leftBefore = verifyBranch(spawnGit, root, branch, "before the hooks ran")
    if (leftBefore) return leftBefore
    const headNow = headOf(spawnGit, root, branch)
    if (headNow === null) return { state: "unknown", reason: "git rev-parse could not read HEAD: HEAD did not resolve; the branch was not moved" }
    if (headNow !== head)
      return held(`nothing was committed: ${branch} moved after the checks; read back again from the start`, { moved: true })
    // The whole tree built is checked against the capture before anything runs: exactly the captured entries at these paths,
    // and HEAD's own entries everywhere else.
    const built = builtAgainst({ spawnGit, root, head, tree, paths, wanted, scope: paths.map(full) })
    if (built !== null) return held(`nothing was committed: ${built}`)
    // The hooks git commit runs, run by Git itself on a private index, in git commit's order and with its arguments. That index lists every file of the desk, so it is filled only for a hook to read.
    const unhooked = isRealGit(spawnGit) && HOOKS.every((name) => fastGitAnswer(root, ["hook", "run", "--ignore-missing", name], change, own)?.skipped === true)
    if (!unhooked) {
      const seed = run(["read-tree", tree])
      if (!seed.ok) return held(`nothing was committed: git read-tree failed: ${seed.stderr}`)
    }
    const hookEnv = { ...own, GIT_EDITOR: ":" }
    // The hooks that can stop a commit are the user's own code, so their running time is not Desk's to budget: each gets the full bound, and the budget moves out by as long as it ran.
    let ownHooks = false
    // Asked in English, because Git's answer to the hook itself can be in any language and is mixed with what the hook printed.
    const cannotRunHooks = (runner) => NO_HOOK_RUN.test(git(runner, root, ["hook"], { env: { ...hookEnv, LC_ALL: "C" }, timeout: GIT_TIMEOUT_MS }).stderr)
    const hook = (name, ...args) => {
      if (unhooked) return { ok: true, skipped: true }
      const own = name !== "post-commit"
      const started = Date.now()
      const runner = own ? unbudgeted : spawnGit
      let answer = ownHooks ? null : git(runner, root, ["hook", "run", "--ignore-missing", name, ...(args.length > 0 ? ["--", ...args] : [])], { env: hookEnv, timeout: COMMIT_TIMEOUT_MS })
      const tooOld = answer !== null && !answer.ok && !answer.cut && cannotRunHooks(runner)
      if (tooOld) answer = { ...answer, tooOld }
      if (asGitCommit && (answer === null || tooOld)) {
        ownHooks = true
        const { file, failed } = hookFile(runner, root, name)
        answer = failed ?? (file === null ? { ok: true } : git(runner, root, [...RUN_HOOK_FILE, ...args], { env: { ...hookEnv, DESK_HOOK_FILE: file }, timeout: COMMIT_TIMEOUT_MS }))
      }
      if (own && deadline !== null) {
        deadline.timedOut = answer.timedOut
        if (!answer.cut) deadline.at += Date.now() - started
      }
      return answer
    }
    const stopped = (name, answer) => answer.unplaced ? held(`nothing was committed: Git could not say where the repository's ${name} hook is: ${answer.stderr}`) : answer.cut
      ? { state: "unknown", reason: `the ${name} hook was cut off at the ${COMMIT_TIMEOUT_MS / 1000} s bound and may still be running; the branch was not moved, but read back before anything else` }
      : answer.tooOld
        ? held("nothing was committed: this Git has no `git hook run` (it needs Git 2.36 or later), so Desk cannot run the repository's hooks; update Git")
        : held(`nothing was committed: the repository's ${name} hook refused the commit: ${answer.stderr}`, { refused: true })
    const pre = hook("pre-commit")
    if (!pre.ok) return stopped("pre-commit", pre)
    const treeAfter = pre.skipped ? { ok: true, stdout: tree } : run(WRITE_TREE)
    if (!treeAfter.ok) return held(`nothing was committed: git write-tree after pre-commit failed: ${treeAfter.stderr}`)
    let hooked = treeAfter.stdout.trim()
    if (hooked !== tree && since !== head) {
      const keeping = keepOthers(run, { since, head, tree, hooked, scope: paths.map(full) })
      if (keeping.failure !== undefined) return held(`nothing was committed: ${keeping.failure}`)
      hooked = keeping.tree
    }
    if (hooked !== tree && !asGitCommit)
      return held("nothing was committed: the pre-commit hook changed what would be committed; Desk commits only the captured change", { refused: true })
    const messageFile = path.join(dir, "COMMIT_EDITMSG")
    writeFileSync(messageFile, `${message}\n`)
    const prepare = hook("prepare-commit-msg", messageFile, "message")
    if (!prepare.ok) return stopped("prepare-commit-msg", prepare)
    const msg = hook("commit-msg", messageFile)
    if (!msg.ok) return stopped("commit-msg", msg)
    const cleaned = git(spawnGit, root, ["stripspace"], { input: readFileSync(messageFile, "utf8") })
    if (!cleaned.ok) return held(`nothing was committed: git stripspace failed: ${cleaned.stderr}`)
    if (cleaned.stdout.trim() === "") return held("nothing was committed: the commit message is empty after the hooks ran")
    writeFileSync(messageFile, cleaned.stdout)
    const sign = git(spawnGit, root, ["config", "--type=bool", "--get", "commit.gpgSign"]).stdout.trim() === "true"
    const committed = git(spawnGit, root, ["commit-tree", hooked, ...(head === "" ? [] : ["-p", head]), "-F", messageFile, ...(sign ? ["-S"] : [])], { env: refEnv, timeout: COMMIT_TIMEOUT_MS })
    if (!committed.ok) return held(`nothing was committed: git commit-tree failed: ${committed.stderr}`)
    const commitId = committed.stdout.trim()
    if (deadline !== null && Date.now() >= deadline.at) {
      deadline.timedOut = true
      return held("nothing was committed: the commit's time budget ran out before the branch was moved")
    }
    const leftAfter = verifyBranch(spawnGit, root, branch, "while the hooks ran")
    const operationLast = operationAnswer(spawnGit, root, { asGitCommit })
    if (operationLast) return operationLast
    if (leftAfter) return leftAfter
    // Asked before the branch moves: a hook Git can't find then stops the commit instead of being skipped after it.
    const post = backgroundPostCommit && ownHooks ? hookFile(spawnGit, root, "post-commit") : {}
    if (post.failed) return stopped("post-commit", post.failed)
    const edits = checkWorktree?.()
    if (edits) return edits
    // The one dispatch that moves anything: a compare-and-swap of the branch from exactly the HEAD that was qualified. If any
    // other writer moved it since, Git refuses and nothing is overwritten; it is never repeated.
    const subject = cleaned.stdout.split("\n")[0]
    const ref = `refs/heads/${branch}`
    const update = () => git(spawnGit, root, ["update-ref", "-m", `commit${head === "" ? " (initial)" : ""}: ${subject}`, ref, commitId, head === "" ? ZERO : head], { env: refEnv, timeout: COMMIT_TIMEOUT_MS })
    const moved = withIndexLock ? withIndexLock(update) : update()
    if (moved.blocked) return moved
    // Read back inside the same budget (the hand finish has none): whatever the branch update did, what the branch holds now is
    // the answer, and a read the budget left no room for leaves it unknown.
    const nowRead = git(spawnGit, root, ["rev-parse", "--verify", "-q", ref])
    const now = nowRead.ok ? nowRead.stdout.trim() : null
    if (now === commitId) {
      if (asGitCommit) closeRevert(spawnGit, root)
      const ran = backgroundPostCommit ? startPostCommit(root, env, post.file) : hook("post-commit")
      if (ran.notRun) return { state: "unknown", reason: `the branch holds the commit, but the commit's time budget ran out before the post-commit hook could run, so it was not run; read back before anything else and never commit it again`, commit: commitId }
      return afterPostCommit({ spawnGit, root, branch, commitId, post: ran, bound })
    }
    // Each part says only what was read. Under a budget, a branch read that was cut off or failed is unread, and a branch update
    // the budget left no room for was never dispatched; the hand finish's words are unchanged.
    if (moved.ok || moved.cut || now === null) {
      const update = moved.notRun ? "was never dispatched, because the commit's time budget ran out before it" : moved.cut ? `was cut off at ${bound}` : moved.ok ? "reported success" : "failed"
      const branchSays = nowRead.notRun ? "could not be read back inside the commit's time budget, so the post-commit hook was not run"
        : now === null && deadline !== null ? `could not be read (${nowRead.cut ? `cut off at ${bound}` : `git exited ${nowRead.status}`}), so whether it holds ${commitId.slice(0, 12)} is unread and the post-commit hook was not run`
          : `does not hold ${commitId.slice(0, 12)}`
      return { state: "unknown", reason: `the branch update ${update} and ${ref} ${branchSays}; read back before anything else`, commit: commitId, notDispatched: moved.notRun }
    }
    if (now === head) return held(`nothing was committed: Git refused to update ${branch} (${moved.stderr}); check the branch and run the read-back again`)
    return held(`nothing was committed: ${branch} moved after it was qualified, so the compare-and-swap refused to overwrite it (${moved.stderr}); the other writer's commit stands`, { moved: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// post-commit cannot change the commit it follows, and a hook such as Git LFS's walks the whole working tree (seconds on a big
// repository on a busy machine), so a Desk save starts it detached and returns. It runs on the real index, as it does under git
// commit, never on the private one this call removes. A start that fails is the same as a hook that failed to start under
// git commit: the commit stands.
function startPostCommit(root, env, file) {
  if (file === null || fastGitAnswer(root, ["hook", "run", "--ignore-missing", "post-commit"])?.skipped === true) {
    return { ok: true, cut: false, notRun: false, stdout: "", stderr: "" }
  }
  const { GIT_INDEX_FILE: _private, ...clean } = env
  try {
    const args = file === undefined ? ["hook", "run", "--ignore-missing", "post-commit"] : RUN_HOOK_FILE
    const child = spawn("git", ["-C", root, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: file === undefined ? clean : { ...clean, DESK_HOOK_FILE: file } })
    child.on("error", Function.prototype)
    child.unref()
  } catch {
    // The commit already stands; a post-commit hook that cannot start is not a reason to fail it.
  }
  return { ok: true, cut: false, notRun: false, stdout: "", stderr: "" }
}

// post-commit runs after the branch moved, so the commit, the hook's outcome and where HEAD is afterwards are three facts, read
// apart (0972 #3 on ae1395e4). Only all three as wanted is `finished`; anything else is `unknown`, naming the commit, and is
// never replayed: the commit stands, and only a read-back says what is in effect.
function afterPostCommit({ spawnGit, root, branch, commitId, post, bound }) {
  const post_commit = post.ok ? "ran" : post.cut ? `cut off at ${bound} and may still be running` : `failed: ${post.stderr}`
  const branchAfter = git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  const headAfter = git(spawnGit, root, ["rev-parse", "--verify", "-q", "HEAD"])
  const at = headAfter.ok ? headAfter.stdout.trim() : null
  const facts = { commit: commitId, post_commit, head: at }
  if (!branchAfter.ok || branchAfter.stdout.trim() !== branch || at !== commitId)
    return { state: "unknown", reason: `the commit was made, but after the post-commit hook ${at === null ? "Git could not read HEAD" : `HEAD is ${at.slice(0, 12)} on ${branchAfter.ok ? branchAfter.stdout.trim() : "no branch"}, not the commit on ${branch}`}; read back before anything else and never commit it again`, ...facts }
  if (!post.ok) return { state: "unknown", reason: `the commit was made and HEAD holds it, but the post-commit hook ${post_commit}; read back before anything else and never commit it again`, ...facts }
  return { state: "finished", reason: "committed exactly the captured change", ...facts }
}

// A name is in scope when it or one of its folders is a captured path: a lookup per folder, so a big capture stays linear.
const inScope = (scope, name) => scope.has(".") || name.split("/").some((_, i, parts) => scope.has(parts.slice(0, i + 1).join("/")))

/** null for a match, otherwise what differed or why Git couldn't tell. */
function builtAgainst({ spawnGit, root, head, tree, paths, wanted, scope }) {
  const mismatch = where => `the tree built for the commit does not match the captured change (${where})`
  const failure = {}
  const atPaths = treeLines(spawnGit, root, tree, paths, failure)
  if (atPaths === null) return `Git could not read the new tree (git ls-tree: ${failure.stderr})`
  if (!same(atPaths, wanted)) return mismatch("at the captured paths")
  const compare = head === "" ? ["ls-tree", "-r", "-z", "--full-tree", "--name-only", tree] : ["diff-tree", "-r", "-z", "--name-only", "--no-renames", head, tree]
  const changed = git(spawnGit, root, compare)
  if (!changed.ok) return `Git could not compare the new tree with HEAD (git ${compare[0]}: ${changed.stderr})`
  const captured = new Set(scope)
  const outside = changed.stdout.split("\0").filter(Boolean).filter((name) => !inScope(captured, name))
  return outside.length === 0 ? null : mismatch(`outside the captured paths: ${outside.join(", ")}`)
}

export { GIT_MAX_OUTPUT, fitsCommandLine, inScope, git, detailsAndPath, treeLines, operationAnswer, headOf, same, held, commitCaptured, budgeted, readCurrentBranch }
