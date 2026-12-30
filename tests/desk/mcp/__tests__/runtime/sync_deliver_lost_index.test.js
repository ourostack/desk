import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, promises as fs, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { commit, git, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushReceipt, readSyncStatus, staleCheckoutWarning, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const env = process.env
const CAUGHT_UP = "desk: catch up with delivered commits"
// Windows doesn't keep a file's change time, so there Desk can't tell and leaves everything where it is.
const noChangeTimes = process.platform === "win32" ? "Windows keeps no change time for a file" : false
const read = (root, name) => fs.readFile(path.join(root, name), "utf8")
const status = root => git(root, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean).sort()
const publish = root => git(root, ["push", "-q", "origin", "main"])
// Git keeps the time of a move in whole seconds.
const nextSecond = () => new Promise(resolve => setTimeout(resolve, 1_100))

async function behind({ extra = [] } = {}) {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["changed.md", "removed.md", "untouched.md", "edited.md", "mine.md"]) await commit(elsewhere, name, `${name} one\n`, `add ${name}`)
  publish(elsewhere)
  git(desk, ["pull", "-q", "--ff-only"])
  await nextSecond()
  for (const name of ["changed.md", "untouched.md", "edited.md"]) await write(elsewhere, name, `${name} two\n`)
  for (const name of ["added.md", ...extra]) await write(elsewhere, name, "added\n")
  await fs.unlink(path.join(elsewhere, "removed.md"))
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "two"])
  publish(elsewhere)
  git(desk, ["fetch", "-q"])
  return { desk, elsewhere }
}

const loseIndex = desk => git(desk, ["update-ref", "--no-deref", "-m", CAUGHT_UP, "refs/heads/main", "origin/main", "HEAD"])

// What the reported desk held: the branch moved, the files were written, and neither the index nor any record of the move was left.
async function lostIndex({ written = ["changed.md", "added.md", "edited.md"], removed = true, extra } = {}) {
  const { desk, elsewhere } = await behind({ extra })
  loseIndex(desk)
  for (const name of written) await write(desk, name, git(desk, ["show", `HEAD:${name}`]))
  if (removed) await fs.unlink(path.join(desk, "removed.md"))
  return { desk, elsewhere }
}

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
  assert.deepEqual(status(desk), [" D added.md"])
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
