// Scoped checks for the ordinary archive primitive, not mutation custody.
// Nonparticipating editors are not excluded; late failures retain actual state.
import { spawnSync } from "node:child_process"
import { existsSync, promises as fs, readFileSync } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { fastGitAnswer } from "../runtime/fast-refs.js"
import { isPathContained } from "../util/paths.js"
import { clearDeadLock, copyIndex, lockIndex } from "../util/index-lock.js"
import { removeWithRetry } from "../util/remove-retry.js"
import { renameWithRetryAsync } from "../util/rename-retry.js"
import { GIT_MAX_OUTPUT, operationAnswer } from "../util/cas-commit.js"
import { COMMIT_RETRY_TIMEOUT_MS, LOCK_RETRY_MS, LOCK_WAIT_MS, indexEntries, commitIndexPaths, changedBetween, withLocksNamed, yieldsGitLock } from "../util/git-stage.js"
import { archiveRef, checkoutOf } from "../runtime/log-entries.js"
import { clearOldFolder } from "../runtime/append-lane.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { joinTexts, textMadeFrom } from "../util/newer-text.js"
import { defaultBranchLacking } from "./committed-card.js"
import { commitFailure, commitRoute, recordCapture, withNext } from "../util/route-around.js"
import { archiveCaptureRecord, archiveCaptureRecords, removeCaptureRecord, noteTold, settleCapture } from "../util/capture-record.js"
import { resolveDeskStateDir } from "../runtime/last-start.js"
import { stoppable } from "../runtime/spawn-git-sync.js"
import { parseMarkdownText } from "../util/fm.js"
import { archivedText, archivedTrackTexts, planRetryTrackLinks, recoverLinkedFiles, retryLinkState, utf8Text } from "./archive-links.js"
import { changedNames, readsWorktreeNames } from "../util/read-only-git.js"

const isRealGit = (spawnGit) => spawnGit === spawnSync || spawnGit?.real === spawnSync
function runGit(root, args, spawnGit, options = {}) {
  const fast = isRealGit(spawnGit) ? fastGitAnswer(root, args, options.input, options.env) : null
  const call = (argv, env) => spawnGit("git", ["-C", root, ...argv], { windowsHide: true, encoding: "utf8", timeout: 10000, maxBuffer: GIT_MAX_OUTPUT, ...options, ...(env ? { env } : {}) })
  return fast ?? (readsWorktreeNames(args) ? changedNames(args, call) : call(args))
}

// What Git says about full commits and objects can't change, so one archive asks each such question once. A failure is asked again.
// Long answers are too: a task can hold many versions of a large recording, and memory mustn't grow with them.
const KEPT_ANSWER = 64 * 1024, KEPT_ANSWERS = 256
const FULL = /^[0-9a-f]{40,64}$/u
function fixedAnswer(git, args, names, ask = () => runGit(git.root, args, git.spawnGit)) {
  if (!names.every((name) => FULL.test(name))) return ask()
  const key = args.join("\0"), known = git.fixed.get(key)
  if (known) return known
  const given = ask()
  if (!given.error && (given.status === 0 || (given.status === 1 && args[0] === "merge-base")) && !(given.stdout?.length > KEPT_ANSWER) && git.fixed.size < KEPT_ANSWERS) git.fixed.set(key, given)
  return given
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const identity = (stat) => `${stat.dev}:${stat.ino}:${stat.mode & 0o170000n}`
const relative = (root, file) => path.relative(root, file).split(path.sep).join("/")
function gitPath(git, file) {
  if (isPathContained(git.physicalRoot, file)) return relative(git.root, file)
  const suffix = path.relative(git.logicalRoot, file)
  if (suffix === ".." || suffix.startsWith(`..${path.sep}`) || path.isAbsolute(suffix))
    throw Object.assign(new Error("task_archive: Keep the path inside the desk: a Git path leaves the effective desk"), { code: "task_archive_a_git_path_leaves_the" })
  return relative(git.root, path.resolve(git.physicalRoot, suffix))
}
async function present(file) {
  try { return await fs.lstat(file, { bigint: true }) } catch (error) {
    // A file can stand where the path has a folder.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
    throw error
  }
}
function readGit(root, args, spawnGit, input) {
  return gitOutput(args, runGit(root, args, spawnGit, input === undefined ? {} : { input }))
}
function gitOutput(args, answer) {
  if (answer.status !== 0 || answer.error) throw Object.assign(new Error(`task_archive: Check that Git works in this desk, then run it again: Git precondition unavailable (${args[0]}): ${answer.stderr || answer.error?.code || answer.status}`), { code: "task_archive_git_precondition_unavailable" })
  return answer.stdout
}
function gitBoolean(root, name, spawnGit) {
  const answer = runGit(root, ["config", "--bool", "--get", name], spawnGit)
  if (answer.status === 1) return true
  if (answer.status !== 0 || !["true", "false"].includes(answer.stdout.trim()))
    throw Object.assign(new Error(`task_archive: Check that Git works in this desk, then run it again: Git ${name} could not be qualified`), { code: "task_archive_git_could_not_be_qualified" })
  return answer.stdout.trim() === "true"
}
const branchName = (root, spawnGit) => String(runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"], spawnGit).stdout ?? "").trim()
// `deskRoot` is the root a successful archive schedules its push for; every route publishes exactly it (R6).
async function gitContext(root, spawnGit, deskRoot = root) {
  const physicalRoot = await fs.realpath(root)
  let marker = false
  for (let dir = physicalRoot; ; dir = path.dirname(dir)) {
    if (await present(path.join(dir, ".git"))) { marker = true; break }
    if (dir === path.dirname(dir)) break
  }
  if (!marker) return null
  const top = readGit(physicalRoot, ["rev-parse", "--show-toplevel"], spawnGit).trim()
  const head = runGit(top, ["rev-parse", "--verify", "-q", "HEAD"], spawnGit)
  if (head.status !== 0 && head.status !== 1) throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: HEAD could not be qualified; nothing was moved"), { code: "task_archive_head_could_not_be_qualified" })
  return { root: top, deskRoot, logicalRoot: path.resolve(root), physicalRoot, head: head.status === 0 ? head.stdout.trim() : null, branch: branchName(top, spawnGit), scope: [],
    fileMode: gitBoolean(top, "core.filemode", spawnGit), symlinks: gitBoolean(top, "core.symlinks", spawnGit), spawnGit, fixed: new Map() }
}
function headEntries(git, folder) {
  if (!git.head) return []
  return readGit(git.root, ["ls-tree", "-r", "-z", git.head, "--", gitPath(git, folder)], git.spawnGit)
    .split("\0").filter(Boolean).map((line) => {
      const tab = line.indexOf("\t")
      const [mode, , sha] = line.slice(0, tab).split(" ")
      return { mode, sha, path: line.slice(tab + 1), stage: "0" }
    })
}
function destinationVacant(git, archiveDir) {
  const entries = indexEntries(git.root, [gitPath(git, archiveDir)], git.spawnGit)
  if (entries === null) throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: archive destination index state is unavailable; nothing was moved"), { code: "task_archive_archive_destination_index_state_is" })
  if (entries.length || headEntries(git, archiveDir).length)
    throw Object.assign(new Error("task_archive: Remove or rename what occupies the archive destination, then run it again: archive destination is occupied in HEAD or the index (including a staged deletion); nothing was moved"), { code: "task_archive_archive_destination_is_occupied_in" })
}
const changedWhileRead = () => Object.assign(new Error("task_archive: Run it again: source changed while its bytes were being admitted"), { code: "task_archive_source_changed_while_its_bytes" })
/** The name, inside an archived folder, of the file that holds its card's text: task.md, or the file a linked card names. Null when that is outside the folder. */
export async function cardName(archiveDir) {
  const folder = await fs.realpath(archiveDir), file = await fs.realpath(path.join(archiveDir, "task.md"))
  return isPathContained(folder, file) ? relative(folder, file) : null
}
// Git stores a link with forward slashes, and Windows reads it back with its own.
const readPayload = async (file, kind) => kind === "link" ? Buffer.from((await fs.readlink(file)).split(path.sep).join("/")) : fs.readFile(file)
/** The admitted bytes of `entry`: kept for the card and what the archive rewrote, else read again and held to the admitted hash. */
async function admittedBytes(file, entry) {
  if (entry.bytes) return entry.bytes
  const bytes = await readPayload(file, entry.kind)
  if (hash(bytes) !== entry.hash) throw changedWhileRead()
  return bytes
}
// A task folder can hold gigabytes of evidence, so only the card's bytes stay in memory.
async function tree(directory) {
  const result = new Map()
  async function visit(file, key) {
    const before = await fs.lstat(file, { bigint: true })
    const entry = { identity: identity(before), mode: Number(before.mode & 0o777n) }
    if (before.isDirectory()) {
      entry.kind = "directory"
      result.set(key, entry)
      for (const name of (await fs.readdir(file)).sort()) await visit(path.join(file, name), key ? `${key}/${name}` : name)
      return
    }
    if (!before.isFile() && !before.isSymbolicLink()) throw Object.assign(new Error("task_archive: Remove the unsupported entry from the task folder, then run it again: an unsupported companion type cannot be admitted"), { code: "task_archive_an_unsupported_companion_type_cannot" })
    entry.kind = before.isSymbolicLink() ? "link" : "file"
    const bytes = await readPayload(file, entry.kind)
    entry.hash = hash(bytes)
    if (key === "task.md") entry.bytes = bytes
    const after = await fs.lstat(file, { bigint: true })
    if (identity(after) !== entry.identity || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw changedWhileRead()
    result.set(key, entry)
  }
  await visit(directory, "")
  return result
}
function sameTree(actual, expected) {
  return actual.size === expected.size && [...expected].every(([key, entry]) => {
    const found = actual.get(key)
    return found && found.identity === entry.identity &&
      found.mode === entry.mode && found.hash === entry.hash
  })
}
// `tracked` false keeps the bytes of a file Git ignores out of its object store.
function cleanHash(git, file, bytes, tracked = true) {
  const oid = readGit(git.root, ["hash-object", ...(tracked ? ["-w"] : []), "--path", gitPath(git, file), "--stdin"], git.spawnGit, bytes).trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)) throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: Git did not return a qualified clean blob"), { code: "task_archive_git_did_not_return_a" })
  return oid
}
function gitMode(entry, previous, git) {
  if (entry.kind === "link" || (previous?.mode === "120000" && !git.symlinks)) return "120000"
  if (!git.fileMode) return previous?.mode === "100755" ? "100755" : "100644"
  return entry.mode & 0o100 ? "100755" : "100644"
}
function blobHash(git, file, bytes, mode) {
  return mode === "120000"
    ? readGit(git.root, ["hash-object", "-w", "--stdin"], git.spawnGit, bytes).trim()
    : cleanHash(git, file, bytes)
}
// Check the captured bytes, never a second open of a relocated path. Only Git can apply a clean filter at the old name.
function relocatedHasher(git, baseline) {
  const configured = key => readGit(git.root, ["config", "--get", "--default=false", key], git.spawnGit).trim() !== "false"
  const auto = configured("core.autocrlf"), safe = configured("core.safecrlf")
  const filters = new Set(), text = new Set(), autoText = new Set()
  // --all distinguishes an absent filter from one named "unspecified". Split only if Git's repeated path names fill the pipe.
  function attributes(paths) {
    const args = ["check-attr", "--all", "-z", "--stdin"]
    const answer = runGit(git.root, args, git.spawnGit, { input: paths.join("\0") + "\0" })
    if (answer.error?.code === "ENOBUFS" && paths.length > 1) {
      const middle = Math.floor(paths.length / 2)
      attributes(paths.slice(0, middle))
      return attributes(paths.slice(middle))
    }
    const fields = gitOutput(args, answer).split("\0")
    if (fields.pop() !== "" || fields.length % 3 !== 0 || fields.some((value, index) => index % 3 === 0 && !baseline.has(value)))
      throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: Git returned invalid file attributes"), { code: "task_archive_git_precondition_unavailable" })
    for (let j = 0; j < fields.length; j += 3) {
      const file = fields[j], attribute = fields[j + 1], value = fields[j + 2]
      if (["filter", "working-tree-encoding", "ident"].includes(attribute)) filters.add(file)
      if (attribute === "text" && value === "auto") autoText.add(file)
      if (attribute === "eol" || attribute === "crlf" || (attribute === "text" && value !== "unset")) text.add(file)
    }
  }
  attributes([...baseline.keys()])
  const algorithm = git.head.length === 64 ? "sha256" : "sha1"
  return (file, bytes, mode) => {
    // Automatic conversion skips NUL-containing files. Explicit text rules override that; safecrlf can also refuse LF-only input.
    const forcedText = text.has(file) && !autoText.has(file)
    const eol = forcedText || ((auto || autoText.has(file)) && !bytes.includes(0))
    if (mode !== "120000" && (filters.has(file) || (eol && (safe || bytes.includes("\r\n")))))
      return cleanHash(git, path.join(git.root, file), bytes)
    return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  }
}
// Other sessions commit to the same desk all the time. A commit on this branch that leaves the archive's own paths (`git.scope`)
// alone is followed, and so, once the archive knows what it will commit (`git.expected`), is one that saved part of exactly that, such as the
// matching log (#3790). Any other change to them is refused, as are a switched branch and a commit made by an unfinished rebase or cherry-pick.
function followHead(git) {
  const now = headSha(git)
  const switched = branchName(git.root, git.spawnGit) !== git.branch
  if (now === git.head && !switched) return
  const saved = switched || !now || !git.head || !git.branch || operationAnswer(git.spawnGit, git.root) ? null
    : readGit(git.root, ["diff-tree", "-r", "-z", "--no-renames", git.head, now, "--", ...git.scope], git.spawnGit).split("\0").filter(Boolean)
  // Each change is two fields: ":<old mode> <new mode> <old sha> <new sha> <status>", then the path.
  if (!saved || !saved.every((field, i) => {
    if (i % 2 === 1) return true
    const [, mode, , sha] = field.split(" ")
    const want = git.expected?.get(saved[i + 1])
    return want?.mode === mode && want.sha === sha
  }))
    throw Object.assign(new Error("task_archive: Run it again: HEAD changed after preflight"), { code: "task_archive_head_changed_after_preflight" })
  // The recovery check needs a parent from before any part of the archive was saved.
  if (saved.length > 0) git.unsavedHead ??= git.head
  git.head = now
}
function assertGitState(git) {
  followHead(git)
  if (gitBoolean(git.root, "core.filemode", git.spawnGit) !== git.fileMode ||
      gitBoolean(git.root, "core.symlinks", git.spawnGit) !== git.symlinks)
    throw Object.assign(new Error("task_archive: Run it again: Git mode/type policy changed after preflight"), { code: "task_archive_git_mode_type_policy_changed" })
}
const byPath = entries => new Map(entries.map(entry => [entry.path, entry]))
const entryLines = entries => [...entries].map(([file, entry]) => `${entry.mode} ${entry.sha}\t${file}`).sort()
function entriesAgree(entries, expected) {
  return entries.every((entry) =>
    entry.stage === "0" && expected.get(entry.path)?.sha === entry.sha && expected.get(entry.path)?.mode === entry.mode)
}
/** The first path whose index entry isn't the one `expected` has, or undefined. */
function firstDifference(entries, expected) {
  return entries.find(entry => !entriesAgree([entry], expected))?.path ?? [...expected.keys()].find(file => !entries.some(entry => entry.path === file))
}
function indexMatches(entries, expected) {
  return entries !== null && entries.length === expected.size && entriesAgree(entries, expected)
}
// Nothing is lost by staging `expected` over this index: each entry is the one the archive read or already the one it will stage.
function indexCovered(entries, before, expected) {
  return entries !== null && entries.every(entry => entriesAgree([entry], before) || entriesAgree([entry], expected)) &&
    [...before.keys()].every(file => entries.some(entry => entry.path === file))
}
// Every failure here carries `route_around` (#561, #623). A failure that found bytes Desk did not admit gets reads only: the
// archive's admitted entries are not what the paths hold, so nothing can tell this archive's change from another session's
// edit, and no step commits either (R3).
function differsRoute(git, paths, message) {
  const route = commitRoute({ root: git.root, paths, message, readback: "unknown", deskRoot: git.deskRoot })
  route.summary = "These paths changed after Desk admitted them, so Desk did not commit, and no step here commits: read the differences, change nothing, and report them."
  return route
}
// A failure before the commit dispatch carries the admitted entries themselves (R3): their modes and blobs, on the HEAD
// preflight read and the branch it is on. The route's finish-commit check requalifies them, and commits exactly them only when
// the shared index already holds exactly them; it never commits what disk holds, so a link kept as a placeholder stays a link.
function admittedRoute(git, paths, expected, message, move, retryStaged = false) {
  const branch = git.spawnGit("git", ["-C", git.root, "symbolic-ref", "--short", "-q", "HEAD"], { windowsHide: true, encoding: "utf8", timeout: 10000 })
  const name = branch.status === 0 ? String(branch.stdout).trim() : ""
  const capture = name && name === git.branch && git.head ? { before: git.unsavedHead ?? git.head, branch: name, expected: entryLines(expected) } : null
  // A lost staging reply can leave the whole move staged. Keep the hand finish then, but not when the index holds the source, or a card an earlier run staged.
  const staged = move && expected.has(`${paths[1]}/task.md`) ? indexEntries(git.root, paths.slice(0, 2), git.spawnGit) : null
  const unstagedArchive = retryStaged || (staged?.length && !indexMatches(staged, new Map([...expected].filter(([file]) => file.startsWith(`${paths[1]}/`)))))
    ? { track: path.basename(path.dirname(move.srcDir)), slug: move.slug } : null
  // The check needs Desk's record to accept moved files whose content the archive changed.
  const captureId = unstagedArchive && capture && move.versions().some(line => line.includes(`\t${paths[1]}/`)) ? move.recordId : null
  return commitRoute({ root: git.root, paths, message, readback: "absent", deskRoot: git.deskRoot, capture, captureId, unstagedArchive })
}
// A writer can stage a file between the last two index reads. Hold Git's lock across one final comparison and the replacement.
// Git updates a copy of the current index, so even unrelated work staged during preflight survives.
// The lock names this process, so the next writer clears it if Desk is stopped here.
// `waits` lets a first move wait for a writer that holds the lock briefly. Any other write is told about a held lock at once.
// A move rechecks its branch under the lock even when it didn't have to wait.
// Answers null when a path in `git.scope` holds neither its `before` entry nor its `expected` one: another writer staged it.
export async function stageLocked(git, before, expected, update, waits, recheck) {
  const index = readGit(git.root, ["rev-parse", "--path-format=absolute", "--git-path", "index"], git.spawnGit).replace(/\r?\n$/u, "")
  if (!path.isAbsolute(index)) return null
  const lock = `${index}.lock`, prepared = `${index}.desk-${process.pid}`
  const refusal = { status: 128, stderr: `fatal: Unable to create '${lock}': File exists.` }
  const take = () => lockIndex(index, "archiving in this checkout")
  const deadline = Date.now() + LOCK_WAIT_MS
  let taken = take(), waited = false
  if (taken === "held") {
    clearDeadLock((args, _timeout, env) => runGit(git.root, args, git.spawnGit, { env: { ...process.env, ...env } }), index)
    taken = take()
  }
  while (taken === "held") {
    if (!waits || yieldsGitLock() || Date.now() >= deadline) return refusal
    waited = true
    await delay(LOCK_RETRY_MS)
    taken = take()
  }
  if (taken !== "locked") throw taken
  try {
    if (waited && operationAnswer(git.spawnGit, git.root)) return refusal
    if (recheck) recheck()
    else if (waited) assertGitState(git)
    const current = indexEntries(git.root, git.scope, git.spawnGit)
    if (recheck && current === null) return { status: 1, stderr: "git ls-files failed while checking the linked cards under the index lock" }
    if (!indexCovered(current, before, expected)) return null
    if (existsSync(index)) copyIndex(index, prepared)
    const result = update({ ...process.env, GIT_INDEX_FILE: prepared })
    if (result.status === 0 && !result.error && !result.signal) await renameWithRetryAsync(prepared, index)
    return result
  } finally {
    // A Git that was killed leaves its own lock on the prepared index.
    try { for (const file of [`${prepared}.lock`, prepared]) removeWithRetry(file, { force: true }) }
    finally { removeWithRetry(lock, { force: true }) }
  }
}
// The archive's index update is what `git mv` does, written in one step: every path not in `expected` leaves the index and every
// entry in `expected` goes in as admitted. No `git add` runs, so a tracked file a .gitignore pattern matches moves like any other.
// `files` can be tens of thousands, too many for a command line, so Git is given the paths that hold them (`git.scope`) instead.
async function publishExpected(git, files, expected, message, move, before) {
  git.expected = expected
  assertGitState(git)
  const paths = git.scope
  const none = "0".repeat([...expected.values()][0].sha.length)
  const input = files.map((file) => {
    const entry = expected.get(file)
    return entry ? `${entry.mode} ${entry.sha}\t${file}\0` : `0 ${none}\t${file}\0`
  }).join("")
  // A retry cannot work out afterwards what the archive wrote and what another writer did, so Desk records it before Git can refuse.
  if (move) move.recordId = move.record({ paths, message, expected: entryLines(expected), wrote: move.wrote })
  const firstMove = move && !move.relocated
  const update = env => git.spawnGit("git", ["-C", git.root, "update-index", "-z", "--index-info"],
    { windowsHide: true, encoding: "utf8", timeout: 10000, input, env })
  const updated = await stageLocked(git, before, expected, update, Boolean(firstMove)).catch(error => ({ status: 1, stderr: error.message }))
  if (!updated) return withNext({ status: "failed", reason: "the index changed before staging the archive; outside edits were retained", route_around: differsRoute(git, paths, message) })
  if (updated.status !== 0 || updated.error || updated.signal) return { status: "failed", reason: withLocksNamed(git.root, updated.stderr, git.spawnGit) || updated.error?.code || `git update-index exited ${updated.status} without a reason, probably because another Git process held the index; nothing was committed, so run route_around`, route_around: admittedRoute(git, paths, expected, message, move) }
  // Written entries carry no stat data; a refresh restores it, as `git mv` keeps it, so a sparse checkout can still leave the files out.
  git.spawnGit("git", ["-C", git.root, "update-index", "-q", "--refresh"], { windowsHide: true, encoding: "utf8", timeout: COMMIT_RETRY_TIMEOUT_MS })
  const entries = indexEntries(git.root, paths, git.spawnGit)
  if (!indexMatches(entries, expected))
    return { status: "failed", reason: "the staged archive differs from the admitted entries; no commit was attempted", route_around: differsRoute(git, paths, message) }
  assertGitState(git)
  // A worktree on another branch publishes to the remote's default branch the way task_update and desk_save do (#2682).
  // `keepLocal: true` preserves a diverged feature branch's earlier commits by also committing the published archive locally.
  const target = defaultBranchForPublication(git.root, git.spawnGit)
  if (target !== null) {
    // The publish fetch can reveal a reader declared after the worktree admitted this move.
    const [source, destination] = paths
    // Nothing on the default branch is lost when nobody has changed the file there since the archive, or Desk's own new log entry, took in what it holds,
    // or when this archive publishes exactly that version.
    const carried = (file, commit) => {
      if (move === null) return false
      const shaAt = (at, name = file) => `${fixedAnswer(git, ["rev-parse", "--verify", "-q", `${at}:${name}`], [at]).stdout}`.trim()
      const there = shaAt(commit), known = [lastShared(git, commit), ...tookCommits(git, source)].map(at => shaAt(at))
      // What the log lacks of the version it was made from, `askAboutLog` has asked about.
      if ([source, destination].some(folder => file === `${folder}/log.md`) && shaAt(textMadeFrom({ top: git.root, file, onto: commit, spawnGit: git.spawnGit })) === there) return true
      // A task that is gone there altogether is only in this archive now.
      return known.includes(there) || (file.startsWith(`${source}/`) ? shaAt(commit, source) === "" : there === expected.get(file)?.sha)
    }
    const published = publishCardCommit({ root: git.root, relPaths: paths, message, defaultBranch: target, spawnGit: git.spawnGit,
      carried,
      keepLocal: true, requireUnchanged: true, cardBase: String(git.head), expectedEntries: entryLines(expected) })
    if (!published.ok) {
      const failure = commitFailure({ root: git.root, paths, message, committed: published, deskRoot: git.deskRoot })
      return move && published.changedThere ? { ...failure, changedThere: published.changedThere } : failure
    }
    git.published = {
      commit: published.commit,
      readers: published.readers,
      ...(published.checkout !== undefined ? { checkout: published.checkout, checkout_note: published.checkout_note } : {}),
    }
    return undefined
  }
  let committed = commitIndexPaths(git.root, paths, entries, message, git.spawnGit, undefined, { head: git.head, budgetMs: COMMIT_RETRY_TIMEOUT_MS })
  if (committed.overtaken && firstMove && !committed.landed) {
    const retry = await matchingLogRetry(git, move)
    if (retry) {
      const changed = changedBetween(git.root, paths, git.head, retry.head, null, git.spawnGit)
      const staged = indexEntries(git.root, paths, git.spawnGit)
      const log = expected.get(retry.log)
      const rewroteCard = move.wrote.some(line => line.endsWith(`\t${paths[1]}/task.md`))
      if (rewroteCard && changed?.length === 1 && changed[0] === retry.log && log &&
          entriesAgree([retry.saved], new Map([[retry.log, log]])) && indexMatches(staged, expected)) {
        committed = commitIndexPaths(git.root, paths, staged, message, git.spawnGit, undefined, { head: retry.head, budgetMs: COMMIT_RETRY_TIMEOUT_MS })
        if (!committed.ok) {
          committed.archiveRetry = retry
          const failure = commitFailure({ root: git.root, paths, message, committed, deskRoot: git.deskRoot })
          const route = admittedRoute(git, paths, expected, message, move, true)
          if (route.steps.some(step => step.tool === "task_archive")) route.summary = `The archive's commit returned: ${failure.reason}. Read back the captured move, then only on exit 3 let task_archive finish it.`
          return withNext({ ...failure, route_around: route })
        }
      } else if (!rewroteCard) committed.archiveRetry = retry
    }
    // The recheck couldn't answer (a busy Mac's Git can time out): HEAD has moved, so the plain finish could only answer unknown. The archive check reads Desk's record, which excuses the card this call wrote.
    else if (retry === undefined) committed.archiveCheck = { captureId: move.recordId, task: { track: path.basename(path.dirname(move.srcDir)), slug: move.slug } }
  }
  return committed.ok ? undefined : commitFailure({ root: git.root, paths, message, committed, deskRoot: git.deskRoot })
}

// A log-only winner can leave the exact move staged. Use the retry's own checks before recommending it; never relax the hand finish.
// Null when the checks found something else changed; undefined when Git couldn't answer them.
const GIT_UNANSWERED = "task_archive: Check that Git works in this desk"
async function matchingLogRetry(git, move) {
  try {
    const { root, spawnGit } = git
    const current = headSha(git)
    const log = `${gitPath(git, move.archiveDir)}/log.md`
    const saved = headEntries({ ...git, head: current }, move.archiveDir)
    if (saved.length !== 1 || saved[0].path !== log || operationAnswer(spawnGit, root)) return null
    const retry = await prepareArchiveState({ ...move, spawnGit, relocated: true })
    await retry.atUse()
    if (!retry.stagedRelocation || retry.git.head !== current || retry.git.branch !== git.branch) return null
    return { head: current, branch: git.branch, log, saved: saved[0], paths: retry.git.scope.filter(file => !retry.linkedFiles.has(file)), track: path.basename(path.dirname(move.srcDir)), slug: move.slug }
  } catch (error) {
    // Only Git failing to answer leaves the question open. Any other refusal found something the archive must not take in.
    return String(error.message).startsWith(GIT_UNANSWERED) ? undefined : null
  }
}
const unchangedSince = (git, before, file) =>
  runGit(git.root, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", before, git.head, "--", file], git.spawnGit).status === 0
// A Git that can't answer never counts as an empty file: that would be written over somebody's text.
function blobBytes(git, sha, how = ["blob"]) {
  const args = ["cat-file", ...how, sha], ask = () => git.spawnGit("git", ["-C", git.root, ...args], { windowsHide: true, timeout: 10000, maxBuffer: GIT_MAX_OUTPUT })
  // With filters the bytes also follow settings, which can change.
  const { status, stdout } = how[0] === "blob" ? fixedAnswer(git, args, [sha], ask) : ask()
  if (status !== 0) throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: Git gave no text for a saved version of one of the task's files, so that file was left as it is"), { code: "task_archive_git_could_not_read_a_file" })
  return stdout
}
// Where this branch last had the default branch's version of everything.
const lastShared = (git, name) => {
  const onto = FULL.test(name) ? name : commitAt(git, name)
  return `${fixedAnswer(git, ["merge-base", git.head, onto], [git.head, onto]).stdout}`.trim() || git.head
}
const isAncestor = (git, old, commit) => fixedAnswer(git, ["merge-base", "--is-ancestor", old, commit], [old, commit]).status === 0
// Private refs per stopped archive and side ("head", or "main" for the default branch), for this checkout only: the commit up to which everything done in
// the old folder is in the archived one, or was named to the person who then archived again, and as "-next" the one a retry was taking in when it stopped.
// "-done" lists the files that retry had finished: they can have been edited since, so they aren't joined again.
// They outlive Desk's own record of the archive.
// "base" is the commit the archive moved the folder from, or what `movedFrom` found: every file taken in makes the archived folder look more like a later
// commit. "asked" names the two cards somebody was asked about: whether the two folders hold the same task.
const tookRef = archiveRef, tookRefs = source => path.posix.dirname(tookRef(source, "base"))
const commitAt = (git, name) => `${runGit(git.root, ["rev-parse", "--verify", "-q", name], git.spawnGit).stdout}`.trim()
const tookCommits = (git, source) => ["main", "head"].map(side => commitAt(git, tookRef(source, side))).filter(Boolean)
// What retries were taking in when they stopped, with the names of the files each had finished.
const begunCommits = (git, source) => ["main", "head"].map(side => ["next", "done"].map(part => commitAt(git, tookRef(source, `${side}-${part}`))))
  .filter(([commit]) => commit).map(([commit, list]) => ({ commit, names: list ? `${blobBytes(git, list)}`.split("\0") : [] }))
// Git keeps these in the checkout's own folder, one file each unless it stores refs in tables. Looking there costs an ordinary archive no call to Git.
function forgetTook(git, source) {
  const { dir } = checkoutOf(git.root)
  if (![tookRefs(source), "reftable"].some(name => existsSync(path.join(dir, name)))) return
  const kept = `${runGit(git.root, ["for-each-ref", "--format=%(refname)", tookRefs(source)], git.spawnGit).stdout}`.split("\n").filter(Boolean)
  for (const name of kept) runGit(git.root, ["update-ref", "-d", name], git.spawnGit)
}
const keepRef = (git, source, name, commit) => runGit(git.root, ["update-ref", tookRef(source, name), commit], git.spawnGit)
const same = (one, other) => one?.sha === other?.sha && one?.mode === other?.mode
/**
 * The commit a stopped archive moved the folder from, when Desk's own record of that is lost: the one kept in this checkout as it began, or, for an archive
 * begun by hand or by an earlier Desk, the one whose files are nearest to the archived ones, counted in lines, and the oldest of several as near, because a base that is too new would leave out what somebody did in between.
 */
async function movedFrom(git, { source, effectiveRoot, srcDir, archiveDir }) {
  const kept = commitAt(git, tookRef(source, "base"))
  if (kept && isAncestor(git, kept, git.head)) return kept
  const lines = new Map(), linesOf = text => text === null ? null : new Set(text.replaceAll("\r\n", "\n").split("\n"))
  // As it was, and with its links as the archive writes them: it can have stopped before it came to this file.
  const versionsOf = (name, sha) => {
    const key = `${sha} ${name}`
    if (!lines.has(key)) {
      const text = utf8Text(blobBytes(git, sha)), file = path.join(archiveDir, name)
      const both = text !== null && name.endsWith(".md") ? [text, archivedText({ text, rel: relative(effectiveRoot, file), effectiveRoot, srcDir, archiveDir })] : [text]
      lines.set(key, both.map(linesOf))
    }
    return lines.get(key)
  }
  const here = new Map()
  for (const [name, entry] of await tree(archiveDir)) {
    if (entry.kind === "directory") continue
    const bytes = await readPayload(path.join(archiveDir, name), entry.kind)
    here.set(name, { lines: linesOf(utf8Text(bytes)), sha: blobHash(git, path.join(archiveDir, name), bytes, entry.kind === "link" ? "120000" : "100644") })
  }
  const missingFrom = (one, other) => [...one].filter(line => !other.has(line)).length
  const apart = (name, sha) => {
    const mine = here.get(name)
    if (mine?.sha === sha) return 0
    const held = mine ? mine.lines : new Set()
    return Math.min(...(sha === undefined ? [new Set()] : versionsOf(name, sha)).map(theirs => theirs && held ? missingFrom(theirs, held) + missingFrom(held, theirs) : 1))
  }
  let nearest, least = Infinity
  for (const commit of readGit(git.root, ["log", "--full-history", "--topo-order", "--format=%H", git.head, "--", source], git.spawnGit).split("\n").filter(Boolean)) {
    const files = new Map(headEntries({ ...git, head: commit }, srcDir).map(entry => [entry.path.slice(source.length + 1), entry.sha]))
    if (files.size === 0) continue
    let distance = 0
    for (const name of new Set([...here.keys(), ...files.keys()])) distance += apart(name, files.get(name))
    if (distance <= least) [nearest, least] = [commit, distance]
  }
  keepRef(git, source, "base", nearest)
  return nearest
}
/**
 * Whether the archived folder is the task that the last commit still has at its old place: `task` is "same", "different" or "unknown" when nothing
 * tells. `asked` is what `keepRef` keeps once somebody was asked about them.
 * Beside Desk's trace of an archive that never finished it is the same task when the card at the old place is still the one that archive began with: the
 * same, or with the same exact date, or without one with the same words. That trace doesn't count once the old folder has been
 * gone from Git: then somebody finished that archive by hand, and can have used the name again. Any other card there can be another task's, also one that
 * differs only by its date, for somebody can copy a card. So then somebody is asked.
 * It is also the same when the old folder is gone from the disk and the archived one has every file of it exactly as committed, for nothing can be lost
 * then, or when the archived card was saved out of that folder.
 * Otherwise the date tells. Desk stamps a card's `created` to the second, and an archive never changes it. An older card can have only the day, which two
 * tasks can share, as they can share every word.
 */
async function archivedTask(git, srcDir, archiveDir) {
  const read = text => {
    try {
      return parseMarkdownText(text, "task.md").data
    } catch {
      return { created: null }
    }
  }
  const created = text => {
    const value = read(text).created, at = value instanceof Date || /T\d\d:\d\d:\d\d/u.test(value) ? new Date(value) : NaN
    return value === null ? null : Number.isNaN(+at) ? String(value) : at.toISOString()
  }
  const [held] = headEntries(git, path.join(srcDir, "task.md")), file = path.join(archiveDir, "task.md"), source = gitPath(git, srcDir)
  const texts = [held && `${blobBytes(git, held.sha)}`, (await present(file))?.isFile() ? await fs.readFile(file, "utf8") : undefined]
  const [was, now] = texts.map(text => text === undefined ? null : created(text)), [old, archived] = [was, now].map(value => Date.parse(value ?? ""))
  const known = !Number.isNaN(old) && !Number.isNaN(archived)
  const began = [...stoppedRecords(git, source, gitPath(git, archiveDir)).map(record => record.before), commitAt(git, tookRef(source, "base"))]
  const goneAt = commit => headEntries({ ...git, head: commit }, srcDir).length === 0
  const stood = commit => commit !== "" && isAncestor(git, commit, git.head) && !goneAt(commit) &&
    !new Set(gitOutput(["log"], fixedAnswer(git, ["log", "--format=%H", "--full-history", "--diff-filter=D", `${commit}..${git.head}`, "--", source], [commit, git.head])).split("\n").filter(Boolean)).values().some(goneAt)
  const textAt = (commit, name) => {
    const [entry] = headEntries({ ...git, head: commit }, path.join(srcDir, name))
    return entry && `${blobBytes(git, entry.sha)}`
  }
  const body = text => text.replace(/^---\r?\n[^]*?\n---\r?\n/u, "").trim()
  const itsCard = commit => {
    const text = textAt(commit, "task.md")
    if (text === undefined || texts[0] === undefined) return false
    if (text === texts[0]) return true
    if (created(text) !== was || exact(was)) return created(text) === was
    return body(text) !== "" && body(text) === body(texts[0])
  }
  const exact = value => /T\d\d:\d\d:\d\d/u.test(value) && !/T00:00:00(?:\.0+)?Z?$/u.test(value)
  const traces = began.filter(stood)
  // The commit that last took the old card out, with the ones before it.
  const cardGone = () => readGit(git.root, ["log", "--format=%H %P", "--full-history", "--diff-filter=D", git.head, "--", `${source}/task.md`], git.spawnGit).split("\n")[0].split(" ")
  // The commit that saved the archived card took this task's old one out and left the rest of the task there as it was.
  const cardSaved = () => {
    const [commit, parent] = cardGone()
    if (!stood(commit)) return false
    const [[card, earlier], left] = [[commit, parent].map(head => headEntries({ ...git, head }, file)[0]), headEntries({ ...git, head: parent }, srcDir)]
    return Boolean(card) && !same(card, earlier) && created(`${blobBytes(git, card.sha)}`) === created(textAt(parent, "task.md")) &&
      headEntries({ ...git, head: commit }, srcDir).every(entry => left.some(other => other.path === entry.path && same(other, entry)))
  }
  // Whether a card with the same date as the one that was there is at another place now, or could be: then it took its answer with it.
  const cardMoved = text => {
    const line = /^created:.*$/mu.exec(text)?.[0].trim()
    return !line || runGit(git.root, ["grep", "-q", "-F", "-e", line, git.head, "--", ":(top,glob)**/task.md", `:(top,exclude,literal)${gitPath(git, file)}`], git.spawnGit).status !== 1
  }
  const wholeHere = async () => {
    if (!held && cardSaved()) return true
    if (await present(srcDir)) return false
    // A lost card is asked for by name later, so it doesn't count here as long as something else shows the task.
    const entries = headEntries(git, srcDir).filter(entry => texts[1] !== undefined || entry.path !== held.path)
    for (const entry of entries) {
      const file = path.join(archiveDir, entry.path.slice(source.length + 1)), stat = await present(file), kind = stat?.isSymbolicLink() ? "link" : "file"
      if (!stat || (kind === "file" && !stat.isFile()) || blobHash(git, path.join(srcDir, path.relative(archiveDir, file)), await readPayload(file, kind), entry.mode) !== entry.sha) return false
    }
    return entries.length > 0
  }
  const task = traces.some(itsCard) ? "same" : traces.length ? "unknown" : known && old !== archived ? "different" : known && exact(was) && exact(now) ? "same" : "unknown"
  return { task: task === "unknown" && await wholeHere() ? "same" : task, asked: async () => {
    const live = path.join(srcDir, "task.md"), [, parent] = held ? [] : cardGone(), gone = parent && textAt(parent, "task.md")
    const here = (await present(live))?.isFile() ? await fs.readFile(live, "utf8") : texts[0] ?? (gone && cardMoved(gone) ? undefined : gone)
    return readGit(git.root, ["hash-object", "-w", "--stdin"], git.spawnGit, [here, texts[1]].join("\0").replaceAll("\r\n", "\n")).trim()
  } }
}
/**
 * The task's files in `commit` by name: `old` as somebody last had them in the old folder, and `archived` as they stand at the new place once the old
 * folder is gone altogether. Saving one archived file takes its old path out of the branch, with whatever somebody had changed there, so `old` then has the
 * version from just before. Only a file that somebody deleted is missing. `first` has the files as the archive found them, in the commit `from`.
 */
function taskFiles(git, { from, first, commit, srcDir, archiveDir }) {
  const [source, destination] = [srcDir, archiveDir].map(folder => gitPath(git, folder))
  const at = (head, folder, place) => new Map(headEntries({ ...git, head }, folder).map(entry => [entry.path.slice(place.length + 1), entry]))
  const old = at(commit, srcDir, source), standing = old.size, archived = at(commit, archiveDir, destination)
  if (commit === from || (archived.size === 0 && standing > 0)) return { old, archived: null }
  const removals = new Map()
  let commitThere = null
  const fields = readGit(git.root, ["log", "-m", "-z", "--format=%H", "--raw", "--no-renames", "--no-abbrev", "--diff-filter=D", `${from}..${commit}`, "--", source], git.spawnGit).split("\0")
  for (const [i, field] of fields.entries()) {
    const text = field.trim()
    if (/^[0-9a-f]{40,64}$/u.test(text)) commitThere = text
    if (!text.startsWith(":")) continue
    const [mode, , sha] = text.slice(1).split(" "), name = fields[i + 1].slice(source.length + 1)
    removals.set(name, [...removals.get(name) ?? [], { mode, sha, commit: commitThere }])
  }
  for (const [name, [last, ...earlier]] of removals) {
    if (old.has(name) || headEntries({ ...git, head: last.commit }, path.join(archiveDir, name)).length === 0) continue
    // A merge takes the path out of both its sides, and one of them can still have the file as the archive found it.
    const { mode, sha } = [last, ...earlier].find(entry => !same(entry, first.get(name))) ?? last
    old.set(name, { mode, sha, path: `${source}/${name}` })
  }
  return { old, archived: standing === 0 && archived.size > 0 ? archived : null }
}
/**
 * Puts what somebody did in the old folder since it moved, here or on the default branch, into the archived one, as Git merges a change to a renamed
 * file. Each side is taken in whole or not at all, so nothing is taken in twice when somebody pushes again in between. Returns `{ changed, deleted, files,
 * lines, waits, clash }`. `changed` names every file somebody changed there, `deleted` those that are gone there and here, `files` has the versions there,
 * and `lines` the entries written, for a retry without Desk's record of the archive. `waits` names a file here that has to be saved or put back first.
 * `inTheWay` names something here that stands where a file from there has to go.
 * `clash` lists the files where the two can't be joined: they stay as they are, and the next call goes ahead with them.
 */
export async function takeInOldFolder({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit }) {
  const took = { changed: new Set(), deleted: new Set(), files: new Map(), lines: [], waits: null, inTheWay: null, clash: null }, git = await gitContext(effectiveRoot, spawnGit)
  // Once this branch has committed the move, its old folder has nothing left to take in.
  if (!git?.head || headEntries(git, srcDir).length === 0) return took
  const [source, destination] = [srcDir, archiveDir].map(dir => gitPath(git, dir))
  const target = defaultBranchForPublication(git.root, spawnGit), onto = target === null ? null : `refs/remotes/origin/${target}`
  // What another machine has pushed since is only seen once it is fetched. Without an answer the archive goes by what is here, and publishing it asks again.
  if (target !== null) stoppable(spawnGit)("git", ["-C", git.root, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${target}:${onto}`], { windowsHide: true, encoding: "utf8", timeout: 30000 })
  const [record] = stoppedRecords(git, source, destination)
  const { task, asked } = await archivedTask(git, srcDir, archiveDir), [here, there] = [srcDir, archiveDir].map(folder => JSON.stringify(relative(deskRoot, folder)))
  if (task === "different")
    throw Object.assign(new Error(`task_archive: Copy ${here} back from the last commit under another name, save both paths with desk_save, then archive it under that name: its folder is gone from the disk, and ${there} holds a different task; nothing was changed`), { code: "task_archive_archive_holds_a_different_task" })
  if (task !== "same" && commitAt(git, tookRef(source, "asked")) !== await asked()) {
    keepRef(git, source, "asked", await asked())
    throw Object.assign(new Error(`task_archive: Check whether ${here} in the last commit and ${there} hold the same task: their cards can't show it, and ${here} is gone from the disk. If they do, an earlier archive stopped halfway: run it again, and it is finished. If they don't, copy ${here} back from the last commit under another name, save both paths with desk_save, then archive it under that name; nothing was changed`), { code: "task_archive_archive_may_hold_a_different_task" })
  }
  await knowLog(git, { record, took, onto, archiveDir })
  const context = { record, took, onto, effectiveRoot, srcDir, archiveDir }
  const base = record?.before ?? await movedFrom(git, { source, effectiveRoot, srcDir, archiveDir })
  const tips = [["head", git.head], ["main", onto === null ? "" : commitAt(git, onto)]].filter(([, tip]) => tip)
  for (const [side, tip] of tips) {
    // Counted from where the archive stopped: a save made since can have brought this branch up to the default branch.
    const from = side === "main" ? lastShared({ ...git, head: base }, onto) : base
    const first = new Map(headEntries({ ...git, head: from }, srcDir).map(entry => [entry.path.slice(source.length + 1), entry]))
    // The default branch never had the task.
    if (first.size === 0) continue
    // What an earlier retry had begun to take in comes first: half of it may be here.
    // A save made since can have brought either side up to it.
    const begun = begunCommits(git, source).filter(({ commit }) => isAncestor(git, commit, tip)).sort((a, b) => isAncestor(git, b.commit, a.commit) - isAncestor(git, a.commit, b.commit))
    const [nextRef, doneRef] = ["next", "done"].map(part => tookRef(source, `${side}-${part}`))
    for (const to of new Set([...begun.map(({ commit }) => commit), tip])) {
      const last = tookCommits(git, source).filter(commit => isAncestor(git, commit, to) && isAncestor(git, from, commit))
        .reduce((newest, commit) => isAncestor(git, commit, newest) ? newest : commit, from)
      const files = commit => taskFiles(git, { from, first, commit, srcDir, archiveDir })
      const before = files(last), now = files(to), items = [], done = begun.filter(({ commit }) => commit === to).flatMap(({ names }) => names)
      for (const name of new Set([...first.keys(), ...before.old.keys(), ...now.old.keys()])) {
        const [was, is] = [before.old.get(name), now.old.get(name)]
        if (same(first.get(name), is) && same(was, is)) continue
        took.changed.add(name)
        if (is) took.files.set(name, is)
        if (!same(was, is) && !done.includes(`old ${name}`)) items.push(await fileHere(git, { name, before: was, now: is, known: [first, now.old] }, context))
      }
      // Somebody finished the archive there. What they did to it since the old folder went is a change too, unless this checkout wrote it.
      for (const [name, is] of now.archived ?? []) {
        const [was, movedAlready] = before.archived?.has(name) ? [before.archived.get(name), true] : [now.old.get(name), false]
        const item = await fileHere(git, { name, before: was, now: is, known: [first, now.old], there: true, movedAlready }, context)
        if (same(was, is) || same(item.here, is) || item.wrote(is)) continue
        took.changed.add(name)
        took.files.set(name, is)
        if (!done.includes(`new ${name}`)) items.push(item)
      }
      took.waits = items.find(item => item.waits)?.name ?? null
      if (took.waits !== null) return took
      // An archive finished there without a change of its own is news too: publishing asks whether this one knows of it.
      const news = last !== to && (took.changed.size > 0 || now.archived !== null)
      if (news) {
        // A list from another commit says nothing about this one.
        if (done.length === 0) runGit(git.root, ["update-ref", "-d", doneRef], spawnGit)
        runGit(git.root, ["update-ref", nextRef, to], spawnGit)
      }
      const clash = []
      for (const item of items) {
        const outcome = await takeInFile(git, item, context)
        if (outcome === "clash") clash.push(item)
        if (outcome?.inTheWay) took.inTheWay = { here: relative(deskRoot, outcome.inTheWay), old: relative(deskRoot, path.join(srcDir, item.name)) }
        if (outcome === "waits") took.waits = item.name
        if (took.waits ?? took.inTheWay) return took
        if (outcome === undefined && last !== to) {
          done.push(`${item.there ? "new" : "old"} ${item.name}`)
          runGit(git.root, ["update-ref", doneRef, readGit(git.root, ["hash-object", "-w", "--stdin"], spawnGit, done.join("\0")).trim()], spawnGit)
        }
      }
      if (news) for (const args of [[tookRef(source, side), to], ["-d", nextRef], ["-d", doneRef]]) runGit(git.root, ["update-ref", ...args], spawnGit)
      for (const name of took.changed) if (!now.old.has(name) && !await present(path.join(archiveDir, name))) took.deleted.add(name)
      if (clash.length) {
        const place = (item, dir) => relative(deskRoot, path.join(dir, item.name))
        took.clash = clash.map(item => ({ old: place(item, srcDir), now: place(item, archiveDir), deleted: !item.now,
          look: item.now ? ["git", "-C", git.root, ...(item.before ? ["diff", item.before.sha] : ["show"]), item.now.sha] : null }))
        return took
      }
    }
  }
  return took
}
// Desk's own new entries go into the archived log after an earlier retry wrote it, so no commit or record holds the two together. Such a log is nobody's
// unsaved work when it has every entry of the version Desk last wrote, and each other one is in a version Git or Desk's record has.
async function knowLog(git, { record, took, onto, archiveDir }) {
  const file = path.join(archiveDir, "log.md"), key = gitPath(git, file), stat = await present(file)
  const wrote = (record?.wrote ?? []).filter(line => line.endsWith(`\t${key}`)).map(line => line.split(/[ \t]/u)[1])
  if (!stat?.isFile() || wrote.length === 0) return
  const sha = cleanHash(git, file, await fs.readFile(file)), there = [git.head, onto].filter(Boolean).flatMap(head => headEntries({ ...git, head }, file))
  if (wrote.includes(sha)) return
  const entries = blob => `${blobBytes(git, blob)}`.split(/^(?=## \d{4}-\d\d-\d\d)/mu).map(entry => entry.trim())
  // Nothing in Git refers to what only the record names, so Git may have cleaned it up.
  const kept = wrote.filter(blob => runGit(git.root, ["cat-file", "-e", blob], git.spawnGit).status === 0)
  if (kept.at(-1) !== wrote.at(-1)) return
  const here = entries(sha), known = new Set([...kept, ...there.map(entry => entry.sha)].flatMap(entries))
  if (here.every(entry => known.has(entry)) && entries(wrote.at(-1)).every(entry => here.includes(entry)))
    keepLines(git, record, took, key, [`${gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, there[0], git)} ${sha}\t${key}`])
}
// Adds what the archive writes to its record. Only the last entry there can be missing from the disk, so that one stays last unless it is this file's.
function keepLines(git, record, took, key, lines) {
  took.lines.push(...lines)
  if (!record) return
  const wrote = record.wrote.filter(line => !lines.includes(line)), end = wrote.at(-1)?.endsWith(`\t${key}`) ? wrote.length : Math.max(0, wrote.length - 1)
  record.wrote = [...wrote.slice(0, end), ...lines, ...wrote.slice(end)]
  changeRecord(() => recordCapture({ root: git.root, deskRoot: record.desk_root, paths: record.paths, message: record.message, id: record.id,
    capture: { before: record.before, branch: record.branch, expected: record.expected, wrote: record.wrote, found: record.found } }))
}
// A changed file as it stands in the archived folder. `waits` says that somebody has to save it, or put it back, before anything can be joined with it.
async function fileHere(git, item, { record, took, onto, archiveDir }) {
  const { name, before, now, known } = item
  const file = path.join(archiveDir, name), key = gitPath(git, file), stat = await present(file), kind = stat?.isSymbolicLink() ? "link" : "file"
  const wrote = entry => [...record?.wrote ?? [], ...took.lines].includes(`${entry.mode} ${entry.sha}\t${key}`)
  if (!stat && !await standsInTheWay(archiveDir, file)) return { ...item, file, key, wrote, waits: Boolean(before && now) }
  // Something else stands there now, such as a folder.
  if (!stat || (kind === "file" && !stat.isFile())) return { ...item, file, key, wrote, waits: false }
  const bytes = await readPayload(file, kind), versions = [...known.map(files => files.get(name)), ...[git.head, onto].filter(Boolean).flatMap(head => headEntries({ ...git, head }, file))]
  const held = entry => versions.some(version => same(version, entry)) || wrote(entry)
  // Where the disk can't show a link or a mode, the file counts as the one it was, or as the one it has become.
  const kinds = [before ?? now, now ?? before].map(previous => gitMode({ kind, mode: Number(stat.mode & 0o777n) }, previous, git)).map(mode => ({ mode, sha: blobHash(git, file, bytes, mode), path: key }))
  const here = kinds.find(held) ?? kinds[0], saved = held(here)
  // Git ignores one like this here, so nobody can be asked to save it.
  const blocked = !saved && !versions.slice(known.length).length && runGit(git.root, ["check-ignore", "-q", "--", key], git.spawnGit).status === 0
  return { ...item, file, key, wrote, stat, kind, bytes, here, blocked, waits: !saved && !blocked }
}
// What stands where `file` has to go: a file in place of one of its folders, or a folder that isn't empty in its own place. An empty one is taken away.
async function standsInTheWay(archiveDir, file) {
  let folder = archiveDir
  for (const part of path.relative(archiveDir, path.dirname(file)).split(path.sep).filter(Boolean)) {
    folder = path.join(folder, part)
    const stat = await present(folder)
    if (!stat) return null
    if (!stat.isDirectory()) return folder
  }
  const stat = await present(file)
  if (!stat || stat.isFile() || stat.isSymbolicLink()) return null
  return fs.rmdir(file).then(() => null, () => file)
}
// Takes one file in. Answers "clash" when it can't be joined with the one here, "waits" when somebody wrote to it just now, `{ inTheWay }` when something
// else stands in its place, and otherwise undefined.
async function takeInFile(git, { name, file, key, before, now, there: atNewPlace = false, movedAlready = false, stat, kind, bytes, here, blocked }, { record, took, effectiveRoot, srcDir, archiveDir }) {
  if (blocked) return keepHere()
  const link = kind === "link" || [before, now].some(entry => entry?.mode === "120000")
  const moved = text => name.endsWith(".md") ? archivedText({ text, rel: relative(effectiveRoot, file), effectiveRoot, srcDir, archiveDir }) : text
  const textOf = entry => entry ? utf8Text(blobBytes(git, entry.sha)) : null
  const [was, there, mine] = link ? [null, null, null] : [before, now, here].map(textOf)
  const asIs = text => text, wasMoved = movedAlready ? asIs : moved, thereMoved = atNewPlace ? asIs : moved
  const untouched = !here || here.sha === before?.sha || (mine !== null && was !== null && mine === wasMoved(was))
  if (!now) {
    if (!here || name === "task.md") return undefined
    // Whoever deleted it there meant the text as it was.
    if (!untouched) return keepHere()
    if (!await asRead()) return "waits"
    await fs.unlink(file)
    return undefined
  }
  if (here && same(here, now)) return undefined
  const inTheWay = await standsInTheWay(archiveDir, file)
  if (inTheWay) return { inTheWay }
  const mode = here && here.mode !== before?.mode ? here.mode : now.mode
  let text = null
  if (link) {
    if (!untouched) return keepHere()
  } else if (here?.sha === now.sha || before?.sha === now.sha) text = mine
  else if (there === null || (here && mine === null)) { if (!untouched) return keepHere() }
  else if (untouched) text = thereMoved(there)
  else {
    // An archive that stopped before it came to this file has left its links as they were.
    const lines = value => new Set(value.split("\n")), [old, updated, held] = [was ?? "", wasMoved(was ?? ""), mine].map(lines)
    const raw = !atNewPlace && [...old].some(line => !updated.has(line) && held.has(line))
    const joined = joinTexts({ name, base: was === null ? null : (raw ? asIs : wasMoved)(was), main: (raw ? asIs : thereMoved)(there), mine, top: git.root, gitDir: checkoutOf(git.root).dir, spawnGit: git.spawnGit })
    if (joined.clash) return keepHere()
    text = raw ? moved(joined.text) : joined.text
  }
  if (here && text === mine && mode === here.mode && text !== null) return undefined
  const line = (entryMode, sha) => `${entryMode} ${sha}\t${key}`, hereLine = here ? [line(here.mode, here.sha)] : []
  if (now.mode === "120000" && git.symlinks) {
    keepLines(git, record, took, key, [...hereLine, line(now.mode, now.sha)])
    if (!await asRead()) return "waits"
    await fs.mkdir(path.dirname(file), { recursive: true })
    if (here) await fs.unlink(file)
    return onlyNew(fs.symlink(`${blobBytes(git, now.sha)}`, file))
  }
  // Git can write every line on disk with a carriage return.
  const plain = blobBytes(git, now.sha, ["--filters", `--path=${key}`]), windows = (bytes ?? plain).includes("\r\n") && !(text ?? "").includes("\r\n")
  const next = text === null || text === there ? text !== null && text === mine ? bytes : plain : Buffer.from(windows ? text.replaceAll("\n", "\r\n") : text)
  keepLines(git, record, took, key, [...hereLine, line(mode, blobHash(git, file, next, mode))])
  if (!await asRead()) return "waits"
  await fs.mkdir(path.dirname(file), { recursive: true })
  if (kind === "link") await fs.unlink(file)
  const bits = Number((stat && kind !== "link" ? stat.mode : 0o644n) & 0o777n)
  return onlyNew(fs.writeFile(file, next, { flag: here && kind !== "link" ? "w" : "wx" }).then(() => fs.chmod(file, mode === "100755" ? bits | 0o111 : bits & ~0o111)))
  function keepHere() {
    keepLines(git, record, took, key, [`${here.mode} ${here.sha}\t${key}`])
    return "clash"
  }
  async function asRead() {
    const current = await present(file)
    if (!here) return !current
    return Boolean(current) && current.isSymbolicLink() === (kind === "link") && (await readPayload(file, kind)).equals(bytes)
  }
  function onlyNew(writing) {
    return writing.then(() => undefined, error => {
      if (error.code === "EEXIST") return "waits"
      throw error
    })
  }
}
// What Desk recorded that the interrupted archive itself wrote: every version of each path, oldest first; null when it has no record of that archive.
function recordedArchive(git, source, destination) {
  const record = archiveCaptureRecords({ stateDir: resolveDeskStateDir(), root: git.root, source, destination })
    .find(found => found.settled === undefined || unchangedSince(git, found.before, source))
  if (!record) return null
  const wrote = new Map()
  for (const line of record.wrote) {
    const [, mode, sha, file] = /^(\d+) ([0-9a-f]+)\t(.*)$/su.exec(line)
    // Desk records a write just before it makes it, so only the last one can be missing from the disk.
    wrote.set(file, [...wrote.get(file) ?? [], { mode, sha, path: file, stage: "0", before: record.before, ...(line === record.wrote.at(-1) ? { recordedAt: Date.parse(record.created) } : {}) }])
  }
  // A record an earlier Desk wrote has no `found`.
  wrote.found = record.found ?? []
  return wrote
}
const stoppedRecords = (git, source, destination) =>
  archiveCaptureRecords({ stateDir: resolveDeskStateDir(), root: git.root, source, destination }).filter(record => record.settled === undefined)
function changeRecord(change) {
  try {
    change(resolveDeskStateDir())
  } catch {
    // The archive itself is done; at worst a later retry checks or names this move's links again.
  }
}
// How a desk without Git names a move in Desk's records.
async function plainMove(effectiveRoot, srcDir, archiveDir) {
  return { root: await fs.realpath(effectiveRoot), paths: [srcDir, archiveDir].map(dir => relative(effectiveRoot, dir)) }
}
// What a retry has already said about a stopped archive, and how to add to it.
const keptAnswers = record => ({ told: record?.told ?? [], tell: told => changeRecord(stateDir => noteTold({ stateDir, record, told })) })
// Nothing is left for these records to finish. They stay readable, because an agent may still be following a check that names one.
function settleStopped(git, source, destination) {
  if (git.head) forgetTook(git, source)
  for (const record of stoppedRecords(git, source, destination)) changeRecord(stateDir => settleCapture({ stateDir, record }))
}
/**
 * What is known of an archive that stopped after moving a folder which HEAD now holds: `git` is false for a desk without Git, where `open` says whether
 * Desk has a record of an archive that never finished, and only `told`, `tell` and `settle` come with it. With Git, `stopped` says
 * whether Desk has a record of such an archive that nothing has finished since. When it has, `waiting` lists the files that hold exactly what the
 * archive wrote and that nobody has committed, `before(file)` is a file's text when the archive started (null when Git has none), `ignored(file)`
 * whether Git ignores it, `versions(file)` the texts committed there since, `committed(file)` the last of them or the one from before, `drafts()` the
 * Markdown and JSON files that differ from it, `holds(file)` whether the last commit has that file or folder, and `updated(file, ...texts)` the first of
 * `texts` the archive recorded writing there (undefined for none of them, null when it recorded nothing). `told` is what `tell` last kept, and
 * `settle()` marks the record finished.
 */
export async function stoppedArchive({ effectiveRoot, srcDir, archiveDir, spawnGit }) {
  const git = await gitContext(effectiveRoot, spawnGit)
  if (!git) {
    const move = await plainMove(effectiveRoot, srcDir, archiveDir), records = stoppedRecords({ root: move.root }, ...move.paths)
    return { git: false, stopped: false, open: records.length > 0, ...keptAnswers(records[0]), settle: () => settleStopped({ root: move.root }, ...move.paths) }
  }
  const source = gitPath(git, srcDir), destination = gitPath(git, archiveDir)
  const records = stoppedRecords(git, source, destination)
  const holds = file => runGit(git.root, ["cat-file", "-e", `${git.head}:${gitPath(git, file)}`], spawnGit).status === 0
  if (records.length === 0) return { git: true, stopped: false, holds }
  const wrote = new Set(records.flatMap(record => record.wrote)), waiting = []
  const fileOf = key => path.join(effectiveRoot, path.relative(git.physicalRoot, path.join(git.root, key)))
  const textAt = (commit, file) => {
    const shown = fixedAnswer(git, ["show", `${commit}:${gitPath(git, file)}`], [commit])
    return shown.status === 0 ? shown.stdout : null
  }
  for (const key of new Set([...wrote].map(line => line.slice(line.indexOf("\t") + 1)))) {
    const file = fileOf(key), stat = await present(file), [held] = headEntries(git, file)
    const bytes = stat?.isFile() && held ? await fs.readFile(file).catch(() => null) : null
    if (bytes === null) continue
    const line = `${gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, held, git)} ${cleanHash(git, file, bytes)}\t${key}`
    if (wrote.has(line) && line !== `${held.mode} ${held.sha}\t${key}`) waiting.push(file)
  }
  return {
    git: true, stopped: true, waiting, holds,
    before: file => textAt(records[0].before, file),
    committed: file => textAt(git.head, file),
    versions(file) {
      const log = runGit(git.root, ["log", "--format=", "--raw", "--no-renames", "--no-abbrev", "-m", `${records[0].before}..${git.head}`, "--", gitPath(git, file)], spawnGit)
      return [...new Set([...`${log.stdout}`.matchAll(/^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [AMT]/gmu)].map(([, sha]) => sha))]
        .map(sha => runGit(git.root, ["cat-file", "blob", sha], spawnGit).stdout)
    },
    drafts: () => `${runGit(git.physicalRoot, ["diff", "--name-only", "--relative", "-z", "HEAD", "--", "."], spawnGit).stdout}`.split("\0")
      .filter(key => /\.(?:md|json)$/u.test(key)).map(key => path.join(effectiveRoot, key)),
    ignored: file => runGit(git.root, ["check-ignore", "-q", "--", gitPath(git, file)], spawnGit).status === 0,
    updated(file, ...texts) {
      const lines = [...wrote].filter(line => line.endsWith(`\t${gitPath(git, file)}`))
      if (lines.length === 0) return null
      return texts.find(text => lines.some(line => line.includes(` ${cleanHash(git, file, Buffer.from(text), false)}\t`)))
    },
    ...keptAnswers(records[0]),
    settle: () => settleStopped(git, source, destination),
  }
}
/**
 * Takes away an old folder that came back after a stopped archive moved it, when it holds nothing but what is committed: Git writes it again whenever the
 * checkout takes in a change somebody made there. Throws, naming what to do, when the folder
 * holds something else, or when the archived task isn't this one, or may not be and nobody was asked yet. Without Git it does nothing.
 */
export async function clearReturnedFolder({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit }) {
  const git = await gitContext(effectiveRoot, spawnGit)
  const checkout = git && checkoutOf(git.root), source = git && gitPath(git, srcDir)
  if (!checkout) return
  const [here, there] = [srcDir, archiveDir].map(folder => JSON.stringify(relative(deskRoot, folder)))
  const { task, asked } = await archivedTask(git, srcDir, archiveDir)
  if (task === "different")
    throw Object.assign(new Error(`task_archive: Move ${here} to another name, save both paths with desk_save, then archive it under that name: ${there} already holds a different task; nothing was changed`), { code: "task_archive_archive_holds_a_different_task" })
  if (task !== "same" && commitAt(git, tookRef(source, "asked")) !== await asked()) {
    keepRef(git, source, "asked", await asked())
    throw Object.assign(new Error(`task_archive: Check whether ${here} and ${there} hold the same task: their cards can't show it. If they do, an earlier archive stopped halfway: leave both folders as they are and run it again, and they are joined. If they don't, don't run it again yet: move ${here} to another name, save both paths with desk_save, then archive it under that name; nothing was changed`), { code: "task_archive_archive_may_hold_a_different_task" })
  }
  const kept = clearOldFolder(checkout, source, spawnGit)
  if (kept === undefined) return
  const name = kept.slice(source.length + 1), [old, file, place] = [srcDir, path.join(srcDir, name), path.join(archiveDir, name)].map(file => relative(deskRoot, file))
  const why = `the task's folder has already moved, and ${JSON.stringify(old)} came back holding a file Git doesn't have; nothing was changed`
  throw await present(path.join(archiveDir, name))
    ? Object.assign(new Error(`task_archive: Copy what should stay of ${JSON.stringify(file)} into ${JSON.stringify(place)}, which is already there, and delete ${JSON.stringify(file)}, then run it again: ${why}`), { code: "task_archive_the_old_folder_came_back" })
    : Object.assign(new Error(`task_archive: Move ${JSON.stringify(file)} to ${JSON.stringify(place)} if it should stay, or delete it, then run it again: ${why}`), { code: "task_archive_the_old_folder_came_back" })
}
/**
 * Asks once about lines the task's log in `folder` lacks although Desk took them in or published them from here. Somebody can have corrected them or taken
 * them out, or the file can have been put back to an older copy, and nothing in it tells which. The same lines aren't asked about again: then they stay out.
 */
export async function askAboutLog({ effectiveRoot, deskRoot, srcDir, archiveDir, folder, spawnGit }) {
  const git = await gitContext(effectiveRoot, spawnGit), log = path.join(folder, "log.md")
  const target = git?.head ? defaultBranchForPublication(git.root, spawnGit) : null
  if (target === null) return
  const places = [srcDir, archiveDir].map(dir => gitPath(git, path.join(dir, "log.md"))), onto = `refs/remotes/origin/${target}`
  const show = (at, name) => `${fixedAnswer(git, ["show", `${at}:${name}`], [at]).stdout}`
  // A line as it is, and with its links as the archive writes them.
  const moved = text => archivedText({ text, rel: relative(effectiveRoot, path.join(archiveDir, "log.md")), effectiveRoot, srcDir, archiveDir })
  const count = text => text.split(/\r?\n/u).filter(Boolean).reduce((lines, line) => lines.set(line, (lines.get(line) ?? 0) + 1), new Map())
  const shared = places.map(name => show(lastShared(git, onto), name))
  // A log that is gone altogether lacks every line.
  const known = [(await present(log))?.isFile() ? await fs.readFile(log, "utf8") : "", ...shared, ...shared.map(moved)].map(count)
  const lacks = places.map(name => ({ name, made: textMadeFrom({ top: git.root, file: name, onto, spawnGit }) })).map(({ name, made }) => ({ name, made,
    lines: [...count(show(made, name))].filter(([line, times]) => !known.some(lines => [line, moved(line)].some(form => lines.get(form) >= times))).map(([line]) => line) }))
    .filter(({ lines }) => lines.length > 0)
  if (lacks.length === 0) return
  const source = gitPath(git, srcDir), about = readGit(git.root, ["hash-object", "-w", "--stdin"], spawnGit, JSON.stringify([...new Set(lacks.flatMap(({ lines }) => lines))])).trim()
  if (commitAt(git, tookRef(source, "log")) === about) return
  const [{ name, made, lines }] = lacks, published = `${made}:${name}`
  // Named by what it holds, so that another task's question can't replace it. The question counts as asked only once its file is there.
  const copy = path.join(checkoutOf(git.root).dir, `desk-published-log-${readGit(git.root, ["rev-parse", published], spawnGit).trim()}.md`)
  await fs.writeFile(copy, blobBytes(git, published))
  keepRef(git, source, "log", about)
  throw Object.assign(new Error(`task_archive: Check ${JSON.stringify(relative(deskRoot, log))}: ${target} has lines that this copy no longer has, such as ${lines.slice(0, 4).map(line => JSON.stringify(line)).join(", ")}. If somebody corrected them or took them out on purpose, run it again, and they stay out. If not, this is an older copy: don't run it again yet, copy the lines back from ${JSON.stringify(copy)}, which has the published log, then run it again; nothing was moved`), { code: "task_archive_log_lacks_published_lines" })
}
async function ancestry(boundary, destination) {
  const physical = await fs.realpath(boundary)
  const segments = path.relative(boundary, path.dirname(destination)).split(path.sep).filter(Boolean)
  const nodes = new Map()
  let cursor = boundary
  for (const segment of ["", ...segments]) {
    cursor = segment ? path.join(cursor, segment) : cursor
    const info = await present(cursor)
    if (!info) continue
    const real = await fs.realpath(cursor)
    if (!isPathContained(physical, real)) throw Object.assign(new Error("task_archive: Keep the path inside the desk: destination ancestry is outside the effective desk"), { code: "task_archive_destination_ancestry_is_outside_the_2" })
    nodes.set(cursor, { identity: identity(info), real, target: identity(await fs.stat(cursor, { bigint: true })) })
  }
  return { physical, async assert() {
    for (const [file, expected] of nodes) {
      const info = await present(file)
      if (!info || identity(info) !== expected.identity || await fs.realpath(file) !== expected.real ||
          identity(await fs.stat(file, { bigint: true })) !== expected.target)
        throw Object.assign(new Error("task_archive: Run it again: destination ancestor identity changed"), { code: "task_archive_destination_ancestor_identity_changed" })
    }
    const parent = await fs.realpath(path.dirname(destination))
    if (!isPathContained(physical, parent)) throw Object.assign(new Error("task_archive: Keep the path inside the desk: destination ancestry is outside the effective desk"), { code: "task_archive_destination_ancestry_is_outside_the" })
  } }
}

// The card is edited as text, which would change every byte that isn't UTF-8. Ask only once the archive is sure to update it: a card it leaves alone may hold any bytes.
async function assertTrackIsUtf8(file, git, deskRoot) {
  const bytes = await fs.readFile(file)
  if (utf8Text(bytes) !== null) return
  const kept = Buffer.from(bytes.toString("utf8"))
  const line = bytes.subarray(0, bytes.findIndex((byte, at) => byte !== kept[at])).toString("latin1").split("\n").length
  throw Object.assign(new Error(`task_archive: Save ${relative(deskRoot, file)} as UTF-8${git ? " and commit it" : ""}, then run it again: the archive can't update this card without damaging it while line ${line} has a byte that isn't UTF-8; nothing was changed`), { code: "task_archive_the_track_card_is_not_utf_8" })
}

export async function prepareArchiveState({ effectiveRoot, deskRoot = effectiveRoot, srcDir, archiveDir, srcFile, trackPlan, trackFile, slug, spawnGit, relocated = false, took }) {
  if (relocated) took ??= await takeInOldFolder({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit })
  const git = await gitContext(effectiveRoot, spawnGit, deskRoot)
  const snapshot = await tree(relocated ? archiveDir : srcDir)
  const fence = await ancestry(effectiveRoot, archiveDir)
  let track = null
  let tracked = []
  let originals = new Map()
  let sourceIndex = new Map()
  let destinationIndex = new Map()
  let stagedRelocation = false
  // What a retry goes by for each moved file, by its new path: the entry its bytes were known by.
  let admitted = new Map()
  let sourceNames = new Set()
  const ignoredNames = new Set()
  const still = relocated ? "the folder has already moved" : "nothing was moved"
  // A change in the moved folder that nobody has saved, named with the step that lets the retry go on: once it is committed, the retry takes it in.
  const placeOf = (name, folder = archiveDir) => relative(deskRoot, path.join(folder, name))
  // desk_save takes one file of a staged move only with its old path beside it.
  const placesOf = (name) => [placeOf(name), ...(stagedRelocation && sourceNames.has(name) ? [placeOf(name, srcDir)] : [])]
  const unsaved = (name, why = "holds something the stopped archive didn't write and Git doesn't have") =>
    Object.assign(new Error(`task_archive: Save ${JSON.stringify(placeOf(name))} with desk_save if its changes should stay, then run it again: it ${why}, so the archive waits; ${still}`), { code: "task_archive_moved_file_not_saved", save: placesOf(name), why })
  // A moved file that is gone from the disk. Archiving without it would delete it from Git, which nobody has said they want.
  const missing = (name, from) =>
    Object.assign(new Error(`task_archive: Copy ${JSON.stringify(placeOf(name))} back from ${JSON.stringify(from)} in the last commit, then run it again: it was deleted after the folder moved, and the archive never deletes a file. Once the archive is done you can delete it; ${still}`), { code: "task_archive_moved_file_is_missing" })
  let recoveredTrack = false
  let trackLeft = false
  const retryLinks = relocated ? await planRetryTrackLinks({ effectiveRoot, srcDir, archiveDir, trackFile, trackPlan, spawnGit }) : null
  if (retryLinks) trackPlan = retryLinks.trackPlan
  let trackEntry = null
  // Files outside the moved folder that the archive rewrote, keyed by Git path; they join the archive commit.
  const inbound = new Map()
  // Files inside the moved folder the archive rewrote (the card); every other moved file keeps its tracked entry.
  const rewritten = new Set()
  let hashRelocated
  let recorded = null
  // The card can hold edits from before the archive; those are never recorded as the archive's own.
  let cardEdited = false
  // Every entry this archive, or the interrupted one a retry takes over, has itself written so far, as `mode sha\tpath` lines, last written last.
  const wrote = new Set()
  // The versions of moved files a retry found committed at the new place, in the same form, and the names of those files.
  const found = new Set(), taken = new Set()
  let recordId = null
  // Recorded before every write, not once at the end: an archive that stops in between leaves files only this record can tell from another writer's.
  // A moved file keeps every version, because the index or an interrupted write can still hold an earlier one.
  function record({ paths = git?.scope, message = `task_archive: ${path.basename(path.dirname(srcDir))}/${slug}`, expected = [...wrote], wrote: lines = [] } = {}) {
    if (!git?.head) return null
    // A source-only ignore rule can make the same evidence look newly untracked at the destination.
    const ignored = Object.fromEntries([...ignoredNames].map(name => [name, snapshot.get(name)?.hash]))
    recordId = recordCapture({ root: git.root, deskRoot: git.deskRoot, paths, message, id: recordId,
      capture: { before: git.unsavedHead ?? git.head, branch: git.branch || "HEAD", expected, wrote: [...[...wrote].filter(line => !lines.includes(line)), ...lines], found: [...found], ignored } })
    return recordId
  }
  // Returns how to take the entry back, for a write that then isn't made: the last one recorded has to be the last one written.
  const writing = (key, { mode, sha }) => {
    const line = `${mode} ${sha}\t${key}`, before = [...wrote]
    // A version written again is the newest one again.
    wrote.delete(line)
    wrote.add(line)
    record()
    return () => {
      wrote.clear()
      for (const earlier of before) wrote.add(earlier)
      record()
    }
  }
  if (git) {
    const source = gitPath(git, srcDir)
    const destination = gitPath(git, archiveDir)
    const card = gitPath(git, srcFile)
    git.scope.push(source, destination)
    const indexOf = folder => {
      const held = indexEntries(git.root, [folder], spawnGit)
      if (held === null)
        throw Object.assign(new Error(`task_archive: Check that Git works in this desk, then run it again: the task folder's index state is unavailable; ${still}`), { code: "task_archive_source_index_state_is_unavailable" })
      return held
    }
    const entries = indexOf(source)
    const refused = entries.find((entry) => entry.stage !== "0" || entry.mode === "160000")
    if (refused)
      throw Object.assign(new Error(`task_archive: Resolve ${JSON.stringify(refused.path)} in Git's index, then run it again: source index conflicts/submodules cannot be admitted; ${still}`), { code: "task_archive_source_index_conflicts_submodules_cannot" })
    const baseline = byPath(headEntries(git, srcDir))
    sourceIndex = byPath(entries)
    if (relocated) {
      stagedRelocation = entries.length === 0
      sourceNames = new Set([...baseline.keys()].map((file) => file.slice(source.length + 1)))
      if (!baseline.size) assertAllSaved()
      if (took.inTheWay) throw Object.assign(new Error(`task_archive: Move ${JSON.stringify(took.inTheWay.here)} to another name, then run it again: somebody added ${JSON.stringify(took.inTheWay.old)} after the folder moved, and the two can't stand in one place; ${still}`), { code: "task_archive_something_stands_in_the_way" })
      if (took.waits !== null) throw snapshot.has(took.waits) ? unsaved(took.waits) : missing(took.waits, `${source}/${took.waits}`)
      const target = defaultBranchForPublication(git.root, spawnGit), onto = `refs/remotes/origin/${target}`
      const goneThere = file => took.deleted.has(file.slice(source.length + 1))
      const stagedOld = stagedRelocation ? undefined : firstDifference(entries, baseline)
      if (entries.some((entry) => entry.path === stagedOld)) throw Object.assign(new Error(`task_archive: Copy what should stay of the staged change to ${JSON.stringify(stagedOld)} into the archived folder and unstage it, then run it again: git show ${JSON.stringify(`:${stagedOld}`)} prints it, and no file on disk has it, while the archive compares the moved folder with the last commit; ${still}`), { code: "task_archive_the_old_folder_has_staged_changes" })
      if (stagedOld) throw Object.assign(new Error(`task_archive: Unstage the change to ${JSON.stringify(stagedOld)}, then run it again: Git's index has that file taken out, while the archive compares the moved folder with the last commit; ${still}`), { code: "task_archive_the_old_folder_has_a_deletion_staged" })
      if (!baseline.size)
        throw Object.assign(new Error("task_archive: Keep the index and the archive, resolve the difference, then run it again: the interrupted move has no unchanged source HEAD/index to reconcile"), { code: "task_archive_the_interrupted_move_has_no" })
      const moved = new Map([...baseline].filter(([file]) => !goneThere(file)).map(([file, entry]) =>
        [`${destination}${file.slice(source.length)}`, entry]))
      admitted = moved
      // The archive rewrites Markdown it moves: links, and the card's status. Accept only what Desk recorded writing.
      hashRelocated = relocatedHasher(git, baseline)
      recorded = recordedArchive(git, source, destination)
      for (const line of took.lines) {
        const [, mode, sha, file] = /^(\d+) ([0-9a-f]+)\t(.*)$/su.exec(line)
        recorded ??= Object.assign(new Map(), { found: [] })
        recorded.set(file, [...recorded.get(file) ?? [], { mode, sha, path: file, stage: "0", before: git.head }])
      }
      for (const [key, versions] of recorded ?? []) if (key.startsWith(`${destination}/`)) for (const { mode, sha } of versions) wrote.add(`${mode} ${sha}\t${key}`)
      for (const [name, entry] of snapshot) {
        const key = `${destination}/${name}`
        const versions = recorded?.get(key)
        if (!versions) continue
        const file = path.join(archiveDir, name)
        const bytes = await admittedBytes(file, entry)
        const sha = cleanHash(git, file, bytes, moved.has(key))
        const own = versions.findLast(version => version.sha === sha)
        if (!own) continue
        entry.bytes = bytes
        rewritten.add(name)
        // Desk records what it writes to a file Git ignores too, but that file never enters the index.
        if (moved.has(key) || took.files.has(name)) moved.set(key, own)
        // One somebody made elsewhere has no version at the old place here.
        if (took.changed.has(name)) taken.add(name)
      }
      if (recorded) for (const line of recorded.found) found.add(line)
      // What is committed at the new place, and unchanged on disk since, is nobody's unsaved work: a log entry or note Desk saved after the stop,
      // or a change someone committed.
      const published = headEntries(git, archiveDir)
      // On another branch, Desk saves it on the default branch, and this one may not have it.
      const there = target === null ? [] : headEntries({ ...git, head: onto }, archiveDir).filter((entry) => !entriesAgree([entry], byPath(published)))
      for (const entry of [...published, ...there]) {
        const name = entry.path.slice(destination.length + 1), held = snapshot.get(name)
        if (!["file", "link"].includes(held?.kind) || (rewritten.has(name) && moved.has(entry.path)) || entriesAgree([entry], moved)) continue
        const bytes = await admittedBytes(path.join(archiveDir, name), held)
        if (blobHash(git, path.join(archiveDir, name), bytes, entry.mode) !== entry.sha || gitMode(held, entry, git) !== entry.mode) continue
        held.bytes = bytes
        rewritten.add(name)
        taken.add(name)
        moved.set(entry.path, entry)
        // The next retry can find this version in HEAD under one the archive has written on top of it.
        for (const line of entryLines(byPath([entry]))) found.add(line)
      }
      // Another writer may have committed part of the move, such as log.md. The index must hold the whole move or match HEAD on both sides.
      destinationIndex = stagedRelocation ? moved : byPath(published)
      // A retry can have rewritten the card after an earlier run staged it, so the index may hold any version Desk recorded writing.
      if (stagedRelocation && recorded) destinationIndex = new Map([...moved, ...indexOf(destination)
        .filter(entry => moved.has(entry.path) && recorded.get(entry.path)?.some(version => entriesAgree([entry], byPath([version])))).map(entry => [entry.path, entry])])
      // The index can still be as it was before the archive took a change from elsewhere in.
      if (stagedRelocation && took.changed.size) {
        const inIndex = byPath(indexOf(destination))
        for (const name of took.changed) {
          const key = `${destination}/${name}`, held = inIndex.get(key)
          if (held) destinationIndex.set(key, held)
          else destinationIndex.delete(key)
        }
      }
      // It may also have staged log.md without committing it yet.
      const log = `${destination}/log.md`
      if (!stagedRelocation && moved.has(log) && !destinationIndex.has(log) && !destinationIndexMatches()) destinationIndex.set(log, { ...moved.get(log), path: log })
      const known = (entry) => goneThere(`${source}${entry.path.slice(destination.length)}`) || entriesAgree([entry], moved) || found.has(entryLines(byPath([entry]))[0]) || recorded?.get(entry.path)?.some(version => entriesAgree([entry], byPath([version])))
      const nameOf = (key) => key.slice(destination.length + 1)
      const changed = published.find((entry) => !known(entry))
      if (changed) throw snapshot.has(nameOf(changed.path)) ? unsaved(nameOf(changed.path)) : missing(nameOf(changed.path), changed.path)
      const index = indexOf(destination), staged = firstDifference(index, destinationIndex)
      // Saving takes the file on disk, so it is only offered when Git's index holds nothing else.
      const held = index.find((entry) => entry.path === staged)
      if (held && snapshot.get(nameOf(staged))?.hash !== hash(blobBytes(git, held.sha, ["--filters", `--path=${staged}`])))
        throw Object.assign(new Error(`task_archive: Keep the index and the archive, resolve the difference in ${JSON.stringify(staged)}, then run it again: Git's index holds another version of it than the disk, and the archive would lose one of them; ${still}`), { code: "task_archive_the_interrupted_staged_move_does" })
      if (staged && !snapshot.has(nameOf(staged))) throw missing(nameOf(staged), published.some((entry) => entry.path === staged) ? staged : `${source}/${nameOf(staged)}`)
      if (staged) throw unsaved(nameOf(staged), "isn't staged as the rest of the folder is, and that isn't committed")
    } else {
      destinationVacant(git, archiveDir)
      // What an archive that somebody undid had taken in says nothing about this one.
      if (git.head) forgetTook(git, source)
    }
    originals = stagedRelocation ? baseline : sourceIndex
    tracked = [...originals.keys()]
    // Files the desk's Git ignores (evidence media, .DS_Store) move with the folder and stay out of the index, as `git mv` leaves them.
    // A file Git tracks at the source stays tracked: after an interrupted move it reads as ignored at the destination.
    // Git is asked only when the folder holds an untracked file, so a clean folder spawns nothing before the rename (#2657).
    const folder = relocated ? destination : source
    const loose = [...snapshot].some(([name, entry]) => entry.kind !== "directory" && name !== "task.md" && !originals.has(`${source}/${name}`) && !taken.has(name))
    for (const file of loose ? readGit(git.root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", folder], spawnGit).split("\0").filter(Boolean) : []) {
      const name = file.slice(folder.length + 1)
      if (!originals.has(`${source}/${name}`)) ignoredNames.add(name)
    }
    for (const [name, entry] of snapshot) {
      if (entry.kind !== "directory" && name !== "task.md" && !originals.has(`${source}/${name}`) && !ignoredNames.has(name) && !taken.has(name))
        throw relocated ? unsaved(name) : Object.assign(new Error(`task_archive: Commit or move ${JSON.stringify(`${folder}/${name}`)} out of the task folder, then run it again: an untracked companion is not implicitly owned; nothing was moved`), { code: "task_archive_an_untracked_companion_is_not" })
    }
    if (relocated) {
      for (const [key, entry] of snapshot) {
        if (entry.kind === "directory" || ignoredNames.has(key)) continue
        const file = `${source}/${key}`
        // A file added or changed since the stop counts once it is committed.
        if (taken.has(key)) continue
        const held = baseline.get(file)
        const mode = gitMode(entry, held, git)
        if (!held || held.mode !== mode || (!rewritten.has(key) && held.sha !== hashRelocated(file, await admittedBytes(path.join(archiveDir, key), entry), mode)))
          throw unsaved(key)
      }
      const gone = [...baseline.keys()].find((file) => !took.deleted.has(file.slice(source.length + 1)) && (snapshot.get(file.slice(source.length + 1))?.kind ?? "directory") === "directory")
      if (gone) throw missing(gone.slice(source.length + 1), gone)
    }
    for (const args of relocated ? [] : [
      ["diff", "--name-only", "-z", "--", source],
      ["diff", "--cached", "--name-only", "-z", "--", source],
      ["ls-files", "--others", "-z", "--", source],
    ]) {
      const changes = readGit(git.root, args, spawnGit).split("\0").filter(Boolean)
      cardEdited ||= changes.includes(card)
      const extra = changes.find((file) => file !== card && !ignoredNames.has(file.slice(source.length + 1)))
      if (extra)
        throw Object.assign(new Error(`task_archive: Commit or move ${JSON.stringify(extra)} out of the task folder, then run it again: dirty, staged, or untracked companion bytes cannot be adopted; nothing was moved`), { code: "task_archive_dirty_staged_or_untracked_companion" })
    }
    // A completed link rewrite leaves no work for the disk-based planner. Derive it from HEAD even when the index was restored.
    if (relocated && trackFile) {
      const key = gitPath(git, trackFile)
      const held = headEntries(git, trackFile)
      if (held.length === 1 && ["100644", "100755"].includes(held[0].mode)) {
        const before = readGit(git.root, ["show", `${git.head}:${key}`], spawnGit)
        const { row, full } = archivedTrackTexts({ text: before, slug, effectiveRoot, trackFile, srcDir, archiveDir })
        const own = recorded?.get(key)?.at(-1)
        const stat = await present(trackFile)
        const bytes = stat?.isFile() ? await fs.readFile(trackFile) : Buffer.alloc(0), written = bytes.toString("utf8")
        // The archive also changes the task's state in its row, which HEAD alone cannot show.
        const mine = Boolean(own && written && unchangedSince(git, own.before, key) && cleanHash(git, trackFile, Buffer.from(written)) === own.sha)
        // More links to the archived task than HEAD has mean the archive did write here, so the card may mix its edit with another writer's.
        const archived = text => text.split(`_archive/${slug}`).length
        // A track card this archive already updated is taken as it stands, even when its row could still say more; otherwise a planned update is made below.
        // One that is still exactly as committed was never reached, though the move itself is staged. Desk can't update one that isn't UTF-8, so that is named instead.
        const untouched = utf8Text(bytes) !== null && written.replaceAll("\r\n", "\n") === before.replaceAll("\r\n", "\n") && indexMatches(indexEntries(git.root, [key], spawnGit), byPath(held))
        const updated = (stagedRelocation && !untouched) || !trackPlan || mine || archived(written) > archived(before)
        if (updated && (mine || full !== null)) {
          const lines = text => text.replaceAll("\r\n", "\n")
          const after = mine ? written : row !== null && lines(written) === lines(row) ? row : full
          // An archive leaves links outside the Tasks table alone when another writer has edits in the card, and so does its retry.
          const staged = () => readGit(git.root, ["ls-files", "-s", "--", key], spawnGit).split("\n").filter(Boolean)
            .map(entry => readGit(git.root, ["cat-file", "blob", entry.split(" ")[1]], spawnGit))
          // A record that does not list the card means the archive left it alone, so an update there is another writer's.
          trackLeft = !mine && ((recorded !== null && !own) || (row === null && [written, ...staged()].every(text => archived(text) <= archived(before))))
          if (trackLeft) trackPlan = null
          else {
            if (stat?.isFile()) await assertTrackIsUtf8(trackFile, git, deskRoot)
            const sha = cleanHash(git, trackFile, Buffer.from(after))
            const expected = stagedRelocation ? { ...held[0], sha } : held[0]
            // Allow only line-ending differences that Git also normalizes. Keep the actual bytes for the later disk checks.
            if (!written || gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, held[0], git) !== held[0].mode ||
                lines(written) !== lines(after) ||
                (written !== after && cleanHash(git, trackFile, Buffer.from(written)) !== sha) ||
                !indexMatches(indexEntries(git.root, [key], spawnGit), new Map([[key, expected]])))
              throw Object.assign(new Error("task_archive: Keep the index and the archive, resolve the difference, then run it again: the interrupted track link update differs from its source HEAD; outside edits were retained"), { code: "task_archive_the_interrupted_track_link_update" })
            trackPlan = { file: trackFile, before: written, after: written }
            trackEntry = expected
            if (mine) wrote.add(`${own.mode} ${own.sha}\t${key}`)
            recoveredTrack = true
          }
        } else if (updated && own) {
          // Only the row's state changed, and another writer has since edited the card. Name it unless they have committed it.
          trackLeft = unchangedSince(git, own.before, key)
        }
      }
    }
  }
  if (trackPlan) {
    const stat = await fs.lstat(trackPlan.file, { bigint: true })
    if (!stat.isFile()) throw Object.assign(new Error("task_archive: Use a regular file, then run it again: a track link update requires a regular track card"), { code: "task_archive_a_track_link_update_requires" })
    await assertTrackIsUtf8(trackPlan.file, git, deskRoot)
    track = { ...trackPlan, identity: identity(stat), mode: Number(stat.mode & 0o777n) }
  }
  if (git) {
    if (track && !recoveredTrack && [
      ["diff", "--name-only", "--", gitPath(git, track.file)],
      ["diff", "--cached", "--name-only", "--", gitPath(git, track.file)],
      ["ls-files", "--others", "--", gitPath(git, track.file)],
    ].some((args) => readGit(git.root, args, spawnGit).trim())) {
      if (recorded === null) throw Object.assign(new Error(`task_archive: Commit or move the extra changes out of the task folder, then run it again: the track row/link has outside edits; ${still}`), { code: "task_archive_the_track_row_link_has" })
      // The folder has already moved, so finish that and name the track card, instead of waiting for another writer to commit it.
      trackLeft = true
      track = trackPlan = null
    }
    if (track) {
      git.scope.push(gitPath(git, track.file))
      const held = indexEntries(git.root, [gitPath(git, track.file)], spawnGit)
      if (held === null || held.length !== 1 || held[0].stage !== "0" || !["100644", "100755"].includes(held[0].mode))
        throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: the track's regular Git file state could not be qualified"), { code: "task_archive_the_track_s_regular_git" })
      if (relocated && !indexMatches(held, byPath(recoveredTrack ? [trackEntry] : headEntries(git, track.file))))
        throw Object.assign(new Error("task_archive: Run it again: interrupted track index changed during preflight; outside staged bytes were retained"), { code: "task_archive_interrupted_track_index_changed_during" })
      trackEntry = held[0]
    }
  }
  // An interrupted archive may have rewritten links in other files. Take one into this commit only when it holds exactly what Desk recorded.
  async function adoptLinked(name, archived) {
    const file = path.join(effectiveRoot, name), key = gitPath(git, file)
    const [held] = headEntries(git, file)
    if (!held) return null
    const own = recorded?.get(key)?.at(-1)
    // Another writer's uncommitted link to the old place counts as well as a committed one.
    const edited = { reason: "someone else has changed it" }
    const unfinished = async (left = edited) => {
      const texts = [readGit(git.root, ["show", `${git.head}:${key}`], spawnGit), await fs.readFile(file, "utf8")]
      return texts.every(text => archived(text) === text) ? null : left
    }
    if (!own) return unfinished()
    const stat = await present(file)
    if (!stat?.isFile()) return edited
    const bytes = await fs.readFile(file)
    const disk = { path: key, stage: "0", mode: gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, held, git), sha: cleanHash(git, file, bytes) }
    const index = indexEntries(git.root, [key], spawnGit)
    // Another writer has committed this file or put it back, or the archive stopped just before it wrote it, so only its links to the old place are worth naming.
    if (entriesAgree([disk], byPath([held])) && indexMatches(index, byPath([held]))) {
      // Stopped between recording the update and making it: nobody has touched the file since, so this archive updates it like any other.
      if (own.recordedAt !== undefined && stat.ctimeMs < own.recordedAt) return null
      return unfinished({ reason: "it is as it was last committed, without the update the archive recorded for it" })
    }
    if (!entriesAgree([disk], byPath([own])) || !unchangedSince(git, own.before, key) || !indexCovered(index, byPath([held]), byPath([own]))) return edited
    git.scope.push(key)
    inbound.set(key, { file, after: bytes, mode: own.mode, sha: own.sha, previous: index[0] })
    wrote.add(`${own.mode} ${own.sha}\t${key}`)
    return true
  }
  let linkedFiles = { rewritten: [], not_rewritten: [], left: [] }
  if (relocated && git) {
    followHead(git)
    linkedFiles = await recoverLinkedFiles(git, { effectiveRoot, srcDir, archiveDir, staged: stagedRelocation,
      wrote: [...(recorded?.keys() ?? [])].filter(key => !key.startsWith(`${gitPath(git, archiveDir)}/`) && key !== gitPath(git, path.join(path.dirname(srcDir), "track.md")))
        .map(key => relative(git.physicalRoot, path.join(git.root, key))) }, adoptLinked)
  }
  async function assertTrack() {
    if (!track) return
    const stat = await fs.lstat(track.file, { bigint: true })
    if (identity(stat) !== track.identity || !Buffer.from(await fs.readFile(track.file)).equals(Buffer.from(track.before)))
      throw Object.assign(new Error("task_archive: Run it again: the track changed after preflight; outside edits were retained"), { code: "task_archive_the_track_changed_after_preflight" })
  }
  async function assertOtherPathAbsent() {
    if (await present(relocated ? srcDir : archiveDir))
      throw Object.assign(new Error("task_archive: Run it again: the other archive path appeared before publication"), { code: "task_archive_the_other_archive_path_appeared" })
  }
  function assertSourceIndex() {
    if (!indexMatches(indexEntries(git.root, [gitPath(git, srcDir)], spawnGit), sourceIndex))
      throw Object.assign(new Error("task_archive: Run it again: source index changed after preflight; outside staged bytes were retained"), { code: "task_archive_source_index_changed_after_preflight" })
  }
  // Git had no committed version of this task when it moved, so the archive finishes once the archived folder itself is committed.
  function assertAllSaved() {
    const held = byPath(headEntries(git, archiveDir)), destination = gitPath(git, archiveDir)
    const ignored = new Set(readGit(git.root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", destination], spawnGit).split("\0"))
    const files = [...snapshot].filter(([, entry]) => entry.kind !== "directory").sort(([one], [other]) => (other === "task.md") - (one === "task.md"))
    const gone = [...held.keys()].find(key => !snapshot.has(key.slice(destination.length + 1)))
    if (gone) throw missing(gone.slice(destination.length + 1), gone)
    for (const [name, entry] of files) {
      const key = `${destination}/${name}`, saved = held.get(key)
      if (!ignored.has(key) && (saved?.mode !== gitMode(entry, saved, git) || saved.sha !== blobHash(git, path.join(archiveDir, name), readFileSync(path.join(archiveDir, name)), saved.mode))) throw unsaved(name)
    }
  }
  function destinationIndexMatches() {
    return indexMatches(indexEntries(git.root, [gitPath(git, archiveDir)], spawnGit), destinationIndex)
  }
  function assertDestinationIndex() {
    if (!relocated) return destinationVacant(git, archiveDir)
    if (!destinationIndexMatches())
      throw Object.assign(new Error("task_archive: Run it again: interrupted destination index changed after preflight; outside staged bytes were retained"), { code: "task_archive_interrupted_destination_index_changed_after" })
    if (track && !indexMatches(indexEntries(git.root, [gitPath(git, track.file)], spawnGit),
      new Map([[trackEntry.path, trackEntry]])))
      throw Object.assign(new Error("task_archive: Run it again: interrupted track index changed after preflight; outside staged bytes were retained"), { code: "task_archive_interrupted_track_index_changed_after" })
  }
  return {
    git, snapshot, fence, trackPlan: recoveredTrack ? null : trackPlan, stagedRelocation, linkedFiles: inbound,
    stagedLinks: retryLinks && retryLinkState({ state: retryLinks.state, trackLeft, effectiveRoot, trackFile, linkedFiles }),
    async atUse() {
      // Recorded before the folder moves: a stop right after the move must leave a trace, however long the moved files then take to check.
      if (!relocated && git) record()
      else if (!relocated) {
        const { root, paths } = await plainMove(effectiveRoot, srcDir, archiveDir)
        recordId = recordCapture({ root, paths, message: `task_archive: ${slug}`, capture: { before: "", branch: "none", expected: [], wrote: [] } })
      }
      await fence.assert()
      await assertTrack()
      if (!sameTree(await tree(relocated ? archiveDir : srcDir), snapshot))
        throw Object.assign(new Error("task_archive: Run it again: source changed after preflight"), { code: "task_archive_source_changed_after_preflight" })
      await assertOtherPathAbsent()
      if (git) {
        assertDestinationIndex()
        assertSourceIndex()
        assertGitState(git)
      }
    },
    async afterMove() {
      // The commit it moved from is kept in the checkout as well, because Desk's records can be lost.
      if (!relocated && git?.head) keepRef(git, gitPath(git, srcDir), "base", git.unsavedHead ?? git.head)
      await fence.assert()
      if (!sameTree(await tree(archiveDir), snapshot)) throw Object.assign(new Error("task_archive: Run it again: relocated payload changed; outside bytes retained"), { code: "task_archive_relocated_payload_changed_outside_bytes" })
    },
    /** Forgets this archive when nothing was moved. */
    notMoved() {
      if (recordId !== null && !existsSync(archiveDir)) changeRecord(stateDir => removeCaptureRecord({ stateDir, id: recordId }))
    },
    /** Records the track card this archive is about to write, then checks that nobody else has changed it. */
    async trackWriting() {
      if (git?.head) {
        const key = gitPath(git, track.file)
        track.sha = cleanHash(git, track.file, Buffer.from(track.after))
        writing(key, { sha: track.sha, mode: gitMode({ kind: "file", mode: track.mode }, trackEntry, git) })
      }
      await assertTrack()
    },
    /** Whether `bytes` are still what the archive admitted for the moved file `name`. */
    holds: (name, bytes) => snapshot.get(name)?.hash === hash(bytes),
    /** Whether the interrupted archive already rewrote the moved file `name`. A file taken as someone committed it since counts only when Desk's record says so. */
    rewrote: (name) => rewritten.has(name) && (!taken.has(name) || (recorded !== null && recorded.has(`${gitPath(git, archiveDir)}/${name}`))),
    /** The last committed text of the moved file `name`, from before the move; null when Git has none. */
    committedText(name) {
      const original = originals?.get(`${gitPath(git, srcDir)}/${name}`)
      return original ? readGit(git.root, ["cat-file", "blob", original.sha], spawnGit) : null
    },
    /** Whether the recovery left the desk file `rel` alone because another writer changed it after the archive wrote it. */
    leftAlone: (rel) => linkedFiles.left.includes(rel),
    /**
     * Why a retry can't tell if the moved file `name` still holds its old links, or null when it can. Git ignores it, so no committed text shows whether
     * the archive, or another writer after it, has already updated them; or someone committed it since and Desk has no record of the archive.
     * Updating them twice would break them.
     */
    unsure: (name) => !relocated ? null : ignoredNames.has(name) && !rewritten.has(name) ? "Git ignores this file"
      : taken.has(name) && recorded === null ? "someone committed this file after the folder moved" : null,
    /**
     * Records the text this archive is about to write to the moved file `name`, unless the file holds edits from before the archive.
     * Returns how to take that back when the text isn't written after all.
     */
    async cardWriting(text, name = "task.md") {
      if (!git?.head) return
      // A linked card's text is in the file it links to, which this archive carries only when that file is in the folder too.
      const folder = await fs.realpath(archiveDir), file = await fs.realpath(path.join(archiveDir, name))
      if (!isPathContained(folder, file)) return
      const key = relative(folder, file)
      if (cardEdited && key === "task.md") return
      const original = originals.get(`${gitPath(git, srcDir)}/${key}`), sha = cleanHash(git, path.join(archiveDir, key), Buffer.from(text), original !== undefined)
      return writing(`${gitPath(git, archiveDir)}/${key}`, { sha, mode: gitMode(snapshot.get(key), original, git) })
    },
    async cardWritten(expectedBytes, name = "task.md") {
      const real = await fs.realpath(path.join(archiveDir, name))
      if (!(await fs.readFile(real)).equals(Buffer.from(expectedBytes))) throw Object.assign(new Error("task_archive: Run it again: card bytes changed during its patch; no publication was admitted"), { code: "task_archive_card_bytes_changed_during_its" })
      if (isPathContained(await fs.realpath(archiveDir), real)) {
        const key = relative(await fs.realpath(archiveDir), real)
        const stat = await fs.lstat(real, { bigint: true })
        rewritten.add(key)
        snapshot.set(key, { ...snapshot.get(key), identity: identity(stat), bytes: Buffer.from(expectedBytes), hash: hash(expectedBytes) })
      }
    },
    // Rewrites one file outside the moved folder, but only when it still holds the bytes the plan read and, in a Git desk, has no
    // unstaged, staged or untracked work. Returns null once written, else the reason it was left alone.
    async relinkInbound(file, before, after) {
      let key = null, mode = null, previous = null, takeBack = null
      if (git) {
        followHead(git)
        key = gitPath(git, file)
        const held = indexEntries(git.root, [key], spawnGit)
        if (held === null || held.length !== 1 || held[0].stage !== "0" || !["100644", "100755"].includes(held[0].mode))
          return "it is not a tracked regular file in Git"
        if ([["diff", "--name-only", "--", key], ["diff", "--cached", "--name-only", "--", key], ["ls-files", "--others", "--exclude-standard", "--", key]]
          .some((args) => readGit(git.root, args, spawnGit).trim()))
          return "it has unstaged, staged or untracked changes, so another session may be editing it"
        mode = gitMode({ kind: "file", mode: Number((await fs.lstat(file, { bigint: true })).mode & 0o777n) }, held[0], git)
        previous = held[0]
      }
      const sha = git ? cleanHash(git, file, Buffer.from(after)) : null
      if (git) {
        git.scope.push(key)
        takeBack = writing(key, { sha, mode })
      }
      // Recording the text runs Git, which gives another writer time to save, so the file is checked last.
      const withdraw = () => {
        if (!git) return
        git.scope.pop()
        takeBack()
      }
      if (!(await fs.readFile(file)).equals(Buffer.from(before))) {
        withdraw()
        return "it changed after the archive read it"
      }
      try {
        await fs.writeFile(file, after)
      } catch (error) {
        withdraw()
        throw error
      }
      if (git) inbound.set(key, { file, after, mode, sha, previous })
      return null
    },
    async publish(message) {
      await fence.assert()
      if (!sameTree(await tree(archiveDir), snapshot)) throw Object.assign(new Error("task_archive: Run it again: relocated bytes changed before staging; outside edits retained"), { code: "task_archive_relocated_bytes_changed_before_staging" })
      if (track && (!(await fs.lstat(track.file)).isFile() ||
          !isPathContained(fence.physical, await fs.realpath(track.file)) ||
          !(await fs.readFile(track.file)).equals(Buffer.from(track.after))))
        throw Object.assign(new Error("task_archive: Run it again: track changed before publication"), { code: "task_archive_track_changed_before_publication" })
      if (!git) {
        const move = await plainMove(effectiveRoot, srcDir, archiveDir)
        changeRecord(stateDir => removeCaptureRecord({ stateDir, id: recordId }))
        // An earlier attempt can have left a record too, if the folder was moved back after it or it never got to move it.
        settleStopped({ root: move.root }, ...move.paths)
        return undefined
      }
      const expected = new Map()
      const source = gitPath(git, srcDir)
      const destination = gitPath(git, archiveDir)
      // A moved file the preflight found clean keeps its tracked entry, as `git mv` keeps it; only bytes the archive rewrote are hashed.
      for (const [name, entry] of snapshot) {
        if (entry.kind === "directory" || ignoredNames.has(name)) continue
        const original = originals.get(`${source}/${name}`)
        // The disk can't show every type or mode, and somebody can have changed it since.
        const mode = gitMode(entry, admitted.get(`${destination}/${name}`) ?? original, git)
        expected.set(`${destination}/${name}`, original && !rewritten.has(name) && original.mode === mode ? { sha: original.sha, mode }
          : { sha: blobHash(git, path.join(archiveDir, name), await admittedBytes(path.join(archiveDir, name), entry), mode), mode })
      }
      for (const [key, entry] of inbound) expected.set(key, { sha: entry.sha, mode: entry.mode })
      if (track) expected.set(gitPath(git, track.file),
        { sha: track.sha ?? cleanHash(git, track.file, Buffer.from(track.after)), mode: gitMode({ kind: "file", mode: track.mode }, trackEntry, git) })
      if (relocated) await assertOtherPathAbsent()
      const before = new Map([...sourceIndex, ...destinationIndex])
      if (track) before.set(trackEntry.path, trackEntry)
      for (const [key, entry] of inbound) before.set(key, entry.previous)
      // Another session may have staged or committed the matching log since the move. That is already part of this archive.
      if (relocated || !indexCovered(indexEntries(git.root, git.scope, spawnGit), before, expected)) {
        assertDestinationIndex()
        assertSourceIndex()
      }
      // Everything the archive changed: linked files, the track card, and moved files whose content is new.
      const untouched = new Map([...originals].map(([file, entry]) => [`${destination}${file.slice(source.length)}`, entry.sha]))
      const changed = [...expected].filter(([key, entry]) => untouched.get(key) !== entry.sha && !(cardEdited && key === `${destination}/task.md`))
      const move = { effectiveRoot, srcDir, archiveDir, srcFile, trackFile, slug, relocated, record, wrote: entryLines(changed), versions: () => [...wrote, ...entryLines(changed)], recordId: null }
      const failure = await publishExpected(git, [...new Set([...tracked, ...destinationIndex.keys(), ...expected.keys()])], expected, message, move, before)
      if (!failure) {
        if (move.recordId) removeCaptureRecord({ stateDir: resolveDeskStateDir(), id: move.recordId })
        settleStopped(git, source, destination)
      }
      return failure
    },
  }
}

/**
 * Commits the card of an archive that HEAD already holds whole, when the card on disk is exactly the last version Desk recorded writing there
 * and HEAD holds an earlier version from the same archive. Returns `{ git, commit }`, `commit` as `publish` answers it, or null when anything
 * else differs, so another writer's edit is never committed. `{ lacking }` names the default branch when it doesn't hold the folder yet.
 */
export async function publishRecordedCard({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit, message }) {
  const git = await gitContext(effectiveRoot, spawnGit, deskRoot)
  if (!git?.branch) return null
  // A linked card's text is in the file it names. One outside the folder has no name here, so nothing below finds it.
  const name = await cardName(archiveDir)
  const source = gitPath(git, srcDir), destination = gitPath(git, archiveDir), key = `${destination}/${name}`
  if (headEntries(git, srcDir).length > 0 || indexEntries(git.root, [source], spawnGit)?.length !== 0) return null
  const held = headEntries(git, archiveDir).find(entry => entry.path === key)
  if (!held) return null
  const file = path.join(archiveDir, name), stat = await fs.lstat(file, { bigint: true })
  const changed = args => readGit(git.root, [...args, "-z", "--", destination], spawnGit).split("\0").filter(Boolean)
  if ([["diff", "--name-only", "HEAD"], ["diff", "--cached", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]]
    .some(args => changed(args).some(other => other !== key))) return null
  const [line] = entryLines(byPath([held]))
  const versions = found => found.wrote.filter(entry => entry.endsWith(`\t${key}`))
  const original = found => entryLines(byPath(headEntries({ ...git, head: found.before }, path.join(srcDir, name)).map(entry => ({ ...entry, path: key }))))
  const record = archiveCaptureRecord({ stateDir: resolveDeskStateDir(), root: git.root, source, destination,
    usable: found => [...original(found), ...versions(found)].includes(line) })
  const last = record && versions(record).at(-1)
  const mode = gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, held, git), sha = cleanHash(git, file, await fs.readFile(file))
  if (!last || last === line || last !== `${mode} ${sha}\t${key}`) return null
  const lacking = defaultBranchLacking(file, spawnGit)
  if (lacking) return { lacking }
  git.scope.push(key)
  // The record stays, because an agent may still be following the check that names it.
  let commit = await publishExpected(git, [key], new Map([[key, { sha, mode }]]), message, null, byPath([held]))
  const route = commit?.route_around
  // A finish of the card alone would refuse it, because Desk's record covers the whole move. That record's own check accepts this state.
  if (route && !route.held && !route.publication && !route.publication_deferred) {
    const { paths, before, branch, expected, id } = record
    commit = withNext({ ...commit, route_around: commitRoute({ root: git.root, paths, message: record.message, deskRoot: git.deskRoot,
      capture: { before, branch, expected }, captureId: id, unstagedArchive: { track: path.basename(path.dirname(srcDir)), slug: path.basename(srcDir) } }) })
  }
  return { git, commit }
}

export async function prepareArchivedCardPublication({ effectiveRoot, deskRoot = effectiveRoot, file, before, spawnGit }) {
  const physical = await fs.realpath(file), boundary = await fs.realpath(effectiveRoot)
  if (!isPathContained(boundary, physical)) throw Object.assign(new Error("task_archive: Keep the archived card inside the desk, then run it again: archived card target is outside the effective desk"), { code: "task_archive_archived_card_target_is_outside" })
  const stat = await fs.lstat(physical, { bigint: true })
  if (!stat.isFile()) throw Object.assign(new Error("task_archive: Use a regular file for the archived card, then run it again: archived card target is not a regular file"), { code: "task_archive_archived_card_target_is_not" })
  const git = await gitContext(effectiveRoot, spawnGit, deskRoot)
  let previous = null
  let key
  if (git) {
    key = gitPath(git, physical)
    git.scope.push(key)
    const held = indexEntries(git.root, [key], spawnGit)
    if (held === null || held.length !== 1 || held[0].stage !== "0" || !["100644", "100755"].includes(held[0].mode))
      throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: archived card Git state could not be qualified"), { code: "task_archive_archived_card_git_state_could" })
    previous = held[0]
    for (const args of [
      ["diff", "--name-only", "--", key], ["diff", "--cached", "--name-only", "--", key],
      ["ls-files", "--others", "--", key],
    ]) if (readGit(git.root, args, spawnGit).trim())
      throw Object.assign(new Error("task_archive: Commit or move the outside edits on the archived card, then run it again: archived card has outside edits; no report fields were changed"), { code: "task_archive_archived_card_has_outside_edits" })
  }
  async function sameTarget(expected) {
    return await fs.realpath(file) === physical &&
      identity(await fs.lstat(physical, { bigint: true })) === identity(stat) &&
      (await fs.readFile(physical)).equals(Buffer.from(expected))
  }
  return {
    file: physical, git,
    async retainedTarget() {
      try {
        const actual = await fs.realpath(physical)
        if (!isPathContained(boundary, actual)) return null
        const current = await fs.lstat(actual, { bigint: true })
        return current.isFile() && identity(current) === identity(stat) ? actual : null
      } catch { return null }
    },
    async assertBefore() {
      if (!(await sameTarget(before))) throw Object.assign(new Error("task_archive: Run it again: archived card changed before its report patch"), { code: "task_archive_archived_card_changed_before_its" })
      if (git) assertGitState(git)
    },
    async publish(expected, message) {
      if (!(await sameTarget(expected))) return { status: "failed", reason: "archived card changed during its report patch; no commit was attempted", route_around: git ? differsRoute(git, [key], message) : undefined }
      if (!git) return undefined
      const mode = gitMode({ kind: "file", mode: Number(stat.mode & 0o777n) }, previous, git)
      const sha = cleanHash(git, physical, Buffer.from(expected))
      return publishExpected(git, [key], new Map([[key, { sha, mode }]]), message, null, new Map([[key, previous]]))
    },
  }
}

function headSha(git) {
  const answer = runGit(git.root, ["rev-parse", "--verify", "-q", "HEAD"], git.spawnGit)
  if (answer.status === 1) return null
  if (answer.status !== 0) throw Object.assign(new Error("task_archive: Check that Git works in this desk, then run it again: current HEAD could not be qualified"), { code: "task_archive_current_head_could_not_be" })
  return answer.stdout.trim()
}

export async function archivePublicationState({ effectiveRoot, srcDir, archiveDir, spawnGit }) {
  try {
    const git = await gitContext(effectiveRoot, spawnGit)
    if (!git) return { status: "not_git" }
    const oldPath = gitPath(git, srcDir)
    const newPath = gitPath(git, archiveDir)
    const entries = indexEntries(git.root, [oldPath, newPath], spawnGit)
    if (entries === null) return { status: "unknown", reason: "archive index could not be read" }
    const before = headEntries(git, srcDir)
    const published = headEntries(git, archiveDir)
    const actual = new Map(entries.map((entry) => [entry.path, entry]))
    const clean = !readGit(git.root, ["diff", "--name-only", "--", newPath], spawnGit).trim() &&
      !readGit(git.root, ["ls-files", "--others", "--exclude-standard", "--", newPath], spawnGit).trim()
    if (!before.length && published.length && entries.length === published.length && clean &&
        published.every((entry) => actual.get(entry.path)?.sha === entry.sha && actual.get(entry.path)?.mode === entry.mode))
      return { status: "published" }
    return { status: "pending", reason: "the directory exists, but the exact archive move is not cleanly published in HEAD/index" }
  } catch {
    return { status: "unknown", reason: "the existing archive's Git publication could not be qualified" }
  }
}

export async function qualifyArchiveFailure(error, { effectiveRoot, srcDir, archiveDir, sourceIdentity, moved, published }) {
  let actual = null
  for (const candidate of [archiveDir, srcDir]) {
    try {
      if (identity(await fs.lstat(candidate, { bigint: true })) === sourceIdentity) {
        actual = await fs.realpath(candidate)
        break
      }
    } catch { /* A missing/unreadable candidate is unknown, not an actual path. */ }
  }
  const physical = await fs.realpath(effectiveRoot).catch(() => null)
  const outside = actual !== null && physical !== null && !isPathContained(physical, actual)
  const uncertain = error.archiveMove?.released && error.archiveMove.movement === "unconfirmed"
  error.archive_phase = outside ? "relocated_outside_boundary" : published ? "archived_publication_complete" :
    uncertain ? "relocation_outcome_uncertain" : moved ? "relocated_publication_unconfirmed" : actual === null ? "relocation_outcome_uncertain" : "not_moved"
  if (uncertain) {
    error.possible_late_effect = error.archiveMove.retirement !== "confirmed"
    error.observed_placement = actual
    error.message += `; possible_late_effect=${error.possible_late_effect}; reconcile observed placement before any retry`
  }
  if (error.created_parents === "retained_until_native_retirement_resolved")
    error.message += "; created_parents=retained_until_native_retirement_resolved; do not retry or reuse parents until native retirement is resolved"
  if (error.native_close_failure) error.message += `; ${error.native_close_failure}`
  error.actual_path = actual === null ? null : path.join(actual, "task.md")
  error.path = error.actual_path
  if (actual === null) error.last_known_path = path.join(archiveDir, "task.md")
  error.message += `; archive_phase=${error.archive_phase}; actual_path=${error.actual_path ?? "unknown"}; no rollback or unknown publication was attempted`
  return error
}
