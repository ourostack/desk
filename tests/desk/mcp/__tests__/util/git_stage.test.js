// git-stage.js — isGitRepository, hasUnstagedWork, stagePaths, commitPaths.
//
// `commitPaths` is the new primitive every write tool's commit step uses
// (M4-6, "agents never fight the desk" Part 2). It commits exactly the given
// paths, `git commit -- <paths> -m <message>` semantics, never `-a`/`-A`/a
// pattern, so a path staged by another process in the same window is left
// untouched (Review Focus: TOCTOU).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import {
  isGitRepository,
  hasUnstagedWork,
  stagedChanges,
  stagePaths,
  commitPaths,
  commitBranchRefusal,
  commitIndexPaths,
  indexEntries,
  readBackCommit,
  includeInCheckout,
  releaseFromCheckout,
  YIELD_ENV,
  keepsUnstagedWork,
  refreshIndexEntry,
  commitFileContent,
} from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { finishCommit } from "../../../../../plugins/desk/mcp/src/util/finish-commit.js"
import { afterLanding, beforeLanding, branchUpdate } from "../_index_commit_seam.js"

async function mkTempRepo() {
  const root = await mkTempRoot("desk-git-stage-test-")
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  return root
}

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

function lastCommitMessage(root) {
  return git(root, ["log", "-1", "--format=%s"]).trim()
}

function lastCommitFiles(root) {
  return git(root, ["show", "--stat", "--format=", "--name-only", "HEAD"])
    .split("\n")
    .filter(Boolean)
    .sort()
}

function commitCount(root) {
  return git(root, ["log", "--oneline"]).trim().split("\n").filter(Boolean).length
}

test("isGitRepository is true inside a Git work tree and false otherwise", async () => {
  const root = await mkTempRepo()
  assert.equal(isGitRepository(root, spawnSync), true)

  const plain = await mkTempRoot("desk-git-stage-test-plain-")
  assert.equal(isGitRepository(plain, spawnSync), false)
})

test("isGitRepository fails safe to false when the spawned command throws", async () => {
  const root = await mkTempRepo()
  const throwing = () => { throw new Error("spawn ENOENT") }
  assert.equal(isGitRepository(root, throwing), false)
})

test("a read-only repository observation retries a transient lock with the same bounded command", () => {
  const before = process.env[YIELD_ENV]
  delete process.env[YIELD_ENV]
  try {
    let dispatches = 0
    const found = isGitRepository("/owned-read-probe", (command, args, options) => {
      assert.equal(command, "git")
      assert.deepEqual(args, ["-C", "/owned-read-probe", "rev-parse", "--is-inside-work-tree"])
      assert.deepEqual(options, { windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000 })
      return ++dispatches === 1
        ? { status: 128, stdout: "", stderr: "fatal: cannot lock ref during owned read" }
        : { status: 0, stdout: "true\n", stderr: "" }
    })
    assert.equal(found, true)
    assert.equal(dispatches, 2)
  } finally {
    if (before === undefined) delete process.env[YIELD_ENV]
    else process.env[YIELD_ENV] = before
  }
})

test("hasUnstagedWork is true for an untracked file and for an unstaged edit, false once committed", async () => {
  const root = await mkTempRepo()
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  assert.equal(hasUnstagedWork(root, ["a.txt"], spawnSync), true, "untracked file counts as unstaged work")

  git(root, ["add", "--", "a.txt"])
  git(root, ["commit", "-q", "-m", "add a.txt"])
  assert.equal(hasUnstagedWork(root, ["a.txt"], spawnSync), false)

  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  assert.equal(hasUnstagedWork(root, ["a.txt"], spawnSync), true, "an unstaged edit to a tracked file counts")
})

test("hasUnstagedWork fails safe to true when the spawned command fails", async () => {
  const root = await mkTempRepo()
  const failing = () => ({ status: 1, stdout: "", stderr: "boom" })
  assert.equal(hasUnstagedWork(root, ["missing.txt"], failing), true)
})

test("stagePaths adds exactly the given paths, never -a or -A", async () => {
  const root = await mkTempRepo()
  await fs.writeFile(path.join(root, "one.txt"), "1\n")
  await fs.writeFile(path.join(root, "two.txt"), "2\n")
  const result = stagePaths(root, ["one.txt"], spawnSync)
  assert.equal(result.ok, true)
  const staged = git(root, ["diff", "--cached", "--name-only"]).trim()
  assert.equal(staged, "one.txt")
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).trim()
  assert.equal(untracked, "two.txt")
})

test("stage and commit keep a card path with a glob character literal, so a card named [ab] never sweeps in another card's change", async () => {
  const root = await mkTempRepo()
  // A tracked decoy whose directory name the glob pathspec `[ab]/task.md` matches (`[ab]` matches the single character `a`).
  await fs.mkdir(path.join(root, "a"))
  await fs.writeFile(path.join(root, "a", "task.md"), "decoy\n")
  git(root, ["add", "--", "a/task.md"])
  git(root, ["commit", "-q", "-m", "decoy"])
  await fs.writeFile(path.join(root, "a", "task.md"), "decoy, edited\n") // dirty, so a glob match would stage it too
  // The real card lives under a track whose name holds a glob character.
  await fs.mkdir(path.join(root, "[ab]"))
  await fs.writeFile(path.join(root, "[ab]", "task.md"), "the card\n")
  assert.equal(stagePaths(root, ["[ab]/task.md"], spawnSync).ok, true)
  assert.equal(commitPaths(root, ["[ab]/task.md"], "task_create: [ab]/task", spawnSync).ok, true)
  assert.deepEqual(lastCommitFiles(root), ["[ab]/task.md"])
  assert.equal(git(root, ["diff", "--name-only"]).trim(), "a/task.md", "the decoy's working-tree change is left alone")
})

test("stagePaths stages a new file a sparse checkout leaves out, and never stages a left-out file as deleted", async () => {
  const root = await mkTempRepo()
  await fs.writeFile(path.join(root, "old.png"), "png\n")
  await fs.writeFile(path.join(root, "card.md"), "card\n")
  git(root, ["add", "--", "old.png", "card.md"])
  git(root, ["commit", "-q", "-m", "seed"])
  git(root, ["sparse-checkout", "set", "--no-cone", "/*", "!*.png"])
  await fs.writeFile(path.join(root, "new.png"), "png\n")
  await fs.writeFile(path.join(root, "card.md"), "card, edited\n")
  assert.equal(stagePaths(root, ["new.png"], spawnSync).ok, true, "a screenshot added in a hosted desk stages")
  assert.equal(stagePaths(root, ["."], spawnSync, undefined, { all: true }).ok, true)
  assert.equal(git(root, ["diff", "--cached", "--name-status"]).trim(), "M\tcard.md\nA\tnew.png")
})

test("includeInCheckout brings folders wholly into a sparse checkout until releaseFromCheckout takes them out; both do nothing on a full one", async () => {
  const root = await mkTempRepo()
  await fs.mkdir(path.join(root, "job"))
  await fs.writeFile(path.join(root, "job", "shot.png"), "png\n")
  await fs.writeFile(path.join(root, "job", "card.md"), "card\n")
  git(root, ["add", "--", "job"])
  git(root, ["commit", "-q", "-m", "seed"])
  assert.deepEqual(includeInCheckout(root, [path.join(root, "job")], spawnSync), [], "a full checkout has nothing to bring in")
  releaseFromCheckout(root, [], spawnSync)
  git(root, ["sparse-checkout", "set", "--no-cone", "/*", "!*.png"])
  const shot = path.join(root, "job", "shot.png")
  await assert.rejects(fs.access(shot))
  const patterns = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/sparse-checkout"]).trim()
  const before = await fs.readFile(patterns, "utf8")

  const added = includeInCheckout(root, [path.join(root, "job"), path.join(root, "_archive", "j*b")], spawnSync)
  assert.deepEqual(added, ["/job/**", "/_archive/j\\*b/**"])
  assert.equal(await fs.readFile(shot, "utf8"), "png\n", "the left-out screenshot is on disk while the folder is brought in")
  assert.equal(git(root, ["ls-files", "-t", "--", "job/shot.png"]).trim(), "H job/shot.png")

  releaseFromCheckout(root, [...added, "/never-added/"], spawnSync)
  assert.equal(await fs.readFile(patterns, "utf8"), before, "only the added patterns come out")
  await assert.rejects(fs.access(shot), "and the screenshot leaves the disk again")

  assert.deepEqual(includeInCheckout(root, [path.join(root, "job")], (command, args, options) => args.includes("--show-toplevel") ? { status: 128, stdout: "", stderr: "no" } : spawnSync(command, args, options)), [], "a top Git cannot read brings nothing in")
  const noFile = (command, args, options) => args.includes("--git-path") ? { status: 0, stdout: "", stderr: "" } : spawnSync(command, args, options)
  assert.deepEqual(includeInCheckout(root, [path.join(root, "job")], noFile), [], "nor does a pattern file Git cannot name")
  releaseFromCheckout(root, ["/job/**"], noFile)
  assert.deepEqual(includeInCheckout(path.join(root, "nowhere"), [path.join(root, "nowhere", "x")], spawnSync), [], "nor a folder outside any repository")
  const broken = () => { throw new Error("spawn boom") }
  assert.deepEqual(includeInCheckout(root, [path.join(root, "job")], broken), [], "a failure brings nothing in, never throws")
  releaseFromCheckout(root, ["/job/**"], broken)
  git(root, ["sparse-checkout", "set", "--cone", "job"])
  assert.deepEqual(includeInCheckout(root, [path.join(root, "job")], spawnSync), [], "a cone-mode checkout is left as it is")
})

test("stagePaths reports failure without throwing when the pathspec matches nothing", async () => {
  const root = await mkTempRepo()
  const result = stagePaths(root, ["does-not-exist.txt"], spawnSync)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /pathspec/)
})

test("commitPaths commits exactly the given paths with the given message, never -a or -A", async () => {
  const root = await mkTempRepo()
  await fs.mkdir(path.join(root, "track"))
  await fs.writeFile(path.join(root, "track", "track.md"), "hello\n")
  await fs.writeFile(path.join(root, "other.txt"), "unrelated\n")
  stagePaths(root, ["other.txt"], spawnSync) // simulates another process's staged, unrelated path
  stagePaths(root, ["track/track.md"], spawnSync)

  const result = commitPaths(root, ["track/track.md"], "track_create: track", spawnSync)
  assert.equal(result.ok, true)
  assert.equal(lastCommitMessage(root), "track_create: track")
  assert.deepEqual(lastCommitFiles(root), ["track/track.md"])

  // Review Focus (TOCTOU): the unrelated path stays staged, not swept in.
  const stillStaged = git(root, ["diff", "--cached", "--name-only"]).trim()
  assert.equal(stillStaged, "other.txt")
  assert.equal(commitCount(root), 1)
})

test("commitPaths reports failure without throwing, and keeps the index unchanged", async () => {
  const root = await mkTempRepo()
  // Nothing staged at all: a commit naming an unstaged pathspec fails ("did
  // not match any file(s) known to git" or "nothing to commit"), and must
  // never create an empty commit.
  const result = commitPaths(root, ["missing.txt"], "message", spawnSync)
  assert.equal(result.ok, false)
  assert.equal(typeof result.stderr, "string")
  const log = spawnSync("git", ["-C", root, "log", "--oneline"], { encoding: "utf8" })
  assert.notEqual(log.status, 0, "no commit exists yet in this fresh repo")
})

// A hung git hook or a lock held past the bound must never block a tool call
// indefinitely (independent review, fix round). `spawnSync`'s own `timeout`
// option kills the child and returns `{ status: null, error: { code:
// "ETIMEDOUT" } }` rather than throwing — these mock that exact shape.
function etimedoutResult() {
  return {
    status: null,
    signal: "SIGTERM",
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
  }
}

test("staging is bounded, with a minute for a busy machine, so a hung filter or lock can never block indefinitely", async () => {
  const root = await mkTempRepo()
  let capturedOptions
  const spy = (cmd, args, opts) => {
    capturedOptions = opts
    return spawnSync(cmd, args, opts)
  }
  stagePaths(root, ["does-not-exist.txt"], spy)
  assert.equal(capturedOptions.timeout, 60_000)
})

test("stagePaths reports { ok: false, stderr: \"timeout\" } when the git call times out, without throwing", async () => {
  const root = await mkTempRepo()
  const result = stagePaths(root, ["a.txt"], etimedoutResult)
  assert.deepEqual(result, { ok: false, stderr: "timeout" })
})

test("commitPaths reports { ok: false, stderr: \"timeout\" } when the git call times out, without throwing, and cannot tell whether it landed when every read-back times out too", async () => {
  const root = await mkTempRepo()
  const result = commitPaths(root, ["a.txt"], "message", etimedoutResult)
  const { stderr, ...rest } = result
  assert.deepEqual(rest, { ok: false, readback: "unknown" })
  assert.match(stderr, /^timeout: git commit was cut off by the clock \(ETIMEDOUT: spawnSync git ETIMEDOUT; signal SIGTERM; exit status none\) after 10000 ms,/u)
})

// Desk stages and commits only where it is meant to. A detached HEAD is always refused. With a configured state branch the checkout must be on it; with none configured it must be on the branch origin/HEAD names when the remote has one, and any named branch will do otherwise. A caller that was not told (undefined) gets only the detached-HEAD rule.
async function repoWithChange(branch = "main") {
  const root = await mkTempRepo()
  git(root, ["switch", "-q", "-c", branch])
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  git(root, ["add", "--", "a.txt"])
  git(root, ["commit", "-q", "-m", "first"])
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  return root
}

const originHead = (root, name) => {
  git(root, ["update-ref", `refs/remotes/origin/${name}`, "HEAD"])
  git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${name}`])
}

test("with no remote default and no state branch, any named branch is allowed, master and feature included", async () => {
  for (const branch of ["master", "feature"]) {
    const root = await repoWithChange(branch)
    assert.equal(stagePaths(root, ["a.txt"], spawnSync, null).ok, true, branch)
    assert.equal(commitPaths(root, ["a.txt"], `on ${branch}`, spawnSync, null).ok, true, branch)
    assert.equal(lastCommitMessage(root), `on ${branch}`)
  }
})

test("a detached HEAD is refused by stage and commit whatever the caller knows, and nothing is staged", async () => {
  const root = await repoWithChange()
  git(root, ["switch", "-q", "--detach"])
  for (const known of [undefined, null, "main"]) {
    const staged = stagePaths(root, ["a.txt"], spawnSync, known)
    assert.equal(staged.ok, false)
    assert.match(staged.stderr, /detached HEAD/u)
    assert.equal(commitPaths(root, ["a.txt"], "detached", spawnSync, known).ok, false)
  }
  assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "")
  assert.equal(commitCount(root), 1)
})

test("with the remote's default branch known, a commit off it is published to that branch and never made on this one", async () => {
  const root = await repoWithChange("trunk")
  originHead(root, "trunk")
  git(root, ["switch", "-q", "-c", "feature"])
  const head = git(root, ["rev-parse", "HEAD"]).trim()
  assert.equal(stagePaths(root, ["a.txt"], spawnSync, null).ok, true, "staging is not refused")
  const committed = commitPaths(root, ["a.txt"], "off", spawnSync, null)
  assert.equal(committed.ok, false, "this repository has no origin to publish to")
  assert.match(committed.stderr, /origin\/trunk/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), head, "the feature branch got no commit")
})

test("a configured state branch is the one branch Desk writes on, whatever the remote's default is", async () => {
  const root = await repoWithChange("main")
  originHead(root, "main")
  const wrong = stagePaths(root, ["a.txt"], spawnSync, "desk-state")
  assert.equal(wrong.ok, false)
  assert.match(wrong.stderr, /on branch `main`/u)
  assert.match(wrong.stderr, /only on `desk-state`/u)
  git(root, ["add", "--", "a.txt"])
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  assert.equal(commitIndexPaths(root, ["a.txt"], entries, "wrong", spawnSync, "desk-state").ok, false)
  assert.equal(commitPaths(root, ["a.txt"], "wrong", spawnSync, "desk-state").ok, false)
  git(root, ["switch", "-q", "-c", "desk-state"])
  assert.equal(stagePaths(root, ["a.txt"], spawnSync, "desk-state").ok, true)
  assert.equal(commitPaths(root, ["a.txt"], "on state", spawnSync, "desk-state").ok, true)
  assert.equal(commitCount(root), 2)
})

test("a caller that was not told publishes off the remote's default branch too, and never commits on its own branch", async () => {
  const root = await repoWithChange("feature")
  originHead(root, "trunk")
  const head = git(root, ["rev-parse", "HEAD"]).trim()
  assert.equal(stagePaths(root, ["a.txt"], spawnSync).ok, true)
  assert.equal(commitPaths(root, ["a.txt"], "untold", spawnSync).ok, false)
  assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), head)
})

test("a Git that cannot answer the branch question, or answers with no output, is not mistaken for a wrong branch", async () => {
  const root = await repoWithChange()
  assert.equal(commitBranchRefusal(root, () => null, null), null)
  assert.equal(commitBranchRefusal(root, () => ({ status: 128, stdout: "", stderr: "fatal" }), null), null)
  assert.match(commitBranchRefusal(root, () => ({ status: 0, stdout: null }), null), /detached HEAD/u)
})

for (const indexed of [false, true]) test(`a ${indexed ? "temporary-index" : "path"} commit with a lock-shaped failure is dispatched only once`, async t => {
  const root = await mkTempRepo()
  t.diagnostic(`Owned fixture: ${root}; removed by the exact-root registry at file teardown.`)
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  git(root, ["add", "a.txt"])
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  let dispatches = 0
  // The temporary-index commit's lock-shaped failure comes after the commit landed: its post-commit step (#632).
  const landing = indexed ? afterLanding : (args) => args[2] === "commit"
  const spawn = (command, args, options) => {
    if (!landing(args)) return spawnSync(command, args, options)
    dispatches++
    if (dispatches === 1) {
      const applied = spawnSync(command, args, options)
      assert.equal(applied.status, 0, applied.stderr)
    }
    return { status: 1, stdout: "", stderr: "cannot lock ref after hook" }
  }
  const result = indexed
    ? commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
    : commitPaths(root, ["a.txt"], "save", spawn)
  // The failed dispatch had landed, so the read-back (never a second dispatch) reports it committed (#561).
  assert.equal(result.ok, true)
  assert.equal(result.readback, "committed")
  assert.equal(dispatches, 1)
  assert.equal(commitCount(root), 1)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\n")
})

test("a stage response with a lock-shaped failure is dispatched only once", async t => {
  const root = await mkTempRepo()
  t.diagnostic(`Owned fixture: ${root}; removed by the exact-root registry at file teardown.`)
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  let dispatches = 0
  const result = stagePaths(root, ["a.txt"], (command, args, options) => {
    const actual = spawnSync(command, args, options)
    if (args[2] !== "add") return actual
    dispatches++
    assert.equal(actual.status, 0, actual.stderr)
    return { status: 128, stdout: "", stderr: "fatal: Unable to create 'owned.lock': File exists" }
  })
  assert.equal(result.ok, false)
  assert.equal(dispatches, 1)
  assert.equal(git(root, ["show", ":a.txt"]), "one\n")
})

test("staging waits for an observed index lock before its single mutation dispatch", async t => {
  const root = await mkTempRepo()
  t.diagnostic(`Owned fixture: ${root}; removed by the exact-root registry at file teardown.`)
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  const lock = path.join(root, ".git", "index.lock")
  await fs.writeFile(lock, "")
  let probes = 0, stages = 0
  const result = stagePaths(root, ["a.txt"], (command, args, options) => {
    if (args.includes("--git-path") && ++probes === 3) unlinkSync(lock)
    if (args[2] === "add") stages++
    return spawnSync(command, args, options)
  })
  assert.equal(result.ok, true)
  assert.equal(probes, 3)
  assert.equal(stages, 1)
  assert.equal(git(root, ["show", ":a.txt"]), "one\n")
})

test("staging retries a lock that appears right before git add when nothing is staged, without ever removing the lock", async t => {
  const root = await mkTempRepo()
  t.diagnostic(`Owned fixture: ${root}; removed by the exact-root registry at file teardown.`)
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  const lock = path.join(root, ".git", "index.lock")
  let adds = 0, diffChecks = 0
  const result = stagePaths(root, ["a.txt"], (command, args, options) => {
    if (args[2] === "add") {
      adds++
      if (adds === 1) writeFileSync(lock, "")
      // Foreign writer releases the lock only before the third add, so add #1 and add #2 both see real Git lock refusals.
      if (adds === 3) unlinkSync(lock)
    } else if (args[2] === "diff") {
      diffChecks++
    }
    return spawnSync(command, args, options)
  })
  assert.equal(result.ok, true, result.stderr)
  assert.equal(adds, 3)
  assert.equal(diffChecks, 2)
  assert.equal(existsSync(lock), false)
  assert.equal(git(root, ["show", ":a.txt"]), "one\n")
})

// #561: a commit can land and still come back as a failure, most often because a post-commit hook (Git LFS, say) ran past the bound and the commit
// was killed after it had already written. A failed commit call is read back once, never redispatched: the commit is `committed` when a new commit on
// HEAD holds exactly this call's message, only these paths and the content this call meant to commit; `absent` when HEAD shows no new commit to them;
// and `unknown` otherwise. Only the read-back reads Git again.
const isCommit = (args) => args[2] === "commit"
const landedThenTimedOut = (counter, landing = isCommit) => (command, args, options) => {
  const actual = spawnSync(command, args, options)
  if (!landing(args)) return actual
  counter.commits++
  assert.equal(actual.status, 0, actual.stderr)
  return etimedoutResult()
}
const neverRanThenTimedOut = (counter, dispatch = isCommit) => (command, args, options) => {
  if (!dispatch(args)) return spawnSync(command, args, options)
  counter.commits++
  return etimedoutResult()
}


// A failure carries the change captured before dispatch (R2, R3): the HEAD and branch it was made on and the staged entries at
// exactly its paths, so a route can finish that change and never whatever the paths hold later.
function withoutCapture(root, result) {
  const { capture, ...rest } = result
  assert.deepEqual(capture, {
    before: git(root, ["rev-list", "--max-parents=0", "HEAD"]).trim(),
    branch: git(root, ["symbolic-ref", "--short", "HEAD"]).trim(),
    expected: [`100644 ${git(root, ["hash-object", "a.txt"]).trim()}\ta.txt`],
  })
  return rest
}

for (const indexed of [false, true]) {
  const kind = indexed ? "temporary-index" : "path"
  const commit = (root, spawn, message = "save") => {
    const entries = indexEntries(root, ["a.txt"], spawnSync)
    return indexed ? commitIndexPaths(root, ["a.txt"], entries, message, spawn) : commitPaths(root, ["a.txt"], message, spawn)
  }
  const staged = async (root) => {
    await fs.writeFile(path.join(root, "a.txt"), "two\n")
    git(root, ["add", "--", "a.txt"])
  }
  // The path commit is one `git commit`. The temporary-index commit (#632) is hooks, `git commit-tree` and one compare-and-swap
  // `git update-ref`: a cut-off before it lands is its pre-commit step's, after it lands its post-commit step's, a race its branch
  // update's; and its failures say which step and why, where the path commit says `timeout` or Git's own words.
  const before = indexed ? beforeLanding : isCommit
  const landing = indexed ? afterLanding : isCommit
  const racing = indexed ? branchUpdate : isCommit
  const said = (result, words, pattern) => {
    const { stderr, ...rest } = result
    if (indexed) assert.match(stderr, pattern)
    else if (words === "timeout") assert.match(stderr, /^timeout: git commit was cut off by the clock \(ETIMEDOUT: spawnSync git ETIMEDOUT; signal SIGTERM; exit status none\) after /u)
    else assert.equal(stderr, words)
    return rest
  }

  test(`a ${kind} commit that lands but times out is read back as committed, dispatched once`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const counter = { commits: 0 }
    const result = commit(root, landedThenTimedOut(counter, landing))
    assert.equal(result.ok, true)
    assert.equal(result.readback, "committed")
    assert.equal(counter.commits, 1)
    assert.equal(commitCount(root), 2)
    assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
  })

  test(`a ${kind} commit that times out before it lands is read back as absent${indexed ? ", dispatched once" : ", run once more with room, and absent when that times out too"}`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const counter = { commits: 0 }
    const result = commit(root, neverRanThenTimedOut(counter, before))
    assert.deepEqual(said(withoutCapture(root, result), "timeout", /pre-commit hook was cut off/u), { ok: false, readback: "absent" })
    assert.equal(counter.commits, indexed ? 1 : 2)
    assert.equal(commitCount(root), 1)
  })

  test(`a ${kind} commit whose new commit on these paths is not this call's is read back as unknown, never committed`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const counter = { commits: 0 }
    const spawn = (command, args, options) => {
      if (!racing(args)) return spawnSync(command, args, options)
      counter.commits++
      git(root, ["commit", "-q", "-m", "someone else", "--", "a.txt"])
      return etimedoutResult()
    }
    const result = commit(root, spawn)
    const { commit: madeId, ...bare } = said(withoutCapture(root, result), "timeout", /branch update was cut off/u)
    assert.deepEqual(bare, { ok: false, readback: "unknown" })
    // R4.1 (#3460): the temporary-index commit made its object before the cut-off, so its id is carried for a later check; the path
    // commit (commitPaths) strips it, as it always did.
    if (indexed) assert.match(madeId, /^[0-9a-f]{40}$/u, "the made commit id is carried on the cut-off result")
    else assert.equal(madeId, undefined)
    assert.equal(counter.commits, 1)
  })

  test(`a ${kind} commit is read back as unknown when Git cannot answer the read-back, and never redispatched`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const counter = { commits: 0 }
    let broken = false
    const spawn = (command, args, options) => {
      if (broken) return etimedoutResult()
      if (!racing(args)) return spawnSync(command, args, options)
      counter.commits++
      broken = true
      return etimedoutResult()
    }
    const result = commit(root, spawn)
    const { commit: madeId, ...bare } = said(withoutCapture(root, result), "timeout", /branch update was cut off/u)
    assert.deepEqual(bare, { ok: false, readback: "unknown" })
    if (indexed) assert.match(madeId, /^[0-9a-f]{40}$/u, "the made commit id is carried on the cut-off result")
    else assert.equal(madeId, undefined)
    assert.equal(counter.commits, 1)
  })

  // R4 (0972 on #625): "it happened" and "it is in effect now" are separate proofs. A commit of ours that a later commit overwrote before the
  // read-back is not completion, and nothing is replayed.
  test(`a ${kind} commit that lands but is overwritten before the read-back is unknown, never committed or replayed`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const counter = { commits: 0 }
    const spawn = (command, args, options) => {
      const actual = spawnSync(command, args, options)
      if (!landing(args)) return actual
      counter.commits++
      assert.equal(actual.status, 0, actual.stderr)
      writeFileSync(path.join(root, "a.txt"), "someone else\n")
      git(root, ["commit", "-q", "-m", "someone else", "--", "a.txt"])
      return etimedoutResult()
    }
    const result = commit(root, spawn)
    assert.equal(result.ok, false)
    assert.equal(said(result, "timeout", /post-commit hook/u).readback, "unknown")
    assert.equal(result.landed.head, git(root, ["rev-parse", "HEAD"]).trim())
    assert.equal(git(root, ["log", "-1", "--format=%s", result.landed.commit]).trim(), "save")
    assert.equal(counter.commits, 1)
  })

  test(`a ${kind} commit Git refused with an error is read back as absent`, async () => {
    const root = await repoWithChange()
    await staged(root)
    const spawn = (command, args, options) => (before(args) ? { status: 1, stdout: "", stderr: "hook said no" } : spawnSync(command, args, options))
    assert.deepEqual(said(withoutCapture(root, commit(root, spawn)), "hook said no", /pre-commit hook refused the commit: hook said no/u), { ok: false, readback: "absent" })
  })
}

test("a path commit from a subfolder that lands but times out is read back as committed", async () => {
  const root = await repoWithChange()
  await fs.mkdir(path.join(root, "desks", "me"), { recursive: true })
  await fs.writeFile(path.join(root, "desks", "me", "AGENTS.md"), "rule\n")
  const dir = path.join(root, "desks", "me")
  git(dir, ["add", "--", "AGENTS.md"])
  const counter = { commits: 0 }
  const result = commitPaths(dir, ["AGENTS.md"], "lesson_add: personal rule", landedThenTimedOut(counter))
  assert.equal(result.ok, true)
  assert.equal(result.readback, "committed")
  assert.equal(counter.commits, 1)
})

// R4 (0972 on #625): what a path commit meant is captured before it is dispatched, never rebuilt from the working tree afterwards. A later edit
// to the working tree is someone's change after ours, not evidence about ours; a commit that landed with other bytes than the captured ones is not ours.
test("a path commit that lands as captured is committed even when the working tree changes before the read-back", async () => {
  const root = await repoWithChange()
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["add", "--", "a.txt"])
  const spawn = (command, args, options) => {
    const actual = spawnSync(command, args, options)
    if (args[2] !== "commit") return actual
    unlinkSync(path.join(root, "a.txt"))
    return etimedoutResult()
  }
  const result = commitPaths(root, ["a.txt"], "save", spawn)
  assert.equal(result.ok, true)
  assert.equal(result.readback, "committed")
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("a path commit that lands with bytes other than the ones captured before dispatch is unknown, even when the working tree now matches them", async () => {
  const root = await repoWithChange()
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["add", "--", "a.txt"])
  let commits = 0
  const spawn = (command, args, options) => {
    if (args[2] !== "commit") return spawnSync(command, args, options)
    commits++
    writeFileSync(path.join(root, "a.txt"), "rewritten by a hook\n")
    const actual = spawnSync(command, args, options)
    assert.equal(actual.status, 0, actual.stderr)
    return etimedoutResult()
  }
  const result = commitPaths(root, ["a.txt"], "save", spawn)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.equal(commits, 1)
})

test("a real post-commit hook that outlasts the bound: the commit lands, Git is killed, and the read-back says committed", { skip: process.platform === "win32" ? "a POSIX sleep hook" : false }, async t => {
  const root = await repoWithChange()
  t.diagnostic(`Owned fixture: ${root}; removed by the exact-root registry at file teardown.`)
  const hooks = git(root, ["rev-parse", "--git-path", "hooks"]).trim()
  const hook = path.resolve(root, hooks, "post-commit")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nsleep 3\n", { mode: 0o755 })
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["add", "--", "a.txt"])
  let killed = null
  const shortBound = (command, args, options) => {
    const result = spawnSync(command, args, args[2] === "commit" ? { ...options, timeout: 1000 } : options)
    if (args[2] === "commit") killed = result.error?.code ?? null
    return result
  }
  const result = commitPaths(root, ["a.txt"], "save", shortBound)
  assert.equal(killed, "ETIMEDOUT")
  assert.equal(result.ok, true)
  assert.equal(result.readback, "committed")
  assert.equal(git(root, ["log", "-1", "--format=%s"]).trim(), "save")
})

// readBackCommit answers only what Git proves: every read it cannot make is `unknown`, a HEAD that moved without touching these paths is
// `absent`, and nothing it reads is taken as this call's commit unless the commit, its message, its paths and its entries all match.
async function landedSave(root) {
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["commit", "-q", "-m", "save", "--", "a.txt"])
  const expected = [`100644 ${git(root, ["rev-parse", "HEAD:a.txt"]).trim()}\ta.txt`]
  return { before, expected }
}
const failing = (verb, when = () => true) => (command, args, options) =>
  (args[2] === verb && when(args) ? { status: 1, stdout: "", stderr: `${verb} failed` } : spawnSync(command, args, options))

test("readBackCommit: a HEAD that moved only by commits to other paths is absent", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  await fs.writeFile(path.join(root, "b.txt"), "theirs\n")
  git(root, ["add", "b.txt"])
  git(root, ["commit", "-q", "-m", "theirs"])
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, [], spawnSync), { readback: "absent" })
})

test("readBackCommit: a commit to these paths with nothing captured to compare it with is unknown", async () => {
  const root = await repoWithChange()
  const { before } = await landedSave(root)
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, null, spawnSync), { readback: "unknown" })
})

// Fifty-one or more commits to other paths are the stranded-create shape (#1724): they are not evidence about these paths either way.
const unrelated = (root, count, file = "other.txt") => {
  for (let i = 0; i < count; i++) {
    writeFileSync(path.join(root, file), `later ${i}\n`)
    git(root, ["add", "--", file])
    git(root, ["commit", "-q", "-m", `later ${i}`, "--", file])
  }
}

test("readBackCommit: more new commits than it reads, none touching these paths, is absent; a landed change among them is still found", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  unrelated(root, 51)
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, [], spawnSync), { readback: "absent" })
  const landed = await repoWithChange()
  const { before: start, expected } = await landedSave(landed)
  unrelated(landed, 120)
  assert.deepEqual(readBackCommit(landed, ["a.txt"], "save", start, expected, spawnSync), { readback: "committed" })
})

test("readBackCommit: more new commits touching these paths than it reads is unknown, never a guess from the newest few", async () => {
  const root = await repoWithChange()
  const { before, expected } = await landedSave(root)
  for (let i = 0; i < 50; i++) {
    writeFileSync(path.join(root, "a.txt"), `edit ${i}\n`)
    git(root, ["commit", "-q", "-m", `edit ${i}`, "--", "a.txt"])
  }
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "unknown" })
})

test("readBackCommit: a landed change that a later commit reverted is unknown with landed, however many unrelated commits came between", async () => {
  const root = await repoWithChange()
  const { before, expected } = await landedSave(root)
  const ours = git(root, ["rev-parse", "HEAD"]).trim()
  unrelated(root, 60)
  writeFileSync(path.join(root, "a.txt"), "one\n")
  git(root, ["commit", "-q", "-m", "revert", "--", "a.txt"])
  const after = git(root, ["rev-parse", "HEAD"]).trim()
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "unknown", landed: { commit: ours, head: after } })
})

test("readBackCommit: a commit with other bytes or another message at these paths is not ours, whatever else came after", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  writeFileSync(path.join(root, "a.txt"), "theirs\n")
  git(root, ["commit", "-q", "-m", "save", "--", "a.txt"])
  unrelated(root, 55)
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, [`100644 ${"1".repeat(40)}\ta.txt`], spawnSync), { readback: "unknown" })
})

test("readBackCommit: a change that landed on a merged side branch is found, and one the merge left out is not", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["switch", "-q", "-c", "side"])
  writeFileSync(path.join(root, "a.txt"), "two\n")
  git(root, ["commit", "-q", "-m", "save", "--", "a.txt"])
  const expected = [`100644 ${git(root, ["rev-parse", "HEAD:a.txt"]).trim()}\ta.txt`]
  git(root, ["switch", "-q", "main"])
  unrelated(root, 55)
  git(root, ["merge", "-q", "--no-ff", "-m", "merge side", "side"])
  unrelated(root, 2)
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "committed" })
  const ours = git(root, ["rev-parse", "side"]).trim()
  writeFileSync(path.join(root, "a.txt"), "one\n")
  git(root, ["commit", "-q", "-m", "revert", "--", "a.txt"])
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "unknown", landed: { commit: ours, head: git(root, ["rev-parse", "HEAD"]).trim() } })
})

test("readBackCommit: a merge that brings only other paths is absent, however many commits it brings", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["switch", "-q", "-c", "side"])
  unrelated(root, 60)
  git(root, ["switch", "-q", "main"])
  unrelated(root, 1, "mine.txt")
  git(root, ["merge", "-q", "--no-ff", "-m", "merge side", "side"])
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, [], spawnSync), { readback: "absent" })
})

// A merge's own change (an "evil merge") is invisible to a plain per-commit diff-tree, so a card that merges added and then removed must read unknown, never absent.
function evilMerge(root, side, change) {
  git(root, ["merge", "-q", "--no-ff", "--no-commit", side])
  change()
  git(root, ["commit", "-q", "-m", `merge ${side}`])
}

test("readBackCommit: merges that alone added and then removed these paths, among more than 50 unrelated commits, are unknown, not absent", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  const expected = [`100644 ${"2".repeat(40)}\tmine.txt`]
  for (const side of ["side1", "side2"]) {
    git(root, ["switch", "-q", "-c", side, before])
    writeFileSync(path.join(root, `${side}.txt`), "x\n")
    git(root, ["add", "--", `${side}.txt`])
    git(root, ["commit", "-q", "-m", side])
    git(root, ["switch", "-q", "main"])
  }
  unrelated(root, 55)
  evilMerge(root, "side1", () => {
    writeFileSync(path.join(root, "mine.txt"), "theirs\n")
    git(root, ["add", "--", "mine.txt"])
  })
  unrelated(root, 1)
  evilMerge(root, "side2", () => git(root, ["rm", "-q", "--", "mine.txt"]))
  assert.equal(git(root, ["ls-tree", "HEAD", "--", "mine.txt"]).trim(), "", "the paths are back to what they were before")
  assert.deepEqual(readBackCommit(root, ["mine.txt"], "save", before, expected, spawnSync), { readback: "unknown" })
})

test("readBackCommit: a path with glob characters is read literally, so commits to files it would match are not counted", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  for (let i = 0; i < 55; i++) {
    writeFileSync(path.join(root, "ab.txt"), `${i}\n`)
    git(root, ["add", "--", "ab.txt"])
    git(root, ["commit", "-q", "-m", `ab ${i}`, "--", "ab.txt"])
  }
  assert.deepEqual(readBackCommit(root, ["a*.txt"], "save", before, [], spawnSync), { readback: "absent" })
})

test("readBackCommit: an unborn HEAD after a born one, or a HEAD read with no output, is unknown", async () => {
  const root = await repoWithChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  const silentUnborn = (command, args, options) => (args[2] === "rev-parse" ? { status: 1 } : spawnSync(command, args, options))
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, [], silentUnborn), { readback: "unknown" })
})

test("readBackCommit: each read Git cannot make is unknown, never absent or committed", async () => {
  const root = await repoWithChange()
  const { before, expected } = await landedSave(root)
  const ours = git(root, ["rev-parse", "HEAD"]).trim()
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "committed" }, "the reads that work prove it")
  for (const [verb, when] of [["rev-list"], ["diff-tree"], ["log"], ["ls-tree"]])
    assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, failing(verb, when)), { readback: "unknown" }, verb)
  // Ours is not the newest commit: HEAD's own entries are read apart, and a failure there is unknown too.
  git(root, ["commit", "-q", "--allow-empty", "-m", "later"])
  const after = git(root, ["rev-parse", "HEAD"]).trim()
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, spawnSync), { readback: "committed" })
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, failing("ls-tree", (args) => args.includes(after))), { readback: "unknown" })
  assert.notEqual(ours, after)
})

test("readBackCommit: a commit the path-limited list names but a successful, empty diff does not show touching the card is unknown, never absent or committed", async () => {
  const root = await repoWithChange()
  const { before, expected } = await landedSave(root)
  const dispatched = []
  const emptyDiff = (command, args, options) => {
    dispatched.push(args.includes("diff-tree") ? "diff-tree" : args.find((arg) => ["rev-list", "log", "ls-tree"].includes(arg)))
    if (args.includes("diff-tree") && args.includes("-m")) return { status: 0, stdout: "" }
    return spawnSync(command, args, options)
  }
  assert.deepEqual(readBackCommit(root, ["a.txt"], "save", before, expected, emptyDiff), { readback: "unknown" })
  assert.deepEqual(dispatched.filter((verb) => verb === "diff-tree"), ["diff-tree"], "only the touching diff was asked: nothing was matched or replayed")
})

test("a commit whose branch read comes back empty carries no capture, so its route can never commit", async () => {
  const root = await repoWithChange()
  git(root, ["add", "--", "a.txt"])
  let branchReads = 0
  const spawn = (command, args, options) => {
    if (args[2] === "symbolic-ref" && args.includes("HEAD") && ++branchReads === 3) return { status: 0 }
    if (args[2] === "commit") return { status: 1, stdout: "", stderr: "hook said no" }
    return spawnSync(command, args, options)
  }
  const result = commitPaths(root, ["a.txt"], "save", spawn)
  assert.deepEqual(result, { ok: false, stderr: "hook said no", readback: "absent" })
  assert.equal(branchReads, 3, "the publication check, the refusal check and the branch read")
})

test("a path commit whose working tree differs from the index carries no capture: the commit would take bytes no read hashed", async () => {
  const root = await repoWithChange()
  git(root, ["add", "--", "a.txt"])
  await fs.writeFile(path.join(root, "a.txt"), "three\n")
  const result = commitPaths(root, ["a.txt"], "save", (command, args, options) => (args[2] === "commit" ? { status: 1, stdout: "", stderr: "hook said no" } : spawnSync(command, args, options)))
  assert.deepEqual(result, { ok: false, stderr: "hook said no", readback: "absent" })
})

// #632: the normal temporary-index commit publishes only against the HEAD it qualified. It used to seed a private index from HEAD and then run a
// plain `git commit`, which takes whatever HEAD is when it starts as the parent: another writer's commit landing in between was silently undone
// by a tree built before it. Now the commit is made on exactly the HEAD it read and moves the branch by one compare-and-swap, so the other
// writer's commit stands, nothing of this call's is committed, and the call carries its capture for the route to finish later.
const headOf632 = (root) => git(root, ["rev-parse", "HEAD"]).trim()
const branchOf632 = (root) => git(root, ["symbolic-ref", "--short", "HEAD"]).trim()

async function stagedChange() {
  const root = await repoWithChange()
  git(root, ["add", "--", "a.txt"])
  await fs.writeFile(path.join(root, "b.txt"), "someone's staged selection\n")
  git(root, ["add", "--", "b.txt"])
  return root
}

function foreignCommit(root, name = "foreign.txt") {
  writeFileSync(path.join(root, name), "theirs\n")
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", "another writer", "--", name])
  return headOf632(root)
}

// A real commit by another writer, made once (or at every opportunity with `always`), at the first Git call `when` picks.
function raceAt(when, { always = false } = {}) {
  let theirs = null
  let count = 0
  let seeded = false
  const spawn = (command, args, options) => {
    const verb = args.slice(2)
    if ((theirs === null || always) && when(verb, seeded)) {
      theirs = foreignCommit(args[1], count === 0 ? "foreign.txt" : `foreign-${count}.txt`)
      count += 1
      seeded = false
    }
    if (verb[0] === "mktree") seeded = true
    return spawnSync(command, args, options)
  }
  return { spawn, theirs: () => theirs }
}

const publishing = (verb) => verb[0] === "commit" || verb[0] === "update-ref"
const afterSeeding = (verb, seeded) => seeded

for (const [label, when] of [["after the tree is built", afterSeeding], ["at the call that would publish the commit", publishing]]) {
  test(`#632: another writer's commit ${label} stands, and this call qualifies again on top of it by itself`, async () => {
    const root = await stagedChange()
    const entries = indexEntries(root, ["a.txt"], spawnSync)
    const race = raceAt(when)
    const result = commitIndexPaths(root, ["a.txt"], entries, "save", race.spawn)
    const theirs = race.theirs()
    assert.ok(theirs, "the other writer committed")
    assert.equal(result.ok, true, result.stderr)
    assert.equal(git(root, ["rev-parse", "HEAD^"]).trim(), theirs, "this call's commit sits on the other writer's")
    assert.equal(git(root, ["show", "HEAD:foreign.txt"]), "theirs\n", "their commit is not undone")
    assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n", "this call's change is committed")
    assert.deepEqual(git(root, ["diff", "--cached", "--name-only"]).trim().split("\n"), ["b.txt"], "the rest of the shared index is as it was")
  })
}

for (const [label, when] of [["after the tree is built", afterSeeding], ["at the call that would publish the commit", publishing]]) {
  test(`#632: a branch another writer keeps moving ${label} is held after the retries, with the capture, and nothing is committed over it`, async () => {
    const root = await stagedChange()
    const before = headOf632(root)
    const entries = indexEntries(root, ["a.txt"], spawnSync)
    const race = raceAt(when, { always: true })
    const result = commitIndexPaths(root, ["a.txt"], entries, "save", race.spawn)
    const theirs = race.theirs()
    assert.ok(theirs, "the other writer committed")
    assert.equal(headOf632(root), theirs, "HEAD is the other writer's commit")
    assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\n", "nothing of this call's is committed")
    assert.equal(result.ok, false)
    assert.equal(result.readback, "absent")
    assert.equal(result.capture.expected[0], `100644 ${git(root, ["rev-parse", ":a.txt"]).trim()}\ta.txt`)
    assert.notEqual(result.capture.before, before, "the capture names the HEAD the last qualification read")
  })
}

// The qualification's own read of HEAD after another writer moved it: cut short (unanswered), or answering the HEAD it had already.
function racedThenReadAs(answer) {
  const race = raceAt(publishing)
  const spawn = (command, args, options) => {
    const verb = args.slice(2)
    if (race.theirs() !== null && verb[0] === "rev-parse" && verb.includes("--verify") && verb.at(-1) === "HEAD") return answer(args[1])
    return race.spawn(command, args, options)
  }
  return { spawn, theirs: race.theirs }
}

test("#632: a HEAD the qualification cannot read again after another writer moved it is held, not committed on", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const raced = racedThenReadAs(() => ({ status: 2, stdout: "", stderr: "" }))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", raced.spawn)
  assert.equal(result.ok, false)
  assert.equal(headOf632(root), raced.theirs())
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\n")
})

test("#632: a HEAD that reads as the one already qualified is held after the move, not committed on", async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const raced = racedThenReadAs(() => ({ status: 0, stdout: `${before}\n`, stderr: "" }))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", raced.spawn)
  assert.equal(result.ok, false)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\n")
})

test("#632: another writer who committed the very change this call holds leaves nothing to commit, and the call says so", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  let done = false
  const spawn = (command, args, options) => {
    if (!done && publishing(args.slice(2))) {
      done = true
      writeFileSync(path.join(root, "a.txt"), "two\n")
      git(root, ["commit", "-q", "-m", "same change by another writer", "--", "a.txt"])
    }
    return spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /nothing to commit/u)
})

test("a commit that another writer's newer commit of the same file overtook leaves that commit in place", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  let theirs = null
  const spawn = (command, args, options) => {
    if (theirs === null && publishing(args.slice(2))) {
      writeFileSync(path.join(root, "a.txt"), "two\nthree\n")
      git(root, ["commit", "-q", "-m", "another writer's newer text", "--", "a.txt"])
      theirs = headOf632(root)
    }
    return spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.deepEqual([result.ok, result.overtaken], [false, true])
  assert.equal(headOf632(root), theirs)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\nthree\n")
})

test("a first commit another writer made of the same file is not committed over", async () => {
  const root = await mkTempRoot("desk-git-stage-unborn-")
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  writeFileSync(path.join(root, "a.txt"), "one\n")
  git(root, ["add", "--", "a.txt"])
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  writeFileSync(path.join(root, "a.txt"), "one\ntwo\n")
  git(root, ["commit", "-q", "-m", "theirs", "--", "a.txt"])
  assert.equal(commitIndexPaths(root, ["a.txt"], entries, "save", spawnSync, undefined, { head: "" }).overtaken, true)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\ntwo\n")
})

test("a file that stops being dirty in time is this call's to commit, and a background writer asks only once", () => {
  const dirtyFor = (times) => {
    let asked = 0
    const spawn = (_cmd, args) => ({ status: 0, stdout: args.includes("--name-only") && (asked += 1) <= times ? "a.txt\n" : "", stderr: "" })
    return { spawn, asked: () => asked }
  }
  assert.equal(keepsUnstagedWork("/desk", ["a.txt"], dirtyFor(2).spawn), false)
  const before = process.env[YIELD_ENV]
  process.env[YIELD_ENV] = "1"
  try {
    const background = dirtyFor(2)
    assert.equal(keepsUnstagedWork("/desk", ["a.txt"], background.spawn), true)
    assert.equal(background.asked(), 1)
  } finally {
    if (before === undefined) delete process.env[YIELD_ENV]
    else process.env[YIELD_ENV] = before
  }
})

test("entries read on an older HEAD are never committed over what a newer one holds", async () => {
  const root = await stagedChange()
  const head = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  writeFileSync(path.join(root, "a.txt"), "two\nthree\n")
  git(root, ["commit", "-q", "-m", "another writer's newer text", "--", "a.txt"])
  assert.equal(commitIndexPaths(root, ["a.txt"], entries, "save", spawnSync, undefined, { head }).overtaken, true)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\nthree\n")
})

test("#632: a HEAD that moves before the private index is seeded is not committed on: the call reads again and commits on the HEAD it finds", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const race = raceAt((verb) => verb[0] === "read-tree")
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", race.spawn)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["rev-parse", "HEAD^"]).trim(), race.theirs())
  assert.equal(git(root, ["show", "HEAD:foreign.txt"]), "theirs\n")
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: the refused commit's capture finishes later on top of the other writer's commit, which stands", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const race = raceAt(publishing, { always: true })
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", race.spawn)
  const { before, branch, expected } = result.capture
  const finished = finishCommit({ root, paths: ["a.txt"], expected, before, branch, message: "save", commit: true, env: {} })
  assert.equal(finished.state, "finished", finished.reason)
  assert.equal(git(root, ["rev-parse", "HEAD^"]).trim(), race.theirs())
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
  assert.equal(git(root, ["show", "HEAD:foreign.txt"]), "theirs\n")
})

// What the commit holds is exactly the selected entries, as the index holds them, and HEAD's own entries everywhere else; the shared index is untouched.
const treeLine = (entry, at = entry.path) => `${entry.mode} blob ${entry.sha}\t${at}\n`

test("#632: a desk in a subfolder of the repository commits its paths there, not at the repository's top", async () => {
  const top = await mkTempRepo()
  const desk = path.join(top, "desk")
  await fs.mkdir(desk)
  await fs.writeFile(path.join(desk, "a.txt"), "one\n")
  await fs.writeFile(path.join(top, "top.txt"), "top\n")
  git(top, ["add", "--", "desk/a.txt", "top.txt"])
  git(top, ["commit", "-q", "-m", "first"])
  const outside = git(top, ["ls-tree", "HEAD", "--", "top.txt"])
  await fs.writeFile(path.join(desk, "a.txt"), "two\n")
  git(desk, ["add", "--", "a.txt"])
  await fs.writeFile(path.join(desk, "b.txt"), "someone's staged selection\n")
  git(desk, ["add", "--", "b.txt"])
  const index = git(top, ["ls-files", "-s"])
  const entries = indexEntries(desk, ["a.txt"], spawnSync)
  const result = commitIndexPaths(desk, ["a.txt"], entries, "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(top, ["show", "HEAD:desk/a.txt"]), "two\n")
  assert.equal(git(top, ["ls-tree", "-r", "HEAD"]), `${treeLine(entries[0], "desk/a.txt")}${outside}`, "the selected entry lands under the desk with its mode and blob; nothing lands at the repository's top")
  assert.equal(git(top, ["ls-files", "-s"]), index, "the shared index is as it was")
  assert.deepEqual(git(top, ["diff", "--cached", "--name-only"]).trim().split("\n"), ["desk/b.txt"], "the other staged selection stays staged and uncommitted")
})

async function docsChange(change) {
  const root = await mkTempRepo()
  await fs.mkdir(path.join(root, "docs"))
  await fs.writeFile(path.join(root, "docs", "keep.txt"), "keep\n")
  await fs.writeFile(path.join(root, "docs", "old.txt"), "old\n")
  await fs.writeFile(path.join(root, "out.txt"), "outside\n")
  git(root, ["add", "--", "docs", "out.txt"])
  git(root, ["commit", "-q", "-m", "first"])
  await fs.writeFile(path.join(root, "docs", "keep.txt"), "kept and edited\n")
  git(root, ["add", "--", "docs/keep.txt"])
  change(root)
  await fs.writeFile(path.join(root, "staged.txt"), "someone's staged selection\n")
  git(root, ["add", "--", "staged.txt"])
  return root
}

for (const [label, change, leaves] of [
  ["a deleted file", (root) => git(root, ["rm", "-q", "--", "docs/old.txt"]), ["docs/keep.txt"]],
  ["a renamed file", (root) => git(root, ["mv", "docs/old.txt", "docs/new.txt"]), ["docs/keep.txt", "docs/new.txt"]],
]) {
  test(`#632: a folder path with ${label} is committed as the index holds it: no leaf HEAD held under it survives`, async () => {
    const root = await docsChange(change)
    const outside = git(root, ["ls-tree", "HEAD", "--", "out.txt"])
    const index = git(root, ["ls-files", "-s"])
    const entries = indexEntries(root, ["docs"], spawnSync)
    assert.deepEqual(entries.map((entry) => entry.path), leaves)
    const result = commitIndexPaths(root, ["docs"], entries, "save", spawnSync)
    assert.equal(result.ok, true, result.stderr)
    assert.deepEqual(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).trim().split("\n"), [...leaves, "out.txt"])
    assert.equal(git(root, ["ls-tree", "-r", "HEAD"]), `${entries.map((entry) => treeLine(entry)).join("")}${outside}`, "each selected leaf with its mode and blob, and HEAD's entry outside the folder")
    assert.equal(git(root, ["ls-files", "-s"]), index, "the shared index is as it was")
    assert.deepEqual(git(root, ["diff", "--cached", "--name-only"]).trim().split("\n"), ["staged.txt"], "the other staged selection stays staged and uncommitted")
  })
}

test("#632 (behaviour change): a commit while a merge is in progress is refused: nothing is committed, and the merge is left as it was", async () => {
  const root = await repoWithChange()
  const main = branchOf632(root)
  git(root, ["switch", "-q", "-c", "other"])
  await fs.writeFile(path.join(root, "o.txt"), "other\n")
  git(root, ["add", "--", "o.txt"])
  git(root, ["commit", "-q", "-m", "other"])
  git(root, ["switch", "-q", main])
  await fs.writeFile(path.join(root, "m.txt"), "main\n")
  git(root, ["add", "--", "m.txt"])
  git(root, ["commit", "-q", "-m", "main"])
  git(root, ["merge", "-q", "--no-commit", "--no-ff", "other"])
  git(root, ["add", "--", "a.txt"])
  const before = headOf632(root)
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.deepEqual([result.ok, result.readback], [false, "absent"])
  assert.match(result.stderr, /merge is in progress/u)
  assert.equal(headOf632(root), before)
  assert.equal(spawnSync("git", ["-C", root, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).status, 0, "MERGE_HEAD is still there")
})

const cutOff = () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) })

test("#632: a branch update cut off before it moved the branch is unknown, never absent: the commit was made and its dispatch is uncertain", async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  let updates = 0
  const spawn = (command, args, options) => (args[2] === "update-ref" ? (updates++, cutOff()) : spawnSync(command, args, options))
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawn)
  assert.equal(updates, 1, "dispatched once, never repeated")
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
})

// One 10 s budget for the whole commit, not 10 s for each step: three hooks of 4 s each outlast it, and the third is given only what is left.
// Time is Date's mock, advanced by the stand-in hooks; every other Git call is real.
function budgetedHooks(t, seconds) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const seen = []
  const spawn = (command, args, options) => {
    const verb = args.slice(2)
    if (verb[0] === "hook" && ["pre-commit", "prepare-commit-msg", "commit-msg"].includes(verb[3])) {
      seen.push({ hook: verb[3], timeout: options.timeout })
      if (options.timeout < seconds * 1000) {
        t.mock.timers.tick(options.timeout)
        return cutOff()
      }
      t.mock.timers.tick(seconds * 1000)
    }
    return spawnSync(command, args, options)
  }
  return { spawn, seen }
}

test("#632: hooks are not on the 10 s budget: each gets the full bound, and hooks that together outlast 10 s still commit", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const { spawn, seen } = budgetedHooks(t, 4)
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.deepEqual(seen.map((s) => s.hook), ["pre-commit", "prepare-commit-msg", "commit-msg"])
  assert.ok(seen.every((s) => s.timeout >= 600_000), "every hook is given the full bound")
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: hooks that together stay inside the one 10 s budget commit", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const { spawn, seen } = budgetedHooks(t, 3)
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.equal(seen.length, 3)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

// The one 10 s budget is the whole commit's: the reads after the branch update and the read-back after a failure are inside it too. One step
// spends the rest of the budget ("ran": it runs for real and the clock moves to the end; "cut": it is cut off at the end). The double records
// every call that reaches Git and whether it was given time past the end. No call may be, the branch is moved at most once, and an answer the
// budget left unread is unknown, never absent or committed.
function spendsTheBudget(t, spends, saw = () => {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const end = Date.now() + 10_000
  const calls = []
  const toEnd = () => t.mock.timers.tick(Math.max(0, end - Date.now()))
  const spawn = (command, args, options) => {
    const verb = args.slice(2)
    calls.push({ verb: verb.join(" "), past: Date.now() + options.timeout > end })
    const how = spends(verb)
    if (how === "cut") {
      toEnd()
      return cutOff()
    }
    const answer = spawnSync(command, args, options)
    saw(verb, answer)
    if (how === "ran") toEnd()
    return answer
  }
  const hooksOfTheUser = /^hook run --ignore-missing (pre-commit|prepare-commit-msg|commit-msg)/u
  const past = () => calls.filter((call) => call.past && !hooksOfTheUser.test(call.verb)).map((call) => call.verb)
  const dispatched = (start) => calls.filter((call) => call.verb.startsWith(start)).length
  return { spawn, past, dispatched }
}
const hookNamed = (name) => (verb) => verb[0] === "hook" && verb.at(-1) === name

// #1734: a failed check of the built tree names the call and keeps Git's own answer, so a budget that was spent before the call (it was never run) reads differently from a call that ran and was cut off.
test("#1734: the built-tree comparison that was cut off names diff-tree and the timeout, and nothing is committed", async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  const spawn = (command, args, options) => (args[2] === "diff-tree" ? cutOff() : spawnSync(command, args, options))
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawn)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /Git could not compare it with HEAD \(git diff-tree: ETIMEDOUT: spawnSync git ETIMEDOUT\)/u)
  assert.equal(headOf632(root), before)
})

test("#1734: a budget spent before the built-tree comparison says the call was not run, not that it timed out", async (t) => {
  const root = await stagedChange()
  const before = headOf632(root)
  let built = null
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "ls-tree" && built !== null && verb.includes(built) ? "ran" : null), (verb, answer) => { if (verb[0] === "mktree") built = answer.stdout.trim() })
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", budget.spawn)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /Git could not compare it with HEAD \(git diff-tree: the time budget was spent before this step, so it was not run\)/u)
  assert.doesNotMatch(result.stderr, /ETIMEDOUT/u)
  assert.equal(headOf632(root), before)
})

test("#1734: a cut-off read of the built tree names ls-tree and the timeout", async () => {
  const root = await stagedChange()
  let built = null
  const spawn = (command, args, options) => {
    if (args[2] === "ls-tree" && built !== null && args.includes(built)) return cutOff()
    const answer = spawnSync(command, args, options)
    if (args[2] === "mktree") built = answer.stdout.trim()
    return answer
  }
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawn)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /Git could not read it \(git ls-tree: ETIMEDOUT: spawnSync git ETIMEDOUT\)/u)
})

test("#632: a post-commit hook that spends the rest of the budget: HEAD is not read past the budget, and the commit is unknown, never committed", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (hookNamed("post-commit")(verb) ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("update-ref"), 1)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /time budget ran out/u)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n", "the commit stands; only reading it back was left undone")
})

test("#632: a branch update that spends the rest of the budget is dispatched once and is unknown: nothing is read and no hook is run past the budget", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "update-ref" ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("update-ref"), 1)
  assert.equal(budget.dispatched("hook run --ignore-missing post-commit"), 0, "the post-commit hook is not run once the budget has ended")
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /could not be read back inside the commit's time budget/u)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: a branch read that spends the rest of the budget after the branch moved: the post-commit hook is not run, and the commit is unknown", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "rev-parse" && verb.at(-1) === "refs/heads/main" ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("update-ref"), 1)
  assert.equal(budget.dispatched("hook run --ignore-missing post-commit"), 0)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /time budget ran out before the post-commit hook could run/u)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: a pre-commit hook cut off at the end of the budget is unknown, never absent: it may still be running, and the read-back is not run past the budget", async (t) => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (hookNamed("pre-commit")(verb) ? "cut" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("commit-tree") + budget.dispatched("update-ref"), 0)
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /pre-commit hook was cut off/u)
})

test("#632: a commit made as the budget ends does not move the branch, and is unknown, never absent: the read-back is not run past the budget", async (t) => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "commit-tree" ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("update-ref"), 0, "the branch is not moved once the budget has ended")
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /time budget ran out before the branch was moved/u)
})

// The answer after the branch update says only what was read: a branch that could not be read is unread, never "does not hold", and a branch
// update the budget left no room for was never dispatched, never "cut off".
test("#632: a branch read cut off after the branch moved says the branch could not be read, never that it does not hold the commit", async (t) => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "rev-parse" && verb.at(-1) === "refs/heads/main" ? "cut" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("update-ref"), 1)
  assert.equal(budget.dispatched("hook run --ignore-missing post-commit"), 0)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /refs\/heads\/main could not be read \(cut off at the end of the commit's time budget\)/u)
  assert.doesNotMatch(result.stderr, /does not hold/u)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n", "the branch does hold the commit")
})

test("#632: a branch read that fails after the branch moved says the branch could not be read, never that it does not hold the commit", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const failure = { status: 128, signal: null, stdout: "", stderr: "fatal: the read failed" }
  let updates = 0
  const spawn = (command, args, options) => {
    if (args[2] === "update-ref") updates++
    return args[2] === "rev-parse" && args.at(-1) === "refs/heads/main" ? failure : spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.equal(updates, 1, "dispatched once, never repeated")
  assert.match(result.stderr, /refs\/heads\/main could not be read \(git exited 128\)/u)
  assert.doesNotMatch(result.stderr, /does not hold/u)
  assert.deepEqual([result.ok, result.readback], [true, "committed"], "the read-back, not the failed read, says the commit is in effect")
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: a branch update the budget left no room for says it was never dispatched, never that it was cut off", async (t) => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  let operationReads = 0
  // The second read of which Git operation is in progress is the core's last before the branch update; it spends the rest of the budget.
  const budget = spendsTheBudget(t, (verb) => (verb[1] === "--path-format=absolute" && operationReads++ === 1 ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.equal(operationReads, 2)
  assert.deepEqual(budget.past(), [], "no Git call is given time past the one budget")
  assert.equal(budget.dispatched("commit-tree"), 1)
  assert.equal(budget.dispatched("update-ref"), 0, "the branch update was never dispatched")
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /the branch update was never dispatched/u)
  assert.doesNotMatch(result.stderr, /cut off/u)
})

// What a plain git commit did that the commit keeps.
function hookIn(root, name, script) {
  const hooks = path.resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]).trim())
  writeFileSync(path.join(hooks, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
}
const posix = { skip: process.platform === "win32" ? "POSIX shell hooks" : false }

test("#632: the hooks see Desk's own commit marker, so the card guard still lets Desk commit", posix, async () => {
  const root = await stagedChange()
  hookIn(root, "pre-commit", '[ "$DESK_TOOL_COMMIT" = 1 ] || { echo "not Desk" >&2; exit 1; }')
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
})

test("#632: a pre-commit hook that refuses commits nothing: absent, with its capture", posix, async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  hookIn(root, "pre-commit", 'echo "no" >&2; exit 1')
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.deepEqual([result.ok, result.readback, result.capture?.before], [false, "absent", before])
  assert.equal(headOf632(root), before)
})

test("#632: a commit-msg hook's rewrite is the message committed", posix, async () => {
  const root = await stagedChange()
  hookIn(root, "commit-msg", 'printf "\\nSigned-off-by: Hook <h@example.com>\\n" >> "$1"')
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["log", "-1", "--format=%B"]).trim(), "save\n\nSigned-off-by: Hook <h@example.com>")
})

test("#632: commit.gpgSign still signs the commit", posix, async () => {
  const root = await stagedChange()
  const signer = path.join(root, ".git", "fake-gpg")
  writeFileSync(signer, '#!/bin/sh\ncat >/dev/null\nprintf "\\n[GNUPG:] SIG_CREATED D 1 8 00 0 0 0\\n" >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n"\n', { mode: 0o755 })
  git(root, ["config", "commit.gpgSign", "true"])
  git(root, ["config", "gpg.program", signer])
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.match(git(root, ["cat-file", "commit", "HEAD"]), /^gpgsig -----BEGIN PGP SIGNATURE-----$/mu)
})

test("#632: a post-commit hook that fails does not undo a commit HEAD holds", posix, async () => {
  const root = await stagedChange()
  hookIn(root, "post-commit", "exit 1")
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: a post-commit hook that commits other paths after it leaves this commit in effect", posix, async () => {
  const root = await stagedChange()
  hookIn(root, "post-commit", 'unset GIT_INDEX_FILE; [ -e hooked.txt ] || { echo hooked > hooked.txt; git add hooked.txt; git commit -q -m hooked -- hooked.txt; }')
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  // The post-commit hook runs detached, so its commit lands after the save returns.
  for (let waited = 0; lastCommitMessage(root) !== "hooked" && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(lastCommitMessage(root), "hooked")
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
})

test("#632: the first commit on an unborn branch is a root commit", async () => {
  const root = await mkTempRepo()
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  git(root, ["add", "--", "a.txt"])
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(root, ["rev-list", "--count", "HEAD"]).trim(), "1")
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "one\n")
})

test("#632: nothing to commit is no commit: absent, and no empty commit is made", async () => {
  const root = await repoWithChange()
  const before = headOf632(root)
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.deepEqual([result.ok, result.readback], [false, "absent"])
  assert.equal(headOf632(root), before)
})

// A HEAD or branch Git cannot read before anything is built: nothing that could commit was run, so it is absent, with no capture to finish.
for (const [label, unreadable] of [["HEAD", "rev-parse"], ["the branch", "symbolic-ref"]]) {
  test(`#632: ${label} that Git cannot read before the commit is built dispatches nothing and commits nothing`, async () => {
    const root = await stagedChange()
    const before = headOf632(root)
    const entries = indexEntries(root, ["a.txt"], spawnSync)
    const verbs = []
    let branchReads = 0
    const spawn = (command, args, options) => {
      const verb = args[2]
      verbs.push(verb)
      // The branch refusal's own symbolic-ref read passes; the read of the branch to commit on after it fails.
      if (verb === unreadable && (verb === "rev-parse" || branchReads++ > 0)) return { status: 128, stdout: "", stderr: "fatal: cannot read" }
      return spawnSync(command, args, options)
    }
    const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
    assert.deepEqual(result, { ok: false, stderr: "Git could not read the branch and HEAD to commit on, so nothing was committed", readback: "absent" })
    assert.equal(headOf632(root), before)
    assert.deepEqual(verbs.filter((verb) => ["read-tree", "hook", "commit-tree", "update-ref"].includes(verb)), [], "nothing was built, hooked or dispatched")
  })
}

// The hook runs as git commit runs it, and what it writes stays written: Desk does not undo it. Only a change to the tree Desk judged holds.
test("#632 (behaviour change): a pre-commit hook that changes what would be committed is held: the branch does not move and the shared index loses nothing", posix, async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  const index = git(root, ["ls-files", "-s"])
  hookIn(root, "pre-commit", "echo extra > extra.txt && git add extra.txt")
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.deepEqual([result.ok, result.readback], [false, "absent"])
  assert.equal(result.stderr, "nothing was committed: the pre-commit hook changed what would be committed; Desk commits only the captured change")
  assert.deepEqual(result.capture, { before, branch: branchOf632(root), expected: [`100644 ${git(root, ["rev-parse", ":a.txt"]).trim()}\ta.txt`] })
  assert.equal(headOf632(root), before, "the branch does not move")
  assert.equal(git(root, ["ls-files", "-s"]), index, "every entry of the shared index is as it was, the other staged b.txt included")
  assert.equal(await fs.readFile(path.join(root, "extra.txt"), "utf8"), "extra\n", "the hook ran, and what it wrote is not undone")
})

test("#632: a pre-commit hook that writes only to the working tree does not hold the commit: the tree Desk judged is committed", posix, async () => {
  const root = await stagedChange()
  hookIn(root, "pre-commit", "echo note > hook-note.txt")
  const result = commitIndexPaths(root, ["a.txt"], indexEntries(root, ["a.txt"], spawnSync), "save", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.deepEqual(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).trim().split("\n"), ["a.txt"])
  assert.equal(git(root, ["show", "HEAD:a.txt"]), "two\n")
  assert.equal(await fs.readFile(path.join(root, "hook-note.txt"), "utf8"), "note\n")
})

test("#632: a Git without `git hook run` holds with that reason, not as a hook refusal", async () => {
  const root = await stagedChange()
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const spawn = (command, args, options) => (args[2] === "hook"
    ? { status: 1, stdout: "", stderr: "git: 'hook' is not a git command. See 'git --help'." }
    : spawnSync(command, args, options))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.deepEqual([result.ok, result.readback], [false, "absent"])
  assert.match(result.stderr, /needs Git 2\.36 or later/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), before)
})

// A commit that landed and was then reported as cut off, on a machine so slow that every read after it that has the ordinary
// time is cut off too: only a read given more room answers.
function landedThenCut() {
  let landed = false
  const cut = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
  const spawn = (command, args, options) => {
    const verb = args.slice(2)
    if (verb[0] === "commit") {
      spawnSync(command, args, options)
      landed = true
      return cut
    }
    if (landed && ["rev-parse", "rev-list", "diff-tree", "log", "ls-tree"].includes(verb[0]) && options.timeout <= 10_000) return cut
    return spawnSync(command, args, options)
  }
  return { spawn }
}

test("a commit that landed and was cut off is read back as committed when the reads are asked again with more room, never unknown", async () => {
  const root = await mkTempRepo()
  await fs.writeFile(path.join(root, "a.txt"), "one\n")
  git(root, ["add", "a.txt"])
  git(root, ["commit", "-q", "-m", "first"])
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["add", "a.txt"])
  const result = commitPaths(root, ["a.txt"], "save", landedThenCut().spawn)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(commitCount(root), 2, "the commit was made once")
  assert.equal(lastCommitMessage(root), "save")
})

test("#2223: failed post-hook write-tree and failed stripspace report their own Git failures instead of claiming hook mutations or empty messages", async () => {
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const failWriteTree = (command, args, options) => {
    if (args[2] === "write-tree") return cutOff()
    return spawnSync(command, args, options)
  }
  const writeTreeFailed = commitIndexPaths(root, ["a.txt"], entries, "save", failWriteTree)
  assert.equal(writeTreeFailed.ok, false)
  assert.match(writeTreeFailed.stderr, /git write-tree after pre-commit failed: ETIMEDOUT/u)
  assert.doesNotMatch(writeTreeFailed.stderr, /pre-commit hook changed/u)

  const failStripspace = (command, args, options) => (args[2] === "stripspace" ? cutOff() : spawnSync(command, args, options))
  const stripspaceFailed = commitIndexPaths(root, ["a.txt"], entries, "save", failStripspace)
  assert.equal(stripspaceFailed.ok, false)
  assert.match(stripspaceFailed.stderr, /git stripspace failed: ETIMEDOUT/u)
  assert.doesNotMatch(stripspaceFailed.stderr, /message is empty/u)
})

test("#1820: read-only git-stage queries retry once with triple timeout after ETIMEDOUT", async () => {
  const root = await repoWithChange()
  const seen = []
  const retryOnTimeout = (command, args, options) => {
    seen.push({ verb: args[2], timeout: options.timeout })
    if (options.timeout <= 10_000) return etimedoutResult()
    return spawnSync(command, args, options)
  }
  assert.equal(isGitRepository(root, retryOnTimeout), true)
  assert.equal(hasUnstagedWork(root, ["a.txt"], retryOnTimeout), true)
  assert.deepEqual(
    seen.map((entry) => entry.timeout),
    [10_000, 30_000, 10_000, 30_000],
    "each timed-out read-only call retries once with 30 s",
  )
})

test("#1820: commitIndexPaths passes its explicit larger budget through to internal Git steps without cutting them off at 10 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const root = await stagedChange()
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const timeouts = new Map()
  const spy = (command, args, options) => {
    const verb = args[2]
    if (!timeouts.has(verb)) timeouts.set(verb, options.timeout)
    return spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spy, undefined, { budgetMs: 60_000 })
  assert.equal(result.ok, true, result.stderr)
  for (const verb of ["read-tree", "mktree", "write-tree", "ls-tree", "diff-tree", "rev-parse"]) {
    assert.ok(timeouts.get(verb) > 10_000 && timeouts.get(verb) <= 60_000, `${verb} timeout=${timeouts.get(verb)}`)
  }
})

test("#1820: commitPaths reports underlying error, signal, or silent exit status when git commit fails without stderr", async () => {
  const root = await repoWithChange()
  git(root, ["add", "--", "a.txt"])
  const cases = [
    { fail: { status: null, signal: "SIGKILL", stdout: "", stderr: "" }, match: /^git commit was terminated by signal SIGKILL$/u },
    { fail: { status: null, signal: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git EAGAIN"), { code: "EAGAIN" }) }, match: /^git commit failed \(EAGAIN: spawnSync git EAGAIN\)$/u },
    { fail: { status: null, signal: null, stdout: "", stderr: "", error: {} }, match: /^git commit failed \(Git process failed\)$/u },
    { fail: { status: 128, signal: null, stdout: "", stderr: "" }, match: /^git commit exited with status 128 without stderr$/u },
    { fail: { status: null, signal: null, stdout: "", stderr: undefined }, match: /^git commit exited with status none without stderr$/u },
  ]
  for (const { fail, match } of cases) {
    let committed = false
    const spawn = (command, args, options) => {
      if (args[2] === "commit") {
        committed = true
        return fail
      }
      if (committed && args[2] === "rev-parse") return { status: 128, stdout: "", stderr: "fatal: unreadable" }
      return spawnSync(command, args, options)
    }
    const result = commitPaths(root, ["a.txt"], "save", spawn)
    assert.equal(result.ok, false)
    assert.equal(result.readback, "unknown")
    assert.match(result.stderr, match)
  }
})

// #2154: commitIndexPaths never contradicts readback:"unknown" with "nothing was committed:", and never misclassifies
// a budget exhaustion or symbolic-ref read error as "the checkout left main while the hooks ran".
test("#2154: budget exhaustion before branchNow reports budget exhaustion without falsely claiming the checkout left main or contradicting unknown", async (t) => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  const budget = spendsTheBudget(t, (verb) => (verb[0] === "mktree" ? "ran" : null))
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", budget.spawn)
  assert.deepEqual(budget.past(), [], "no Git call runs past the budget")
  assert.equal(budget.dispatched("update-ref"), 0)
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /time budget ran out before the branch was moved/u)
  assert.match(result.stderr, /Desk did not move main, and no time remained to read back HEAD/u)
  assert.doesNotMatch(result.stderr, /^nothing was committed:/u)
  assert.doesNotMatch(result.stderr, /checkout left main/u)
})

test("#2154: an unreadable symbolic-ref after hooks never claims the checkout left main", async () => {
  const root = await stagedChange()
  const before = headOf632(root)
  const entries = indexEntries(root, ["a.txt"], spawnSync)
  let symbolicReads = 0
  const spawn = (command, args, options) => {
    if (args[2] === "symbolic-ref" && args.includes("HEAD") && ++symbolicReads === 4) {
      return { status: 128, stdout: "", stderr: "fatal: transient lock on HEAD" }
    }
    return spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.equal(symbolicReads, 4)
  assert.equal(headOf632(root), before)
  assert.deepEqual([result.ok, result.readback], [false, "absent"])
  assert.match(result.stderr, /git symbolic-ref could not read HEAD while the hooks ran: fatal: transient lock on HEAD/u)
  assert.doesNotMatch(result.stderr, /checkout left main/u)
})

test("#2154: when the checkout genuinely leaves main and read-back is unknown, stderr drops the contradictory 'nothing was committed:' prefix", async () => {
  const root = await stagedChange()
  const mainHead = headOf632(root)
  git(root, ["branch", "elsewhere"])
  git(root, ["checkout", "-q", "elsewhere"])
  await fs.writeFile(path.join(root, "a.txt"), "elsewhere-edit\n")
  git(root, ["add", "--", "a.txt"])
  git(root, ["commit", "-q", "-m", "elsewhere change"])
  git(root, ["checkout", "-q", "main"])
  await fs.writeFile(path.join(root, "a.txt"), "two\n")
  git(root, ["add", "--", "a.txt"])
  const entries = indexEntries(root, ["a.txt"], spawnSync)

  let switched = false
  const spawn = (command, args, options) => {
    const out = spawnSync(command, args, options)
    if (!switched && args[2] === "commit-tree") {
      switched = true
      git(root, ["symbolic-ref", "HEAD", "refs/heads/elsewhere"])
    }
    return out
  }
  const result = commitIndexPaths(root, ["a.txt"], entries, "save", spawn)
  assert.equal(switched, true)
  assert.equal(git(root, ["rev-parse", "refs/heads/main"]).trim(), mainHead, "main was not moved")
  assert.deepEqual([result.ok, result.readback], [false, "unknown"])
  assert.match(result.stderr, /the checkout left main while the hooks ran \(HEAD is now on elsewhere\)/u)
  assert.match(result.stderr, /Desk did not move main, but HEAD could not be confirmed unchanged/u)
  assert.doesNotMatch(result.stderr, /^nothing was committed:/u)
})

test("a save another commit to the same file beats is read again and committed on top of it", async () => {
  const root = await mkTempRepo()
  const file = path.join(root, "a.txt")
  await fs.writeFile(file, "base\n")
  git(root, ["add", "a.txt"])
  git(root, ["commit", "-q", "-m", "base"])
  // While the save's own hook runs, another writer commits the file once, and a later edit is staged over it.
  await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), `#!/bin/sh
[ -e .git/raced ] && exit 0
: > .git/raced
unset GIT_INDEX_FILE
echo theirs > a.txt && git add a.txt && git commit -q -m theirs && echo latest > a.txt && git add a.txt
`, { mode: 0o755 })
  await fs.writeFile(file, "ours\n")
  git(root, ["add", "a.txt"])
  const committed = commitPaths(root, ["a.txt"], "ours", spawnSync)
  assert.deepEqual(committed, { ok: true, stderr: "", commit: git(root, ["rev-parse", "HEAD"]).trim() })
  assert.equal(git(root, ["log", "--format=%s"]), "ours\ntheirs\nbase\n")
  assert.equal(git(root, ["show", "HEAD^:a.txt"]).trim(), "theirs")
  assert.equal(git(root, ["show", "HEAD:a.txt"]).trim(), "latest")
})

test("a commit's tree is the one Git's own index writes, whichever folders its files come, go or change kind in", async () => {
  const root = await mkTempRepo()
  const put = async (name, body) => { await fs.mkdir(path.join(root, path.dirname(name)), { recursive: true }); await fs.writeFile(path.join(root, name), body) }
  for (const name of ["a/b/c.md", "a/b/d.md", "a/keep.md", "empties/x/y.md", "file-to-folder", "folder-to-file/z.md", "top.md"]) await put(name, `${name}\n`)
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "base"])
  for (const gone of ["a/b/c.md", "empties", "file-to-folder", "folder-to-file"]) await removeTree(path.join(root, gone))
  for (const name of ["a/b/d.md", "a/new/deep/e.md", "file-to-folder/f.md", "folder-to-file"]) await put(name, "changed\n")
  await fs.chmod(path.join(root, "top.md"), 0o755)
  git(root, ["add", "-A"])
  git(root, ["update-index", "--add", "--cacheinfo", `160000,${git(root, ["rev-parse", "HEAD"]).trim()},submodule`])
  const paths = ["a", "empties", "file-to-folder", "folder-to-file", "submodule", "top.md"]
  const all = commitIndexPaths(root, paths, indexEntries(root, paths, spawnSync), "everything", spawnSync)
  assert.equal(all.ok, true, all.stderr)
  assert.equal(git(root, ["rev-parse", "HEAD^{tree}"]), git(root, ["write-tree"]))
  git(root, ["rm", "-rq", "."])
  const none = commitIndexPaths(root, paths, [], "nothing left", spawnSync)
  assert.equal(none.ok, true, none.stderr)
  assert.equal(git(root, ["rev-parse", "HEAD^{tree}"]), git(root, ["write-tree"]))
})

// #3460: after a confirmed tool commit, commitFileContent fast-forwards the real index for the one path the commit changed, so
// the clean file does not keep reading as a staged change and block a same-session archive — `commitIndexPaths` commits through
// a private index and leaves the real index at the old HEAD. `read-tree -m <parent> <commit>` does the whole move in Git: it
// updates only that path, refuses when another writer has staged it (its mode too), and reads trees, so no on-disk line is ever
// re-added. (The success path also runs through the deferred-log integration tests.)
test("refreshIndexEntry fast-forwards the real index to the committed log and keeps unrelated staged work", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  writeFileSync(path.join(root, "other.txt"), "o0\n")
  git(root, ["add", "log.md", "other.txt"])
  git(root, ["commit", "-qm", "c0"])
  const c0log = git(root, ["rev-parse", "HEAD:log.md"]).trim()
  // The log is committed in a new version and the branch moves, as a tool commit does through its private index...
  writeFileSync(path.join(root, "log.md"), "v0\nentry\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c1"])
  const c1 = git(root, ["rev-parse", "HEAD"]).trim()
  // ...but the real index was left holding the old HEAD's blob, which is why the clean file still reads as a staged change.
  git(root, ["update-index", "--cacheinfo", `100644,${c0log},log.md`])
  // Unrelated work staged for another commit, on a path the log commit did not touch.
  writeFileSync(path.join(root, "other.txt"), "o1\n")
  git(root, ["add", "other.txt"])
  refreshIndexEntry(root, c1, spawnSync)
  assert.equal(git(root, ["show", ":log.md"]), "v0\nentry\n", "the index now holds the committed log")
  assert.equal(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the committed log no longer reads as a staged change")
  assert.equal(spawnSync("git", ["-C", root, "diff", "--quiet", "--", "log.md"]).status, 0, "and the working tree matches it")
  assert.equal(git(root, ["show", ":other.txt"]), "o1\n", "unrelated staged work is kept")
})

// The three cases below each fail on the previous head's `update-index --refresh -- <log>`, which re-added the working file and
// compared only the blob: (a) a line appended after the commit was re-staged, (b) a mode-only stage was overwritten, (c) a stage
// landing during the two-call update was lost. The tree-based merge reads the index once and compares whole entries, so each holds.
async function stagedLogFixture() {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c0"])
  const c0log = git(root, ["rev-parse", "HEAD:log.md"]).trim()
  writeFileSync(path.join(root, "log.md"), "v0\nentry\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c1"])
  const c1 = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["update-index", "--cacheinfo", `100644,${c0log},log.md`]) // the real index left at the old HEAD's blob
  return { root, c1 }
}

test("refreshIndexEntry keeps a line appended after the commit out of the index, so it stays the writer's own unstaged change", async () => {
  const { root, c1 } = await stagedLogFixture()
  writeFileSync(path.join(root, "log.md"), "v0\nentry\nanother writer's line\n") // appended after Desk's commit, unstaged
  refreshIndexEntry(root, c1, spawnSync)
  assert.equal(git(root, ["show", ":log.md"]), "v0\nentry\n", "the index holds only the committed log, not the later unstaged line")
  assert.match(await fs.readFile(path.join(root, "log.md"), "utf8"), /another writer's line/u, "the line stays on disk")
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--quiet", "--", "log.md"]).status, 0, "it shows as the writer's own unstaged change, which archive refuses")
})

test("refreshIndexEntry keeps another writer's mode-only stage of the log, which a blob-only check would miss", async () => {
  const { root, c1 } = await stagedLogFixture()
  git(root, ["update-index", "--chmod=+x", "log.md"]) // same blob as the parent, only the mode differs
  refreshIndexEntry(root, c1, spawnSync)
  assert.equal(git(root, ["ls-files", "-s", "log.md"]).split(" ")[0], "100755", "the mode-only stage is left in place, not overwritten by the committed entry")
})

test("refreshIndexEntry keeps a stage that lands between the commit and the index update", async () => {
  const { root, c1 } = await stagedLogFixture()
  writeFileSync(path.join(root, "scratch"), "a racing writer's staged log\n")
  const theirs = git(root, ["hash-object", "-w", "scratch"]).trim()
  let raced = false
  const racingStage = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (!raced && args.includes("rev-list")) { // the first call of the index update (the base lookup); the stage lands right after it
      raced = true
      spawnSync("git", ["-C", root, "update-index", "--cacheinfo", `100644,${theirs},log.md`], { encoding: "utf8" })
    }
    return out
  }
  refreshIndexEntry(root, c1, racingStage)
  assert.equal(git(root, ["show", ":log.md"]), "a racing writer's staged log\n", "the stage that landed during the update is kept, never overwritten")
})

test("refreshIndexEntry leaves the index when another writer has staged the log, so archive still refuses it", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c0"])
  const c0 = git(root, ["rev-parse", "HEAD"]).trim()
  writeFileSync(path.join(root, "log.md"), "v0\nentry\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c1"])
  const c1 = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["reset", "-q", "--mixed", c0])
  // Another writer stages their own log content, which matches neither the parent nor the commit.
  writeFileSync(path.join(root, "log.md"), "theirs\n")
  git(root, ["add", "log.md"])
  refreshIndexEntry(root, c1, spawnSync)
  assert.equal(git(root, ["show", ":log.md"]), "theirs\n", "the other writer's staged log is untouched")
})

test("refreshIndexEntry handles an initial commit with no parent, through the empty tree", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "first\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c1"])
  const c1 = git(root, ["rev-parse", "HEAD"]).trim()
  // The real index as it stood before the initial commit: empty.
  git(root, ["read-tree", "--empty"])
  refreshIndexEntry(root, c1, spawnSync)
  assert.equal(git(root, ["show", ":log.md"]), "first\n", "an initial commit's log reaches the index via the empty tree")
})

test("refreshIndexEntry gives up when Git cannot even name the empty tree", () => {
  const fn = (_cmd, args) => {
    if (args.includes("rev-list")) return { status: 0, stdout: "deadbeef\n" } // a confirmed root commit: just the commit, no parents
    if (args.includes("mktree")) return { status: 128, stdout: "" }
    return assert.fail("no read-tree once the base tree is unknown")
  }
  refreshIndexEntry("/r", "deadbeef", fn)
})

test("refreshIndexEntry leaves the index alone when the commit lookup fails, never wiping a staged deletion through the empty tree", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "keep.md"), "keep\n")
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "keep.md", "log.md"])
  git(root, ["commit", "-qm", "c0"])
  writeFileSync(path.join(root, "log.md"), "v0\nentry\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c1"])
  const c1 = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["rm", "--cached", "-q", "keep.md"]) // another writer staged a deletion of a different file than the log
  let readTree = false
  const lookupFails = (cmd, args, opts) => {
    if (args.includes("rev-list")) return { status: 128, stdout: "", stderr: "could not read the commit" }
    if (args.includes("read-tree")) readTree = true
    return spawnSync(cmd, args, opts)
  }
  refreshIndexEntry(root, c1, lookupFails)
  assert.equal(readTree, false, "a failed lookup runs no read-tree, so no empty-tree base is used")
  assert.equal(git(root, ["ls-files", "--", "keep.md"]).trim(), "", "the staged deletion of another file is kept, not wiped")
})

test("commitFileContent defaults the mode and options and commits the log at 100644, refreshing the index", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "seed"), "s\n")
  git(root, ["add", "seed"])
  git(root, ["commit", "-qm", "c0"])
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", spawnSync) // no options object: the mode and `{}` defaults apply
  const { commit_id, ...rest } = answer
  assert.deepEqual(rest, { ok: true, stderr: "" }, "the result is unchanged apart from the id")
  assert.match(commit_id, /^[0-9a-f]{40}$/u, "the made commit's id is returned so recovery can confirm the log landed")
  assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), commit_id, "commit_id is the commit the log landed in")
  assert.equal(git(root, ["ls-files", "-s", "log.md"]).split(" ")[0], "100644", "the default mode is used")
  assert.equal(git(root, ["show", "HEAD:log.md"]), "entry\n")
  assert.equal(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the committed log is refreshed out of the index, so archive sees it clean")
})

// R4.2 (#3460): a deletion of a *new* log staged between the ref update and the index refresh must survive. The drain's case is a log the
// parent commit does not have: refreshIndexEntry's two-way merge then resolves (index=nothing, base=nothing, commit=has-log) to "use the
// commit" and re-adds it, silently undoing the deletion so archive accepts a folder the writer meant to hold back. (A *tracked* log is a
// different two-tree case — base and commit both have it but differ — which Git refuses, so the deletion already survives there without
// the fix; that is why this test must use a new log to be red on 0608ebccf.) commitFileContent reads the log's index entry just before
// the ref moves and again just before refreshing, and skips the refresh when it changed. Fails on 0608ebccf, where the refresh ran
// unconditionally and the merge re-added the new log.
test("commitFileContent keeps a deletion of a new log staged during the commit, instead of refreshing it back in", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "other.md"), "x\n")
  git(root, ["add", "other.md"])
  git(root, ["commit", "-qm", "c0"]) // the commit's parent has no log.md: a new log, the drain's case
  writeFileSync(path.join(root, "log.md"), "entry\n")
  git(root, ["add", "log.md"]) // the new log is staged in the real index before the deferred commit
  let raced = false
  const stageDeletionAfterRef = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (!raced && args.includes("update-ref")) { // the compare-and-swap moved the branch; a writer stages a deletion of the new log right after
      raced = true
      spawnSync("git", ["-C", root, "rm", "--cached", "-q", "log.md"], { encoding: "utf8" })
      // confirm the deletion really staged before the refresh runs: HEAD now has the new log, the index no longer does, so it reads as D
      assert.match(spawnSync("git", ["-C", root, "diff", "--cached", "--name-status", "--", "log.md"], { encoding: "utf8" }).stdout, /^D\t/u, "the new log is staged for deletion (D) when the refresh is about to run")
    }
    return out
  }
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", stageDeletionAfterRef)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(git(root, ["ls-files", "--", "log.md"]).trim(), "", "the staged deletion stands: the refresh did not add the new log back")
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the folder still reads as a staged deletion, which archive refuses")
})

// R4.2 (#3460), the drain's exact case: the new log is already staged, and the deletion lands AFTER the second index read, just before the
// refresh would run — there is no read-tree call to hook, so hook the parent lookup (`rev-list --parents`) that follows the second read.
// The refresh must still be skipped (the staged entry differs from the parent's absent one), so the deletion stands: still `D`, archive refuses.
test("commitFileContent keeps a new log's deletion staged after the second read, during the parent lookup", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "other.md"), "x\n")
  git(root, ["add", "other.md"])
  git(root, ["commit", "-qm", "c0"]) // the commit's parent has no log.md: a new log
  writeFileSync(path.join(root, "log.md"), "entry\n")
  git(root, ["add", "log.md"]) // the new log is staged before the deferred commit
  let committed = false
  let raced = false
  const stageDeletionDuringParentLookup = (cmd, args, opts) => {
    if (args.includes("update-ref")) committed = true
    // the second index read is commitFileContent's own `ls-files`; the parent lookup is the `rev-list --parents` right after it
    if (committed && !raced && args.includes("rev-list") && args.includes("--parents")) {
      raced = true
      spawnSync("git", ["-C", root, "rm", "--cached", "-q", "log.md"], { encoding: "utf8" })
      assert.match(spawnSync("git", ["-C", root, "diff", "--cached", "--name-status", "--", "log.md"], { encoding: "utf8" }).stdout, /^D\t/u, "the new log is staged for deletion (D) before the refresh would run")
    }
    return spawnSync(cmd, args, opts)
  }
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", stageDeletionDuringParentLookup)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(git(root, ["ls-files", "--", "log.md"]).trim(), "", "the staged deletion stands: the refresh did not add the new log back")
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the folder still reads as a staged deletion, which archive refuses")
})

// R4.2 (#3460): when Git cannot read the log's index entry to compare it across the commit, commitFileContent skips the refresh rather
// than fast-forwarding from an unknown baseline (which could undo a stage it never saw). Only its own index-entry read is failed here,
// not the commit's. Fails on 0608ebccf, where the refresh ran whenever the commit landed.
test("commitFileContent skips the index refresh when it cannot read the log's index entry", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"])
  git(root, ["commit", "-qm", "c0"])
  const unreadableEntry = (cmd, args, opts) => (args.includes("--literal-pathspecs") && args.includes("ls-files"))
    ? { status: 128, stdout: "", stderr: "index unreadable" } // commitFileContent's own entry read (indexEntryOf, the one call with the --literal-pathspecs flag) fails; the commit's own reads are left to run
    : spawnSync(cmd, args, opts)
  const answer = commitFileContent(root, "log.md", "v0\nentry\n", "task_update: log", unreadableEntry)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the index was left unrefreshed, not fast-forwarded from an unreadable baseline")
})

// R4.2 (#3460), the drain's second row: a new log staged with EXACTLY the content we commit, and no deletion. The index already holds our
// blob, so the folder is clean without a refresh; the refresh is skipped because the staged entry (our blob) differs from the parent's
// (absent), yet the result is still archivable. The committed id is returned either way.
test("commitFileContent leaves a new log staged with the committed content archivable without refreshing", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "other.md"), "x\n")
  git(root, ["add", "other.md"]); git(root, ["commit", "-qm", "c0"]) // parent has no log.md
  writeFileSync(path.join(root, "log.md"), "entry\n")
  git(root, ["add", "log.md"]) // the new log is staged with exactly what we commit
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", spawnSync)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.match(answer.commit_id, /^[0-9a-f]{40}$/u)
  assert.equal(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the index already holds our blob, so the folder is clean and archivable")
})

// R6.2 (#3460): `content` already holds HEAD's stored blob bytes for the earlier entries. Hashing it with `--path` re-applies the path's
// clean filter (working-tree-encoding), converting those bytes a second time (café's `c3 a9` → `c3 83 c2 a9`) and rewriting earlier history
// in the new commit. commitFileContent declines before advancing the branch — leaving the entry queued — rather than commit corruption.
test("commitFileContent declines a deferred log whose path filter would rewrite the earlier bytes", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, ".gitattributes"), "log.md working-tree-encoding=ISO-8859-1\n")
  writeFileSync(path.join(root, "log.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])) // "caf\xE9\n" on disk in ISO-8859-1
  git(root, ["add", "."]); git(root, ["commit", "-qm", "c0"])
  const head = git(root, ["rev-parse", "HEAD"]).trim()
  const storedBlob = spawnSync("git", ["-C", root, "show", "HEAD:log.md"], { encoding: "buffer" }).stdout // the UTF-8 blob: 63 61 66 c3 a9 0a
  const content = Buffer.concat([storedBlob, Buffer.from("\n## entry\n\nhi\n")])
  const answer = commitFileContent(root, "log.md", content, "task_update: log", spawnSync, undefined, { head })
  assert.equal(answer.ok, false, JSON.stringify(answer))
  assert.equal(answer.readback, "absent")
  assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), head, "the branch did not move, so the earlier café bytes are never rewritten")
})

// R6.2 (#3460): a log with no transforming filter hashes the same with and without `--path`, so the guard does not false-decline it — it
// commits, and the earlier bytes are kept byte-for-byte. Multibyte content with no attribute proves the guard keys on an actual transform.
test("commitFileContent still commits a deferred log when the path filter leaves the bytes unchanged", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), Buffer.from("# Log\n\n## a\n\ncafé\n", "utf8"))
  git(root, ["add", "log.md"]); git(root, ["commit", "-qm", "c0"])
  const head = git(root, ["rev-parse", "HEAD"]).trim()
  const storedBlob = spawnSync("git", ["-C", root, "show", "HEAD:log.md"], { encoding: "buffer" }).stdout
  const content = Buffer.concat([storedBlob, Buffer.from("\n## b\n\nbye\n")])
  const answer = commitFileContent(root, "log.md", content, "task_update: log", spawnSync, undefined, { head })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  const after = spawnSync("git", ["-C", root, "show", "HEAD:log.md"], { encoding: "buffer" }).stdout
  assert.ok(after.subarray(0, storedBlob.length).equals(storedBlob), "the earlier bytes are committed byte-for-byte")
})

// R6.2 (#3460): the filter-safety check is positive — commit only on a successful, equal verify. A second hash-object that errors or times out
// must never let a possibly-transformed commit through: it declines, the branch does not move, and the earlier bytes are untouched.
test("commitFileContent declines when it cannot verify the path filter leaves the bytes unchanged", async () => {
  for (const verifyResult of [
    { status: 128, stdout: "", stderr: "hash-object failed" }, // the verify errored
    { status: null, signal: "SIGTERM", stdout: "", stderr: "" }, // the verify timed out
  ]) {
    const root = await mkTempRepo()
    writeFileSync(path.join(root, "log.md"), "# Log\n\n## a\n\nhi\n")
    git(root, ["add", "log.md"]); git(root, ["commit", "-qm", "c0"])
    const head = git(root, ["rev-parse", "HEAD"]).trim()
    const storedBlob = spawnSync("git", ["-C", root, "show", "HEAD:log.md"], { encoding: "buffer" }).stdout
    const content = Buffer.concat([storedBlob, Buffer.from("\n## b\n\nbye\n")])
    // Fail only the verify hash (hash-object without --path); the first `-w --path` hash and every other call run for real.
    const stub = (cmd, args, opts) => (args.includes("hash-object") && !args.includes("--path") ? verifyResult : spawnSync(cmd, args, opts))
    const answer = commitFileContent(root, "log.md", content, "task_update: log", stub, undefined, { head })
    assert.equal(answer.ok, false, JSON.stringify(answer))
    assert.equal(answer.readback, "absent")
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), head, "the branch did not move")
    const after = spawnSync("git", ["-C", root, "show", "HEAD:log.md"], { encoding: "buffer" }).stdout
    assert.ok(after.equals(storedBlob), "the earlier bytes are unchanged")
  }
})

// R4.2 (#3460): commitFileContent refreshes the index for a TRACKED log (the parent already held it) only when the index still matches the
// parent — exercising parentEntryOf's branch that parses a `<mode> <sha>` the parent does have, and the refresh-runs path for a tracked log.
test("commitFileContent refreshes a tracked log whose index still matches the parent", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"]); git(root, ["commit", "-qm", "c0"])
  const c0log = git(root, ["rev-parse", "HEAD:log.md"]).trim()
  git(root, ["update-index", "--cacheinfo", `100644,${c0log},log.md`]) // the real index sits at the parent's blob, matching it
  const answer = commitFileContent(root, "log.md", "v0\nentry\n", "task_update: log", spawnSync)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(git(root, ["show", ":log.md"]), "v0\nentry\n", "the index was fast-forwarded to the committed tracked log")
  assert.equal(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the committed tracked log reads clean")
})

// R4.2 (#3460): when the parent entry cannot be read (parentEntryOf returns null), commitFileContent skips the refresh rather than guessing,
// so a staged state it could not compare is left for archive to judge. Only the commit's own `rev-list --parents` is failed here.
test("commitFileContent skips the refresh when it cannot read the parent's entry", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"]); git(root, ["commit", "-qm", "c0"])
  const c0log = git(root, ["rev-parse", "HEAD:log.md"]).trim()
  git(root, ["update-index", "--cacheinfo", `100644,${c0log},log.md`])
  let committed = false
  const parentReadFails = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (args.includes("update-ref")) committed = true
    // after the commit lands, fail the parent lookup commitFileContent runs to compare the index across the commit
    if (committed && args.includes("rev-list") && args.includes("--parents")) return { status: 128, stdout: "", stderr: "cannot read the commit" }
    return out
  }
  const answer = commitFileContent(root, "log.md", "v0\nentry\n", "task_update: log", parentReadFails)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "with the parent unreadable the refresh was skipped, so the clean file still reads as staged")
})

// R4.2 (#3460): parentEntryOf also returns null when the commit's parent is known (rev-list --parents succeeds, non-root) but reading that
// parent's entry fails — exercising the ls-tree-failed branch — so the refresh is again skipped and the staged state stands.
test("commitFileContent skips the refresh when it cannot list the parent commit's entry", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "log.md"), "v0\n")
  git(root, ["add", "log.md"]); git(root, ["commit", "-qm", "c0"])
  const c0log = git(root, ["rev-parse", "HEAD:log.md"]).trim()
  git(root, ["update-index", "--cacheinfo", `100644,${c0log},log.md`])
  let committed = false
  const parentListFails = (cmd, args, opts) => {
    if (args.includes("update-ref")) { const out = spawnSync(cmd, args, opts); committed = true; return out }
    // after the commit lands, let rev-list --parents answer but fail the ls-tree that reads the parent commit's entry at the path
    if (committed && args.includes("ls-tree")) return { status: 128, stdout: "", stderr: "cannot list the parent" }
    return spawnSync(cmd, args, opts)
  }
  const answer = commitFileContent(root, "log.md", "v0\nentry\n", "task_update: log", parentListFails)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.notEqual(spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", "log.md"]).status, 0, "the parent's entry was unreadable, so the refresh was skipped and the clean file still reads as staged")
})

// R4.1 (#3460): commitFileContent carries the made commit's id even when the branch update was cut off, so recovery can later confirm from
// the id whether it in fact landed. The object was committed before the cut-off (readback unknown), so commit_id is present.
// R4.1 (#3460): the branch update being cut off does not mean the commit is lost. The ref often moved before the reply was cut off, so Desk
// reads HEAD back: when it holds the commit, the outcome is confirmed straight away; it is unknown only when that confirming read also fails.
// Either way the made commit's id is returned, so recovery can confirm it from the id later.
test("commitFileContent confirms the commit when the cut-off branch update in fact moved the ref", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "seed"), ""); git(root, ["add", "seed"]); git(root, ["commit", "-qm", "c0"])
  const cutAtUpdateRef = (cmd, args, opts) => {
    if (args.includes("update-ref")) { spawnSync(cmd, args, opts); return etimedoutResult() } // the ref moves, but the call is reported cut off
    return spawnSync(cmd, args, opts)
  }
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", cutAtUpdateRef)
  assert.equal(answer.ok, true, "the read-back finds the ref moved, so the commit is confirmed straight away")
  assert.equal(answer.readback, undefined, "a confirmed landing carries no read-back note")
  assert.match(answer.commit_id, /^[0-9a-f]{40}$/u, "the landed commit's id is returned")
  assert.equal(git(root, ["show", "HEAD:log.md"]), "entry\n", "and HEAD holds it")
})

test("commitFileContent reports unknown with the made commit_id when the cut-off branch update's read-back also fails", async () => {
  const root = await mkTempRepo()
  writeFileSync(path.join(root, "seed"), ""); git(root, ["add", "seed"]); git(root, ["commit", "-qm", "c0"])
  let committed = false
  const cutRefThenBlindReadback = (cmd, args, opts) => {
    if (args.includes("update-ref")) { spawnSync(cmd, args, opts); committed = true; return etimedoutResult() } // the ref moves, but the call is reported cut off
    // After the ref moved, every confirming read is blinded — both commitCaptured's ref read-back and findLandedCommit's HEAD/rev-list,
    // across both read-back tries — so the outcome stays unknown though the commit object was made.
    if (committed && (args.includes("rev-parse") || args.includes("rev-list"))) return { status: 128, stdout: "", stderr: "read-back blinded" }
    return spawnSync(cmd, args, opts)
  }
  const answer = commitFileContent(root, "log.md", "entry\n", "task_update: log", cutRefThenBlindReadback)
  assert.equal(answer.ok, false, "a confirming read that cannot answer leaves the outcome unknown")
  assert.equal(answer.readback, "unknown")
  assert.match(answer.commit_id, /^[0-9a-f]{40}$/u, "the made commit's id is still returned so recovery can confirm it from the id")
})

// R4.2 (#3460): a log committed as the repository's first commit (an unborn branch) has no parent, so parentEntryOf reports the parent as
// absent and the refresh fast-forwards the index through the empty tree — the root-commit branch of parentEntryOf.
test("commitFileContent refreshes a log committed as the repository's first commit", async () => {
  const root = await mkTempRepo()
  git(root, ["read-tree", "--empty"]) // unborn: no commit yet, empty index
  const answer = commitFileContent(root, "log.md", "first\n", "task_update: log", spawnSync)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(git(root, ["show", ":log.md"]), "first\n", "the root commit's log reaches the index via the empty-tree parent")
})

test("commitFileContent reports a clean failure when Git cannot write the log blob", () => {
  const failHash = (_cmd, args) => (args.includes("hash-object") ? { status: 1, stdout: "", stderr: "disk full" } : assert.fail("no commit after the blob failed"))
  const withStderr = commitFileContent("/r", "log.md", "x\n", "task_update: log", failHash)
  assert.equal(withStderr.ok, false)
  assert.match(withStderr.stderr, /could not write the log blob: disk full/u)
  assert.equal(withStderr.readback, "absent")
  // A blob failure that prints nothing still reports cleanly, via the "no output" fallback.
  const quietFail = (_cmd, args) => (args.includes("hash-object") ? { status: 1, stdout: "" } : assert.fail("no commit after the blob failed"))
  assert.match(commitFileContent("/r", "log.md", "x\n", "task_update: log", quietFail).stderr, /could not write the log blob: no output/u)
})

// R4.1 (#3460), the drain's 10:45Z finding: a status change saves the card AND the track card (`../track.md`), so commitPaths is handed
// `["<slug>/task.md", "../track.md"]` from the card folder. `../track.md` is not index-spelled from there, so the id-returning fast path
// was skipped and the commit took the plain route, which returns no id; task.js then read HEAD, and a concurrent branch switch could hand
// back another commit's id and fake a saved card. commitPaths must re-root to the shared ancestor where both paths are index-spelled,
// commit exactly those two files, leave another staged file alone, and return the real commit's id.
test("#3460: a card + ../track.md status commit returns the real commit id, commits only those two, and leaves other staged work", async () => {
  const root = await mkTempRepo()
  mkdirSync(path.join(root, "work", "one"), { recursive: true })
  await fs.writeFile(path.join(root, "work", "one", "task.md"), "---\nstatus: processing\n---\n")
  await fs.writeFile(path.join(root, "work", "track.md"), "# work\n\n| one | processing |\n")
  await fs.writeFile(path.join(root, "staged.txt"), "staged by another writer\n")
  git(root, ["add", "staged.txt"]) // another writer's staged work, in the same index, must survive untouched
  const cardDir = path.join(root, "work", "one")
  stagePaths(cardDir, ["task.md", "../track.md"], spawnSync)
  const committed = commitPaths(cardDir, ["task.md", "../track.md"], "task_update: work/one", spawnSync)
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.equal(committed.commit, git(root, ["rev-parse", "HEAD"]).trim(), "the made commit's id is returned, never left for the caller to read from HEAD")
  assert.deepEqual(lastCommitFiles(root), ["work/one/task.md", "work/track.md"], "exactly the card and its track card are committed")
  assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "staged.txt", "another writer's staged file is left staged, not swept in")
})

// A folder path (or a deletion) cannot be index-spelled as a single held file, so it keeps the plain commit route and returns no id:
// the caller must then report the commit as unknown rather than reading HEAD.
test("#3460: a folder commit still takes the plain route and returns no commit id", async () => {
  const root = await mkTempRepo()
  mkdirSync(path.join(root, "notes"), { recursive: true })
  await fs.writeFile(path.join(root, "notes", "a.md"), "a\n")
  await fs.writeFile(path.join(root, "notes", "b.md"), "b\n")
  stagePaths(root, ["notes"], spawnSync)
  const committed = commitPaths(root, ["notes"], "desk_save: notes", spawnSync)
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.equal(committed.commit, undefined, "a folder keeps the plain route, which returns no id")
  assert.deepEqual(lastCommitFiles(root), ["notes/a.md", "notes/b.md"])
})

// #3460: a card route takes its own path literally, so a glob-magic card name never reaches a sibling. A card literally named
// `[ab]/task.md` sits beside `a/task.md`, which has its own uncommitted work; a read about the card's path must never see the
// sibling's change, and `pattern: true` (the one caller that keeps a glob, desk_save) must still see it. Without `:(literal)`
// pathspecs the card's reads globbed `[ab]` onto `a` and a dirty neighbour "counted" for the card (R: findLandedCommit/diff/ls-files).
test("a glob-magic card path never matches a dirty sibling, but a typed pattern still does (#3460)", async () => {
  const root = await mkTempRepo()
  mkdirSync(path.join(root, "[ab]"), { recursive: true })
  mkdirSync(path.join(root, "a"), { recursive: true })
  writeFileSync(path.join(root, "[ab]", "task.md"), "card\n")
  writeFileSync(path.join(root, "a", "task.md"), "sibling\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "seed"])
  // The sibling now holds uncommitted work; the card itself is clean.
  writeFileSync(path.join(root, "a", "task.md"), "sibling edit\n")

  // A read about the card's own (clean) path must not see the sibling's change; the typed pattern still globs onto it.
  assert.equal(hasUnstagedWork(root, ["[ab]/task.md"], spawnSync), false, "hasUnstagedWork globbed the card path onto the dirty sibling")
  assert.equal(hasUnstagedWork(root, ["[ab]/task.md"], spawnSync, { pattern: true }), true, "pattern: true should keep the glob and see the dirty sibling")

  // Stage the sibling, then read the card's staged changes: the literal card has none; the pattern sees the sibling's.
  git(root, ["add", "--", "a/task.md"])
  assert.deepEqual(stagedChanges(root, ["[ab]/task.md"], spawnSync), [], "stagedChanges globbed the card path onto the staged sibling")
  assert.equal(stagedChanges(root, ["[ab]/task.md"], spawnSync, { pattern: true }).length, 1, "pattern: true should keep the glob and see the staged sibling")
})
