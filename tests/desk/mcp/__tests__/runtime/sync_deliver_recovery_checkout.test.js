import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, intercept, mkDiverged, requireLinear, write, card } from "./_sync_delivery.js"
import { blockedRef, deskPushNote, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { catchUpBehind, deliver, deliveryPaths, mergeDeskText, readUndeliveredCommits, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

for (const [index, working] of [
  ["shared notes\n", "incoming\n"],
  ["intermediate\n", "incoming\n"],
  ["intermediate\n", "local draft\n"],
  ["unpublished\n", "incoming\n"],
]) test(`#3731: working ${working.trim()}, index ${index.trim()}`, async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "intermediate\n", "first revision")
  await commit(elsewhere, file, "incoming\n", "second revision")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const before = git(desk, ["rev-parse", "HEAD"])
  await write(desk, file, index)
  await write(desk, "other.md", "unrelated staged work\n")
  git(desk, ["add", "--", file, "other.md"])
  await write(desk, file, working)
  const result = catchUpBehind({ root: desk })
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), working)
  assert.equal(git(desk, ["show", ":other.md"]), "unrelated staged work\n")
  if (working === "local draft\n") {
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: [file] })
    assert.equal(git(desk, ["rev-parse", "HEAD"]), before)
    assert.equal(git(desk, ["show", `:${file}`]), index)
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
    assert.equal(git(desk, ["status", "--porcelain", "--", file]), "")
    if (index === "unpublished\n") {
      const kept = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
      assert.ok(kept)
      assert.equal(git(desk, ["show", `${kept}:${file}`]), index)
    }
  }
})

test("#3731: refusing the index backup leaves the unique staged version in place", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "incoming")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  await write(desk, file, "only in the index\n")
  git(desk, ["add", "--", file])
  await write(desk, file, "incoming\n")
  let refused = false
  const spawnGit = intercept(args => args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/")), () => {
    refused = true
    return { status: 1, stdout: "", stderr: "cannot save index" }
  })
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit }), { state: "behind", reason: "local_changes", paths: [file] })
  assert.equal(refused, true)
  assert.equal(git(desk, ["show", `:${file}`]), "only in the index\n")
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
})

test("#3731: name drafts that obstruct incoming folders and files, even after the first refusal", async () => {
  const { desk, elsewhere } = await mkShared()
  for (const file of ["a.md", "folder/child.md", "notes.txt"]) await write(elsewhere, file, "incoming\n")
  git(elsewhere, ["add", "."])
  git(elsewhere, ["commit", "-qm", "new files"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const drafts = ["a.md", "folder", "notes.txt/x.md", "notes.txt/y.md"]
  for (const file of drafts) await write(desk, file, "draft\n")
  const result = catchUpBehind({ root: desk })
  assert.deepEqual(result.paths, drafts)
  for (const file of drafts) assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "draft\n")
})

test("#3731: a switch to another branch at the same commit during comparison leaves both branches alone", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "incoming")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const head = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["branch", "other"])
  await write(desk, file, "staged draft\n")
  git(desk, ["add", file])
  await write(desk, file, "incoming\n")
  let switched = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!switched && args.includes("hash-object")) {
      switched = true
      git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
    }
    return result
  }
  const checkout = catchUpBehind({ root: desk, spawnGit })
  assert.ok(switched)
  assert.equal(git(desk, ["rev-parse", "other"]), head)
  assert.equal(git(desk, ["rev-parse", "main"]), head)
  assert.equal(git(desk, ["show", `:${file}`]), "staged draft\n")
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
  assert.equal(checkout.reason, "moved")
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
})

for (const tracked of [false, true]) test(`#3745: a later refusal or interruption preserves a matching ${tracked ? "tracked" : "untracked"} attributes file`, async () => {
  const { desk, elsewhere } = await mkShared()
  const attrs = "friends/.gitattributes"
  const file = path.join(desk, attrs)
  await commit(elsewhere, "z.txt", "1\n", "base")
  if (tracked) await commit(elsewhere, attrs, "old\n", "old attributes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  git(desk, ["merge", "--ff-only", "-q", "origin/main"])
  await commit(elsewhere, attrs, "attr\n", "incoming attributes")
  await commit(elsewhere, "z.txt", "theirs\n", "incoming edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  if (tracked) {
    await write(desk, attrs, "unique staged attributes\n")
    git(desk, ["add", "--", attrs])
  }
  await write(desk, attrs, "attr\n")
  await fs.chmod(file, 0o751)
  const snapshot = async () => ({
    head: git(desk, ["rev-parse", "HEAD"]),
    index: git(desk, ["ls-files", "--stage", "-z"]),
    bytes: await fs.readFile(file, "utf8"),
    mode: (await fs.stat(file)).mode,
  })
  const before = await snapshot()
  await write(desk, "z.txt", "edited\n")
  const behind = { state: "behind", reason: "local_changes", paths: ["z.txt"] }
  assert.deepEqual(catchUpBehind({ root: desk }), behind)
  assert.deepEqual(await snapshot(), before)

  const resetDraft = () => git(desk, ["restore", "--worktree", "--", "z.txt"])
  resetDraft()
  // Desk names an untracked file before it asks Git to move, so then the repair is the first read-tree.
  const repair = tracked ? 2 : 1
  let reads = 0
  const lateDraft = (cmd, args, opts) => {
    if (args.includes("read-tree") && ++reads === repair) writeFileSync(path.join(desk, "z.txt"), "late edit\n")
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: lateDraft }), behind)
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "late edit\n")

  resetDraft()
  const refuseRef = intercept(args => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stderr: "branch busy" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: refuseRef }).reason, "moved")
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "1\n")

  // Exit without unwinding finally blocks at the boundary before the repair's read-tree.
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    let reads = 0
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      if (args.includes("read-tree") && ++reads === ${repair}) process.exit(77)
      return spawnSync(cmd, args, opts)
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 77, stopped.stderr)
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "1\n")
})

test("#3745: a refused branch update keeps an already staged incoming version on the first checkout attempt", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "new notes")
  await commit(elsewhere, "z.txt", "new file\n", "another file")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "incoming\n")
  git(desk, ["add", "--", file])
  const before = git(desk, ["ls-files", "--stage", "-z"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const fail = intercept(args => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stderr: "branch busy" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: fail }).reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(git(desk, ["ls-files", "--stage", "-z"]), before)
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
  assert.equal(existsSync(path.join(desk, "z.txt")), false)
})

// Runs a catch-up in its own process that dies, without unwinding, at a Git call: `when` is before or after that call.
function dieAt(desk, call, when) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      const now = ${JSON.stringify(call)}.every(word => args.includes(word))
      if (now && ${when === "before"}) process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (now && result.status === 0) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 79, stopped.stderr)
}

const indexFiles = async desk => (await fs.readdir(path.join(desk, ".git"))).filter(name => name.startsWith("index"))

test("#3745: the next sync installs the index of a repair that died after the branch moved", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "new notes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "only in original index\n")
  await write(desk, "keep.md", "unrelated\n")
  git(desk, ["add", "--", file, "keep.md"])
  await write(desk, file, "incoming\n")
  dieAt(desk, ["update-ref", "-m"], "after")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(git(desk, ["show", `:${file}`]), "only in original index\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(git(desk, ["status", "--porcelain"]), "A  keep.md\n")
  const backup = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
  assert.equal(git(desk, ["show", `${backup}:${file}`]), "only in original index\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3745: a matching file arriving once the move has locked the index survives a rejected branch update", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "friends/.gitattributes"
  const absolute = path.join(desk, file)
  await commit(elsewhere, file, "attr\n", "new attributes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await fs.mkdir(path.dirname(absolute))
  let mode
  const head = git(desk, ["rev-parse", "HEAD"])
  let writer
  let expectedIndex
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref") && args.includes("-m")) return { status: 1, stderr: "branch busy" }
    if (!writer && args.includes("read-tree")) {
      writeFileSync(absolute, "attr\n", { mode: 0o641, flag: "wx" })
      mode = statSync(absolute).mode
      writer = spawnSync("git", ["-C", desk, "add", "--", file], { encoding: "utf8" })
      expectedIndex = git(desk, ["ls-files", "--stage", "-z"])
    }
    return spawnSync(cmd, args, opts)
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.match(writer.stderr, /index\.lock/u, "nothing can be staged between the snapshot and the move")
  assert.equal(result.reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(await fs.readFile(absolute, "utf8"), "attr\n")
  assert.equal((await fs.stat(absolute)).mode, mode)
  assert.equal(git(desk, ["ls-files", "--stage", "-z"]), expectedIndex)
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
})

for (const unreadable of [false, true]) test(`#3745: a timed-out branch update that landed leaves a ${unreadable ? "recoverable" : "consistent"} index`, async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  const absolute = path.join(desk, file)
  await commit(elsewhere, file, "incoming\n", "new notes")
  await commit(elsewhere, "z.txt", "arrived\n", "another change")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "staged only\n")
  await write(desk, "keep.md", "unrelated\n")
  git(desk, ["add", "--", file, "keep.md"])
  await write(desk, file, "incoming\n")
  await fs.chmod(absolute, 0o751)
  const mode = (await fs.stat(absolute)).mode
  let landed = false
  const timeout = { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  const spawnGit = (cmd, args, opts) => {
    if (landed && unreadable && (args.includes("rev-parse") || args.includes("status"))) return timeout
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes("-m") && result.status === 0) {
      landed = true
      return timeout
    }
    return result
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.ok(landed)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(await fs.readFile(absolute, "utf8"), "incoming\n")
  assert.equal((await fs.stat(absolute)).mode, mode)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "arrived\n")
  assert.equal(git(desk, ["show", ":keep.md"]), "unrelated\n")
  const backup = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
  assert.equal(git(desk, ["show", `${backup}:${file}`]), "staged only\n")
  if (unreadable) {
    assert.equal(result.reason, "index_unverified")
    assert.equal(git(desk, ["show", `:${file}`]), "staged only\n")
    const attempt = catchUpBehind({ root: desk })
    assert.equal(attempt.reason, "index_unverified")
    assert.match(attempt.fix, /index\.lock.*git diff --cached/iu)
    const worker = await runPushWorker({ root: desk, clock: instantClock, fileProblem: () => assert.fail("must not file") })
    assert.equal(worker.result, "behind")
    const status = compactStatus(await desk_status({ deskRoot: desk }))
    assert.equal(status.state, "degraded")
    assert.match(status.fix, /index\.lock.*git diff --cached/iu)
    assert.doesNotMatch(status.sync, /in sync/iu)
    const sync = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery: () => assert.fail("must not start a worker") })
    assert.equal(sync.state, "unresolved")
    assert.match(sync.diagnostic, /index\.lock.*git diff --cached/isu)
    assert.equal(git(desk, ["show", `:${file}`]), "staged only\n")
    assert.ok(existsSync(path.join(desk, ".git/index.lock")))
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(desk, ["show", `:${file}`]), "incoming\n")
    assert.equal(git(desk, ["show", ":z.txt"]), "arrived\n")
    assert.equal(catchUpBehind({ root: desk }).state, "current")
    assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
  }
})

async function behindBy(change, config = []) {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "z.txt", "one\n", "a file to change")
  await commit(elsewhere, "old.txt", "a file to move, long enough for Git to see a rename\n", "a file to move")
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  for (const [key, value] of config) git(desk, ["config", key, value])
  await change(elsewhere)
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "incoming"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return { desk, elsewhere }
}

const reshape = async elsewhere => {
  await write(elsewhere, "z.txt", "two\n")
  await write(elsewhere, "new file.md", "added\n")
  await fs.mkdir(path.join(elsewhere, "old"), { recursive: true })
  git(elsewhere, ["mv", "old.txt", "old/moved.txt"])
}

for (const when of ["before", "after"]) for (const [name, config] of [["", []], [" with CRLF files", [["core.autocrlf", "true"]]]]) {
  test(`#3745: a Desk that dies ${when} an ordinary move writes its files${name} stops neither the next catch-up nor a save`, async () => {
    const { desk } = await behindBy(reshape, config)
    dieAt(desk, ["read-tree"], when)
    assert.ok((await indexFiles(desk)).includes("index.lock"))
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    assert.equal(git(desk, ["status", "--porcelain"]), "")
    assert.deepEqual(await indexFiles(desk), ["index"])
    await commit(desk, "saved.md", "saved\n", "a later save")
  })
}

test("#3745: a dead Desk's lock goes even after a save has moved the branch", async () => {
  const { desk } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "before")
  const saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
  git(desk, ["update-ref", "refs/heads/main", saved])
  catchUpBehind({ root: desk })
  assert.ok(!(await indexFiles(desk)).includes("index.lock"))
  await commit(desk, "saved.md", "saved\n", "a later save")
})

test("#3745: a catch-up leaves a lock alone while its Desk, that Desk's Git call or another Git writer may still be using it", async () => {
  const { desk } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "before")
  const lock = path.join(desk, ".git", "index.lock")
  const dead = await fs.readFile(lock, "utf8")
  const refuses = async (text) => {
    await fs.writeFile(lock, text)
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
    assert.equal(await fs.readFile(lock, "utf8"), text)
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  }
  await refuses("another Git writer's index")
  await refuses(dead.replace(/(process |desk-)\d+/gu, `$1${process.pid}`))
  const writing = path.join(desk, ".git", `${/index\.desk-\d+/u.exec(dead)[0]}.lock`)
  writeFileSync(writing, "")
  await refuses(dead)
  // A Git call that stopped with its Desk, as in a power cut, leaves a lock that nothing will finish.
  const old = new Date(Date.now() - 60 * 60_000)
  await fs.utimes(writing, old, old)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3745: another Git writer's lock on a current checkout is not reported as an unfinished update", async () => {
  const { desk } = await mkShared()
  await write(desk, "draft.md", "staged\n")
  git(desk, ["add", "draft.md"])
  await write(desk, ".git/index.lock", "")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
})

test("#3745: an edit made in the same second as the last index write, and of the same size, stops the move", async () => {
  const { desk } = await behindBy(reshape)
  const file = path.join(desk, "z.txt")
  const index = path.join(desk, ".git", "index")
  // Git recorded this size and time; the index was written in that same second.
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000)
  await fs.utimes(file, second, second)
  git(desk, ["config", "core.trustctime", "false"])
  git(desk, ["config", "core.checkStat", "minimal"])
  git(desk, ["update-index", "--refresh"])
  await fs.utimes(index, second, second)
  writeFileSync(file, "0ne\n")
  await fs.utimes(file, second, second)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(await fs.readFile(file, "utf8"), "0ne\n")
})

test("#3745: a save that lands during the move leaves nothing staged, keeps a staged file, and the next catch-up is not blocked", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  git(desk, ["add", "new file.md"])
  let saved
  const spawnGit = (cmd, args, opts) => {
    if (!saved && args.includes("read-tree")) {
      saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
      git(desk, ["update-ref", "refs/heads/main", saved])
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), saved)
  assert.equal(git(desk, ["status", "--porcelain"]), "A  \"new file.md\"\n")
  assert.equal(await fs.readFile(path.join(desk, "new file.md"), "utf8"), "added\n")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  git(desk, ["rm", "-q", "--cached", "new file.md"])
  assert.equal(deliver({ root: desk }).checkout.state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a dead Desk's move finishes when it turned a file into a folder and upstream has moved on since", async () => {
  const { desk, elsewhere } = await behindBy(async elsewhere => {
    await write(elsewhere, "z.txt", "two\n")
    git(elsewhere, ["rm", "-q", "old.txt"])
    await write(elsewhere, "old.txt/inside.md", "a folder now\n")
  })
  dieAt(desk, ["read-tree"], "after")
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3731: a missing file beside a matching one does not stop the move", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  unlinkSync(path.join(desk, "z.txt"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a repair that cannot put its files back after a save lands releases the index and keeps the edit", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  let edited = false
  const spawnGit = (cmd, args, opts) => {
    if (!edited && args.includes("update-ref") && args.includes("-m")) {
      edited = true
      const saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
      git(desk, ["update-ref", "refs/heads/main", saved])
      writeFileSync(path.join(desk, "z.txt"), "an edit in the meantime\n")
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "moved")
  assert.ok(edited)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "an edit in the meantime\n")
  assert.deepEqual((await indexFiles(desk)).sort(), ["index", "index.desk-unfinished"])
  await commit(desk, "saved.md", "saved\n", "a later save")
  assert.deepEqual(deliver({ root: desk }).checkout, { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "an edit in the meantime\n")
})

test("#3745: while another Desk moves the checkout, no file is blamed", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  let sibling
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("read-tree")) sibling ??= catchUpBehind({ root: desk })
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "caught_up")
  assert.deepEqual(sibling, { state: "behind", reason: "moved" })
})

// A Desk died after writing z.txt for one commit, and upstream has changed z.txt again since.
