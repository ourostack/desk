// Desk's own commits always reach the remote (#396). The background push worker used to rebase the shared checkout
// itself (`git pull --rebase --autostash`), so anything else in that checkout could stop every later push: an untracked
// file in the way of an incoming one, or a conflict on a task card while other sessions' files were dirty. Both
// incidents are reproduced here with real Git repositories: the local commits must land on the remote, and every other
// session's uncommitted file must be exactly as it was.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { deskPushNote, readSyncStatus, runPushWorker, runSyncPushCli, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { blockedWords, catchUpBehind, deliver, deliveryPaths, mergeDeskText, protectedArchivePaths, readUndeliveredCommits, removeWorktree, replay, runner, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { parseMarkdownText, serializeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"

const instantClock = { sleep: () => Promise.resolve() }

function git(root, args, where = ["-C", root]) {
  const result = spawnSync("git", [...where, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function write(root, name, content) {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await fs.writeFile(path.join(root, name), content)
}

// Commits only `name`, as Desk does, so another session's staged file stays staged.
async function commit(root, name, content, message) {
  await write(root, name, content)
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", message, "--", name])
}

async function clone(origin, label) {
  const root = await mkTempRoot(`desk-deliver-${label}-`)
  git(root, ["clone", "-q", origin, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["checkout", "-q", "-B", "main", "origin/main"])
  git(root, ["branch", "-q", "--set-upstream-to", "origin/main"])
  return root
}

const card = ({ status, updated, progress }) => `---\ntitle: Ship it\nstatus: ${status}\nupdated: ${updated}\n---\n\n## Progress\n\n${progress.map((line) => `- ${line}`).join("\n")}\n`

// A shared checkout (the desk) and another machine, both cloned from one bare origin seeded with a card.
async function mkShared() {
  const origin = await mkTempRoot("desk-deliver-origin-")
  bare(origin, ["init", "--bare", "-q", "--initial-branch=main"])
  const seed = await mkTempRoot("desk-deliver-seed-")
  git(seed, ["init", "-q", "--initial-branch=main"])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  await commit(seed, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T10:00:00Z", progress: ["started"] }), "seed card")
  await commit(seed, "notes/shared.md", "shared notes\n", "seed notes")
  git(seed, ["remote", "add", "origin", origin])
  git(seed, ["push", "-q", "-u", "origin", "main"])
  return { origin, desk: await clone(origin, "desk"), elsewhere: await clone(origin, "elsewhere") }
}

// Other sessions' uncommitted work in the shared checkout: a modified tracked file, a staged new file and an untracked one.
async function dirtyOtherWork(desk) {
  await write(desk, "notes/shared.md", "shared notes\nanother session is mid-edit\n")
  await write(desk, "drafts/staged.md", "staged by another session\n")
  git(desk, ["add", "--", "drafts/staged.md"])
  await write(desk, "drafts/untracked.md", "untracked work in progress\n")
  return snapshot(desk)
}

async function snapshot(desk) {
  const files = {}
  for (const name of ["notes/shared.md", "drafts/staged.md", "drafts/untracked.md"]) files[name] = await fs.readFile(path.join(desk, name), "utf8")
  const status = git(desk, ["status", "--porcelain", "--", "notes", "drafts"])
  return { files, status }
}

// A bare repository is read through --git-dir: some hosts set safe.bareRepository=explicit.
const bare = (origin, args) => git(origin, args, [`--git-dir=${origin}`])

function subjectsOnOrigin(origin) {
  return bare(origin, ["log", "--topo-order", "--no-merges", "--format=%s", "main"]).trim().split("\n")
}

test("publishing a card between two edits preserves their shared history even when the checkout cannot follow (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const script = "scripts/at-home.sh"
  const task = "reports/ship/task.md"
  await commit(desk, script, "start\nold block\nend\n", "seed script")
  await commit(desk, task, card({ status: "processing", updated: "2026-12-22T09:00:00Z", progress: ["started"] }), "seed task")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, "incoming.md", "remote\n", "advance upstream")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const upstream = bare(origin, ["rev-parse", "main"]).trim()

  // An untracked file in the way keeps the writer on its own history after the push.
  await write(desk, "incoming.md", "local draft\n")
  await commit(desk, script, "start\nedited block\nend\n", "A")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  let scheduled
  const update = await task_update({ deskRoot: desk, input: { track: "reports", slug: "ship", note: "Checked the script" }, schedulePush: request => { scheduled = request } })
  assert.equal(update.status, "updated")
  assert.equal(scheduled.root, desk)
  const saved = git(desk, ["rev-parse", "HEAD"]).trim()
  const flush = () => runPushWorker({ ...scheduled, clock: instantClock, fileProblem: () => assert.fail("unexpected push failure") })
  assert.deepEqual(await flush(), { result: "ok" })
  assert.match(bare(origin, ["show", `main:${task}`]), /Checked the script/u)
  assert.equal(bare(origin, ["show", `main:${script}`]), "start\nedited block\nend\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), saved)
  assert.equal(await fs.readFile(path.join(desk, "incoming.md"), "utf8"), "local draft\n")

  await commit(desk, script, "start\nend\n", "B")
  const second = git(desk, ["rev-parse", "HEAD"]).trim()
  await fs.rename(path.join(desk, "incoming.md"), path.join(desk, "draft.md"))
  git(desk, ["merge", "--no-edit", "origin/main"])
  assert.equal(git(desk, ["show", `HEAD:${script}`]), "start\nend\n")
  assert.equal(git(desk, ["merge-base", second, "origin/main"]).trim(), saved)
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["show", `main:${script}`]), "start\nend\n")
  assert.equal(bare(origin, ["show", "main:incoming.md"]), "remote\n")
  assert.deepEqual(bare(origin, ["rev-list", "--no-merges", `${upstream}..main`]).trim().split("\n"), [second, saved, first])
  const published = bare(origin, ["rev-parse", "main"])
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["rev-parse", "main"]), published)
  assert.equal(await fs.readFile(path.join(desk, "draft.md"), "utf8"), "local draft\n")
})

test("publishing past a real script conflict leaves its commit and contents local (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const script = "scripts/at-home.sh"
  await commit(desk, script, "original\n", "seed script")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, script, "remote\n", "upstream script")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, script, "local\n", "local script")
  const held = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/new.md", "saved\n", "desk: save")
  const before = await dirtyOtherWork(desk)
  const result = deliver({ root: desk })
  assert.deepEqual(result.skipped, [{ commit: held, paths: [script] }])
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "saved\n")
  assert.equal(bare(origin, ["show", `main:${script}`]), "remote\n")
  assert.equal(git(desk, ["show", `HEAD:${script}`]), "local\n")
  assert.deepEqual(await snapshot(desk), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), [held])
})

test("a receipt can exclude an ancestor even when every remaining pick succeeds (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const excluded = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/new.md", "saved\n", "desk: save")
  const result = deliver({ root: desk, delivered: [excluded] })
  assert.deepEqual(result.skipped, [])
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "saved\n")
  assert.equal(bare(origin, ["rev-list", "main"]).includes(excluded), false)
  assert.equal(bare(origin, ["ls-tree", "main", "--", "tasks/mine.md"]), "")
})

test("a failed history check or merge write never pushes the private copies (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const before = bare(origin, ["rev-parse", "main"])
  for (const step of ["--boundary", "commit-tree"]) {
    const refuse = intercept(args => args.includes(step), () => ({ status: 128, stdout: "", stderr: "failed" }))
    assert.equal(deliver({ root: desk, spawnGit: refuse }).reason, "replay_failed")
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
  }
})

async function mkReplacedCommit() {
  const { origin, desk } = await mkDiverged({ deskFile: "held.txt", deskContent: "original only\n" })
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  git(desk, ["checkout", "-qb", "replacement", "HEAD^"])
  await commit(desk, "tasks/allowed.md", "visible\n", "replacement save")
  git(desk, ["checkout", "-q", "main"])
  git(desk, ["replace", original, "replacement"])
  return { origin, desk, original }
}

test("a replacement commit can be delivered without exposing the original tree through a merge parent (#3171)", async () => {
  const { origin, desk, original } = await mkReplacedCommit()
  const result = deliver({ root: desk })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(bare(origin, ["show", "main:tasks/allowed.md"]), "visible\n")
  assert.equal(bare(origin, ["rev-list", "main"]).includes(original), false)
  assert.equal(bare(origin, ["log", "--format=%H", "main", "--", "held.txt"]), "")
})

test("losing a replacement during a timed-out pick never publishes the hidden original (#3454)", async () => {
  const { origin, desk, original } = await mkReplacedCommit()
  const before = bare(origin, ["rev-parse", "main"])
  let interrupted = false
  const spawnGit = (cmd, args, opts) => {
    if (!interrupted && args.includes("cherry-pick") && args.at(-1) === original) {
      interrupted = true
      git(desk, ["replace", "-d", original])
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.ok(interrupted)
  assert.equal(bare(origin, ["rev-list", "main"]).includes(original), false)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /ETIMEDOUT/u)
})

function requireLinear(origin) {
  mkdirSync(path.join(origin, "hooks"), { recursive: true })
  writeFileSync(path.join(origin, "hooks", "pre-receive"), `#!/bin/sh
read old new ref
if git rev-list --merges "$old..$new" | grep -q .; then
  echo "error: GH013: Repository rule violations found for $ref." >&2
  echo "- This branch must not contain merge commits." >&2
  exit 1
fi
`, { mode: 0o755 })
}

test("a remote requiring linear history gets one rejected merge, then a checked linear delivery (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  const upstream = bare(origin, ["rev-parse", "main"]).trim()
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "concurrent.md", "concurrent\n", "concurrent edit")
  const advanced = git(elsewhere, ["rev-parse", "HEAD"]).trim()
  const before = await dirtyOtherWork(desk)
  requireLinear(origin)
  const pushes = []
  const watch = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push")) {
      pushes.push(args.at(-1).split(":")[0])
      if (pushes.length === 1) git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return result
  }
  const flush = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: watch, retryDelaysMs: [], fileProblem: () => assert.fail("policy is not a Desk defect") })
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["rev-list", "--merges", `${upstream}..main`]), "")
  assert.equal(bare(origin, ["rev-parse", "main^"]).trim(), advanced)
  assert.deepEqual(await snapshot(desk), before)
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(pushes.length, 2)
  assert.equal(git(desk, ["log", "-1", "--format=%P", pushes[0]]).trim(), `${upstream} ${original}`)
  assert.equal(pushes[1], bare(origin, ["rev-parse", "main"]).trim())
})

test("a local hook, an unrelated rule or uncertain delivery cannot switch a push to linear history (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const before = bare(origin, ["rev-parse", "main"])
  for (const kind of ["local", "other rule", "uncertain", "fatal exit", "wrong ref", "partial success"]) {
    const pushes = []
    const refuse = (cmd, args, opts) => {
      if (!args.includes("push")) return spawnSync(cmd, args, opts)
      const refspec = args.at(-1)
      pushes.push(refspec)
      const ref = kind === "wrong ref" ? refspec.replace("heads/main", "heads/other") : refspec
      const previous = kind === "partial success" ? `To mirror\n \t${refspec}\tupdated\nDone\n` : ""
      return {
        // A fatal Git exit cannot confirm rejection, even with a complete-looking status record.
        status: kind === "fatal exit" ? 128 : 1,
        error: kind === "uncertain" ? { code: "ETIMEDOUT" } : null,
        stdout: kind === "local" ? "" : `${previous}To origin\n!\t${ref}\t[remote rejected] (pre-receive hook declined)\nDone\n`,
        stderr: kind === "other rule" ? "remote: - Changes must be made through a pull request.\n" : "remote: - This branch must not contain merge commits.\n",
      }
    }
    assert.equal(deliver({ root: desk, spawnGit: refuse }).state, "failed", kind)
    assert.equal(new Set(pushes).size, 1, kind)
    if (kind !== "local") assert.equal(pushes.length, 1, kind)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
  }
})

const replayBatch = args => args.includes("diff-tree") && args.at(-1) === "--stdin"

for (const [status, row, expected] of [
  ["done", "done", "done"],
  ["processing", "processing", "cancelled"],
  ["done", "processing", "processing"],
  ["processing", "done", "cancelled"],
]) test(`replay skips a move if a new upstream reader needs its source, but delivers the other archive (${status}, row ${row})`, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  for (const slug of ["source", "ordinary", "feed"]) {
    await write(desk, `reports/${slug}/task.md`, `---\ntitle: ${slug}\nstatus: ${slug === "ordinary" ? status : "done"}\n---\n`)
    await write(desk, `reports/${slug}/payload.txt`, slug)
  }
  const table = `| Slug | State | Doing doc |\n|---|---|---|\n| source | done | [card](source/task.md) |\n| ordinary | ${row} | [card](ordinary/task.md) |\n`
  await write(desk, "reports/track.md", table)
  git(desk, ["add", "reports"])
  git(desk, ["commit", "-qm", "seed tasks"])
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "--ff-only", "-q"])
  for (const slug of ["source", "ordinary", "feed"]) {
    const input = { track: "reports", slug, ...(slug === "feed" ? { file: "payload.txt" } : {}) }
    if (slug === "ordinary" && status === "processing") input.outcome = "cancelled"
    assert.equal((await task_archive({ deskRoot: desk, input, schedulePush() {} })).status, "archived")
  }
  for (const slug of ["source", "feed"]) {
    await commit(elsewhere, `reports/${slug}/task.md`, `---\ntitle: ${slug}\nstatus: done\nlive_readers: [importer]\n---\n`, "declare reader")
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  const noDiff = intercept(args => args.includes("diff-tree") && args.includes("--root"), () => ({ status: 128, stdout: "", stderr: "read failed" }))
  assert.equal(deliver({ root: desk, spawnGit: noDiff }).reason, "replay_failed")
  assert.equal(bare(origin, ["show", "main:reports/source/payload.txt"]), "source")
  const noPaths = intercept(replayBatch, () => ({ status: 128, stdout: "", stderr: "read failed" }))
  const result = deliver({ root: desk, spawnGit: noPaths })
  assert.deepEqual(result.skipped.map(item => item.paths), [["reports/source/task.md"], ["reports/feed/task.md"]])
  const published = bare(origin, ["rev-list", "main"]).trim().split("\n")
  assert.ok(result.skipped.every(item => !published.includes(item.commit)))
  assert.equal(bare(origin, ["show", "main:reports/source/payload.txt"]), "source")
  assert.equal(bare(origin, ["show", "main:reports/feed/payload.txt"]), "feed")
  assert.equal(bare(origin, ["show", "main:reports/_archive/ordinary/payload.txt"]), "ordinary")
  assert.equal(bare(origin, ["show", "main:reports/track.md"]), table.replace("(ordinary/", "(_archive/ordinary/").replace(`ordinary | ${row}`, `ordinary | ${expected}`))
})

async function mkArchiveWithReader(firstSave) {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(desk, "reports/source/input.txt", "in use\n", "seed input")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, "reports/source/task.md", "---\nlive_readers: [importer]\n---\n", "declare reader")
  git(elsewhere, ["push", "-q", "origin", "main"])
  if (firstSave) await commit(desk, firstSave, "first\n", "first save")
  await fs.mkdir(path.join(desk, "reports/_archive"))
  git(desk, ["mv", "reports/source", "reports/_archive/source"])
  git(desk, ["commit", "-qm", "archive input"])
  const archive = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/other.md", "saved\n", "ordinary save")
  return { origin, desk, archive }
}

for (const pinned of [true, false]) test(`a file monitor cannot block replay path checks with ${pinned ? "pinned objects (#3532)" : "an uncertain replacement list (#3533)"}`, async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const pending = undeliveredCommits({ root: desk })
  const tip = bare(origin, ["rev-parse", "main"])
  const reports = []
  let timeouts = 0
  let interrupt = true
  const spawnGit = (cmd, args, opts) => {
    if (!pinned && args.includes("replace")) return { status: 128, stderr: "cannot list replacements" }
    if (interrupt && args.includes("diff-tree") && args.includes(archive)) {
      timeouts++
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    const result = spawnSync(cmd, args, opts)
    if (replayBatch(args)) assert.doesNotMatch(result.stderr, /monitor unavailable/u)
    return result
  }
  const sync = () => runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(await sync(), { result: "blocked", reason: "replay_failed", unpushed: 2 })
  assert.equal(timeouts, pinned ? 2 : 1)
  assert.equal(reports[0], `replay_failed: Run git diff-tree --root -r <oid> to check the paths for live readers. git diff-tree failed (ETIMEDOUT, signal SIGTERM${pinned ? ", retried once" : ""})`)
  assert.equal(bare(origin, ["rev-parse", "main"]), tip)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)

  // A real monitor emitting a diagnostic makes the listing unusable without a wall-clock wait.
  interrupt = false
  git(desk, ["config", "core.fsmonitor", "echo monitor unavailable >&2; exit 1"])
  assert.deepEqual(await sync(), { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.equal(reports.length, 1)
  assert.deepEqual(undeliveredCommits({ root: desk }), [archive])
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
})

test("a transient path lookup failure still protects a live reader and delivers the ordinary save (#3464)", async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = await dirtyOtherWork(desk)
  let reads = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("diff-tree") && args.includes("--root") && args.includes(archive) && ++reads === 1) {
      const missing = spawnSync(cmd, args.map(arg => arg === archive ? "0".repeat(archive.length) : arg), opts)
      assert.notEqual(missing.status, 0)
      return missing
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.state, "delivered", result.error)
  assert.equal(reads, 2)
  assert.deepEqual(result.skipped, [{ commit: archive, paths: ["reports/source/task.md"] }])
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [archive])
  assert.deepEqual(await snapshot(desk), before)
})

test("missing or incomplete archive paths stop replay before a pick or push (#3464)", async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  for (const [failure, expected] of [
    [{ status: 128, stderr: "fatal: cannot read '/Users/fixture/secret': Permission denied" }, /exited 128.*Permission denied/u],
    [{ status: 0, stdout: "" }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/source/input.txt` }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/source/input.txt\0`, error: { code: "ETIMEDOUT" } }, /ETIMEDOUT/u],
    // Even a complete record can name the wrong save or disguise the live input with a noncanonical path.
    [{ status: 0, stdout: "reports/_archive/source/input.txt\0/END\n" }, /incomplete/u],
    [{ status: 0, stdout: `${pending.at(-1)}\0tasks/other.md\0/END\n` }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/_archive/source/input.txt\0reports/source/../source/input.txt\0/END\n` }, /incomplete/u],
  ]) {
    let reads = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("cherry-pick") || args.includes("push")) assert.fail("cannot deliver from an unknown path list")
      if (args.includes("diff-tree") && args.includes(archive)) { reads++; return failure }
      return spawnSync(cmd, args, opts)
    }
    const result = deliver({ root: desk, spawnGit })
    assert.equal(result.reason, "replay_failed")
    assert.equal(reads, 2)
    assert.match(result.error, expected)
    assert.match(result.error, /git diff-tree.*retried once/u)
    assert.doesNotMatch(result.error, /fixture|secret/u)
  }
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

for (const boundary of ["commit ID", "archive destination"]) test(`a successful listing cut after the ${boundary} cannot move a live input (#3464)`, async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = bare(origin, ["rev-parse", "main"])
  let reads = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") || args.includes("push")) assert.fail("the source path has not been checked")
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("diff-tree") || !args.includes(archive)) return result
    reads++
    assert.equal(result.status, 0, result.stderr)
    const field = boundary === "commit ID" ? `${archive}\0` : "reports/_archive/source/input.txt\0"
    const [prefix, tail] = result.stdout.split(field)
    assert.ok(tail.includes("reports/source/input.txt\0"))
    return { ...result, stdout: prefix + field }
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(reads, 2)
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /incomplete/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
})

for (const cut of ["timeout", "whole path"]) test(`a cut-off batch listing falls back to per-commit checks, including an empty save (${cut}, #3464)`, async () => {
  const firstSave = "a".repeat(40)
  const { origin, desk, archive } = await mkArchiveWithReader(firstSave)
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const empty = git(desk, ["rev-parse", "HEAD"]).trim()
  let cutBatch = false
  const spawnGit = (cmd, args, opts) => {
    if (replayBatch(args)) {
      const result = spawnSync(cmd, args, opts)
      assert.equal(result.status, 0, result.stderr)
      const [prefix, tail] = result.stdout.split(`${firstSave}\0`)
      assert.ok(tail.includes("reports/_archive/source/input.txt\0"))
      cutBatch = true
      return { ...result, stdout: `${prefix}${firstSave}\0`, ...(cut === "timeout" ? { error: { code: "ETIMEDOUT" } } : {}) }
    }
    if (args.includes("cherry-pick") && args.includes(archive)) assert.fail("a live reader still needs this input")
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.ok(cutBatch)
  assert.deepEqual(result.skipped, [{ commit: archive, paths: ["reports/source/task.md"] }])
  assert.ok(result.delivered.includes(empty))
  assert.equal(bare(origin, ["show", `main:${firstSave}`]), "first\n")
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
})

test("publication checks a crew task once and distinguishes missing cards from unreadable ones", async () => {
  const root = await mkTempRoot("desk-archive-guard-")
  git(root, ["init", "-q", "--initial-branch=main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  const folder = "nested/desks/member/reports"
  const file = `${folder}/input/task.md`
  await commit(root, file, "---\nlive_readers: [broken\n---\n", "malformed declaration")
  const files = [file, `${folder}/_archive/input/task.md`, `${folder}/input/a`, `${folder}/_archive/input/a`,
    `${folder}/legacy/file`, `${folder}/_archive/legacy/file`, "nested/docs/one.md", "nested/docs/_archive/one.md", "nested/one.md", "nested/_archive/one.md"]
  const read = args => ({ status: 0, stdout: git(root, args) })
  const folders = [`${folder}/input`, `${folder}/_archive/input`]
  for (const run of [read, args => args[0] === "show" ? { status: 1 } : read(args)]) {
    for (const named of [files, folders]) assert.deepEqual(protectedArchivePaths(run, "HEAD", named, "nested/").map(item => item.card), [file])
  }
})

test("incident 1: an untracked file matching an incoming tracked one never stops Desk's commits reaching the remote", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "_meta/factory.json", "{\"enabled\":true}\n", "track factory.json")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // The same file sits untracked in the shared checkout, and Desk has committed card updates there since.
  await write(desk, "_meta/factory.json", "{\"enabled\":true}\n")
  const before = await dirtyOtherWork(desk)
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T21:03:00Z", progress: ["started", "card update one"] }), "desk: card update one")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update two")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  const subjects = subjectsOnOrigin(origin)
  assert.ok(subjects.includes("desk: card update one"), subjects.join(", "))
  assert.ok(subjects.includes("desk: card update two"), subjects.join(", "))
  assert.ok(subjects.includes("track factory.json"), "nothing on the remote was rewritten")
  assert.deepEqual(await snapshot(desk), before, "other sessions' uncommitted files are untouched")
  assert.equal(existsSync(path.join(desk, ".git", "rebase-merge")), false)
  assert.equal(git(desk, ["stash", "list"]), "", "nothing was stashed")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]), "the shared checkout followed the remote")
  assert.equal(git(desk, ["status", "--porcelain", "--", "_meta"]), "", "the identical untracked file is now the tracked one")
})

test("a tracked file whose working-tree bytes already equal the published ones does not hold the checkout behind (#1588)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished elsewhere\n", "elsewhere: edit notes")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // The published bytes sit in the working tree as an unstaged change, and another session has dirty work in a different file.
  await write(desk, "notes/shared.md", "shared notes\npublished elsewhere\n")
  await write(desk, "drafts/untracked.md", "untracked work in progress\n")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered")
  assert.equal(result.checkout.state, "caught_up", JSON.stringify(result.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes"]), "")
  assert.equal(await fs.readFile(path.join(desk, "drafts/untracked.md"), "utf8"), "untracked work in progress\n")
})

test("a tracked file whose working-tree bytes differ from the published ones still holds the checkout behind", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished elsewhere\n", "elsewhere: edit notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await write(desk, "notes/shared.md", "shared notes\nmy own edit\n")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "behind")
  assert.equal(result.checkout.reason, "local_changes")
  assert.equal(await fs.readFile(path.join(desk, "notes/shared.md"), "utf8"), "shared notes\nmy own edit\n")
})

async function stageMove(root, from, to) {
  await fs.mkdir(path.dirname(path.join(root, to)), { recursive: true })
  git(root, ["mv", from, to])
}

// The move stopped part way: the rename stays staged, but the file is back at its old name and the new one is gone.
async function putBack(root, from, to) {
  await stageMove(root, from, to)
  await fs.rename(path.join(root, to), path.join(root, from))
}

async function archivedElsewhere({ elsewhere }) {
  await stageMove(elsewhere, "tasks/ship.md", "tasks/_archive/ship.md")
  await commit(elsewhere, "tasks/_archive/ship.md", card({ status: "done", updated: "2026-10-29T09:00:00Z", progress: ["archived"] }), "elsewhere: archive")
  git(elsewhere, ["push", "-q", "origin", "main"])
}

const kept = (desk) => git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()

test("a staged move whose files were put back does not hold the checkout behind, and the old index is kept under a ref", async () => {
  const shared = await mkShared()
  const { origin, desk } = shared
  await archivedElsewhere(shared)
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  // Someone's work stays staged: a move put back over an edited file, and a staged new file.
  await putBack(desk, "notes/shared.md", "notes/_moved/shared.md")
  await write(desk, "notes/shared.md", "shared notes\nedited after the move\n")
  await write(desk, "drafts/staged.md", "staged by another session\n")
  git(desk, ["add", "--", "drafts/staged.md"])
  const others = git(desk, ["status", "--porcelain", "--", "notes", "drafts"])
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "caught_up", JSON.stringify(result.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks"]), "")
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes", "drafts"]), others)
  assert.match(git(desk, ["ls-tree", "-r", "--name-only", kept(desk), "--", "tasks"]), /tasks\/_archive\/ship\.md/u)
})

test("a staged move still on disk is someone's work: the checkout stays behind with it, after clearing only the moves that were put back", async () => {
  const shared = await mkShared()
  const { desk } = shared
  await archivedElsewhere(shared)
  await stageMove(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  await write(desk, "tasks/_archive/ship.md", card({ status: "doing", updated: "2026-10-28T10:00:00Z", progress: ["started", "mine"] }))
  git(desk, ["add", "--", "tasks/_archive/ship.md"])
  await putBack(desk, "notes/shared.md", "notes/_moved/shared.md")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
  const mine = git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"])

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "behind")
  assert.equal(result.checkout.reason, "local_changes")
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"]), mine)
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes"]), "")
  assert.notEqual(kept(desk), "")
})

for (const step of ["write-tree", "update-ref", "update-index"]) test(`a staged move is never cleared when the index cannot be kept first (${step} refused)`, async () => {
  const shared = await mkShared()
  const { desk } = shared
  await archivedElsewhere(shared)
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
  const before = git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"])
  const refused = intercept((args) => args.includes(step) && (step !== "update-ref" || args.some((arg) => arg.startsWith("refs/desk/"))), () => ({ status: 1, stdout: "", stderr: "refused" }))

  const result = deliver({ root: desk, spawnGit: refused })

  assert.equal(result.checkout.state, "behind")
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"]), before)
})

test("incident 2: a task card conflict while other files are dirty resolves itself and Desk's commit reaches the remote", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  // The operator signs off on another machine: newer progress line, but an older update time than the desk's own write.
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "operator signed off"] }), "elsewhere: sign-off")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const before = await dirtyOtherWork(desk)
  await commit(desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "desk archived the work"] }), "desk: mark done")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  const subjects = subjectsOnOrigin(origin)
  assert.ok(subjects.includes("desk: mark done"), subjects.join(", "))
  assert.ok(subjects.includes("elsewhere: sign-off"), "nothing on the remote was rewritten")
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.match(landed, /^- operator signed off$/mu, "both progress lines are kept")
  assert.match(landed, /^- desk archived the work$/mu, "both progress lines are kept")
  assert.match(landed, /^status: done$/mu, "the newer frontmatter wins")
  assert.match(landed, /^updated: 2026-10-29T14:00:00Z$/mu)
  assert.doesNotMatch(landed, /<<<<<<<|>>>>>>>/u)
  assert.deepEqual(await snapshot(desk), before, "other sessions' uncommitted files are untouched")
  assert.equal(git(desk, ["stash", "list"]), "", "nothing was stashed")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]), "the shared checkout followed the remote")
})

// ---------------------------------------------------------------------------
// Delivery, piece by piece.
// ---------------------------------------------------------------------------

const intercept = (match, answer) => (cmd, args, opts) => (match(args) ? answer(args) : spawnSync(cmd, args, opts))

async function enablePullRequests(shared, policy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }) {
  await commit(shared.elsewhere, ".desk/publication.json", JSON.stringify(policy), "require checked pull requests")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])
}

function publicationServer(shared, { failed = false, missing = false, moveBaseDuringChecks = false } = {}) {
  let head
  let number = null
  let moved = false
  let refusing = failed
  const pushes = []
  const merges = []
  const closed = []
  let elapsed = 0
  const clock = { now: () => elapsed, sleep: (ms) => { elapsed += ms } }
  const pr = () => ({
    number, url: "https://github.com/example/workspace/pull/42", state: "OPEN", isDraft: false,
    headRefOid: head, baseRefName: "main", baseRefOid: bare(shared.origin, ["rev-parse", "main"]).trim(),
  })
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.com/example/workspace.git\n", stderr: "" }
      if (args.includes("push")) {
        const refspec = args.at(-1)
        pushes.push(refspec)
        head = refspec.split(":")[0]
      }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    let response
    if (args.includes("list")) response = number === null ? [] : [pr()]
    else if (args.includes("create")) {
      number = 42
      return { status: 0, stdout: pr().url + "\n", stderr: "" }
    } else if (args.includes("view")) {
      // Another writer's pull request merges while this one's checks run.
      if (moveBaseDuringChecks && !moved) {
        moved = true
        writeFileSync(path.join(shared.elsewhere, "notes/during-checks.md"), "merged meanwhile\n")
        git(shared.elsewhere, ["add", "--", "notes/during-checks.md"])
        git(shared.elsewhere, ["commit", "-q", "-m", "merged meanwhile", "--", "notes/during-checks.md"])
        git(shared.elsewhere, ["push", "-q", "origin", "main"])
      }
      response = pr()
    } else if (args[0] === "pr" && args[1] === "close") {
      closed.push(args[2])
      return { status: 0, stdout: "", stderr: "" }
    } else if (args.includes(`repos/example/workspace/commits/${head}/status?per_page=100`)) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [{ statuses: [] }]
    } else if (args.includes(`repos/example/workspace/commits/${head}/check-runs?filter=latest&per_page=100`)) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [{ check_runs: missing ? [] : [{ id: 4242, name: "workspace-policy", status: "completed", conclusion: refusing ? "failure" : "success" }] }]
    } else if (args.includes("repos/example/workspace/rules/branches/main?per_page=100")) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [[]]
    } else if (args.includes("repos/example/workspace/branches/main")) response = { protected: false }
    else if (args.includes("PUT")) {
      merges.push(head)
      bare(shared.origin, ["update-ref", "refs/heads/main", head])
      response = { merged: true, sha: head }
    } else assert.fail(`unexpected publication call: ${args.join(" ")}`)
    return { status: 0, stdout: JSON.stringify(response), stderr: "" }
  }
  return { spawnGit, clock, pushes, merges, closed, heal: () => { refusing = false } }
}

for (const replayed of [false, true]) {
  test(`published PR policy delivers the actual ${replayed ? "replayed" : "captured"} SHA through a checked branch, never a main push`, async () => {
    const shared = await mkShared()
    await enablePullRequests(shared)
    const before = await dirtyOtherWork(shared.desk)
    if (replayed) {
      await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    const base = bare(shared.origin, ["rev-parse", "main"]).trim()
    await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
    const captured = git(shared.desk, ["rev-parse", "HEAD"]).trim()
    const server = publicationServer(shared)
    const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
    assert.equal(result.state, "delivered", JSON.stringify(result))
    assert.equal(server.pushes.length, 1)
    const [candidate, target] = server.pushes[0].split(":")
    assert.match(target, /^refs\/heads\/desk\/publish\/[0-9a-f]{40}$/u)
    assert.equal(candidate === captured, !replayed)
    assert.equal(bare(shared.origin, ["rev-parse", `${candidate}^`]).trim(), base)
    assert.deepEqual(server.merges, [candidate])
    assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
    assert.deepEqual(await snapshot(shared.desk), before)
  })
}

test("a base that moves while the checks run is qualified again on the new base by the same delivery, and the abandoned pull request is closed", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { moveBaseDuringChecks: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(server.pushes.length, 2, "a fresh candidate was built on the new base")
  assert.equal(server.closed.length, 1)
  assert.equal(server.merges.length, 1)
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
  assert.equal(bare(shared.origin, ["show", "main:notes/during-checks.md"]), "merged meanwhile\n")
  assert.equal(bare(shared.origin, ["rev-parse", `${server.merges[0]}^`]).trim(), git(shared.elsewhere, ["rev-parse", "HEAD"]).trim())
})

// A Git read inside the replay worktree (not the desk) that the clock cuts off: `times` times, then it answers.
function cutReadsInReplay(shared, server, times) {
  let cut = 0
  return (cmd, args, opts) => {
    if (cmd === "git" && args[1] !== shared.desk && args.at(-2) === "rev-parse" && args.at(-1) === "HEAD" && cut < times) {
      cut += 1
      return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
    }
    return server.spawnGit(cmd, args, opts)
  }
}

test("a replayed commit whose id Git could not read in time is never published: nothing is pushed and no branch name is built from nothing", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const result = deliver({ root: shared.desk, spawnGit: cutReadsInReplay(shared, server, 99), publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.equal(result.reason, "deadline")
  assert.deepEqual(server.pushes, [])
  assert.equal(git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

test("a Git read the clock cut off once is asked again, and the delivery goes through", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const result = deliver({ root: shared.desk, spawnGit: cutReadsInReplay(shared, server, 1), publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(server.pushes[0], /^[0-9a-f]{40}:refs\/heads\/desk\/publish\/[0-9a-f]{40}$/u)
})

for (const replayed of [false, true]) {
  test(`failed PR checks preserve the ${replayed ? "replayed" : "captured"} save and never advance main`, async () => {
    const shared = await mkShared()
    await enablePullRequests(shared)
    if (replayed) {
      await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    const base = bare(shared.origin, ["rev-parse", "main"])
    await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
    const server = publicationServer(shared, { failed: true })
    const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
    assert.equal(result.state, "failed")
    assert.match(result.error, /workspace-policy.*Fix:.*gh pr checks/u)
    assert.equal(bare(shared.origin, ["rev-parse", "main"]), base)
    assert.equal(git(shared.desk, ["show", "HEAD:tasks/mine.md"]), "saved\n")
    assert.deepEqual(server.merges, [])
    assert.equal(git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  })
}

test("a refused publication is rebuilt on the repaired main by the next delivery (#1597)", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { failed: true })
  const refused = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(refused.state, "failed")
  const stale = server.pushes[0].split(":")[0]

  await commit(shared.elsewhere, "notes/repair.md", "repaired\n", "repair main")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  server.heal()
  const later = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })

  assert.equal(later.state, "delivered", JSON.stringify(later))
  const rebuilt = server.merges.at(-1)
  assert.notEqual(rebuilt, stale, "the refused candidate was not retried")
  assert.equal(bare(shared.origin, ["rev-parse", `${rebuilt}^`]).trim(), git(shared.elsewhere, ["rev-parse", "HEAD"]).trim())
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
})

test("the push worker publishes again after main is repaired when the first branch push was refused by the remote's guard (#1597)", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  // The remote's guard refuses any publication branch built on a main that lacks the repair.
  const hook = path.join(shared.origin, "hooks", "pre-receive")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nwhile read old new ref; do\n  case \"$ref\" in refs/heads/desk/publish/*) git cat-file -e \"$new:notes/repair.md\" 2>/dev/null || { echo 'guard: stale allowlist' >&2; exit 1; } ;; esac\ndone\n", { mode: 0o755 })
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const options = { root: shared.desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, spawnGit: server.spawnGit, publicationClock: server.clock }

  const refused = await runPushWorker(options)
  assert.equal(refused.result, "blocked")
  assert.equal(refused.reason, "publication_blocked")
  assert.deepEqual(server.merges, [])

  await commit(shared.elsewhere, "notes/repair.md", "repaired\n", "repair main")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  const later = await runPushWorker(options)

  assert.equal(later.result, "ok", JSON.stringify(later))
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)
})

test("missing required PR checks time out with recovery instead of counting as green", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  const base = bare(shared.origin, ["rev-parse", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { missing: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(result.error, /workspace-policy.*Fix:/u)
  assert.equal(bare(shared.origin, ["rev-parse", "main"]), base)
  assert.deepEqual(server.merges, [])
})

test("an outgoing policy deletion cannot restore direct-main delivery", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  git(shared.desk, ["rm", "-q", ".desk/publication.json"])
  git(shared.desk, ["commit", "-q", "-m", "remove policy"])
  const server = publicationServer(shared, { failed: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(server.pushes[0], /:refs\/heads\/desk\/publish\//u)
  assert.deepEqual(server.merges, [])
})

test("malformed published PR policy fails before any push", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared, { schema_version: 1, mode: "pull-request", required_checks: [] })
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(result.error, /^Fix \.desk\/publication\.json through a PR, then run .*: /u)
  assert.deepEqual(server.pushes, [])
})

test("a member subdirectory still uses the repository-root publication policy", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "desks/example/tasks/mine.md", "saved\n", "desk: save in member desk")
  const server = publicationServer(shared)
  const result = deliver({ root: path.join(shared.desk, "desks/example"), spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(server.pushes[0], /:refs\/heads\/desk\/publish\//u)
})

test("a blocked PR publication reaches save-note recovery with its actual PR receipt", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { failed: true })
  const result = await runPushWorker({ root: shared.desk, env: process.env, spawnGit: server.spawnGit, clock: instantClock,
    fileProblem: () => assert.fail("a failed workspace check is not a new Desk defect") })
  assert.equal(result.result, "blocked")
  const note = deskPushNote({ root: shared.desk, env: process.env, note: "publishing" })
  assert.equal(note.desk_publication.url, "https://github.com/example/workspace/pull/42")
  assert.match(note.desk_note, /not merged.*workspace-policy.*Fix:.*gh pr checks/u)
})

test("publication refusal before PR creation and legacy missing-receipt status remain blocked", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const spawnGit = (cmd, args, opts) => cmd === "gh" ? { status: 1, stdout: "", stderr: "private diagnostic" } : server.spawnGit(cmd, args, opts)
  const result = deliver({ root: shared.desk, spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.equal(result.publication, null)
  assert.match(result.error, /Fix: run node .*sync-push/u)
  updateSyncStatus(shared.desk, process.env, { blocked: true, reason: "publication_blocked" })
  const note = deskPushNote({ root: shared.desk, env: process.env, note: "publishing" })
  assert.equal(note.desk_publication, null)
  assert.match(note.desk_note, /not merged/u)
})

// The desk is behind its remote and has its own commit: delivery has to replay, not fast-forward.
async function mkDiverged({ deskFile = "tasks/mine.md", deskContent = "mine\n" } = {}) {
  const shared = await mkShared()
  await commit(shared.elsewhere, "notes/remote.md", "remote\n", "elsewhere: remote change")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, deskFile, deskContent, "desk: local change")
  return shared
}

test("blockedWords names each recorded reason in plain words, with the paths it concerns", () => {
  assert.equal(blockedWords("auth_failed"), "the remote refused this machine's credentials")
  assert.equal(blockedWords("conflict", ["state.json"]), "a conflict Desk could not resolve on its own: state.json")
  assert.equal(blockedWords("odd_reason"), "the push failed (odd_reason)")
  assert.equal(blockedWords(null), "the push failed (reason unknown)")
})

test("mergeDeskText keeps both bodies' lines and merges frontmatter key by key, the newer side winning a key both changed", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const base = "---\n# kept preface\ntitle: T\nstatus: doing\nowner: ari\ntags:\n  - one\nupdated: 2026-10-28T10:00:00Z\n---\nbody\n"
  const ours = "---\n# kept preface\ntitle: T\nstatus: review\nowner: ari\ntags:\n  - one\n  - two\nupdated: 2026-10-29T09:00:00Z\n---\nbody\nours line\n"
  const theirs = "---\n# kept preface\ntitle: T\nstatus: done\ntags:\n  - one\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\ntheirs line\n"
  const merged = mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })
  assert.equal(merged, "---\n# kept preface\ntitle: T\nstatus: done\ntags:\n  - one\n  - two\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\nours line\ntheirs line\n")

  // Without update times, the caller's commit-time answer decides; the older side's deletion of an untouched key stands.
  const plain = (fields) => `---\n${fields}---\nx\n`
  assert.equal(mergeDeskText({ base: plain("a: 1\nb: 1\n"), ours: plain("a: 2\nb: 1\n"), theirs: plain("a: 3\n"), oursIsNewer: true, union }), "---\na: 2\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\n"), ours: plain("a: 2\n"), theirs: plain("a: 3\n"), oursIsNewer: false, union }), "---\na: 3\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\nupdated: not a date\n"), ours: plain("a: 2\nupdated: not a date\n"), theirs: plain("a: 3\nupdated: not a date\n"), oursIsNewer: true, union }), "---\na: 2\nupdated: not a date\n---\nx\n")
  // A file without frontmatter on every side is one line merge; a header on one side only is left unresolved (it used to be line-unioned into the body).
  assert.equal(mergeDeskText({ base: "a\n", ours: "a\nc\n", theirs: "a\nb\n", oursIsNewer: true, union }), "a\nc\nb\n")
  assert.equal(mergeDeskText({ base: "a\n", ours: "---\nk: v\n---\na\n", theirs: "a\nb\n", oursIsNewer: true, union }), null)
})

// The header of a card is never joined by a line union: a union of two headers repeats every key. A merge that cannot
// be done safely returns null (unresolved), which `resolveConflict` reports as a skipped commit with its bytes intact.
test("mergeDeskText never line-unions a header: unsafe or ambiguous headers stay unresolved, a truly empty base merges additively", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  let unioned = 0
  const counting = (...args) => { unioned += 1; return union(...args) }
  const merge = (base, ours, theirs, extra = {}) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union: counting, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // Plain text, with no header anywhere, is still one line merge (also CRLF text that merely contains a --- rule later).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\nc\n")
  assert.equal(merge("", "a\r\n", "b\r\n"), "a\r\nb\r\n")
  assert.equal(merge("a\n", "a\n---\nk: v\n---\n", "a\nb\n"), "a\n---\nk: v\nb\n")

  // Empty base, both sides headed: identical keys once, one-sided keys kept, body unioned.
  assert.equal(merge("", card("title: T\nstatus: doing\n", "one\n"), card("title: T\nowner: ari\n", "two\n")), card("title: T\nstatus: doing\nowner: ari\n", "one\ntwo\n"))
  // Multiline and flow values are carried whole and never edited; a quoted key is not an identity Desk can bind, so it is unresolved.
  const rich = "note: |\n  title: not a key\n  more\nlist: [a, b]\n"
  assert.equal(merge("", card(rich), card(rich)), card(rich))
  assert.equal(merge("", card(rich.replace(/\n/gu, "\r\n"), "x\r\n"), card(rich.replace(/\n/gu, "\r\n"), "x\r\n")).includes("note: |\r\n"), true)
  assert.equal(merge("", card(`"quoted key": 1\n${rich}`), card(`"quoted key": 1\n${rich}`)), null)
  // The same key with different values on an empty base is not guessed, newer or not.
  unioned = 0
  assert.equal(merge("", card("title: T\nstatus: doing\n"), card("title: T\nstatus: done\n")), null)
  assert.equal(merge("", card("status: doing\n"), card("status: done\n"), { oursIsNewer: false }), null)
  assert.equal(unioned, 0)

  // A nonempty base without a header never becomes an empty base.
  assert.equal(merge("a\n", card("title: T\n"), card("title: T\n")), null)
  // One side headed beside a headerless side is ambiguous, whatever the base.
  assert.equal(merge("a\n", card("k: v\n", "a\n"), "a\nb\n"), null)
  assert.equal(merge("", "a\n", card("k: v\n")), null)
  // An opening fence with no closing one, and an already-repeated key, are corrupt on whichever side they are.
  assert.equal(merge("", "---\ntitle: T\nbody\n", card("title: T\n")), null)
  assert.equal(merge("", card("title: T\n"), "---\ntitle: T\nbody\n"), null)
  assert.equal(merge(card("title: T\n"), card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n")), null)
  assert.equal(merge("", card("created: 1\ncreated: 1\n"), card("created: 1\ncreated: 1\n")), null)
  assert.equal(merge(card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n"), card("title: T\n")), null)
  assert.equal(unioned, 0, "no header was ever unioned")
})

// A header's keys are matched by what the parser reads, not by spelling, and anything not provably safe stays unresolved.
test("mergeDeskText add/add: quoted, flow and merge-key headers are never joined into repeated or guessed metadata", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const merge = (ours, theirs, extra = {}) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // The same key spelled quoted on one side and plain on the other is one key with two values.
  assert.equal(merge(card("\"title\": One\n"), card("title: Two\n")), null)
  assert.equal(merge(card("title: Two\n"), card("\"title\": One\n")), null)
  assert.equal(merge(card("\"title\": One\n"), card("title: One\nowner: ari\n")), null, "an equal value does not make an unsupported spelling supported")
  // A flow mapping is not concatenated with block fields.
  assert.equal(merge(card("{title: One}\n"), card("owner: ari\n")), null)
  assert.equal(merge(card("owner: ari\n"), card("{title: One}\n")), null)
  // A merge key hides a shared key whose values differ.
  assert.equal(merge(card("defaults: &d {status: doing}\n<<: *d\n"), card("status: done\n")), null)
  assert.equal(merge(card("status: done\n"), card("defaults: &d {status: doing}\n<<: *d\n"), { oursIsNewer: false }), null)
  // A shared key whose raw block is identical but whose alias reads a different value is not guessed, in either order or newer choice.
  const aliasOne = card("left: &x One\ntitle: *x\n")
  const aliasTwo = card("right: &x Two\ntitle: *x\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(merge(aliasOne, aliasTwo, { oursIsNewer }), null)
    assert.equal(merge(aliasTwo, aliasOne, { oursIsNewer }), null)
  }
  // The same alias reading the same value on both sides is safe.
  assert.equal(merge(card("left: &x One\ntitle: *x\n"), card("left: &x One\ntitle: *x\nowner: ari\n")), card("left: &x One\ntitle: *x\nowner: ari\n"))
  // Safe plain keys still merge, comments and multiline values are carried whole.
  const rich = "# note\ntitle: T\nbody: |\n  status: not a key\n"
  assert.equal(merge(card(rich), card("title: T\nowner: ari\n")), card(`${rich}owner: ari\n`))
})

// A three-way header merge works on raw spellings; its result is read back so a quoted and a plain spelling of one key never publish a repeated key.
test("mergeDeskText with a common header never returns a repeated key, whichever side spells it quoted", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const card = (fields) => `---\n${fields}---\nx\n`
  const base = card("title: Base\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(mergeDeskText({ base, ours: card("title: One\n"), theirs: card("\"title\": Two\n"), oursIsNewer, union }), null)
    assert.equal(mergeDeskText({ base, ours: card("\"title\": Two\n"), theirs: card("title: One\n"), oursIsNewer, union }), null)
  }
  assert.equal(unioned, 0, "no body is unioned for an unresolved header")
  // The ordinary common-base policy is unchanged: the newer side wins a key both changed, a key only one changed is taken.
  assert.equal(mergeDeskText({ base: card("a: 1\nb: 1\n"), ours: card("a: 2\nb: 1\n"), theirs: card("a: 3\nb: 4\n"), oursIsNewer: true, union: (b, o) => o }), card("a: 2\nb: 4\n"))
})

test("mergeDeskText leaves a header that is not a plain mapping, or has text before its first key, unresolved", () => {
  const union = (base, ours) => ours
  const merge = (ours, theirs) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union })
  const card = (fields) => `---\n${fields}---\nx\n`
  assert.equal(merge(card("just a scalar\n"), card("just a scalar\n")), null)
  assert.equal(merge(card("- a\n- b\n"), card("- a\n- b\n")), null)
  // A complex key has no `key:` line, so its text before the first key cannot be carried.
  assert.equal(merge(card("? title\n: v\n"), card("? title\n: v\n")), null)
  // Blank lines and comments before the first key are carried, but two different ones are not guessed between.
  assert.equal(merge(card("# note\n\ntitle: T\n"), card("# note\n\ntitle: T\nowner: ari\n")), card("# note\n\ntitle: T\nowner: ari\n"))
  assert.equal(merge(card("# one\ntitle: T\n"), card("# two\nowner: ari\n")), null)
  // Joining the sides moves an alias behind the other side's redefinition of its anchor, so the result would read a different value.
  assert.equal(merge(card("x: &a 1\nz: &a 2\n"), card("x: &a 1\nw: *a\n")), null)
})

test("mergeDeskText only line-unions text with no header on all three inputs, and a byte-order-marked header is never unioned", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const merge = (base, ours, theirs) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })

  // A headed base with both sides plain (the header was removed on both) is left unresolved.
  assert.equal(merge("---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // A header behind a byte-order mark is recognised as a header, never unioned, and its bytes are never rewritten.
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "\uFEFF---\ntitle: Two\n---\ny\n"), null)
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "a\n"), null)
  assert.equal(merge("\uFEFF---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // Ordinary all-plain text, with or without a base, still unions (a byte-order mark before plain text is plain).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\na\nc\n")
  assert.equal(merge("", "\uFEFFa\n", "b\n"), "\uFEFFa\nb\n")
  assert.equal(unioned, 2)
})

// The real replay path: both machines add the same card path (an add/add conflict has an empty base). A line union of the two
// headers used to publish every key twice. This reproduces two copies only; it does not explain a card with 41 copies.
test("an add/add card conflict with differing headers is never published with repeated keys; the commit stays skipped and the remote bytes stay", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const theirs = "---\ntitle: New\nstatus: done\ncreated: 2026-10-29T09:00:00Z\nupdated: 2026-10-29T09:00:00Z\n---\n\n## Progress\n\n- elsewhere\n"
  const ours = "---\ntitle: New\nstatus: doing\ncreated: 2026-10-29T10:00:00Z\nupdated: 2026-10-29T10:00:00Z\n---\n\n## Progress\n\n- desk\n"
  await commit(elsewhere, "tasks/new.md", theirs, "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", ours, "desk: add card")

  const result = deliver({ root: desk })

  const landed = bare(origin, ["show", "main:tasks/new.md"])
  for (const key of ["title", "status", "created", "updated"]) {
    assert.equal(landed.split("\n").filter((line) => line.startsWith(`${key}:`)).length, 1, `${key} is written once:\n${landed}`)
  }
  assert.equal(landed, theirs, "the remote's card is untouched")
  assert.deepEqual(result.delivered, [], JSON.stringify(result))
  assert.deepEqual(result.skipped.map((item) => item.paths), [["tasks/new.md"]])
  assert.equal(git(desk, ["show", "HEAD:tasks/new.md"]), ours, "the desk's own card is untouched")
})

test("an add/add card conflict with identical shared and one-sided keys replays to one header", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/new.md", "---\ntitle: New\nstatus: doing\n---\nremote body\n", "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", "---\ntitle: New\nowner: ari\n---\nlocal body\n", "desk: add card")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  // The newer side's keys come first: the desk's commit is the later one.
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "---\ntitle: New\nowner: ari\nstatus: doing\n---\nremote body\nlocal body\n")
})

test("undeliveredCommits is null without an upstream, and leaves out commits already delivered as a resolved copy", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  const [first, second] = undeliveredCommits({ root: desk })
  assert.deepEqual(undeliveredCommits({ root: desk, delivered: [first] }), [second])
  git(desk, ["branch", "-q", "--unset-upstream"])
  assert.equal(undeliveredCommits({ root: desk }), null)
})

test("deliver refuses a checkout with no branch or upstream, and reports a fetch that fails or times out", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const fetchFails = (answer) => intercept((args) => args.includes("fetch"), answer)
  assert.deepEqual(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: 1, stdout: "", stderr: "\nfatal: refusing for an odd reason\n" })) }),
    { state: "failed", reason: "fetch_failed", error: "fatal: refusing for an odd reason", delivered: [], skipped: [] })
  assert.equal(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: null, stdout: null, stderr: null })) }).reason, "deadline")
  git(desk, ["checkout", "-q", "--detach"])
  assert.equal(deliver({ root: desk }).reason, "no_upstream")
})

test("deliver stops at once when the push fails for an unreachable remote, and reports a worktree it cannot make", async () => {
  const { desk } = await mkDiverged()
  let pushes = 0
  const unreachable = intercept((args) => args.includes("push"), () => {
    pushes += 1
    return { status: 128, stdout: "", stderr: "fatal: unable to access 'https://example.invalid/desk.git/': Could not resolve host: example.invalid\n" }
  })
  assert.equal(deliver({ root: desk, spawnGit: unreachable }).reason, "unreachable")
  assert.equal(pushes, 1)
  const noWorktree = intercept((args) => args.includes("worktree") && args.includes("add"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: desk, spawnGit: noWorktree }), { state: "failed", reason: "replay_failed", error: "fatal: no space left on device", delivered: [], skipped: [] })
})

test("a worktree Git refuses to add because another worker's is half made is added on the next try, and one it keeps refusing is reported", async () => {
  const half = { status: 128, stdout: "", stderr: "Preparing worktree (detached HEAD 488de6e)\nfatal: failed to read .git/worktrees/other/commondir: No error\n" }
  const refusing = (times) => {
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) <= times, () => half)
    return { spawnGit, adds: () => adds }
  }
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/b.md", "b\n", "here")
  git(desk, ["fetch", "-q"])
  const always = refusing(Infinity)
  assert.equal(deliver({ root: desk, spawnGit: always.spawnGit }).reason, "replay_failed")
  assert.equal(always.adds(), 5)
  assert.equal(deliver({ root: desk, spawnGit: refusing(2).spawnGit }).state, "delivered")
})

test("a worktree whose folder another worker's prune removed mid-add is added on the next try", async () => {
  // `git worktree prune` deletes `.git/worktrees` once it is empty, between another add making that folder and its own one inside it.
  const pruned = [
    "Preparing worktree (detached HEAD 872d563)\nfatal: could not create directory of '.git/worktrees/x.deliver': No such file or directory\n",
    "Preparing worktree (detached HEAD a541002)\nfatal: could not open '.git/worktrees/x.deliver/locked' for writing: No such file or directory\n",
  ]
  for (const stderr of pruned) {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, "tasks/b.md", "b\n", "here")
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) === 1, () => ({ status: 128, stdout: "", stderr }))
    assert.equal(deliver({ root: desk, spawnGit }).state, "delivered", stderr)
    assert.equal(adds, 2)
  }
})

test("mergeDeskText repeated concurrent status/flow/returns merges never duplicate created, flow, or returns keys (#2464)", () => {
  const union = (_base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const cardOf = (fields, body = "\n# Leadership update deck\n") => serializeMarkdown(fields, body)

  let currentData = {
    schema_version: 1,
    title: "Leadership update deck",
    track: "tex-lt-review",
    status: "validating",
    created: "2026-11-30T16:45:41Z",
    updated: "2026-12-01T10:00:00Z",
    flow: {
      since: "created",
      rev: 1,
      reached: "validating",
      first_validating_at: "2026-12-01T09:00:00Z",
      first_delivered_at: null,
      delivered_at: null,
      deliveries: 0,
    },
    returns: ["2026-12-01T09:30:00Z | validating -> processing | agent_error"],
  }
  let base = cardOf(currentData)

  for (let round = 1; round <= 10; round += 1) {
    const pad = String(round).padStart(2, "0")
    const oursData = {
      ...currentData,
      status: round % 2 === 1 ? "done" : "processing",
      updated: `2026-12-05T11:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
        reached: "done",
        first_delivered_at: currentData.flow.first_delivered_at ?? `2026-12-05T11:${pad}:00Z`,
        delivered_at: `2026-12-05T11:${pad}:00Z`,
        deliveries: currentData.flow.deliveries + 1,
      },
      returns: [...currentData.returns, `2026-12-05T11:${pad}:00Z | done -> processing | changed_ask`],
    }
    const theirsData = {
      ...currentData,
      status: "validating",
      updated: `2026-12-05T10:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
      },
      returns: [...currentData.returns, `2026-12-05T10:${pad}:00Z | validating -> processing | external`],
    }
    const merged = mergeDeskText({
      base,
      ours: cardOf(oursData, `\n# Body\n- ours round ${round}\n`),
      theirs: cardOf(theirsData, `\n# Body\n- theirs round ${round}\n`),
      oursIsNewer: true,
      union,
    })
    assert.notEqual(merged, null, `round ${round} merged cleanly`)
    const parsed = parseMarkdownText(merged, "task.md")
    assert.equal(parsed.data.created, "2026-11-30T16:45:41Z")
    assert.equal((merged.match(/^created:/gmu) ?? []).length, 1, `round ${round}: single created key`)
    assert.equal((merged.match(/^flow:/gmu) ?? []).length, 1, `round ${round}: single flow key`)
    assert.equal((merged.match(/^returns:/gmu) ?? []).length, 1, `round ${round}: single returns key`)
    currentData = parsed.data
    base = merged
  }

  // Zero-indent block sequence under returns stays unresolved rather than corrupting or duplicating keys.
  const zeroIndent = base.replace(/returns:\n {2}- /u, "returns:\n- ")
  assert.equal(mergeDeskText({ base: zeroIndent, ours: base, theirs: zeroIndent, oursIsNewer: true, union }), null)
})

// A desk can be far larger than the disk it is cloned on has room to copy (#589: a 7 GB desk on a host with 2 GB free).
// The replay worktree holds only the files the replayed commits touch, never a second copy of the whole desk.
test("the replay worktree checks out only the files the replayed commits touch", async () => {
  const { origin, desk, elsewhere } = await mkDiverged({ deskFile: "tasks/mine.md" })
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T14:00:00Z", progress: ["started", "desk progress"] }), "desk: card progress")
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "elsewhere progress"] }), "elsewhere: card progress")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const seen = []
  let pathReads = 0
  const watch = (cmd, args, opts) => {
    if (args.includes("diff-tree") && args.includes("--root")) pathReads++
    if (args.includes("cherry-pick") && !args.includes("--abort")) {
      const tree = args[args.indexOf("-C") + 1]
      seen.push(Object.fromEntries(["notes/shared.md", "notes/remote.md", "tasks/mine.md", "tasks/ship.md"].map((name) => [name, existsSync(path.join(tree, name))])))
    }
    return spawnSync(cmd, args, opts)
  }

  const result = deliver({ root: desk, spawnGit: watch })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(result.delivered.length, 2)
  assert.equal(pathReads, 1, "a complete batch without archives needs no per-commit lookup")
  assert.ok(seen.length >= 2, "the replay ran in its own worktree")
  for (const files of seen) {
    assert.equal(files["notes/shared.md"], false, "a file no replayed commit touches is not checked out")
    assert.equal(files["notes/remote.md"], false, "a file only the remote changed is not checked out")
  }
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["show", "main:notes/shared.md"]), "shared notes\n", "files outside the replay are unchanged on the remote")
  assert.equal(bare(origin, ["show", "main:notes/remote.md"]), "remote\n")
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.match(landed, /^- desk progress$/mu, "a conflict on a touched card still resolves")
  assert.match(landed, /^- elsewhere progress$/mu)
})

// Cherry-pick follows renames, so a conflict can land on a path no replayed commit touched. It still resolves.
test("a conflict that lands on a path the remote renamed, outside the replayed paths, still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\nremote line\n", "elsewhere edits notes")
  git(elsewhere, ["mv", "notes/shared.md", "notes/moved.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere renames notes"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "notes/shared.md", "shared notes\ndesk line\n", "desk edits notes")

  const outcome = deliver({ root: desk })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(outcome.delivered.length, 1)
  const landed = bare(origin, ["show", "main:notes/moved.md"])
  assert.match(landed, /^remote line$/mu)
  assert.match(landed, /^desk line$/mu)
})

// The touched-path list is read from the repository's top, whatever `diff.relative` says, and a wrong list never stops a conflict resolving.
test("in a desk below the repository top with diff.relative set, a conflicting card still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "desks/ari/tasks/card.md", "remote\n", "elsewhere card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "desks/ari/tasks/card.md", "local\n", "desk card")
  git(desk, ["config", "diff.relative", "true"])

  const outcome = deliver({ root: path.join(desk, "desks", "ari") })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a sparse replay still delivers when the touched paths cannot be read, and reports a worktree it cannot populate", async () => {
  const { origin, desk } = await mkDiverged()
  const noPaths = intercept(replayBatch, () => ({ status: 128, stdout: "", stderr: "fatal: bad object\n" }))
  const outcome = deliver({ root: desk, spawnGit: noPaths })
  assert.equal(outcome.state, "delivered", JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")

  const second = await mkDiverged()
  const noPatternFile = intercept((args) => args.includes("--git-path"), () => ({ status: 128, stdout: "", stderr: "fatal: not a git repository\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noPatternFile }), { state: "failed", reason: "replay_failed", error: "Check the replay worktree's sparse-checkout setup: could not locate the replay worktree's sparse-checkout file", delivered: [], skipped: [] })
  const noReadTree = intercept((args) => args.includes("read-tree"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noReadTree }), { state: "failed", reason: "replay_failed", error: "fatal: no space left on device", delivered: [], skipped: [] })
})

test("a lone commit Desk cannot merge is left local, nothing is pushed, and the checkout stays where it is", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "state.json", "{\"b\":1}\n", "elsewhere state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "state.json", "{\"a\":1}\n", "desk state")
  const before = bare(origin, ["rev-parse", "main"])
  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(outcome.delivered, [])
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["state.json"]])
  assert.deepEqual(outcome.checkout, { state: "behind", reason: "skipped_commits" })
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
})

test("in a Crew workspace only the desk's own folder is merged automatically; binary and shared files stay real conflicts", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  for (const [file, remote, local] of [["desks/ari/tasks/card.md", "remote\n", "local\n"], ["_shared/team.md", "remote\n", "local\n"], ["desks/ari/blob.md", "remote\0\n", "local\0\n"]]) {
    await commit(elsewhere, file, remote, `elsewhere ${file}`)
    await commit(desk, file, local, `desk ${file}`)
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  const outcome = deliver({ root: path.join(desk, "desks", "ari") })
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["_shared/team.md"], ["desks/ari/blob.md"]])
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a card one side deleted and the other changed keeps the changed copy, and two new copies of a log keep both", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  git(elsewhere, ["rm", "-q", "tasks/ship.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere removes the card"])
  await commit(elsewhere, "log.jsonl", "{\"from\":\"b\"}\n", "elsewhere log")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "finished"] }), "desk finishes the card")
  await commit(desk, "log.jsonl", "{\"from\":\"a\"}\n", "desk log")
  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome.skipped, [])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /^- finished$/mu)
  assert.equal(bare(origin, ["show", "main:log.jsonl"]), "{\"from\":\"b\"}\n{\"from\":\"a\"}\n")
  assert.equal(outcome.checkout.state, "caught_up")
})

test("a commit with nothing left to deliver is counted delivered, and one Git will not commit is left local", async () => {
  const { desk } = await mkDiverged()
  git(desk, ["commit", "-q", "--allow-empty", "-m", "desk: empty"])
  const delivered = deliver({ root: desk })
  assert.equal(delivered.delivered.length, 2)
  assert.deepEqual(delivered.skipped, [])

  const again = await mkShared()
  await commit(again.elsewhere, "notes/shared.md", "remote\n", "elsewhere notes")
  git(again.elsewhere, ["push", "-q", "origin", "main"])
  await commit(again.desk, "notes/shared.md", "local\n", "desk notes")
  const refuse = intercept((args) => args.includes("--continue"), () => ({ status: 1, stdout: "", stderr: "error: could not commit\n" }))
  assert.deepEqual(deliver({ root: again.desk, spawnGit: refuse }).skipped.map((skip) => skip.paths), [[]])
})

test("the shared checkout never moves over another session's change or untracked file, and names what is in the way", async () => {
  const { desk } = await mkDiverged()
  await write(desk, "notes/remote.md", "another session's different file\n")
  const untracked = deliver({ root: desk })
  assert.equal(untracked.state, "delivered")
  assert.deepEqual(untracked.checkout, { state: "behind", reason: "local_changes", paths: ["notes/remote.md"] })
  assert.equal(await fs.readFile(path.join(desk, "notes/remote.md"), "utf8"), "another session's different file\n")

  const dirty = await mkShared()
  await commit(dirty.elsewhere, "notes/shared.md", "remote edit\n", "elsewhere edits notes")
  git(dirty.elsewhere, ["push", "-q", "origin", "main"])
  await commit(dirty.desk, "tasks/mine.md", "mine\n", "desk: local change")
  await write(dirty.desk, "notes/shared.md", "mid-edit\n")
  assert.deepEqual(deliver({ root: dirty.desk }).checkout, { state: "behind", reason: "local_changes", paths: ["notes/shared.md"] })
  assert.equal(await fs.readFile(path.join(dirty.desk, "notes/shared.md"), "utf8"), "mid-edit\n")
})

test("the checkout is left alone when its branch moved during delivery, and put back when the branch moves under the catch-up", async () => {
  const { desk } = await mkDiverged()
  const commitDuringPush = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push")) {
      writeFileSync(path.join(desk, "tasks/late.md"), "late\n")
      git(desk, ["add", "--", "tasks/late.md"])
      git(desk, ["commit", "-q", "-m", "late", "--", "tasks/late.md"])
    }
    return result
  }
  assert.deepEqual(deliver({ root: desk, spawnGit: commitDuringPush }).checkout, { state: "behind", reason: "moved" })

  const raced = await mkDiverged()
  const head = git(raced.desk, ["rev-parse", "HEAD"])
  const refuseMove = intercept((args) => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stdout: "", stderr: "fatal: cannot lock ref" }))
  assert.deepEqual(deliver({ root: raced.desk, spawnGit: refuseMove }).checkout, { state: "behind", reason: "moved" })
  assert.equal(git(raced.desk, ["rev-parse", "HEAD"]), head)
  assert.equal(git(raced.desk, ["status", "--porcelain"]), "", "the files match the branch again")
})

test("a change the remote already has is nothing to deliver, and the checkout catches up", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/same.md", "same\n", "elsewhere same")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/same.md", "same\n", "desk same")
  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome, { state: "nothing", delivered: [], skipped: [], checkout: { state: "caught_up" } })
})

test("sync-push asks Git, not a sibling's stale record, before it says the checkout is still behind", async () => {
  const { desk, elsewhere } = await mkShared()
  let said = ""
  const io = { stdout: { write: (line) => { said += line } }, stderr: { write: (line) => { said += line } } }
  const cli = (outcome) => runSyncPushCli({ argv: ["--root", desk], env: process.env, io, runWorker: async () => outcome })
  // A sibling recorded "behind" before another worker moved the checkout up: HEAD already holds the upstream tip.
  updateSyncStatus(desk, process.env, { checkout: { state: "behind", reason: "moved" } })
  assert.equal(await cli({ result: "ok" }), 0, said)
  assert.equal(await cli({ result: "behind", reason: "moved" }), 0, said)
  assert.doesNotMatch(said, /still behind/u)

  await commit(elsewhere, "tasks/later.md", "later\n", "elsewhere later")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  assert.equal(await cli({ result: "ok" }), 1)
  assert.match(said, /checkout is still behind: the checkout changed during sync/u)
})

// ---------------------------------------------------------------------------
// The worker's loop, and what write tools and boot say.
// ---------------------------------------------------------------------------

test("the worker reports an unreadable pending list as unknown, never as nothing to push, and stops a delivery that never finishes", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const unreadable = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 1, stdout: "", stderr: "" }))
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: unreadable, fileProblem() {} }), { result: "blocked", reason: "pending_unreadable", unpushed: null })

  const sha = git(desk, ["rev-parse", "HEAD"]).trim()
  let filed = null
  const stuck = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 0, stdout: `${sha}\n`, stderr: "" }))
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: stuck, fileProblem: (args) => { filed = args } })
  assert.deepEqual(result, { result: "blocked", reason: "push_incomplete", unpushed: 1 })
  assert.equal(filed.reason, "push_incomplete")
  assert.match(filed.fixAttempt, /ran delivery up to 10 rounds/u)

  let reads = 0
  const fadingRead = intercept((args) => args.includes("--cherry-pick"), () => (reads++ < 1 ? { status: 0, stdout: `${sha}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" }))
  const offline = (cmd, args, opts) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "fatal: Could not read from remote repository.\n" } : fadingRead(cmd, args, opts))
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, retryDelaysMs: [], spawnGit: offline, fileProblem: () => assert.fail("not filed") }), { result: "blocked", reason: "unreachable", unpushed: null })
})

test("push workers that run at once deliver each commit once, and every one of them ends well", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  const ends = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], { stdio: ["ignore", "ignore", "pipe"] })
    let said = ""
    child.stderr.on("data", (chunk) => { said += chunk })
    child.on("close", (code) => resolve({ code, said }))
  })))
  assert.deepEqual(ends.map((end) => end.code), [0, 0, 0], JSON.stringify(ends))
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

function logBacklog(desk, count) {
  const base = git(desk, ["rev-parse", "HEAD"]).trim()
  const entries = Array.from({ length: count }, (_, i) => `entry ${i + 1}`)
  const input = entries.map((entry, i) => {
    const text = entries.slice(0, i + 1).join("\n") + "\n"
    return `commit refs/heads/main\ncommitter Test <test@example.com> ${1700000000 + i} +0000\ndata ${entry.length}\n${entry}\n${i ? "" : `from ${base}\n`}M 100644 inline tasks/log.md\ndata ${text.length}\n${text}\n`
  }).join("")
  const imported = spawnSync("git", ["-C", desk, "fast-import", "--quiet"], { input, encoding: "utf8" })
  assert.equal(imported.status, 0, imported.stderr)
  git(desk, ["read-tree", "-m", "-u", base, "HEAD"])
  return entries
}

test("a fresh worker resumes after the published prefix even if main and the writer both moved (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "remote.md", "elsewhere\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const entries = logBacklog(desk, 33)
  const before = await dirtyOtherWork(desk)
  const local = git(desk, ["rev-parse", "HEAD"])
  const first = deliver({ root: desk })
  const count = first.delivered.length
  assert.ok(count > 0 && count < entries.length, `published ${count} of ${entries.length} before yielding`)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), local)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.slice(0, count).join("\n") + "\n")
  assert.deepEqual(await snapshot(desk), before)

  // The first process ended before writing a receipt. The next push loses its race to another machine.
  await commit(desk, "latest.md", "new save\n", "latest")
  let moved = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick")) assert.ok(!first.delivered.includes(args.at(-1)), "already published")
    if (args.includes("push") && !moved) {
      moved = true
      git(elsewhere, ["pull", "-q", "--ff-only"])
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  assert.equal(outcome.result, "ok")
  assert.ok(moved)
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.equal(bare(origin, ["show", "main:latest.md"]), "new save\n")
  assert.deepEqual(await snapshot(desk), before)
  t.diagnostic(`Published ${count} of ${entries.length} before interruption. All ${entries.length} entries and the later save reached main once.`)
})

test("a linear batch cannot claim a later reapplication of the same change (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  requireLinear(origin)
  await commit(elsewhere, "remote.md", "upstream\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  logBacklog(desk, 14)
  const file = "notes/shared.md"
  await commit(desk, file, "changed\n", "apply")
  await commit(desk, file, "shared notes\n", "undo")
  await commit(desk, file, "changed\n", "reapply")
  const last = git(desk, ["rev-parse", "HEAD"]).trim()
  const first = deliver({ root: desk })
  assert.equal(first.more, true)
  assert.equal(bare(origin, ["show", `main:${file}`]), "shared notes\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [last], "even a worker without a receipt must see the reapplication")
  for (const fault of ["bad count", "range failed", "range short", "wrong patch owner"]) {
    const spawnGit = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (args.includes("patch-id") && fault === "wrong patch owner") return { ...result, stdout: result.stdout.replace(last, "0".repeat(last.length)) }
      if (args.at(-1) !== "@{u}..HEAD") return result
      if (args.includes("--count")) return fault === "bad count" ? { ...result, stdout: "unknown\n" } : result
      if (fault === "range failed") return { ...result, status: 128 }
      if (fault === "range short") return { ...result, stdout: result.stdout.replace(`${last}\n`, "") }
      return result
    }
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null, fault)
  }
  for (const step of ["diff-tree", "patch-id", "--left-only", "--right-only"]) {
    let cut = false
    const spawnGit = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (!args.includes(step) || (step.endsWith("-only") && !args.includes("--cherry-mark"))) return result
      cut = true
      const stdout = step === "diff-tree" ? result.stdout.slice(0, result.stdout.lastIndexOf(last)) :
        result.stdout.trimEnd().split("\n").slice(0, -1).join("\n") + "\n"
      return { ...result, stdout }
    }
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null, `${step} lost a whole record`)
    assert.ok(cut)
  }
  const inspected = []
  const watch = (cmd, args, opts) => {
    if (args.includes("patch-id")) inspected.push(...opts.input.split("\n").filter(line => /^[0-9a-f]{40,64}$/u.test(line)))
    return spawnSync(cmd, args, opts)
  }
  const flush = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: watch, fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(await flush(), { result: "ok" })
  t.diagnostic(`Compared ${inspected.length} patch records for ${new Set(inspected).size} distinct saves in the first worker.`)
  assert.equal(inspected.length, new Set(inspected).size, "do not reread the entire published prefix after each fetch")
  assert.deepEqual(await flush(), { result: "ok" })
  const order = subjectsOnOrigin(origin).slice(0, 3).reverse()
  assert.deepEqual(order, ["apply", "undo", "reapply"])
  assert.equal(bare(origin, ["rev-list", "--merges", "main"]), "")
  assert.equal(bare(origin, ["show", `main:${file}`]), "changed\n")
  assert.equal(git(desk, ["show", `HEAD:${file}`]), "changed\n")
  t.diagnostic(`Linear history: ${order.join(", ")}. Both copies contain the final edit.`)
})

test("a fresh queue needs no history of changed files or second patch walk (#3551)", async () => {
  const { desk } = await mkShared()
  logBacklog(desk, 3)
  const spawnGit = (cmd, args, opts) => {
    assert.ok(!args.includes("--raw") && !args.includes("diff-tree") && !args.includes("patch-id"))
    return spawnSync(cmd, args, opts)
  }
  assert.equal(undeliveredCommits({ root: desk, spawnGit, localOnly: true }).length, 3)
})

test("unrelated edits outside the patch cannot hide or manufacture a reapplication (#3551)", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  const body = (first, last) => `${first}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n${last}\n`
  await commit(desk, file, body("a", "x"), "base")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(desk, file, body("b", "x"), "apply")
  await commit(desk, file, body("a", "x"), "undo")
  await commit(desk, file, body("a", "y"), "unrelated context")
  await commit(desk, file, body("b", "y"), "reapply")
  const last = git(desk, ["rev-parse", "HEAD"]).trim()
  // On the other machine the context changed first, so the first application has different blob IDs.
  await commit(elsewhere, file, body("a", "y"), "context first")
  await commit(elsewhere, file, body("b", "y"), "first copy")
  await commit(elsewhere, file, body("a", "y"), "undo copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [last])
  await commit(elsewhere, file, body("b", "y"), "second copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
})

test("a receipt for a second identical hunk never consumes the first, conflicting save (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const file = "shared.txt"
  const block = value => `one\ntwo\nthree\n${value}\nfour\nfive\nsix\n`
  const body = (first, second) => `${block(first)}separator\n${block(second)}`
  await commit(desk, file, body("old", "old"), "seed")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, file, body("remote", "old"), "edit first on remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, file, body("new", "old"), "first location")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, file, body("new", "new"), "second location")
  const second = git(desk, ["rev-parse", "HEAD"]).trim()
  logBacklog(desk, 15)
  const original = git(desk, ["rev-parse", "HEAD"])
  const prefix = deliver({ root: desk })
  assert.equal(prefix.more, true)
  assert.deepEqual(prefix.skipped, [{ commit: first, paths: [file] }])
  assert.ok(prefix.delivered.includes(second))
  assert.ok(undeliveredCommits({ root: desk }).includes(first), "even before the receipt, the first location is not proven")
  updateSyncStatus(desk, process.env, { delivered: prefix.delivered })
  const pending = undeliveredCommits({ root: desk, delivered: prefix.delivered })
  const result = await runPushWorker({ root: desk, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ firstPending: pending.includes(first), result, checkoutPreserved: git(desk, ["rev-parse", "HEAD"]) === original }))
  assert.deepEqual(result, { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.deepEqual(pending, [first, original.trim()])
  assert.equal(git(desk, ["rev-parse", "HEAD"]), original)
  assert.equal(git(desk, ["show", `HEAD:${file}`]), body("new", "new"))
  assert.equal(bare(origin, ["show", `main:${file}`]), body("remote", "new"))
  assert.equal(subjectsOnOrigin(origin).filter(s => s === "second location").length, 1)
})

test("an entire missing pending row cannot authorize checkout or publication (#3551)", async () => {
  const { origin, desk } = await mkDiverged()
  const local = git(desk, ["rev-parse", "HEAD"])
  const remote = bare(origin, ["rev-parse", "main"])
  const cut = intercept(args => args.includes("--cherry-pick"), () => ({ status: 0, stdout: "", stderr: "" }))
  const outcome = deliver({ root: desk, spawnGit: cut })
  assert.equal(outcome.reason, "pending_unreadable", JSON.stringify(outcome))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), local)
  assert.equal(bare(origin, ["rev-parse", "main"]), remote)
  let reads = 0
  const unreadable = intercept(args => args.includes("--cherry-pick"), () => ({ status: ++reads === 1 ? 0 : 128, stdout: "", stderr: "" }))
  assert.equal(undeliveredCommits({ root: desk, spawnGit: unreadable }), null)
  assert.equal(reads, 2, "a failed second read of a moving ref is not an empty queue")
})

test("an empty save alongside a published copy cannot hide a later save (#3551)", async () => {
  const { desk, elsewhere } = await mkShared()
  for (const root of [desk, elsewhere]) {
    git(root, ["commit", "--allow-empty", "-qm", root === desk ? "local empty" : "remote empty"])
    await commit(root, "copied.md", "same\n", root === desk ? "local copy" : "remote copy")
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  await commit(desk, "later.md", "still local\n", "later")
  assert.deepEqual(undeliveredCommits({ root: desk }), [git(desk, ["rev-parse", "HEAD"]).trim()])
})

test("a refused prefix is checked again with the repair in the final save (#3551)", async () => {
  const { origin, desk } = await mkDiverged({ deskFile: "state.txt", deskContent: "incomplete\n" })
  const entries = logBacklog(desk, 15)
  await commit(desk, "state.txt", "complete\n", "repair")
  const checked = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) {
      const candidate = args.at(-1).split(":")[0]
      const state = git(desk, ["show", `${candidate}:state.txt`]).trim()
      checked.push(state)
      if (state !== "complete") return { status: 1, stdout: "", stderr: "cit.context-guard.tree/1\n::error::state.txt: incomplete\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = deliver({ root: desk, spawnGit })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(checked, ["incomplete", "complete"])
  assert.equal(bare(origin, ["show", "main:state.txt"]), "complete\n")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
})

test("a prefix with nothing left to apply cannot replace the unpublished tail (#3551)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(desk, "same.md", "already there\n", "already present")
  await commit(desk, "later.md", "still local\n", "later")
  const tip = git(desk, ["rev-parse", "HEAD"])
  await write(elsewhere, "same.md", "already there\n")
  await write(elsewhere, "extra.md", "upstream\n")
  git(elsewhere, ["add", "same.md", "extra.md"])
  git(elsewhere, ["commit", "-qm", "two files together"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push") && ++pushes <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const prefix = deliver({ root: desk, spawnGit })
  assert.equal(prefix.more, true)
  assert.deepEqual(prefix.delivered, [git(desk, ["rev-parse", "HEAD^"]).trim()])
  assert.equal(git(desk, ["rev-parse", "HEAD"]), tip)
  assert.equal(bare(origin, ["ls-tree", "main", "later.md"]), "")
  assert.equal(deliver({ root: desk, delivered: prefix.delivered }).state, "delivered")
  assert.equal(bare(origin, ["show", "main:later.md"]), "still local\n")
})

test("a fully held window yields to a fresh fetch and is not replayed on each lost push (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  for (let i = 0; i < 3; i++) {
    await commit(elsewhere, `held-${i}.txt`, "remote\n", `remote ${i}`)
    await commit(desk, `held-${i}.txt`, "local\n", `held ${i}`)
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  logBacklog(desk, 2)
  const windows = []
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) windows.push([])
    if (args.includes("--allow-empty-message")) windows.at(-1).push(args.at(-1))
    if (args.includes("push") && ++pushes <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ picksPerFetch: windows.map(w => w.length), pushes, outcome }))
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 3 })
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), "entry 1\nentry 2\n")
  assert.ok(windows.slice(2).every(w => w.length <= 1), "one pick per fresh base after the second rejection")
  const after = windows.slice(2).flat()
  assert.equal(new Set(after).size, after.length, "do not retry a whole held prefix before later pushes")
})

test("a peer publishing the last clean save leaves the held window blocked (#3551)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "held.txt", "upstream\n", "remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "held.txt", "local\n", "unresolved")
  await commit(desk, "clean.md", "ready\n", "local clean")
  let fetches = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch") && ++fetches === 4) {
      writeFileSync(path.join(elsewhere, "clean.md"), "ready\n")
      git(elsewhere, ["add", "clean.md"])
      git(elsewhere, ["commit", "-qm", "peer clean"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    if (args.includes("push")) {
      assert.ok(fetches <= 2, "no retry once only the conflict is left")
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.deepEqual(readSyncStatus({ root: desk, env: process.env }).paths, ["held.txt"])
  assert.equal(bare(origin, ["show", "main:clean.md"]), "ready\n")
  assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
})

test("after two lost races a held save does not force the entire backlog into the next push (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "held.txt", "upstream\n", "remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "held.txt", "local\n", "unresolved")
  const entries = logBacklog(desk, 5)
  const published = []
  const attempts = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) attempts.push(0)
    if (args.includes("--allow-empty-message")) attempts[attempts.length - 1]++
    if (args.includes("push") && attempts.length <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0) published.push(bare(origin, ["show", "main:tasks/log.md"]).trim().split("\n").length)
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
  t.diagnostic(JSON.stringify({ attempts, published }))
  assert.equal(published[0], 1)
  assert.deepEqual(attempts.slice(2, 4), [1, 1], "one held save, a fresh fetch, then one independent save")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.equal(bare(origin, ["show", "main:held.txt"]), "upstream\n")
  assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
})

for (const race of ["prefix", "all", "conflict", "unrelated", "switched", "unverified ancestry"]) test(`the last rejected push is checked against the original branch: ${race} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const entries = logBacklog(desk, 5)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  if (race === "conflict") await commit(desk, "held.txt", "local\n", "held")
  await commit(elsewhere, "held.txt", "upstream\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const pushes = []
  const spawnGit = (cmd, args, opts) => {
    if (race === "unverified ancestry" && pushes.length === 3 && args.includes("--is-ancestor")) return { status: 128, stdout: "", stderr: "unreadable" }
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    if (pushes.length < 3) {
      if (pushes.length === 2 && race !== "unrelated") {
        git(elsewhere, ["fetch", "-q", desk, "main"])
        const peer = race === "prefix" ? `${tip}~3` : tip
        git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer publication", peer])
      } else git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated"])
      git(elsewhere, ["push", "-q", "origin", "main"])
      if (race === "switched" && pushes.length === 2) git(desk, ["checkout", "-q", "-b", "other"])
    }
    const result = spawnSync(cmd, args, opts)
    pushes.push(result.status)
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ race, pushes, outcome }))
  // The first successful retry still uses the one-save window. A new round sends the last two.
  assert.deepEqual(pushes, race === "prefix" ? [1, 1, 1, 0, 0] : [1, 1, 1])
  if (race === "unrelated") {
    assert.deepEqual(outcome, { result: "blocked", reason: "push_rejected", unpushed: 5 })
    return
  }
  if (race === "unverified ancestry") {
    assert.equal(outcome.reason, "push_rejected")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  if (race === "switched") {
    assert.notEqual(outcome.result, "ok")
    assert.equal(git(desk, ["branch", "--show-current"]).trim(), "other")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  if (race === "conflict") {
    assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
    assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
  } else {
    assert.deepEqual(outcome, { result: "ok" })
    assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  }
  assert.equal(bare(origin, ["show", "main:held.txt"]), "upstream\n")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
})

for (const peer of ["merge", "equivalent", "equivalent twice", "equivalent then stalled"]) test(`a smaller queue before the last rejection restarts only the remaining saves: ${peer} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const entries = logBacklog(desk, 6)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "other.md", "elsewhere\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const attempts = []
  let pushes = 0
  let prefixProof
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) attempts.push({ picks: 0 })
    if (args.includes("--allow-empty-message")) attempts.at(-1).picks++
    if (args.includes("push") && ++pushes <= (peer === "equivalent then stalled" ? 6 : 3)) {
      if (pushes === 2) {
        git(elsewhere, ["fetch", "-q", desk, "main"])
        if (peer === "merge") git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer prefix", `${tip}~2`])
        else {
          // A sibling based its linear replay on another writer's commit. Neither the
          // original IDs nor this worker's rejected candidate occur in that history.
          git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "different base"])
          git(elsewhere, ["cherry-pick", `${tip}~6..${tip}~2`])
        }
        const history = new Set(git(elsewhere, ["rev-list", "HEAD"]).trim().split("\n"))
        prefixProof = { original: history.has(git(desk, ["rev-parse", `${tip}~2`]).trim()), candidate: history.has(args.at(-1).split(":")[0]) }
      } else if (pushes === 3 && peer === "equivalent twice") {
        git(elsewhere, ["cherry-pick", `${tip}~2..${tip}`])
      } else git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated move"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("--cherry-pick") && /^[0-9a-f]{40,64}\.\.\./u.test(args.at(-1))) {
      attempts.at(-1).listed = result.stdout.split("\n").filter(Boolean).length
    }
    if (args.includes("push")) attempts.at(-1).push = result.status
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ peer, prefixProof, attempts, outcome }))
  assert.deepEqual(prefixProof, { original: peer === "merge", candidate: false })
  assert.deepEqual(attempts.slice(0, 3).map(a => a.listed), [6, 6, 2])
  assert.deepEqual(attempts.slice(0, 3).map(a => a.push), [1, 1, 1])
  if (peer === "equivalent then stalled") {
    assert.deepEqual(outcome, { result: "blocked", reason: "push_rejected", unpushed: 2 })
    assert.equal(pushes, 5, "only three unsuccessful pushes after the reduction")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.slice(0, 4).join("\n") + "\n")
  } else {
    assert.deepEqual(outcome, { result: "ok" })
    if (peer === "equivalent twice") {
      assert.equal(pushes, 3)
      assert.equal(attempts[3].listed, 0)
    }
    assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
    assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  }
})

for (const winner of ["same", "peer", "plain same", "plain peer", "policy", "lost reply"]) test(`the bare remote changes after advertisement: ${winner} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const plain = winner.startsWith("plain ")
  // An equivalent ancestor outside the replay prevents a merge parent and selects the plain push path.
  if (plain) await commit(desk, "remote.md", "upstream\n", "already published")
  const entries = logBacklog(desk, 5)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "remote.md", "upstream\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  let fetches = 0
  const reports = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetches++
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    const refspec = args.at(-1)
    if (reports.length < 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated"])
      git(elsewhere, ["push", "-q", "origin", "main"])
      // Unknown upstream tip first, then a known tip that isn't an ancestor.
      if (reports.length === 1) git(desk, ["fetch", "-q", elsewhere, "main"])
    } else if (reports.length === 2) {
      if (winner === "policy") {
        mkdirSync(path.join(origin, "hooks"), { recursive: true })
        writeFileSync(path.join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho '[remote rejected] (incorrect old value provided)' >&2\nexit 1\n", { mode: 0o755 })
      } else {
        const expected = bare(origin, ["rev-parse", "main"]).trim()
        if (winner.endsWith("peer")) {
          git(elsewhere, ["fetch", "-q", desk, "main"])
          git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer prefix", `${tip}~3`])
          git(elsewhere, ["push", "-q", "origin", "HEAD:refs/heads/winner"])
        } else bare(origin, ["fetch", "-q", desk, `${refspec.split(":")[0]}:refs/heads/winner`])
        // pre-push runs after the server advertises its tip but before it updates the ref.
        mkdirSync(path.join(desk, ".git", "hooks"), { recursive: true })
        writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh
read src candidate dst old
if test "$old" = "${expected}"; then
  git --git-dir="$2" update-ref "$dst" refs/heads/winner "$old"
fi
`, { mode: 0o755 })
      }
    }
    const result = spawnSync(cmd, args, opts)
    const report = plain ? result.stderr.split("\n").find(line => line.startsWith(" ! [")) :
      result.stdout.split("\n").find(line => line.startsWith(`!\t${refspec}\t`))?.split("\t")[2]
    const lock = /cannot lock ref 'refs\/heads\/main': is at ([0-9a-f]+) but expected [0-9a-f]+/u.exec(result.stderr)
    reports.push({ status: result.status, fetches, porcelain: args.includes("--porcelain"), moved: !!lock, same: lock?.[1] === refspec.split(":")[0],
      reason: ["fetch first", "non-fast-forward", "failed to update ref", "incorrect old value provided", "pre-receive hook declined"].find(reason => report?.endsWith(`(${reason})`)) })
    if (winner === "lost reply" && reports.length === 3) return { ...result, status: 128, stderr: "fatal: Could not read from remote repository.\n" }
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ winner, reports, fetches, outcome }))
  assert.deepEqual(reports.slice(0, 2).map(r => r.reason), ["fetch first", "non-fast-forward"])
  if (winner === "policy" || winner === "lost reply") {
    assert.equal(fetches, 3)
    assert.equal(outcome.result, "blocked")
    assert.equal(outcome.reason, winner === "policy" ? "push_rejected" : "unreachable")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  assert.equal(reports[2].moved, true)
  assert.equal(reports[2].same, winner.endsWith("same"))
  assert.equal(reports[2].porcelain, !plain)
  assert.equal(reports[3]?.fetches, 4, "fetch before retrying, not a local-hook retry from the candidate")
  assert.ok(fetches > 3)
  assert.deepEqual(outcome, { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
})

test("another worker installing the same merge just before update-ref is a clean delivery (#3247)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  // Stop the publisher's checkout at the boundary where the other two workers see its merge.
  const branchUpdate = args => args.includes("update-ref") && args.includes("-m")
  const published = deliver({ root: desk, spawnGit: intercept(branchUpdate, () => ({ status: 1, stderr: "branch busy" })) })
  assert.equal(published.state, "delivered")
  assert.equal(published.checkout.state, "behind")
  const target = bare(origin, ["rev-parse", "main"])
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  let lost
  const spawnGit = (cmd, args, opts) => {
    if (!branchUpdate(args)) return spawnSync(cmd, args, opts)
    const sibling = spawnSync(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], { encoding: "utf8" })
    assert.equal(sibling.status, 0, sibling.stderr)
    const moved = spawnSync(cmd, args, opts)
    lost = moved.status
    return moved
  }
  let text = ""
  const stream = { write(line) { text += line } }
  const code = await runSyncPushCli({
    argv: ["--root", desk, "--debounce-ms", "0"], io: { stdout: stream, stderr: stream },
    runWorker: options => runPushWorker({ ...options, spawnGit, fileProblem: () => assert.fail("must not file") }),
  })
  assert.ok(lost > 0, "Git refused the second worker's branch update")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), target)
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(code, 0, text)
  assert.match(text, /up to date/u)
  assert.notEqual(readSyncStatus({ root: desk, env: process.env }).checkout?.state, "behind")
})

for (const [step, race] of [
  ["merge-base", "early draft"],
  ["read-tree", "index busy"],
  ["update-ref", "dirty"],
  ["update-ref", "branch switch"],
  ["update-ref", "later fetch"],
  ["update-ref", "unreadable"],
]) test(`concurrent checkout readback: ${race} (#3247)`, async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "first delivery\n", "first delivery")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  const target = git(desk, ["rev-parse", "origin/main"])
  if (race === "later fetch") {
    await commit(elsewhere, "notes/shared.md", "later delivery\n", "later delivery")
    git(elsewhere, ["push", "-q"])
  }
  let installed = false
  const spawnGit = (cmd, args, opts) => {
    if (!installed && args.includes(step)) {
      installed = true
      assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
      if (race === "index busy") return { status: 128, stderr: "fatal: Unable to create index.lock" }
      if (race === "early draft") writeFileSync(path.join(desk, "another.md"), "untracked\n")
      if (race === "branch switch") git(desk, ["checkout", "-qb", "other", "--track", "origin/main"])
      if (race === "later fetch") git(desk, ["fetch", "-q"])
      if (race === "dirty") {
        writeFileSync(path.join(desk, "notes/shared.md"), "staged\n")
        git(desk, ["add", "notes/shared.md"])
        writeFileSync(path.join(desk, "notes/shared.md"), "draft\n")
        writeFileSync(path.join(desk, "another.md"), "untracked\n")
      }
    }
    const answer = spawnSync(cmd, args, opts)
    if (race === "unreadable" && installed && args.includes("status")) answer.error = { code: "ETIMEDOUT" }
    return answer
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.ok(installed)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), target)
  assert.equal(result.state, race === "index busy" ? "current" : "behind")
  if (race === "dirty") {
    assert.equal(git(desk, ["show", ":notes/shared.md"]), "staged\n")
    assert.equal(await fs.readFile(path.join(desk, "notes/shared.md"), "utf8"), "draft\n")
    assert.equal(await fs.readFile(path.join(desk, "another.md"), "utf8"), "untracked\n")
  } else if (race === "early draft") assert.equal(git(desk, ["status", "--porcelain"]), "?? another.md\n")
  else assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("a worker whose sibling moves the checkout to the same commit first finds it current and ends well", async () => {
  // The interleaving concurrent push workers can hit: both workers read the same branch and move the files, then the sibling's
  // compare-and-swap lands first, so this worker's own is refused while the branch already points where it was going.
  const siblingFirst = (root) => (cmd, args, opts) => {
    if (args.includes("update-ref") && args.includes("-m")) {
      const [target, head] = args.slice(-2)
      git(root, ["update-ref", "-m", "sibling worker catches up", "HEAD", target, head])
    }
    return spawnSync(cmd, args, opts)
  }
  const { origin, desk } = await mkDiverged()
  assert.deepEqual(deliver({ root: desk, spawnGit: siblingFirst(desk) }).checkout, { state: "current" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")

  const again = await mkDiverged()
  let said = ""
  const io = { stdout: { write: () => {} }, stderr: { write: (line) => { said += line } } }
  const runWorker = (options) => runPushWorker({ ...options, clock: instantClock, spawnGit: siblingFirst(again.desk), fileProblem: () => assert.fail("not filed") })
  assert.equal(await runSyncPushCli({ argv: ["--root", again.desk, "--debounce-ms", "0"], env: process.env, io, runWorker }), 0, said)
  assert.notEqual(readSyncStatus({ root: again.desk, env: process.env }).checkout?.state, "behind")
  assert.equal(git(again.desk, ["rev-parse", "HEAD"]), bare(again.origin, ["rev-parse", "main"]))
})

test("sync delivers waiting saves without querying the shared file monitor in the private replay (#3486)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  const monitor = path.join(desk, ".git", "monitor").replaceAll("\\", "/")
  writeFileSync(monitor, `#!/bin/sh
if test -f .git; then echo replay >> "$0.calls"; else echo shared >> "$0.calls"; fi
exit 1
`, { mode: 0o755 })
  git(desk, ["config", "core.fsmonitor", monitor])
  const before = await dirtyOtherWork(desk)
  const reports = []
  const result = await runPushWorker({ root: desk, clock: instantClock, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "ok" }, reports.join("\n"))
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  const notes = bare(origin, ["show", "main:notes/remote.md"])
  assert.match(notes, /^remote$/mu)
  assert.match(notes, /^local$/mu)
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["config", "core.fsmonitor"]).trim(), monitor)
  const calls = await fs.readFile(`${monitor}.calls`, "utf8")
  assert.match(calls, /^shared$/mu)
  assert.doesNotMatch(calls, /^replay$/mu)
})

test("both saves reach the remote once when a private pick times out with changes staged (#3454)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  const before = await dirtyOtherWork(desk)
  let attempts = 0
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) pushes++
    if (args.includes("cherry-pick") && args.at(-1) === local && ++attempts === 1) {
      // Leave Git's real index as it can be when the deadline falls between applying the patch and committing it.
      const staged = spawnSync(cmd, [...args.slice(0, -1), "--no-commit", local], opts)
      assert.equal(staged.status, 0, staged.stderr)
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const reports = []
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "ok" }, reports.join("\n"))
  assert.deepEqual(reports, [])
  assert.equal(attempts, 2)
  assert.equal(pushes, 1)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["show", "main:tasks/more.md"]), "more\n")
  assert.equal(bare(origin, ["show", "main:notes/remote.md"]), "remote\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

for (const phase of ["apply", "continue", "skip", "abort"]) test(`the sync report identifies a timeout during ${phase} without naming the save (#3486)`, async () => {
  const root = await mkTempRoot("desk-replay-phase-")
  const local = "a".repeat(40)
  const upstream = "b".repeat(40)
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
  let timeouts = 0
  const spawnGit = (cmd, args) => {
    assert.equal(cmd, "git")
    if (args.includes("push")) assert.fail("no push from an interrupted replay")
    if (args.includes("remote") || args.includes("branch.main.remote")) return ok("origin")
    if (args.includes("symbolic-ref")) return ok("main")
    if (args.includes("branch.main.merge")) return ok("refs/heads/main")
    if (args.includes("rev-list")) return ok(args.includes("--count") ? "1\n" : `${local}\n`)
    if (args.includes("rev-parse")) {
      if (args.includes("@{u}")) return ok("refs/remotes/origin/main")
      if (args.includes("--show-toplevel")) return ok(root)
      if (args.includes("--show-prefix")) return ok()
      if (args.includes("info/sparse-checkout")) return ok(path.join(root, "sparse-checkout"))
      return ok(args.includes("refs/remotes/origin/main") ? upstream : local)
    }
    if (args.includes("merge-base")) return { status: 1 }
    if (args.includes("show")) return ok("1\n")
    if (args.includes("diff-tree")) return ok(`${local}\0note.md\0/END\n`)
    if (args.includes("--cached")) return { status: phase === "skip" ? 0 : 1 }
    if (!args.includes("cherry-pick")) return ok()
    if (args.at(-1) !== (phase === "apply" ? local : `--${phase}`)) return { status: 1 }
    timeouts++
    return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stderr: `fatal: bad object ${local}` }
  }
  const reports = []
  const result = await runPushWorker({ root, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 1 })
  assert.equal(timeouts, 2)
  assert.deepEqual(reports, [`replay_failed: ${phase}: git cherry-pick failed (ETIMEDOUT, signal SIGTERM, retried once): fatal: bad object <oid>`])
})

test("a second timeout anywhere in the same replay leaves the entire batch pending (#3454)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const reports = []
  const steps = ["--continue", "--skip"]
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) assert.fail("no push from an interrupted replay")
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("cherry-pick") || args.at(-1) !== steps[0]) return result
    assert.equal(result.status, 0, result.stderr)
    // Git may have advanced HEAD before losing its reply, or exited zero as the timer fired.
    const step = steps.shift()
    return { ...result, error: { code: "ETIMEDOUT" }, ...(step === "--continue" ? { status: null, signal: "SIGTERM" } : {}) }
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 3 })
  assert.deepEqual(steps, [])
  assert.equal(reports.length, 1)
  assert.match(reports[0], /replay_failed: skip \(first timeout: continue\): git cherry-pick exited 0 .*ETIMEDOUT.*retried once/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

test("a refused pick with no operation to clean up leaves earlier saves pending", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") && args.at(-1) === pending.at(-1)) return { status: 1, stderr: "pick refused" }
    if (args.includes("--skip") || args.includes("--abort") || args.includes("push")) assert.fail("no pick to finish or publish")
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /git cherry-pick exited 1.*pick refused/u)
  const unreadable = (cmd, args, opts) => args.includes("CHERRY_PICK_HEAD")
    ? { status: 0, stdout: `${pending.at(-1)}\n`, error: { code: "ETIMEDOUT" } }
    : spawnGit(cmd, args, opts)
  assert.match(deliver({ root: desk, spawnGit: unreadable }).error, /CHERRY_PICK_HEAD.*ETIMEDOUT/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
})

test("a timeout aborting a conflict on the retry cannot publish earlier saves (#3454)", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "state.json", "local\n", "local state")
  await commit(elsewhere, "state.json", "remote\n", "remote state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const steps = [first, "--abort"]
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") && args.at(-1) === steps[0]) {
      steps.shift()
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.deepEqual(steps, [])
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /^abort \(first timeout: apply\): git cherry-pick failed .*ETIMEDOUT.*retried once/u)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

test("an empty Crew save cannot hide a failed abort after a timeout (#3454)", async () => {
  const desk = await mkTempRoot("desk-deliver-empty-")
  git(desk, ["init", "-q"])
  git(desk, ["config", "user.name", "Test"])
  git(desk, ["config", "user.email", "test@example.com"])
  for (const subject of ["base", "empty"]) git(desk, ["commit", "-qm", subject, "--allow-empty"])
  const [commit, onto] = git(desk, ["rev-list", "HEAD"]).trim().split("\n")
  let aborts = 0
  const spawnGit = intercept(args => args.includes("cherry-pick") && args.includes("--abort"), () => ++aborts === 1
    ? { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    : { status: 1, stderr: "error: cannot abort" })
  const paths = deliveryPaths({ root: desk, env: process.env })
  const run = runner(spawnGit, desk)
  try {
    const result = replay({ git: run, spawnGit, paths, onto, commits: [commit], prefix: "", unread: [], originalObjects: true, recordSource: true })
    assert.equal(aborts, 2)
    assert.match(result.error, /git cherry-pick exited 1.*retried once.*cannot abort/u)
  } finally {
    removeWorktree(run, paths)
  }
})

test("a private pick refused by Git runs again only after that index lock is gone", async (t) => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  let tries = 0
  let release = false
  const locale = process.env.LC_ALL
  t.after(() => { if (locale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = locale })
  process.env.LC_ALL = "de_DE.UTF-8"
  const contend = (cmd, args, opts) => {
    if (!args.includes("cherry-pick") || args.at(-1) !== local || ++tries > 1) return spawnSync(cmd, args, opts)
    assert.equal(opts.env.LC_ALL, "C")
    const lock = path.join(git(args[1], ["rev-parse", "--absolute-git-dir"]).trim(), "index.lock")
    writeFileSync(lock, "", { flag: "wx" })
    try {
      const result = spawnSync(cmd, args, opts)
      assert.notEqual(result.status, 0)
      return result
    } finally {
      if (release) unlinkSync(lock)
    }
  }
  const run = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: contend, fileProblem() {} })
  assert.deepEqual(await run(), { result: "blocked", reason: "replay_failed", unpushed: 2 })
  assert.equal(tries, 1)
  assert.equal(bare(origin, ["log", "-1", "--format=%s", "main"]).trim(), "elsewhere: remote change")
  release = true
  tries = 0
  assert.deepEqual(await run(), { result: "ok" })
  assert.equal(tries, 2)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

// Workers replaying the same commits write identical objects to one store; on Windows the one that loses the race to finalize an object is
// refused while the winner's copy lands whole (#3043). Such a step runs again; a refusal whose object never landed, or that keeps coming, stops.
test("a replay step that lost the race to write an object another worker wrote runs again, and a write that stays refused stops", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  const store = git(desk, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trim()
  const refusal = (oid) => ({ status: 128, stdout: "", stderr: `error: unable to write file ${path.join(store, oid.slice(0, 2), oid.slice(2))}: Permission denied\nfatal: cherry-pick failed\n` })
  const before = bare(origin, ["rev-parse", "main"])
  const steps = {
    pick: (args) => args.includes("cherry-pick") && args.at(-1) === local,
    add: (args) => args.includes("add") && args.includes("--sparse"),
    continue: (args) => args.includes("cherry-pick") && args.at(-1) === "--continue",
    merge: (args) => args.includes("commit-tree"),
  }

  for (const [step, oid, refusals, outcome] of [
    ["pick", "0".repeat(40), 1, { result: "blocked", reason: "replay_failed", unpushed: 2 }],
    ["pick", local, 6, { result: "blocked", reason: "replay_failed", unpushed: 2 }],
  ]) {
    let tries = 0
    const refuse = (cmd, args, opts) => (steps[step](args) && ++tries ? refusal(oid) : spawnSync(cmd, args, opts))
    assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: refuse, fileProblem() {} }), outcome)
    assert.equal(tries, refusals, "a missing object is never retried, and a landed one only a bounded number of times")
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
    assert.match(readSyncStatus({ root: desk, env: process.env }).error, /git cherry-pick exited 128.*unable to write file/u)
  }

  const raced = new Set()
  const loseOnce = (cmd, args, opts) => {
    const step = Object.keys(steps).find((name) => steps[name](args))
    if (step && !raced.has(step)) {
      raced.add(step)
      return refusal(local)
    }
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: loseOnce, fileProblem() {} }), { result: "ok" })
  assert.deepEqual([...raced].sort(), ["add", "continue", "merge", "pick"])
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("a failed Git pick is not a content conflict and never publishes a partial replay", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const before = bare(origin, ["rev-parse", "main"])
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  for (const step of [local, "--continue", "--skip"]) {
    const refuse = intercept(args => args.includes("cherry-pick") && args.at(-1) === step,
      () => ({ status: 128, stdout: "", stderr: "fatal: unable to create '/Users/alice/desk/index.lock': Permission denied\n" }))
    const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: refuse, fileProblem() {} })
    assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 3 }, step)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), local)
    const status = readSyncStatus({ root: desk, env: process.env })
    assert.match(status.error, /git cherry-pick exited 128.*Permission denied/u)
    assert.doesNotMatch(status.error, /alice/u)
    assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  }
})

test("workers with another time zone and clock rebuild the same commits as the same ids", async (t) => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "conflicts")
  await commit(desk, "tasks/b.md", "b\n", "applies")
  git(desk, ["fetch", "-q"])
  const onto = git(desk, ["rev-parse", "origin/main"]).trim()
  const commits = undeliveredCommits({ root: desk })
  const build = (pid, mergeHead) => replay({ git: runner(spawnSync, desk), spawnGit: spawnSync, paths: deliveryPaths({ root: desk, env: process.env, pid }), onto, commits, prefix: "", unread: [], mergeHead })
  const first = build(1)
  const merged = build(2, commits.at(-1))
  assert.deepEqual(first.skipped, [])
  assert.equal(git(desk, ["rev-parse", `${merged.head}^2`]).trim(), commits.at(-1))
  const zone = process.env.TZ
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })
  process.env.TZ = "Asia/Tokyo"
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(build(3).head, first.head)
  assert.equal(build(4, commits.at(-1)).head, merged.head)
})

test("a remote that accepts only known committer emails takes a rebuilt save, whose author and committer are the person saving", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  const saver = "saver@example.com"
  git(desk, ["config", "user.email", saver])
  git(desk, ["config", "user.name", "Saver"])
  const known = [saver, git(elsewhere, ["config", "user.email"]).trim()]
  const hook = path.join(origin, "hooks", "pre-receive")
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  for email in $(git log --format=%ce "$new" --not --all); do
    case "$email" in ${known.join("|")}) ;; *) echo "unknown committer $email" >&2; exit 1 ;; esac
  done
done
`, { mode: 0o755 })
  // The rule is live: a committer it does not know is refused.
  await commit(elsewhere, "notes/remote.md", "advance\n", "advance base")
  const stranger = spawnSync("git", ["-C", elsewhere, "-c", "user.email=desk@localhost", "commit", "-q", "--allow-empty", "-m", "stranger"], { encoding: "utf8" })
  assert.equal(stranger.status, 0, stranger.stderr)
  assert.match(spawnSync("git", ["-C", elsewhere, "push", "-q", "origin", "main"], { encoding: "utf8" }).stderr, /unknown committer desk@localhost/u)
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  git(elsewhere, ["push", "-q", "origin", "main"])

  // Replayed onto the remote's new commit.
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.equal(bare(origin, ["log", "-1", "--format=%s %an %ae %cn %ce", "main^2"]).trim(), `desk: save Saver ${saver} Saver ${saver}`)
  assert.equal(bare(origin, ["log", "-1", "--format=%an %ae %cn %ce", "main"]).trim(), `Saver ${saver} Saver ${saver}`)
})

test("a rebuilt commit whose sources' dates Git cannot read is still delivered, and its pull request's receipt says so", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  await enablePullRequests(shared)
  await commit(elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const noDates = (cmd, args, opts) => (args.some((arg) => String(arg).startsWith("--format=%ct")) ? { status: 128, stdout: "", stderr: "read failed" } : server.spawnGit(cmd, args, opts))
  const result = deliver({ root: desk, spawnGit: noDates, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(result.publication.date_unread, /git show.*read failed/u)
  assert.ok(subjectsOnOrigin(origin).includes("desk: save"))
})

test("a fetch that loses a loose object to a sibling finishes before another worker can see a block (#3312)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const oid = bare(origin, ["rev-parse", "main:tasks/ship.md"]).trim()
  const object = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`
  const before = git(desk, ["rev-parse", "@{u}"])
  let fetches = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch") && ++fetches === 1) {
      // The sibling has unpacked the object, but has not advanced the tracking ref. Only another fetch can give us the new tip.
      git(desk, ["-c", "fetch.unpackLimit=100", "fetch", "-q", "--no-tags", "--refmap=", "origin", "refs/heads/main"])
      assert.equal(git(desk, ["rev-parse", "@{u}"]), before)
      assert.ok(existsSync(path.join(desk, object)))
      return { status: 128, stderr: `error: unable to write file ${object}: Permission denied\nfatal: failed to write object\nfatal: unpack-objects failed\n` }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, retryDelaysMs: [], spawnGit, fileProblem: () => assert.fail("not filed") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(fetches, 2)
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(bare(origin, ["show", "main:tasks/b.md"]), "b\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("fetch refuses missing, unreadable and unrelated objects and reports the retry's own failure (#3312)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const before = bare(origin, ["rev-parse", "main"]).trim()
  await commit(desk, "tasks/b.md", "b\n", "local")
  const object = `.git/objects/${before.slice(0, 2)}/${before.slice(2)}`
  const broken = `.git/objects/ab/${"1".repeat(38)}`
  await write(desk, broken, "not a Git object")
  const deny = file => `error: unable to write file ${file}: Permission denied`
  for (const [first, second, layout] of [
    [deny(`.git/objects/ab/${"0".repeat(38)}`)],
    [deny(broken)],
    [deny(path.join(elsewhere, object))],
    [deny(".git/index")],
    [`error: unable to write file ${object}: No space left on device`],
    [deny(object), undefined, { status: 128, stderr: "fatal: not a git repository" }],
    [deny(object), deny(object)],
    [deny(object), "fatal: Authentication failed"],
  ]) {
    let fetches = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("fetch")) return { status: 128, stderr: ++fetches === 1 ? first : second }
      if (layout && args.includes("--git-path") && args.at(-1) === "objects") return layout
      return spawnSync(cmd, args, opts)
    }
    const outcome = deliver({ root: path.join(desk, "tasks"), spawnGit })
    assert.equal(outcome.state, "failed")
    assert.equal(outcome.reason, second === "fatal: Authentication failed" ? "auth_failed" : "fetch_failed")
    assert.equal(outcome.error, second ?? first)
    assert.equal(fetches, second ? 2 : 1, first)
  }
  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), before)
})

test("an incomplete fetch after an object race cannot publish from a stale tracking ref (#3312)", async (t) => {
  const { origin, desk } = await mkDiverged()
  const tip = bare(origin, ["rev-parse", "main"]).trim()
  const object = `.git/objects/${tip.slice(0, 2)}/${tip.slice(2)}`
  const lock = path.join(desk, ".git", "refs", "remotes", "origin", "main.lock")
  git(desk, ["-c", "fetch.unpackLimit=100", "fetch", "-q", "--no-tags", "--refmap=", "origin", "refs/heads/main"])
  assert.ok(existsSync(path.join(desk, object)))
  assert.ok(!existsSync(lock))
  assert.notEqual(git(desk, ["rev-parse", "@{u}"]).trim(), tip)
  for (const [name, retry, reason] of [
    ["ref permission denied", { status: 1, stderr: `error: cannot lock ref 'refs/remotes/origin/main': Unable to create '${lock}': Permission denied` }, "fetch_failed"],
    ["zero exit after timeout", { status: 0, error: { code: "ETIMEDOUT" } }, "deadline"],
    ["zero exit with a signal", { status: 0, signal: "SIGTERM" }, "fetch_failed"],
  ]) await t.test(name, () => {
    let fetches = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("fetch")) return ++fetches === 1 ? { status: 128, stderr: `error: unable to write file ${object}: Permission denied` } : retry
      if (args.includes("push")) assert.fail("attempted to publish from the stale tracking ref")
      return spawnSync(cmd, args, opts)
    }
    const outcome = deliver({ root: desk, spawnGit })
    assert.equal(fetches, 2)
    assert.equal(outcome.state, "failed")
    assert.equal(outcome.reason, reason)
    if (retry.stderr) assert.equal(outcome.error, retry.stderr)
  })
})

test("a fetch that loses the tracking branch to another worker's fetch uses what that one fetched, once its lock file is gone", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  const lockFile = path.join(desk, ".git", "refs", "remotes", "origin", "main.lock")
  const refusal = (why) => intercept((args) => args.includes("fetch"), () => ({ status: 1, stdout: "", stderr: `error: cannot lock ref 'refs/remotes/origin/main': ${why}` }))
  const held = refusal(`Unable to create '${lockFile}': File exists.`)

  // A Git that crashed left its lock file: every look finds it, and the failure names it.
  writeFileSync(lockFile, "")
  let looks = 0
  const crashed = deliver({ root: desk, spawnGit: held, publicationClock: { now: Date.now, sleep: () => { looks += 1 } } })
  assert.equal(crashed.reason, "fetch_failed")
  assert.ok(crashed.error.includes(lockFile), crashed.error)
  assert.equal(looks, 2)

  // Another worker's fetch finishes while this one looks.
  assert.equal(deliver({ root: desk, spawnGit: held, publicationClock: { now: Date.now, sleep: () => unlinkSync(lockFile) } }).state, "delivered")
  await commit(desk, "tasks/more.md", "saved\n", "desk: save more")
  assert.equal(deliver({ root: desk, spawnGit: refusal("is at 1 but expected 2") }).state, "delivered")
  assert.deepEqual(subjectsOnOrigin(origin).slice(0, 2), ["desk: save more", "desk: save"])
})

test("a delivery clears the worktrees of push workers that ended, and leaves a running one's alone", async () => {
  const { desk } = await mkShared()
  const env = process.env
  const ended = spawnSync(process.execPath, ["-e", ""]).pid
  const left = deliveryPaths({ root: desk, env, pid: ended })
  const running = deliveryPaths({ root: desk, env, pid: process.ppid })
  for (const dir of [left.tree, left.scratch, running.tree]) mkdirSync(dir, { recursive: true })
  assert.equal(deliver({ root: desk, env }).state, "nothing")
  assert.deepEqual([left.tree, left.scratch, running.tree].map((dir) => existsSync(dir)), [false, false, true])
})

test("a commit made just after the worker's last check, is still pushed", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  let injected = false
  const lateCommit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!injected && args.includes("--cherry-pick") && result.stdout.trim() === "") {
      injected = true
      writeFileSync(path.join(desk, "tasks/late.md"), "late\n")
      git(desk, ["add", "--", "tasks/late.md"])
      git(desk, ["commit", "-q", "-m", "late", "--", "tasks/late.md"])
    }
    return result
  }
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: lateCommit }), { result: "ok" })
  assert.equal(injected, true)
  assert.equal(bare(origin, ["log", "-1", "--format=%s", "main"]).trim(), "late")
})

test("a write tool's note says the work is only local, how much and why, while the last push is blocked", async () => {
  const { desk } = await mkShared()
  const note = "Desk committed this card and is pushing it in the background."
  assert.deepEqual(deskPushNote({ root: desk, note }), { desk_note: note })
  updateSyncStatus(desk, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  assert.deepEqual(deskPushNote({ root: desk, note }), { desk_note: note }, "a stale record with nothing local says nothing")
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  const blocked = deskPushNote({ root: desk, note })
  assert.equal(blocked.desk_unpushed, 2)
  assert.equal(blocked.desk_push_blocked, "auth_failed")
  assert.match(blocked.desk_note, /not on the remote yet: the last push failed because the remote refused this machine's credentials, so 2 local Desk commit\(s\) are only on this machine; to look further, call desk_status.*friction_add with \{"error_code":"desk_push_blocked"\}/u)
  assert.doesNotMatch(blocked.desk_note, /pushing it in the background/u)
  updateSyncStatus(desk, process.env, { blocked: true, reason: null, paths: "state.json" })
  assert.equal(deskPushNote({ root: desk, note }).desk_push_blocked, null)
  updateSyncStatus(desk, process.env, { reason: "conflict", paths: ["state.json"] })
  assert.match(deskPushNote({ root: desk, note }).desk_note, /could not resolve on its own: state\.json/u)
  assert.equal(deskPushNote({ root: desk, note, spawnGit: () => { throw new Error("boom") } }).desk_note, note)
  assert.equal(deskPushNote({ root: desk, note, spawnGit: () => ({ status: 1, stdout: "", stderr: "" }) }).desk_note, note)
})

test("desk_save's reply says its commit is only local, never that it is pushing, while the push is blocked", async () => {
  const { desk } = await mkShared()
  updateSyncStatus(desk, process.env, { blocked: true, reason: "unreachable", paths: [] })
  const result = await desk_save({ deskRoot: desk, input: { files: [{ path: "tasks/notes.md", content: "notes\n" }], message: "save notes" }, schedulePush: () => {} })
  assert.equal(result.desk_pushed, false)
  assert.equal(result.desk_unpushed, 1)
  assert.match(result.desk_note, /^desk: push: Desk committed this, but it is not on the remote yet: the last push failed because the remote could not be reached/u)
})

test("boot starts delivery for local commits unless the remote cannot be used, and says how many and why", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const started = []
  const scheduleDelivery = (args) => started.push(args)
  const ok = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })
  assert.deepEqual(ok.unpushed, { count: 1, delivering: true, reason: null, paths: [] })
  assert.deepEqual(started.map((args) => args.debounceMs), [0])

  updateSyncStatus(desk, process.env, { blocked: true, reason: "conflict", paths: ["state.json"], delivered: "not a list" })
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: "conflict", paths: ["state.json"] })
  updateSyncStatus(desk, process.env, { blocked: true, reason: undefined, paths: "x", delivered: [] })
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: null, paths: [] })
  updateSyncStatus(desk, process.env, { blocked: false, fetchedAt: 0 })

  git(desk, ["remote", "set-url", "origin", path.join(desk, "no-such-origin")])
  const offline = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery, fileProblem: () => ({ file: "none" }) })
  assert.equal(offline.state, "unresolved")
  assert.deepEqual(offline.unpushed, { count: 1, delivering: false, reason: offline.cause, paths: [] })
  assert.ok(["unreachable", "auth_failed"].includes(offline.cause), offline.cause)
  assert.match(offline.diagnostic, /the remote cannot be used from this machine right now/u)
  assert.equal(started.length, 3, "nothing is started while the remote cannot be used")
})

test("a delivery keeps the delivered entries another writer records while it pushes", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  let injected = false
  let delivering = false
  // Inside the delivery, after the loop's read: the remote-tracking ref has moved, then another writer's entry lands and
  // the checkout is reported behind, so the delivered list is kept (a followed checkout clears it) and the loop writes its union.
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref") && !args.includes("HEAD")) delivering = true
    if (delivering && !injected && args.includes("rev-parse") && args.includes("HEAD")) {
      injected = true
      updateSyncStatus(desk, process.env, (current) => ({ delivered: [...(Array.isArray(current.delivered) ? current.delivered : []), "other-writer-entry"] }))
      return { status: 0, stdout: `${"0".repeat(40)}\n`, stderr: "" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(await runPushWorker({ root: desk, env: process.env, clock: instantClock, spawnGit, fileProblem: () => {} }), { result: "ok" })
  const delivered = readSyncStatus({ root: desk, env: process.env }).delivered
  assert.ok(delivered.includes("other-writer-entry"), JSON.stringify(delivered))
  assert.equal(delivered.length, 3, "the two pushed commits and the other writer's entry, each once")
})

test("boot asks the worker to verify an unreadable pending list without claiming a count", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const unreadable = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 1, stdout: "", stderr: "" }))
  const started = []
  const result = await syncWorkspace({ root: desk, env: process.env, spawnGit: unreadable, scheduleDelivery: request => started.push(request.root) })
  assert.deepEqual(started, [desk])
  assert.equal("unpushed" in result, false)
})

// A commit made while the fetch runs (after deliver captured its head) must not be acknowledged as delivered (#567).
async function mkArrivingCommit() {
  const shared = await mkShared()
  await commit(shared.desk, "tasks/before.md", "before\n", "before fetch")
  const captured = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  let arrived = null
  const spawnGit = (command, args, options) => {
    if (args.includes("fetch") && arrived === null) {
      writeFileSync(path.join(shared.desk, "tasks/during.md"), "during\n")
      git(shared.desk, ["add", "--", "tasks/during.md"])
      git(shared.desk, ["commit", "-q", "-m", "during fetch", "--", "tasks/during.md"])
      arrived = git(shared.desk, ["rev-parse", "HEAD"]).trim()
    }
    return spawnSync(command, args, options)
  }
  return { ...shared, captured, spawnGit, arrived: () => arrived }
}

test("deliver acknowledges only the commits inside its captured head when a commit arrives during the fetch", async () => {
  const { origin, desk, captured, spawnGit, arrived } = await mkArrivingCommit()

  const result = deliver({ root: desk, spawnGit })

  assert.equal(result.state, "delivered")
  assert.deepEqual(result.delivered, [captured])
  assert.ok(!result.delivered.includes(arrived()))
  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), captured)
  assert.deepEqual(undeliveredCommits({ root: desk, delivered: result.delivered }), [arrived()], "the arriving commit is still owed")
})

test("the push worker delivers a commit that arrived during the fetch on its next run instead of suppressing it", async () => {
  const { origin, desk, spawnGit, arrived } = await mkArrivingCommit()
  const options = { root: desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, spawnGit }

  await runPushWorker(options)
  await runPushWorker(options)

  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), arrived())
  assert.equal(bare(origin, ["show", "main:tasks/during.md"]), "during\n")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("a pre-push hook tests the rebuilt tree that lands, not the shared checkout that has not caught up yet (#1680)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const hook = path.join(desk, ".git", "hooks", "pre-push")
  writeFileSync(hook, "#!/bin/sh\ngrep -q trimmed notes/shared.md || { echo 'notes are over budget' >&2; exit 1; }\n", { mode: 0o755 })
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.ok(subjectsOnOrigin(origin).includes("desk: card update"))
})

test("a hook that refuses the rebuilt tree too still reports the push as rejected (#1680)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.reason, "push_rejected", JSON.stringify(result))
  assert.equal(subjectsOnOrigin(origin).includes("desk: card update"), false)
})

test("when the full checkout of the rebuilt tree cannot be made, the hook's refusal is what is reported (#1680)", async () => {
  for (const step of ["add", "read-tree"]) {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
    git(elsewhere, ["push", "-q", "origin", "main"])
    writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
    let seen = 0
    const broken = intercept((args) => args.includes(step) && (step === "add" ? args.includes("worktree") : true) && ++seen === 2, () => ({ status: 128, stdout: "", stderr: "fatal: boom\n" }))

    assert.equal(deliver({ root: desk, spawnGit: broken }).reason, "push_rejected", step)
  }
})

test("an add-commit whose exact files already landed on origin and were later edited counts as delivered (#2275, #2258)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const initialCard = card({ status: "processing", updated: "2026-12-04T10:00:00Z", progress: ["created"] })
  // Local add-commit adding .sh (executable), .tsv, and task.md.
  await write(desk, "lane/ship.sh", "#!/bin/sh\necho v1\n")
  await fs.chmod(path.join(desk, "lane/ship.sh"), 0o755)
  await write(desk, "lane/prs.tsv", "pr\tstate\n1\topen\n")
  await write(desk, "lane/task.md", initialCard)
  git(desk, ["add", "--", "lane/ship.sh", "lane/prs.tsv", "lane/task.md"])
  git(desk, ["commit", "-q", "-m", "add lane files"])
  // Plus an unrelated subsequent save that must not be stranded.
  await commit(desk, "tasks/unrelated.md", "unrelated save\n", "desk: unrelated save")

  // Simulate those exact files reaching origin via an earlier merged publish PR and then getting edited on origin.
  git(elsewhere, ["checkout", "-q", "-b", "desk/publish/pr-1"])
  await write(elsewhere, "lane/ship.sh", "#!/bin/sh\necho v1\n")
  await fs.chmod(path.join(elsewhere, "lane/ship.sh"), 0o755)
  await write(elsewhere, "lane/prs.tsv", "pr\tstate\n1\topen\n")
  await write(elsewhere, "lane/task.md", initialCard)
  git(elsewhere, ["add", "--", "lane/ship.sh", "lane/prs.tsv", "lane/task.md"])
  git(elsewhere, ["commit", "-q", "-m", "publish lane files"])
  git(elsewhere, ["checkout", "-q", "main"])
  git(elsewhere, ["merge", "-q", "--no-ff", "-m", "Merge publish PR #7151", "desk/publish/pr-1"])
  await commit(elsewhere, "lane/ship.sh", "#!/bin/sh\necho v2\n", "later edit ship.sh")
  await commit(elsewhere, "lane/prs.tsv", "pr\tstate\n1\tmerged\n", "later edit prs.tsv")
  await commit(elsewhere, "lane/task.md", card({ status: "done", updated: "2026-12-05T10:00:00Z", progress: ["created", "done"] }), "later edit task.md")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  assert.equal(bare(origin, ["show", "main:lane/ship.sh"]), "#!/bin/sh\necho v2\n", "newer remote content is preserved")
  assert.equal(bare(origin, ["show", "main:lane/prs.tsv"]), "pr\tstate\n1\tmerged\n")
  assert.match(bare(origin, ["show", "main:lane/task.md"]), /^status: done$/mu)
  assert.equal(bare(origin, ["show", "main:tasks/unrelated.md"]), "unrelated save\n", "unrelated save landed")
})

test("a mixed add-commit preserves newer remote content for already-landed files while still delivering new files (#2275)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await write(desk, "lane/already.sh", "#!/bin/sh\necho v1\n")
  await write(desk, "lane/brand-new.sh", "#!/bin/sh\necho new\n")
  git(desk, ["add", "--", "lane/already.sh", "lane/brand-new.sh"])
  git(desk, ["commit", "-q", "-m", "mixed add"])

  await commit(elsewhere, "lane/already.sh", "#!/bin/sh\necho v1\n", "publish already.sh")
  await commit(elsewhere, "lane/already.sh", "#!/bin/sh\necho v2\n", "edit already.sh")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(outcome.skipped, [])
  assert.equal(bare(origin, ["show", "main:lane/already.sh"]), "#!/bin/sh\necho v2\n")
  assert.equal(bare(origin, ["show", "main:lane/brand-new.sh"]), "#!/bin/sh\necho new\n")
})

test("add/add conflicts never drop unpublished additions, mode changes, recreated files, or unreadable history (#2275)", async () => {
  // 1. Unrelated same-path addition (different content never on origin).
  const unrelated = await mkShared()
  await commit(unrelated.elsewhere, "lane/script.sh", "#!/bin/sh\necho remote\n", "remote script")
  git(unrelated.elsewhere, ["push", "-q", "origin", "main"])
  await commit(unrelated.desk, "lane/script.sh", "#!/bin/sh\necho local-unpublished\n", "local script")
  assert.deepEqual(deliver({ root: unrelated.desk }).skipped.map((s) => s.paths), [["lane/script.sh"]])

  // 2. Deleted and recreated on origin after earlier match: stops at D and refuses to drop local add.
  // Include a companion file in the earlier origin commit so cherry-pick patch-id doesn't skip the local commit before replay().
  const recreated = await mkShared()
  await write(recreated.elsewhere, "lane/script.sh", "#!/bin/sh\necho v1\n")
  await write(recreated.elsewhere, "lane/companion.txt", "companion\n")
  git(recreated.elsewhere, ["add", "--", "lane/script.sh", "lane/companion.txt"])
  git(recreated.elsewhere, ["commit", "-q", "-m", "add v1 with companion"])
  git(recreated.elsewhere, ["rm", "-q", "lane/script.sh"])
  git(recreated.elsewhere, ["commit", "-q", "-m", "delete script"])
  await commit(recreated.elsewhere, "lane/script.sh", "#!/bin/sh\necho recreated\n", "recreate script")
  git(recreated.elsewhere, ["push", "-q", "origin", "main"])
  await commit(recreated.desk, "lane/script.sh", "#!/bin/sh\necho v1\n", "local add v1")
  assert.deepEqual(deliver({ root: recreated.desk }).skipped.map((s) => s.paths), [["lane/script.sh"]])

  // 3. Unreadable git log fails safe and keeps the conflict unresolved.
  const unreadable = await mkShared()
  await write(unreadable.elsewhere, "lane/script.sh", "#!/bin/sh\necho v1\n")
  await write(unreadable.elsewhere, "lane/companion.txt", "companion\n")
  git(unreadable.elsewhere, ["add", "--", "lane/script.sh", "lane/companion.txt"])
  git(unreadable.elsewhere, ["commit", "-q", "-m", "add v1 with companion"])
  await commit(unreadable.elsewhere, "lane/script.sh", "#!/bin/sh\necho v2\n", "edit v2")
  git(unreadable.elsewhere, ["push", "-q", "origin", "main"])
  await commit(unreadable.desk, "lane/script.sh", "#!/bin/sh\necho v1\n", "local add v1")
  const failLog = intercept((args) => args.includes("log") && args.includes("--raw"), () => ({ status: 128, stdout: "", stderr: "fatal: unreadable\n" }))
  assert.deepEqual(deliver({ root: unreadable.desk, spawnGit: failLog }).skipped.map((s) => s.paths), [["lane/script.sh"]])
})

// #2187: concurrent task.md merges keep one **Next step:** paragraph instead of stacking duplicates,
// and an unreadable post-fetch rev-list fails cleanly as pending_unreadable instead of crashing deliver().
test("#2187: mergeDeskText reconciles **Next step:** to one paragraph instead of stacking duplicates", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const mk = (updated, nextLine, progress) => `---\ntitle: Work\nstatus: processing\nupdated: ${updated}\n---\n\n# Work\n\n${nextLine === null ? "" : `**Next step:** ${nextLine}\n\n`}## Progress log\n\n${progress.map((p) => `- ${p}`).join("\n")}\n`

  // Both sides changed **Next step:** — newer side wins, both progress entries stay, only one **Next step:** remains.
  const bothChanged = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 2 (remote).", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", "Step 3 (local).", ["started", "local"]),
    oursIsNewer: true,
    union,
  })
  assert.equal((bothChanged.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(bothChanged, /^\*\*Next step:\*\* Step 3 \(local\)\.$/mu)
  assert.match(bothChanged, /^- remote$/mu)
  assert.match(bothChanged, /^- local$/mu)

  // Only the older side changed **Next step:** while the newer side left it at base — older side's deliberate update wins.
  const olderOnlyChanged = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 2 (remote).", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", "Step 1.", ["started", "local"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((olderOnlyChanged.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(olderOnlyChanged, /^\*\*Next step:\*\* Step 2 \(remote\)\.$/mu)

  // Newer side removed **Next step:** (e.g. finished card) while older side kept base — stays removed.
  const newerRemoved = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 1.", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", null, ["started", "done"]),
    oursIsNewer: false,
    union: (b, o, t) => t,
  })
  assert.equal((newerRemoved.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 0)

  // Add/add (empty base): keeps newer's **Next step:** or falls back to older's when newer omits it.
  const addBoth = mergeDeskText({
    base: "",
    ours: mk("2026-12-02T09:00:00Z", "From remote.", ["remote"]),
    theirs: mk("2026-12-02T09:00:00Z", "From local.", ["local"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((addBoth.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(addBoth, /^\*\*Next step:\*\* From local\.$/mu)

  const addOlderOnly = mergeDeskText({
    base: "",
    ours: mk("2026-12-02T09:00:00Z", "From older.", ["older"]),
    theirs: mk("2026-12-02T09:00:00Z", null, ["newer"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((addOlderOnly.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(addOlderOnly, /^\*\*Next step:\*\* From older\.$/mu)
})

test("#2187: repeated diverged task.md replays keep exactly one **Next step:** paragraph on origin", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const taskCard = (updated, nextStep, progress) => `---\ntitle: Ship it\nstatus: doing\nupdated: ${updated}\n---\n\n# Ship it\n\n**Next step:** ${nextStep}\n\n## Progress log\n\n${progress.map((line) => `- ${line}`).join("\n")}\n`
  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-01T10:00:00Z", "Initial step.", ["started"]), "seed next step")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["pull", "-q", "--ff-only"])

  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-02T08:00:00Z", "Remote step 1.", ["started", "remote 1"]), "remote 1")
  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-02T09:00:00Z", "Remote step 2.", ["started", "remote 1", "remote 2"]), "remote 2")
  git(elsewhere, ["push", "-q", "origin", "main"])

  await commit(desk, "tasks/ship.md", taskCard("2026-12-02T10:00:00Z", "Local step 1.", ["started", "local 1"]), "local 1")
  await commit(desk, "tasks/ship.md", taskCard("2026-12-02T11:00:00Z", "Local step 2.", ["started", "local 1", "local 2"]), "local 2")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })
  assert.equal(result.result, "ok", JSON.stringify(result))
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.equal((landed.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1, `expected one Next step, got:\n${landed}`)
  assert.match(landed, /^\*\*Next step:\*\* Local step 2\.$/mu)
  assert.match(landed, /^- remote 2$/mu)
  assert.match(landed, /^- local 2$/mu)
})

test("#2187 / #2674: deliver fails closed as pending_unreadable with scrubbed exit code and stderr when rev-list fails after fetch", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  let fetched = false
  const failAfterFetch = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (args.includes("fetch")) fetched = true
    if (fetched && args.includes("--cherry-pick")) {
      return { status: 128, stdout: "", stderr: "fatal: unable to open '/Users/alice/secret-desk/.git/objects/pack/pack-1.idx': Permission denied\n" }
    }
    return out
  }
  const outcome = deliver({ root: desk, spawnGit: failAfterFetch })
  assert.equal(outcome.state, "failed")
  assert.equal(outcome.reason, "pending_unreadable")
  assert.equal(outcome.fetched, true)
  assert.equal(outcome.retried, false)
  assert.equal(outcome.error, "git rev-list exited 128: fatal: unable to open '<redacted path>': Permission denied")
  assert.doesNotMatch(outcome.error, /alice|secret-desk/u)
})

test("a timed-out rev-list can exit zero with partial stdout; neither it nor a truncated id is a pending list (#2989)", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/b.md", "b\n", "b")
  for (const [error, stdout] of [[{ code: "ETIMEDOUT" }, `${first}\n`], [null, `${first}\nabc`], [null, "abc\n"]]) {
    const spawnGit = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 0, error, stdout, stderr: "" }))
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null)
  }
})

test("#2674: deliver compares against the fetched onto commit so detaching HEAD or switching branches during fetch still delivers without moving the new HEAD", async () => {
  for (const switchDuringFetch of [
    (desk) => git(desk, ["checkout", "-q", "--detach", "HEAD"]),
    (desk) => git(desk, ["checkout", "-q", "-b", "untracked-wip"]),
  ]) {
    const { origin, desk, elsewhere } = await mkShared()
    await commit(elsewhere, "tasks/remote.md", "remote\n", "remote change")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, "tasks/local.md", "local\n", "local change")
    const beforeHead = git(desk, ["rev-parse", "HEAD"]).trim()

    let switched = false
    const spawnGit = (cmd, args, opts) => {
      const out = spawnSync(cmd, args, opts)
      if (!switched && args.includes("fetch")) {
        switched = true
        switchDuringFetch(desk)
      }
      return out
    }

    const outcome = deliver({ root: desk, spawnGit })
    assert.equal(outcome.state, "delivered", JSON.stringify(outcome))
    assert.deepEqual(outcome.checkout, { state: "other_branch" })
    assert.equal(bare(origin, ["show", "main:tasks/local.md"]), "local\n")
    assert.equal(bare(origin, ["show", "main:tasks/remote.md"]), "remote\n")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), beforeHead, "switched or detached HEAD must not be moved")
  }
})

test("#2674: deliver fails closed with scrubbed git rev-parse diagnostics when HEAD or fetched onto ref is unreadable or non-OID", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")

  const badHeadExit = intercept((args) => args[2] === "rev-parse" && args[3] === "HEAD", () => ({ status: 128, stdout: "", stderr: "fatal: bad object HEAD\n" }))
  const headFailed = deliver({ root: desk, spawnGit: badHeadExit })
  assert.equal(headFailed.state, "failed")
  assert.equal(headFailed.reason, "pending_unreadable")
  assert.equal(headFailed.fetched, false)
  assert.equal(headFailed.error, "git rev-parse exited 128: fatal: bad object HEAD")

  const emptyHead = intercept((args) => args[2] === "rev-parse" && args[3] === "HEAD", () => ({ status: 0, stdout: "\n", stderr: "" }))
  const headEmpty = deliver({ root: desk, spawnGit: emptyHead })
  assert.equal(headEmpty.state, "failed")
  assert.equal(headEmpty.reason, "pending_unreadable")
  assert.equal(headEmpty.fetched, false)
  assert.equal(headEmpty.error, "git rev-parse exited 0 (no stderr)")

  const badOntoExit = intercept((args) => args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main", () => ({ status: 128, stdout: "", stderr: "fatal: ambiguous argument 'refs/remotes/origin/secret': unknown revision\n" }))
  const ontoFailed = deliver({ root: desk, spawnGit: badOntoExit })
  assert.equal(ontoFailed.state, "failed")
  assert.equal(ontoFailed.reason, "pending_unreadable")
  assert.equal(ontoFailed.fetched, true)
  assert.equal(ontoFailed.error, "git rev-parse exited 128: fatal: ambiguous argument '<redacted ref>': unknown revision")
  assert.doesNotMatch(ontoFailed.error, /secret/u)

  const emptyOnto = intercept((args) => args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main", () => ({ status: 0, stdout: "\n", stderr: "" }))
  const ontoEmpty = deliver({ root: desk, spawnGit: emptyOnto })
  assert.equal(ontoEmpty.state, "failed")
  assert.equal(ontoEmpty.reason, "pending_unreadable")
  assert.equal(ontoEmpty.fetched, true)
  assert.equal(ontoEmpty.error, "git rev-parse exited 0 (no stderr)")
})

test("readUndeliveredCommits falls back to upstreamOf when remote fetch rules omit the branch, even with localized @{u} errors (#2206, #2674)", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/custom-refspec.md", "hello\n", "custom refspec")
  const sha = git(desk, ["rev-parse", "HEAD"]).trim()
  // Remote fetch rule no longer maps main, so `@{u}` fails even though `refs/remotes/origin/main` exists.
  git(desk, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"])
  assert.deepEqual(readUndeliveredCommits({ root: desk }), { ok: true, commits: [sha] })
  // Localized non-English stderr on `@{u}` still falls back because `rev-parse --verify --quiet @{u}` fails.
  const localized = intercept(
    (args) => args.includes("--cherry-pick") && args.some((arg) => arg.startsWith("@{u}...")),
    () => ({ status: 128, stdout: "", stderr: "fatal: Upstream-Branch ist nicht als Remote-Tracking-Branch gespeichert\n" }),
  )
  assert.deepEqual(readUndeliveredCommits({ root: desk, spawnGit: localized }), { ok: true, commits: [sha] })
  assert.deepEqual(undeliveredCommits({ root: desk }), [sha])
  assert.deepEqual(await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/custom-refspec.md"]), "hello\n")

  // When the named tracking ref itself is also missing, readUndeliveredCommits reports failure detail instead of guessing.
  git(desk, ["update-ref", "-d", "refs/remotes/origin/main"])
  const missing = readUndeliveredCommits({ root: desk })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.status, 128)
  assert.match(missing.failure.stderr, /not stored as a remote-tracking branch/u)
})

test("#2682: catchUpBehind, runPushWorker, and syncWorkspace advance a clean diverged default branch once its commits are delivered", async () => {
  // 1. Direct catchUpBehind on a diverged checkout whose local commits match origin as rebased copies.
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/remote.md", "remote\n", "remote change")
  await commit(elsewhere, "tasks/rebased.md", "rebased copy\n", "desk: rebased copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/rebased.md", "rebased copy\n", "desk: local copy")
  git(desk, ["fetch", "-q", "origin", "main"])
  const failedTip = intercept(args => args.at(-1) === "refs/remotes/origin/main^{commit}",
    () => ({ status: 128, stdout: git(desk, ["rev-parse", "origin/main"]) }))
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: failedTip }), { state: "diverged" })
  // Fail closed when rev-list cannot verify undelivered commits.
  const revListFails = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 128, stdout: "", stderr: "fatal: bad rev-list\n" }))
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: revListFails }), { state: "diverged" })
  // With all commits verified delivered, catchUpBehind advances local main to origin/main cleanly.
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), bare(origin, ["rev-parse", "main"]).trim())
  assert.equal(git(desk, ["status", "--porcelain"]), "")

  // 2. runPushWorker catches up when pending.commits is empty (e.g. a conflict-merged commit already in `delivered`
  //    whose earlier catch-up was blocked by a dirty file that has since been cleaned).
  const workerCase = await mkShared()
  await commit(workerCase.elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "remote line"] }), "elsewhere: ship")
  await commit(workerCase.elsewhere, "notes/shared.md", "shared notes\nremote edit\n", "elsewhere: notes")
  git(workerCase.elsewhere, ["push", "-q", "origin", "main"])
  await commit(workerCase.desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "local line"] }), "desk: ship done")
  await write(workerCase.desk, "notes/shared.md", "shared notes\ndirty local edit\n")
  // First push delivers the conflict-merged copy, while the dirty file stops catch-up and preserves local edits.
  assert.deepEqual(await runPushWorker({ root: workerCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.notEqual(git(workerCase.desk, ["rev-parse", "HEAD"]).trim(), bare(workerCase.origin, ["rev-parse", "main"]).trim())
  assert.equal(await fs.readFile(path.join(workerCase.desk, "notes/shared.md"), "utf8"), "shared notes\ndirty local edit\n")
  assert.ok(readSyncStatus({ root: workerCase.desk, env: process.env }).delivered.length > 0)
  // Once the dirty file is restored, the next push worker run sees 0 pending commits and advances local main to origin/main.
  git(workerCase.desk, ["checkout", "--", "notes/shared.md"])
  assert.deepEqual(await runPushWorker({ root: workerCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.equal(git(workerCase.desk, ["rev-parse", "HEAD"]).trim(), bare(workerCase.origin, ["rev-parse", "main"]).trim())
  assert.deepEqual(readSyncStatus({ root: workerCase.desk, env: process.env }).delivered, [])
  assert.equal(git(workerCase.desk, ["status", "--porcelain"]), "")

  // 3. syncWorkspace (session start) also catches up a clean diverged checkout whose commits are recorded in `delivered`.
  const syncCase = await mkShared()
  await commit(syncCase.elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "remote line"] }), "elsewhere: ship")
  await commit(syncCase.elsewhere, "notes/shared.md", "shared notes\nremote edit\n", "elsewhere: notes")
  git(syncCase.elsewhere, ["push", "-q", "origin", "main"])
  await commit(syncCase.desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "local line"] }), "desk: ship done")
  await write(syncCase.desk, "notes/shared.md", "shared notes\ndirty local edit\n")
  assert.deepEqual(await runPushWorker({ root: syncCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  git(syncCase.desk, ["checkout", "--", "notes/shared.md"])
  updateSyncStatus(syncCase.desk, process.env, { fetchedAt: 0 })
  const synced = await syncWorkspace({ root: syncCase.desk, env: process.env, scheduleDelivery: () => assert.fail("nothing left to deliver") })
  assert.equal(synced.state, "synced")
  assert.equal(git(syncCase.desk, ["rev-parse", "HEAD"]).trim(), bare(syncCase.origin, ["rev-parse", "main"]).trim())
  assert.deepEqual(readSyncStatus({ root: syncCase.desk, env: process.env }).delivered, [])
})

test("#2682: catchUp resolves multiple identical tracked and untracked files in one pass", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished one\n", "elsewhere: shared")
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "published two"] }), "elsewhere: ship")
  await commit(elsewhere, "tasks/u1.md", "untracked one\n", "elsewhere: u1")
  await commit(elsewhere, "tasks/u2.md", "untracked two\n", "elsewhere: u2")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // Two tracked files and two untracked files already hold the exact published bytes.
  await write(desk, "notes/shared.md", "shared notes\npublished one\n")
  await write(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "published two"] }))
  await write(desk, "tasks/u1.md", "untracked one\n")
  await write(desk, "tasks/u2.md", "untracked two\n")
  await commit(desk, "tasks/mine.md", "mine\n", "desk: local commit")

  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.equal(outcome.checkout.state, "caught_up", JSON.stringify(outcome.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), bare(origin, ["rev-parse", "main"]).trim())
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

