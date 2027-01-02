import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, promises as fs, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { commit, git, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushReceipt, readSyncStatus, staleCheckoutWarning, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { behind, loseIndex, lostIndex, nextSecond, noChangeTimes, publish, read, status } from "./_sync_lost_index.js"

const env = process.env

async function publishNext(desk, elsewhere, name = "changed.md") {
  await commit(elsewhere, name, `${name} three\n`, "three")
  publish(elsewhere)
  git(desk, ["fetch", "-q"])
}

test("#4384: a desk whose index and some files stayed at an older commit reaches origin/main and keeps real edits", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  await write(desk, "edited.md", "my draft\n")
  await write(desk, "mine.md", "my other draft\n")
  await write(desk, "staged.md", "staged on purpose\n")
  git(desk, ["add", "--", "staged.md"])
  await write(desk, "untracked.md", "only here\n")
  const before = status(desk)
  assert.ok(before.includes("M  changed.md") === false && before.includes("MM changed.md") && before.includes("D  added.md"), before.join("\n"))
  await publishNext(desk, elsewhere)

  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))
  assert.deepEqual(status(desk), [" M edited.md", " M mine.md", "?? untracked.md", "A  staged.md"])
  assert.equal(await read(desk, "changed.md"), "changed.md three\n")
  assert.equal(await read(desk, "untouched.md"), "untouched.md two\n", "a file the move never wrote is brought up to date")
  assert.equal(await read(desk, "edited.md"), "my draft\n")
  assert.equal(await read(desk, "mine.md"), "my other draft\n")
  const [kept] = git(desk, ["for-each-ref", "--format=%(refname)", "refs/desk/abandoned-index/"]).split("\n")
  assert.equal(git(desk, ["show", `${kept}:changed.md`]), "changed.md one\n", "the index it replaced is kept")
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
})

test("#4425: files the lost update never wrote arrive with the next one, and drafts stay", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex({ written: [], removed: false, extra: ["new/deep.md"] })
  await write(desk, "mine.md", "my draft\n")
  await write(desk, "untracked.md", "only here\n")
  assert.ok(status(desk).includes("D  added.md"), status(desk).join("\n"))
  await publishNext(desk, elsewhere)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.deepEqual(status(desk), [" M mine.md", "?? untracked.md"])
  assert.equal(await read(desk, "added.md"), "added\n")
  assert.equal(await read(desk, "new/deep.md"), "added\n")
  assert.equal(await read(desk, "changed.md"), "changed.md three\n")
  assert.ok(!existsSync(path.join(desk, "removed.md")))
})

test("#4425: a file the lost update wrote and somebody then deleted stays deleted", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex({ written: ["changed.md", "added.md", "edited.md", "untouched.md"] })
  await fs.unlink(path.join(desk, "added.md"))
  await publishNext(desk, elsewhere)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.deepEqual(status(desk), ["D  added.md"])
})

test("#4425: a file somebody put where the lost update's new folder belongs stays", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false, extra: ["new/deep.md"] })
  await write(desk, "new", "mine\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(await read(desk, "new"), "mine\n")
  assert.equal(await read(desk, "changed.md"), "changed.md two\n")
  assert.deepEqual(status(desk), [" D new/deep.md", "?? new"])
})

const fail = () => ({ status: 1, stdout: "", stderr: "failed" })
const comparesMoves = args => args.includes("diff-tree") && args.includes("--stdin")
const writesFiles = (args, locked) => locked && args.includes("read-tree") && args.includes("-u")
for (const [what, matches, answer] of [
  ["Git can't compare what the moves changed", comparesMoves, fail],
  ["Git names a move Desk didn't ask about", comparesMoves, run => {
    const result = run()
    return { ...result, stdout: result.stdout + result.stdout }
  }],
  ["another Git command takes the lock first", comparesMoves, (run, lock) => {
    const result = run()
    writeFileSync(lock, "")
    return result
  }],
  ["another Desk takes the lock first", comparesMoves, (run, lock) => {
    const result = run()
    writeFileSync(lock, `Desk process ${process.pid} is moving this checkout to ${"a".repeat(40)}. Its prepared index is index.desk-${process.pid}.\n`)
    return result
  }],
  ["the branch can't be read again under the lock", (args, locked) => locked && args.includes("rev-parse") && args.at(-1) === "HEAD", fail],
  ["the files can't be compared", (args, locked) => locked && args.includes("hash-object"), fail],
  ["the tree from before can't be written", (args, locked) => locked && args.includes("--missing-ok"), fail],
  ["the files can't be written", writesFiles, fail],
  ["Git can't be started", writesFiles, () => { throw new Error("no process") }],
]) test(`#4384: when ${what}, the desk stays as it was and the next sync recovers it`, { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex()
  await write(desk, "mine.md", "my draft\n")
  const lock = path.join(desk, ".git/index.lock")
  const before = status(desk)
  let broke = false
  const spawnGit = (cmd, args, opts) => {
    const run = () => spawnSync(cmd, args, opts)
    if (broke || !matches(args, existsSync(lock))) return run()
    broke = true
    return answer(run, lock)
  }
  catchUpBehind({ root: desk, spawnGit })
  assert.ok(broke)
  assert.deepEqual(status(desk), before)
  assert.equal(existsSync(lock), what.startsWith("another"), "only the other command's lock is left")
  await fs.rm(lock, { force: true })
  catchUpBehind({ root: desk })
  assert.deepEqual(status(desk), [" M mine.md"])
  assert.equal(await read(desk, "changed.md"), "changed.md two\n")
})

test("#4384: when Git can't say whether a file after a missing one was written, the desk stays as it was and the next sync recovers it", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: ["changed.md"], removed: false })
  const before = status(desk)
  const spawnGit = (cmd, args, opts) => args.includes("hash-object") && opts.input === "changed.md\n" ? fail() : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "index_unverified")
  assert.deepEqual(status(desk), before)
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), [])
  assert.equal(await read(desk, "added.md"), "added\n")
})

test("#4384: several lost updates that changed one file back and forth are recovered together", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  for (const body of ["changed.md one\n", "changed.md two\n"]) {
    await commit(elsewhere, "changed.md", body, "again")
    publish(elsewhere)
    git(desk, ["fetch", "-q"])
    loseIndex(desk)
  }
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), [])
  assert.equal(await read(desk, "changed.md"), "changed.md two\n")
})

test("#4673: two interrupted moves in the same second recover the version written by the first", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await behind()
  await write(desk, "changed.md", git(desk, ["show", "origin/main:changed.md"]))
  // Both reflog entries belong to the file's change second, not the clock when Git runs.
  const at = Math.floor((await fs.stat(path.join(desk, "changed.md"))).ctimeMs / 1000)
  const moveWithoutIndex = () => {
    const result = spawnSync("git", ["-C", desk, "update-ref", "-m", "desk: catch up with delivered commits", "refs/heads/main", "origin/main", "HEAD"], {
      encoding: "utf8", env: { ...env, GIT_COMMITTER_DATE: `${at} +0000` },
    })
    assert.equal(result.status, 0, result.stderr)
  }
  moveWithoutIndex()
  await publishNext(desk, elsewhere)
  moveWithoutIndex()

  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.equal(await read(desk, "changed.md"), "changed.md three\n")
  assert.deepEqual(status(desk), [])
})

test("#4384: a desk whose Git keeps no log of HEAD still catches up", async () => {
  const { desk } = await behind()
  await fs.rm(path.join(desk, ".git/logs/HEAD"))
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.deepEqual(status(desk), [])
})

test("#4384: a desk that is already level with origin/main loses the old staging too", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex()
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), [])
})

test("#4384: a save on top of the lost update doesn't hide it", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  await commit(desk, "saved.md", "saved\n", "a save")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await publishNext(desk, elsewhere)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.deepEqual(status(desk), [])
})

test("#4384: an old version put back on disk after the lost update stays, and is named when it's in the way", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  await nextSecond()
  await write(desk, "changed.md", "changed.md one\n")
  await publishNext(desk, elsewhere)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["changed.md"] })
  assert.deepEqual(status(desk), [" M changed.md"])
  assert.equal(await read(desk, "changed.md"), "changed.md one\n")
})

for (const [how, stage] of [
  ["restored only in the index", async desk => git(desk, ["restore", "--staged", "--source=HEAD~1", "--", "changed.md"])],
  ["checked out", async desk => git(desk, ["checkout", "-q", "HEAD~1", "--", "changed.md"])],
  ["written and added, then the newer one put back on disk", async desk => {
    await write(desk, "changed.md", "changed.md one\n")
    git(desk, ["add", "--", "changed.md"])
    await write(desk, "changed.md", "changed.md two\n")
  }],
]) test(`#4384: an old version somebody ${how} stays staged and is named`, async () => {
  const { desk, elsewhere } = await behind()
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  await stage(desk)
  spawnSync("git", ["-C", desk, "update-index", "-q", "--refresh"])
  const before = status(desk)
  await publishNext(desk, elsewhere)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["changed.md"] })
  assert.deepEqual(status(desk), before)
  assert.equal(git(desk, ["show", ":changed.md"]), "changed.md one\n")
})

test("#4384: an edit staged after Desk compared the files, and before it took the lock, is kept", async () => {
  const { desk } = await behind()
  // An interrupted update wrote this file already.
  await write(desk, "changed.md", "changed.md two\n")
  let staged = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!staged && args.includes("hash-object") && !existsSync(path.join(desk, ".git/index.lock"))) {
      staged = true
      const blob = spawnSync("git", ["-C", desk, "hash-object", "-w", "--stdin"], { input: "staged only\n", encoding: "utf8" }).stdout.trim()
      git(desk, ["update-index", "--cacheinfo", `100644,${blob},changed.md`])
    }
    return result
  }
  const first = catchUpBehind({ root: desk, spawnGit })
  assert.ok(staged)
  // Same as for one staged before the comparison (#3731): the file already holds the update, so the staged version moves to a ref.
  assert.deepEqual(first, { state: "caught_up" })
  const [kept] = git(desk, ["for-each-ref", "--format=%(refname)", "refs/desk/abandoned-index/"]).split("\n")
  assert.equal(git(desk, ["show", `${kept}:changed.md`]), "staged only\n")
  assert.equal(await read(desk, "changed.md"), "changed.md two\n")
  assert.deepEqual(status(desk), [])
})

test("#4384: a file upstream has since put back doesn't stay at the version in between", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  const old = new Date(Date.now() - 60_000)
  await fs.utimes(path.join(desk, ".git", "index"), old, old)
  await commit(elsewhere, "changed.md", "changed.md one\n", "put changed.md back")
  publish(elsewhere)
  git(desk, ["fetch", "-q"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(await read(desk, "changed.md"), "changed.md one\n")
  assert.deepEqual(status(desk), [])
})

test("#4384: a timeout and an index Desk can't verify name the desk too, and keep the first time it was blocked", async () => {
  const { desk } = await behind()
  const since = "2026-12-29T23:11:32.000Z"
  updateSyncStatus(desk, env, { checkout: { state: "behind", reason: "git_timed_out", detail: "`git diff` did not answer within 15 seconds", since } })
  updateSyncStatus(desk, env, { checkout: { state: "behind", reason: "index_unverified", detail: "index.lock is still beside the checkout's index" } })
  const words = counts => staleCheckoutWarning({ root: desk, env, counts })
  assert.equal(readSyncStatus({ root: desk, env }).checkout.since, since)
  assert.match(words(), new RegExp(`^Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main\\. index\\.lock is still .* since ${since}\\. Wait for any Git writer`, "u"))
  assert.match(words(null), /is an unknown number of commits behind the last fetched origin\/main/u)
  updateSyncStatus(desk, env, { checkout: { state: "behind", reason: "git_timed_out", detail: "`git diff` did not answer within 15 seconds" } })
  assert.match(words(), new RegExp(`^Desk ${path.basename(desk)} is 1 commit behind .* since ${since} because .*git diff.* desk_doctor`, "u"))
  const recorded = { checkout: { state: "behind", reason: "git_timed_out", detail: "it was slow" } }
  assert.match(staleCheckoutWarning({ root: desk, env, recorded, counts: { ahead: 0, behind: 2 } }), /is 2 commits behind .* since an unknown time because it was slow/u)
  assert.equal(staleCheckoutWarning({ root: desk, env, recorded, counts: { ahead: 1, behind: 0 } }), null, "a desk with only its own saves ahead is not out of date")
})

test("#4425: session start and a save name the desk, how far behind it is, since when, and the draft in the way", async () => {
  const { desk } = await behind()
  await write(desk, "changed.md", "my draft\n")
  const sync = () => syncWorkspace({ root: desk, env, scheduleDelivery: () => null })
  await sync()
  assert.deepEqual(readSyncStatus({ root: desk, env }).checkout.paths, ["changed.md"])
  const since = new Date(Date.now() - 3_601_000).toISOString()
  updateSyncStatus(desk, env, current => ({ checkout: { ...current.checkout, since } }))
  const start = await sync()
  for (const said of [start.checkout_warning, deskPushReceipt({ root: desk, env, published: true }).desk_note]) {
    assert.ok(said.startsWith(`Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main.`), said)
    assert.ok(said.includes(`since ${since}: changed.md.`), said)
  }
  assert.equal(await read(desk, "changed.md"), "my draft\n")
})

const upstream = async (desk, elsewhere, files, message = "next") => {
  for (const [name, body] of Object.entries(files)) {
    if (body === null) await removeTree(path.join(elsewhere, name))
    else await write(elsewhere, name, body)
  }
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", message])
  publish(elsewhere)
  git(desk, ["fetch", "-q"])
}
const staged = root => git(root, ["diff", "--cached", "--name-status", "--no-renames", "HEAD"]).split("\n").filter(Boolean)
const level = desk => assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))

for (const fresh of [true, false]) test(`#4384: an upstream revert leaves nothing stale when the index is ${fresh ? "newer" : "older"} than the lost update`, { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  await write(desk, "staged.md", "staged on purpose\n")
  git(desk, ["add", "--", "staged.md"])
  if (!fresh) await fs.utimes(path.join(desk, ".git/index"), 1, 1)
  await upstream(desk, elsewhere, { "changed.md": "changed.md one\n", "other.md": "unrelated\n" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  level(desk)
  assert.equal(await read(desk, "changed.md"), "changed.md one\n")
  assert.equal(await read(desk, "other.md"), "unrelated\n")
  assert.deepEqual(status(desk), ["A  staged.md"])
})

for (const change of ["renamed", "deleted"]) test(`#4384: a file the lost update added and somebody ${change} since is committed that way`, { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: ["changed.md", "added.md", "edited.md", "untouched.md"] })
  // What an earlier recovery put back at another commit says nothing about this one.
  await write(desk, ".git/desk-files-put-back", JSON.stringify({ head: git(desk, ["rev-parse", "HEAD~1"]).trim(), files: [["added.md", null]] }))
  await fs.rename(path.join(desk, "added.md"), path.join(desk, "renamed.md"))
  if (change === "renamed") git(desk, ["add", "--", "renamed.md"])
  else await fs.unlink(path.join(desk, "renamed.md"))
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(staged(desk), change === "renamed" ? ["D\tadded.md", "A\trenamed.md"] : ["D\tadded.md"])
  git(desk, ["commit", "-qm", change])
  const files = git(desk, ["ls-tree", "--name-only", "HEAD"]).split("\n")
  assert.deepEqual([files.includes("added.md"), files.includes("renamed.md")], [false, change === "renamed"])
  assert.deepEqual(status(desk), [])
})

test("#4384: a file deleted between Desk's two comparisons stays deleted beside one the update never wrote", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: ["changed.md", "added.md", "edited.md"], extra: ["zz/here.md"] })
  let deleted = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!deleted && args.includes("diff-tree") && args.includes("--stdin")) {
      deleted = true
      unlinkSync(path.join(desk, "added.md"))
    }
    return result
  }
  catchUpBehind({ root: desk, spawnGit })
  assert.ok(deleted)
  assert.deepEqual(status(desk), ["D  added.md"])
  assert.equal(await read(desk, "zz/here.md"), "added\n")
})

test("#4384: words Git leaves out when it stores a file survive a lost index, and Git's own forms move on", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await mkShared()
  const names = ["draft.md", "expanded.md", "crlf.md"]
  await upstream(desk, elsewhere, { ".gitattributes": "draft.md ident\nexpanded.md ident\ncrlf.md text eol=crlf\n", "draft.md": "older $Id$\n", "expanded.md": "older $Id$\n", "crlf.md": "older\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  await write(desk, "draft.md", "older $Id: local draft only $\n")
  git(desk, ["add", "draft.md"])
  assert.match(await read(desk, "expanded.md"), /\$Id: [0-9a-f]{40} \$/u)
  await nextSecond()
  await upstream(desk, elsewhere, Object.fromEntries(names.map(name => [name, "newer\n"])))
  loseIndex(desk)
  await fs.utimes(path.join(desk, ".git/index"), 1, 1)
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(await read(desk, "draft.md"), "older $Id: local draft only $\n")
  assert.equal(await read(desk, "expanded.md"), "newer\n")
  assert.equal(await read(desk, "crlf.md"), "newer\r\n")
  assert.deepEqual(status(desk), [" M draft.md"])
})

const bytes = root => fs.readFile(path.join(root, ".git/index"))
const recovers = args => args.includes("read-tree") && args.includes("-u")
for (const when of ["before Desk writes the files", "after Desk writes the files", "as Desk installs the index"]) for (const what of ["switched", "saved"]) test(`#4384: a branch ${what} ${when} keeps its own index and files`, { skip: noChangeTimes }, async () => {
  // The update stopped before it wrote anything, so Desk can tell that nobody deleted added.md.
  const { desk } = await lostIndex({ written: [], removed: false })
  await write(desk, "staged.md", "staged on purpose\n")
  git(desk, ["add", "--", "staged.md"])
  git(desk, ["branch", "other"])
  const [before, index, tip] = [status(desk), await bytes(desk), git(desk, ["rev-parse", "HEAD"]).trim()]
  const saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save"]).trim()
  let moved = false
  let wrote = false
  const change = () => {
    moved = true
    git(desk, what === "switched" ? ["symbolic-ref", "HEAD", "refs/heads/other"] : ["update-ref", "refs/heads/main", saved])
  }
  const spawnGit = (cmd, args, opts) => {
    if (!moved && when.startsWith("before") && recovers(args)) change()
    const result = spawnSync(cmd, args, opts)
    if (!moved && when.startsWith("after") && recovers(args)) change()
    // Desk looks at the branch once more between writing the files and installing the index.
    if (!moved && wrote && args.includes("rev-parse") && args.at(-1) === "HEAD") change()
    wrote ||= recovers(args)
    return result
  }
  const first = catchUpBehind({ root: desk, spawnGit })
  assert.ok(moved)
  assert.deepEqual([first.state, first.reason], ["behind", "moved"])
  assert.deepEqual(await bytes(desk), index)
  assert.equal(git(desk, ["rev-parse", "other"]).trim(), tip)
  assert.equal(git(desk, ["rev-parse", "main"]).trim(), what === "saved" ? saved : tip)
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
  if (what === "switched") {
    assert.deepEqual(status(desk), before)
    // As somebody's own `git status` does: every file that was put back gets its new change time in the index.
    if (!when.startsWith("before")) git(desk, ["update-index", "--refresh"])
    git(desk, ["symbolic-ref", "HEAD", "refs/heads/main"])
  }
  catchUpBehind({ root: desk })
  assert.deepEqual(status(desk), ["A  staged.md"])
  assert.equal(git(desk, ["rev-parse", "main"]).trim(), what === "saved" ? saved : tip)
})

for (const toFolder of [true, false]) test(`#4384: a lost update that turned a ${toFolder ? "file into a folder" : "folder into a file"} is settled when some of it is already staged`, { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await mkShared()
  const [old, next] = [["shape"], ["shape/child.md", "shape/other.md"]]
  const [from, to] = toFolder ? [old, next] : [next, old]
  await upstream(desk, elsewhere, { ...Object.fromEntries(from.map(name => [name, "before\n"])), "changed.md": "one\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  await nextSecond()
  await removeTree(path.join(elsewhere, "shape"))
  await upstream(desk, elsewhere, { ...Object.fromEntries(to.map(name => [name, "after\n"])), "changed.md": "two\n" })
  loseIndex(desk)
  await removeTree(path.join(desk, "shape"))
  for (const name of to) await write(desk, name, "after\n")
  git(desk, ["add", "-A", "--", "shape"])
  if (toFolder) git(desk, ["update-index", "--force-remove", "shape/other.md"])
  const result = catchUpBehind({ root: desk })
  assert.equal(result.state, "current")
  for (const name of to) assert.equal(await read(desk, name), "after\n")
  assert.equal(await read(desk, "changed.md"), "two\n")
  assert.deepEqual(status(desk), [])
})

test("#4384: a recovery that fails with nothing left to fetch is reported, stays reported, and clears once it works", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false })
  const refuse = (cmd, args, opts) => recovers(args) ? fail() : spawnSync(cmd, args, opts)
  const first = catchUpBehind({ root: desk, spawnGit: refuse })
  assert.deepEqual([first.state, first.reason], ["behind", "index_unverified"])
  assert.match(first.detail, /changed\.md/u)
  updateSyncStatus(desk, env, { checkout: first })
  const receipt = deskPushReceipt({ root: desk, env, published: true })
  assert.match(receipt.desk_note, /An earlier update stopped before its index was installed/u)
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), [])
})

test("#4384: an update that only added files says so when nothing shows whether its index was lost", async () => {
  const { desk, elsewhere } = await mkShared()
  await nextSecond()
  await upstream(desk, elsewhere, { "one.md": "added\n", "two.md": "added\n" })
  loseIndex(desk)
  for (const name of ["one.md", "two.md"]) await write(desk, name, "added\n")
  const before = status(desk)
  const result = catchUpBehind({ root: desk })
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /one\.md, two\.md are staged as before it/u)
  assert.deepEqual(status(desk), before)
  git(desk, ["restore", "--staged", "--", "one.md", "two.md"])
  assert.equal(catchUpBehind({ root: desk }).state, "current")
})

async function onlyAdded(...names) {
  const { desk, elsewhere } = await mkShared()
  await nextSecond()
  await upstream(desk, elsewhere, Object.fromEntries(names.map(name => [name, "added\n"])))
  loseIndex(desk)
  for (const name of names) await write(desk, name, "added\n")
  return { desk, elsewhere }
}

test("#4384: an update that only added files doesn't stop later ones that leave those files alone", async () => {
  const { desk, elsewhere } = await onlyAdded("one.md", "two.md")
  const before = status(desk)
  await upstream(desk, elsewhere, { "other.md": "unrelated\n" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  level(desk)
  assert.deepEqual(status(desk), before)
  assert.equal(await read(desk, "other.md"), "unrelated\n")
})

for (const [why, next, spawnGit] of [
  ["takes it away again", { "one.md": null }, spawnSync],
  ["changes something else and Git can't compare the two", { "other.md": "unrelated\n" }, (cmd, args, opts) => args.includes("diff-index") && args.at(-1) === "one.md" ? fail() : spawnSync(cmd, args, opts)],
]) test(`#4384: a file such an update added is named, and not settled unseen, when upstream ${why}`, async () => {
  const { desk, elsewhere } = await onlyAdded("one.md")
  const before = status(desk)
  await upstream(desk, elsewhere, next)
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /one\.md is staged as before it.* git restore --staged on it$/u)
  assert.deepEqual(status(desk), before)
  assert.equal(await read(desk, "one.md"), "added\n")
})

// With the old index proven, nothing shows whether the update never wrote its only file or somebody deleted it.
for (const proven of [true, false]) test(`#4384: a file such an update added and that is gone ${proven ? "is named when the old index is proven" : "stays deleted when the old index is not proven"}`, { skip: noChangeTimes }, async () => {
  const { desk } = await onlyAdded("one.md")
  const at = proven ? 1 : new Date()
  await fs.utimes(path.join(desk, ".git/index"), at, at)
  await fs.unlink(path.join(desk, "one.md"))
  const result = catchUpBehind({ root: desk })
  assert.deepEqual([result.state, result.reason], proven ? ["behind", "index_unverified"] : ["current", undefined])
  if (proven) assert.match(result.detail, /whether it never wrote one\.md or somebody deleted it since/u)
  assert.deepEqual(status(desk), ["D  one.md"])
})

test("#4384: an update's only file, staged back on purpose, stays staged while later updates arrive", async () => {
  const { desk, elsewhere } = await mkShared()
  await upstream(desk, elsewhere, { "one.md": "older\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  await upstream(desk, elsewhere, { "one.md": "newer\n" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  git(desk, ["restore", "--staged", "--source=HEAD~1", "--", "one.md"])
  // As under a Desk that didn't yet note which commit's index it had seen in place.
  await fs.rm(path.join(desk, ".git/desk-index-settled"))
  await upstream(desk, elsewhere, { "other.md": "unrelated\n" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["show", ":one.md"]), "older\n")
  assert.equal(await read(desk, "one.md"), "newer\n")
  assert.equal(await read(desk, "other.md"), "unrelated\n")
})

test("#4384: when Git can't put the files back after a switch, they're named and the next sync on the first branch finishes", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false })
  git(desk, ["branch", "other"])
  const index = await bytes(desk)
  let writes = 0
  const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
    if (!recovers(args)) return spawnSync(cmd, args, opts)
    writes += 1
    if (writes === 2) return fail()
    git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(writes, 2)
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /could not put these files back: .*changed\.md/u)
  assert.deepEqual(await bytes(desk), index)
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/main"])
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), [])
})

test("#4384: Windows refuses a lost index it can't prove and names the files", { skip: process.platform !== "win32" }, async () => {
  const { desk } = await lostIndex({ written: ["changed.md", "added.md", "edited.md", "untouched.md"] })
  const before = status(desk)
  const result = catchUpBehind({ root: desk })
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /changed\.md/u)
  assert.deepEqual(status(desk), before)
})

for (const later of [false, true]) test(`#4384: Windows names a missing addition from an unverifiable update${later ? " beside a later incoming commit" : " at equal tips"}`, { skip: process.platform !== "win32" }, async () => {
  const { desk, elsewhere } = await lostIndex({ written: [], removed: false })
  await write(desk, "draft.md", "untracked draft\n")
  await write(desk, "mine.md", "staged draft\n")
  git(desk, ["add", "--", "mine.md"])
  await write(desk, "mine.md", "unstaged draft\n")
  if (later) await publishNext(desk, elsewhere, "other.md")
  const before = status(desk)
  const index = await bytes(desk)
  const result = await syncWorkspace({ root: desk, env, scheduleDelivery: () => null })
  assert.equal(readSyncStatus({ root: desk, env }).checkout?.reason, "index_unverified")
  const full = await desk_status({ deskRoot: desk, env })
  const compact = compactStatus(full)
  for (const said of [result.checkout_warning, full.sync.checkout_warning, compact.summary, deskPushReceipt({ root: desk, env, published: true }).desk_note]) {
    assert.match(said, /added\.md/u)
  }
  assert.match(compact.fix, /compare git diff --cached and git diff before retrying sync/u)
  assert.deepEqual(await bytes(desk), index)
  assert.deepEqual(status(desk), before)
  assert.equal(existsSync(path.join(desk, "added.md")), false)
  assert.equal(git(desk, ["show", ":mine.md"]), "staged draft\n")
  assert.equal(await read(desk, "mine.md"), "unstaged draft\n")
  assert.equal(await read(desk, "draft.md"), "untracked draft\n")
})

test("#4384: an ignored file where a lost update still has to write stays, and is named until it's moved", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false, extra: ["shape"] })
  await write(desk, ".git/info/exclude", "*.private\n")
  await write(desk, "shape/notes.private", "only here\n")
  const before = status(desk)
  for (const attempt of ["first", "next"]) {
    const result = catchUpBehind({ root: desk })
    assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"], attempt)
    assert.match(result.detail, /files Git has no copy of are in the way: shape\/notes\.private/u)
    assert.equal(await read(desk, "shape/notes.private"), "only here\n")
    assert.deepEqual(status(desk), before)
  }
  await fs.rename(path.join(desk, "shape"), path.join(desk, "mine.private"))
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(await read(desk, "shape"), "added\n")
  assert.deepEqual(status(desk), [])
})

test("#4384: after a switch interrupts the recovery, a file edited since is kept as an edit and the rest moves on", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false })
  git(desk, ["branch", "other"])
  let moved = false
  catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
    if (!moved && recovers(args)) {
      moved = true
      git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
    }
    return spawnSync(cmd, args, opts)
  } })
  assert.ok(moved)
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/main"])
  await write(desk, "edited.md", "my draft\n")
  catchUpBehind({ root: desk })
  assert.deepEqual(status(desk), [" M edited.md"])
  assert.equal(await read(desk, "edited.md"), "my draft\n")
  assert.equal(await read(desk, "added.md"), "added\n")
  assert.ok(!existsSync(path.join(desk, ".git/desk-files-put-back")))
})

test("#4384: a file somebody takes out of the index between Desk's two looks stays out, and so does the next commit", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex()
  git(desk, ["add", "--", "added.md"])
  let removed = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!removed && args.includes("diff-tree") && args.includes("--stdin")) {
      assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
      removed = true
      git(desk, ["rm", "-q", "--cached", "--", "added.md"])
    }
    return result
  }
  catchUpBehind({ root: desk, spawnGit })
  assert.ok(removed)
  assert.deepEqual(staged(desk), ["D\tadded.md"])
  assert.equal(await read(desk, "added.md"), "added\n")
  git(desk, ["commit", "-qm", "stop tracking it"])
  assert.equal(git(desk, ["diff", "--name-status", "HEAD~1", "HEAD"]).trim(), "D\tadded.md")
})

for (const reached of ["none of them", "only the first"]) for (const later of [false, true]) test(`#4384: two updates in a row that lost their index, with ${reached} written, are finished${later ? " when another commit arrives" : ""}`, { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await behind()
  loseIndex(desk)
  if (reached === "only the first") {
    for (const name of ["changed.md", "added.md", "edited.md", "untouched.md"]) await write(desk, name, git(desk, ["show", `HEAD:${name}`]))
    await fs.unlink(path.join(desk, "removed.md"))
  }
  await nextSecond()
  await upstream(desk, elsewhere, { "changed.md": "changed.md three\n" })
  await nextSecond()
  loseIndex(desk)
  await write(desk, "mine.md", "my draft\n")
  if (later) await upstream(desk, elsewhere, { "other.md": "unrelated\n" })
  assert.equal(catchUpBehind({ root: desk }).state, later ? "caught_up" : "current")
  level(desk)
  assert.deepEqual(status(desk), [" M mine.md"])
  assert.equal(await read(desk, "mine.md"), "my draft\n")
  assert.equal(await read(desk, "changed.md"), "changed.md three\n")
  assert.equal(await read(desk, "edited.md"), "edited.md two\n")
  assert.equal(await read(desk, "added.md"), "added\n")
  assert.ok(!existsSync(path.join(desk, "removed.md")))
})

for (const choice of ["bring it back", "keep it deleted"]) test(`#4384: a missing addition nothing can explain is named, and the command to ${choice} works`, { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await mkShared()
  await upstream(desk, elsewhere, { "z.txt": "one\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  await nextSecond()
  await upstream(desk, elsewhere, { "a.sh": "added\n", "z.txt": "two\n" })
  loseIndex(desk)
  await write(desk, "draft.md", "my draft\n")
  const before = status(desk)
  const result = catchUpBehind({ root: desk })
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /whether it never wrote a\.sh or somebody deleted it since/u)
  assert.deepEqual(status(desk), before)
  const command = choice === "bring it back" ? ["restore", "--staged", "--worktree", "--", "a.sh"] : ["commit", "-qm", "delete it", "--", "a.sh"]
  assert.ok(result.detail.includes(`git ${command.filter(word => !["-qm", "delete it"].includes(word)).join(" ")}`), result.detail)
  git(desk, command)
  catchUpBehind({ root: desk })
  assert.deepEqual(status(desk), ["?? draft.md"])
  assert.equal(await read(desk, "draft.md"), "my draft\n")
  assert.equal(await read(desk, "z.txt"), "two\n")
  assert.equal(existsSync(path.join(desk, "a.sh")), choice === "bring it back")
})

test("#4384: an ignored file made during a recovery isn't written over when a switch undoes it", { skip: noChangeTimes }, async () => {
  const { desk } = await lostIndex({ written: [], removed: false })
  await write(desk, ".git/info/exclude", "/removed.md\n")
  git(desk, ["branch", "other"])
  let switched = false
  const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (!switched && recovers(args)) {
      switched = true
      assert.ok(!existsSync(path.join(desk, "removed.md")))
      writeFileSync(path.join(desk, "removed.md"), "only here\n")
      git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
    }
    return answer
  } })
  assert.ok(switched)
  assert.deepEqual([result.state, result.reason], ["behind", "index_unverified"])
  assert.match(result.detail, /could not put these files back: .*removed\.md/u)
  assert.equal(await read(desk, "removed.md"), "only here\n")
})

for (const anotherMove of [false, true]) test(`#4384: a private save ${anotherMove ? "between two lost updates" : "after a lost update"} leaves its staging and working text alone`, { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await lostIndex()
  await upstream(desk, elsewhere, { "changed.md": "private save\n" })
  git(desk, ["update-ref", "-m", "private save", "refs/heads/main", "origin/main", "HEAD"])
  if (anotherMove) {
    await nextSecond()
    await upstream(desk, elsewhere, { "changed.md": "a later update\n" })
    loseIndex(desk)
  }
  const stagedText = git(desk, ["show", ":changed.md"])
  const workingText = await read(desk, "changed.md")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(git(desk, ["show", ":changed.md"]), stagedText)
  assert.equal(await read(desk, "changed.md"), workingText)
  assert.equal(await read(desk, "untouched.md"), "untouched.md two\n")
})

test("#4384: an addition deleted after recovery saw it stays staged for deletion, even when it is the only leftover", { skip: noChangeTimes }, async () => {
  const { desk } = await onlyAdded("one.md")
  await fs.utimes(path.join(desk, ".git/index"), 1, 1)
  let compared = 0
  const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (args.includes("diff-tree") && args.includes("--stdin") && ++compared === 2) unlinkSync(path.join(desk, "one.md"))
    return answer
  } })
  assert.equal(compared, 2)
  assert.equal(result.state, "current")
  assert.deepEqual(staged(desk), ["D\tone.md"])
  git(desk, ["commit", "-qm", "keep it deleted"])
  assert.equal(git(desk, ["ls-tree", "--name-only", "HEAD", "--", "one.md"]), "")
})

test("#4384: a re-added file missing beside its staged new name keeps the missing working copy", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await mkShared()
  await upstream(desk, elsewhere, { "one.md": "one\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  await nextSecond()
  await upstream(desk, elsewhere, { "one.md": null })
  loseIndex(desk)
  await nextSecond()
  await upstream(desk, elsewhere, { "one.md": "two\n" })
  loseIndex(desk)
  await fs.unlink(path.join(desk, "one.md"))
  await write(desk, "renamed.md", "two\n")
  git(desk, ["add", "--", "renamed.md"])
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(existsSync(path.join(desk, "one.md")), false)
  assert.equal(git(desk, ["show", ":renamed.md"]), "two\n")
  assert.equal(await read(desk, "renamed.md"), "two\n")
  assert.deepEqual(status(desk), [" D one.md", "A  renamed.md"])
})

test("#4384: several unexplained missing additions are named together and can be restored without touching a draft", { skip: noChangeTimes }, async () => {
  const { desk, elsewhere } = await mkShared()
  await upstream(desk, elsewhere, { "z.txt": "one\n" })
  git(desk, ["pull", "-q", "--ff-only"])
  git(desk, ["config", "checkout.workers", "1"])
  await nextSecond()
  await upstream(desk, elsewhere, { "a.sh": "added\n", "b.sh": "added\n", "z.txt": "two\n" })
  loseIndex(desk)
  await write(desk, "draft.md", "my draft\n")
  const before = status(desk)
  const result = catchUpBehind({ root: desk })
  assert.equal(result.reason, "index_unverified")
  assert.match(result.detail, /whether it never wrote a\.sh, b\.sh or somebody deleted them since/u)
  assert.deepEqual(status(desk), before)
  git(desk, ["restore", "--staged", "--worktree", "--", "a.sh", "b.sh"])
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(status(desk), ["?? draft.md"])
  assert.equal(await read(desk, "draft.md"), "my draft\n")
  assert.equal(await read(desk, "z.txt"), "two\n")
})
