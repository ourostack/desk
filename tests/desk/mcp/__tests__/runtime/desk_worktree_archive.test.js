// Archiving a card from a desk worktree, and finishing an interrupted archive once its pull request merges. Split from desk_worktree.test.js to keep both within the Windows shard target.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import childProcess, { execFileSync } from "node:child_process"
import fsSync, { existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { readSyncStatus, runSyncPushCli, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { recordedPublication } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { git, branch, url, task, card, fixture } from "./_desk_worktree_helpers.js"

const KILLED_RECOVERY = fileURLToPath(new URL("./_killed_recovery.mjs", import.meta.url))

async function interruptedArchive(t, companions) {
  const f = fixture(t, companions)
  const { options: { env }, lane, origin, provider, call } = f
  const first = await call("task_update", { ...task, status: "cancelled", log: "Only once." })
  assert.equal(first.status, "updated", JSON.stringify(first))
  const parent = first.desk_pr.head
  const status = () => readSyncStatus({ root: lane, env })
  const pending = head => recordedPublication({ root: lane, env, head })
  let saved
  provider.onPush = head => {
    saved = pending(head)
    provider.inconclusive = true
  }
  const answer = await call("task_archive", task)
  delete provider.onPush
  delete provider.inconclusive
  assert.equal(answer.status, "archive_pending", JSON.stringify(answer))
  const head = git(origin, "rev-parse", branch)
  assert.equal(answer.route_around.publication, head)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
  assert.equal(git(lane, "diff", "--cached", head), "")
  assert.equal(git(lane, "diff"), "")
  assert.equal(saved?.url, url, JSON.stringify(answer))
  assert.deepEqual(pending(head), saved)
  assert.doesNotMatch(answer.next_action, /with task_archive/u)
  const [compare, recovery] = answer.route_around.steps
  assert.equal(execFileSync(compare.argv[0], compare.argv.slice(1)).length, 0)
  const recover = async (code, expected) => {
    let output = ""
    const stream = { write: text => { output += text } }
    const result = await runSyncPushCli({ argv: recovery.argv.slice(2), env, io: { stdout: stream, stderr: stream }, runWorker: assert.fail })
    assert.equal(result, code, output)
    assert.match(output, expected)
    assert.equal(provider.pushes.length, 2)
    assert.equal(provider.creates, 1)
  }
  const lock = join(git(lane, "rev-parse", "--absolute-git-dir"), "index.lock")
  return { ...f, parent, head, status, recover, saved, pending, lock, recoveryArgs: recovery.argv.slice(2) }
}

test("an open linked archive PR reconciles once and admits the next card without replay", async t => {
  const { lane, call, provider, head, status, recover, options: { env } } = await interruptedArchive(t)
  provider.history = true
  updateSyncStatus(lane, env, { checkout_recoveries: {} })
  await recover(0, /open.*nothing was pushed/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(status().worktree_pr.head, head)
  await recover(1, /no matching/iu)
  git(lane, "sparse-checkout", "add", "/track/next/")
  const next = await call("task_create", { track: "track", slug: "next", title: "Next card" })
  assert.equal(next.desk_pr?.url, url, JSON.stringify(next))
  assert.equal(provider.pushes.length, 3)
  assert.equal(provider.creates, 1)
})

test("linked recovery verifies the exact materialized link and CRLF bytes, then can finish a failed receipt write", async t => {
  const { lane, head, recover, options: { env } } = await interruptedArchive(t, true)
  const notes = join(lane, "track/_archive/existing/notes.txt")
  assert.equal(readFileSync(notes, "utf8"), "original\r\n")
  writeFileSync(notes, "original\n")
  assert.equal(git(lane, "diff"), "")
  await recover(1, /files|index/iu)
  writeFileSync(notes, "original\r\n")
  const state = syncStatusPath({ root: lane, env })
  const write = fsSync.writeFileSync
  const failed = t.mock.method(fsSync, "writeFileSync", (file, bytes, ...rest) => {
    if (String(file).startsWith(`${state}.`) && String(bytes).includes("worktree_pr")) throw new Error("disk full")
    return write(file, bytes, ...rest)
  })
  syncBuiltinESMExports()
  await recover(1, /already.*retry/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  failed.mock.restore()
  syncBuiltinESMExports()
  await recover(0, /reconciled/iu)
  assert.equal(readFileSync(notes, "utf8"), "original\r\n")
  if (process.platform !== "win32") assert.equal(fsSync.readlinkSync(join(lane, "track/_archive/existing/reference")), "notes.txt")
})

function mergeArchive({ options, provider, origin, head }, squash) {
  const remote = join(options.homeDir, "review")
  git(options.homeDir, "clone", "-q", origin, remote)
  git(remote, "config", "user.name", "Reviewer")
  git(remote, "config", "user.email", "reviewer@example.test")
  const commit = (file, text) => {
    writeFileSync(join(remote, file), text)
    git(remote, "add", file)
    git(remote, "commit", "-qm", "Independent work")
    git(remote, "push", "-q", "origin", "main")
    provider.main = git(remote, "rev-parse", "HEAD")
  }
  commit("other/work", "before merge\n")
  git(remote, "merge", "--quiet", squash ? "--squash" : "--no-ff", "--no-commit", head)
  git(remote, "commit", "-qm", "Archive approved")
  const oid = git(remote, "rev-parse", "HEAD")
  commit("other/work", "after merge\n")
  provider.override = { state: "MERGED", mergeCommit: { oid } }
  provider.deletedHead = head
  git(origin, "update-ref", "-d", `refs/heads/${branch}`, head)
  return commit
}

for (const squash of [true, false]) test(`a merged archive settles after unrelated changes, squash: ${squash}`, async t => {
  const f = await interruptedArchive(t)
  const { lane, provider, recover, head, call, origin } = f
  mergeArchive(f, squash)
  if (squash) assert.notEqual(git(origin, "merge-base", head, "main"), head)
  const sparse = git(lane, "sparse-checkout", "list")
  await recover(0, /merged.*nothing was pushed.*git switch -c/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(git(lane, "sparse-checkout", "list"), sparse)
  assert.equal(existsSync(join(lane, "track/_archive/existing/task.md")), false)
  git(lane, "fetch", "-q", "origin")
  git(lane, "switch", "-qc", "next-change", "origin/main")
  git(lane, "sparse-checkout", "add", "/track/next/")
  delete provider.override
  delete provider.deletedHead
  const next = await call("task_create", { track: "track", slug: "next", title: "Next card" })
  assert.equal(next.desk_pr?.branch, "next-change", JSON.stringify(next))
  assert.equal(provider.pushes.length, 3)
  assert.equal(provider.creates, 2)
  assert.equal(git(origin, "show", "main:track/_archive/existing/log.md").split("Only once.").length, 2)
})

test("linked recovery refuses wrong provenance, stale scope, changed files and active writers", async t => {
  const { options: { env }, lane, provider, recover, saved, head, parent, pending, base } = await interruptedArchive(t)
  const index = () => git(lane, "ls-files", "--stage")
  const before = index()
  assert.equal(pending("HEAD"), null)
  const replace = record => writeFileSync(`${syncStatusPath({ root: lane, env })}.${head}.checkout`, JSON.stringify(record))
  replace(null)
  await recover(1, /no matching/iu)
  replace({ ...saved, parent: "not a commit" })
  await recover(1, /no matching/iu)
  replace({ ...saved, checkout: { ...saved.checkout, paths: [card] } })
  await recover(1, /publication/iu)
  replace(saved)
  provider.remote = "https://github.example/wrong/desk.git"
  await recover(1, /origin|repository/iu)
  delete provider.remote
  for (const override of [{ headRefOid: parent }, { baseRefName: "other" }, { headRefName: "other" },
    { url: `${url}0`, number: 170 }, { isCrossRepository: true }, { state: "CLOSED" }, { state: "MERGED" },
    { state: "MERGED", mergeCommit: { oid: head } }]) {
    provider.override = override
    await recover(1, /pull request|merge/iu)
  }
  delete provider.override
  provider.onRead = () => { provider.remote = "https://github.example/changed/desk.git" }
  await recover(1, /origin|repository/iu)
  delete provider.onRead
  delete provider.remote
  const dir = git(lane, "rev-parse", "--absolute-git-dir")
  const marker = join(dir, "MERGE_HEAD")
  writeFileSync(marker, `${base}\n`, { flag: "wx" })
  try { await recover(1, /finish the Git operation/iu) } finally { await fs.unlink(marker) }
  const track = join(lane, "track/track.md")
  const original = readFileSync(track)
  git(lane, "update-index", "--skip-worktree", "track/track.md")
  await fs.unlink(track)
  await recover(1, /files|index/iu)
  git(lane, "update-index", "--no-skip-worktree", "track/track.md")
  writeFileSync(track, original)
  git(lane, "update-index", "--assume-unchanged", "track/track.md")
  writeFileSync(track, "hidden change\n")
  await recover(1, /files|index/iu)
  assert.equal(readFileSync(track, "utf8"), "hidden change\n")
  writeFileSync(track, original)
  git(lane, "update-index", "--no-assume-unchanged", "track/track.md")
  assert.equal(index(), before)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
  assert.deepEqual(pending(head), saved)
  // Files Desk didn't publish neither stop the recovery nor change.
  const [draft, loose] = ["track/draft", "track/loose"].map(file => join(lane, file))
  writeFileSync(draft, "other writer\n")
  git(lane, "add", "--sparse", "track/draft")
  provider.onRead = () => writeFileSync(loose, "loose\n")
  await recover(0, /reconciled/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "A  track/draft\n?? track/loose")
  assert.equal(readFileSync(draft, "utf8"), "other writer\n")
})

// Desk takes no lock while it recovers, so another writer can act right before the branch moves.
test("linked recovery keeps a file another writer stages meanwhile, and does not wait for Git's index lock", async t => {
  const { lane, provider, recover, head, lock } = await interruptedArchive(t)
  provider.onUpdateRef = () => {
    writeFileSync(join(lane, "track/draft"), "other writer\n")
    git(lane, "add", "--sparse", "track/draft")
    writeFileSync(lock, "another Git writer", { flag: "wx" })
  }
  await recover(0, /reconciled/iu)
  assert.equal(readFileSync(lock, "utf8"), "another Git writer")
  await fs.unlink(lock)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "A  track/draft")
})

test("linked recovery keeps a commit another writer makes meanwhile, and keeps its record", async t => {
  const { lane, provider, recover, head, saved, pending } = await interruptedArchive(t)
  let theirs
  provider.onUpdateRef = () => {
    git(lane, "commit", "-qm", "Another writer's commit")
    theirs = git(lane, "rev-parse", "HEAD")
  }
  await recover(1, /branch, checkout or publication record changed/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), theirs)
  assert.deepEqual(pending(head), saved)
})

test("linked recovery does not report success over files another writer put back, and finishes once they match again", async t => {
  const { lane, provider, recover, head, saved, pending } = await interruptedArchive(t)
  provider.onUpdateRef = () => git(lane, "reset", "-q", "--hard")
  await recover(1, /index or files differ/iu)
  delete provider.onUpdateRef
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.notEqual(git(lane, "diff", "--cached", "--name-only"), "", "their change is left alone")
  assert.deepEqual(pending(head), saved)
  await recover(1, /index or files differ/iu)
  git(lane, "reset", "-q", "--hard")
  await recover(0, /reconciled/iu)
  assert.equal(pending(head), null)
})

for (const side of ["before", "after"]) test(`linked recovery killed ${side} it moves the branch leaves no lock, and a rerun finishes it`, async t => {
  const { lane, provider, recover, head, parent, lock, recoveryArgs, saved, pending, options: { env } } = await interruptedArchive(t)
  const pull = { url, number: 17, state: "OPEN", baseRefName: provider.base, headRefName: branch, headRefOid: head, isCrossRepository: false }
  const killed = childProcess.spawnSync(process.execPath, [KILLED_RECOVERY, side, JSON.stringify(pull), ...recoveryArgs], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 })
  assert.notEqual(killed.status, 0)
  assert.equal(killed.stdout + killed.stderr, "")
  assert.equal(git(lane, "rev-parse", "HEAD"), side === "before" ? parent : head)
  assert.equal(existsSync(lock), false)
  git(lane, "update-index", "--refresh")
  assert.deepEqual(pending(head), saved)
  await recover(0, /reconciled/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
})

test("the PR merge and current default must each preserve the archive paths", async t => {
  const f = await interruptedArchive(t)
  const { recover, lane, provider, base, parent } = f
  const commit = mergeArchive(f, true)
  const merge = provider.override.mergeCommit
  provider.override.mergeCommit = { oid: base }
  await recover(1, /paths/iu)
  provider.override.mergeCommit = merge
  const archived = "track/_archive/existing/task.md"
  const original = readFileSync(join(f.options.homeDir, "review", archived))
  commit(archived, "changed archive\n")
  await recover(1, /paths/iu)
  commit(archived, original)
  commit("track/track.md", "other row\n")
  await recover(1, /paths/iu)
  commit("track/track.md", readFileSync(join(lane, "track/track.md")))
  mkdirSync(join(f.options.homeDir, "review/track/existing"))
  commit(card, "new task\n")
  await recover(1, /paths/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
})
