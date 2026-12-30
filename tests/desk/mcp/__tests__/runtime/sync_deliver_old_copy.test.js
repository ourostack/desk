import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { promises as fs, existsSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commit, git, instantClock, intercept, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const FILE = "notes/shared.md"
const blocked = { state: "behind", reason: "local_changes", paths: [FILE] }

async function published(...versions) {
  const { desk, elsewhere } = await mkShared()
  for (const text of versions) await commit(elsewhere, FILE, text, `publish ${text.trim()}`)
  return { desk, elsewhere, fetch: () => {
    git(elsewhere, ["push", "-q", "origin", "main"])
    git(desk, ["fetch", "-q", "origin"])
  } }
}

const onDisk = (desk, file = FILE) => fs.readFile(path.join(desk, file), "utf8")

function assertCurrent(desk) {
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
}

test("#4384: historical bytes without an interrupted-move receipt remain an intentional or ambiguous edit", async () => {
  const { desk, fetch } = await published("one\n", "two\n")
  fetch()
  await write(desk, FILE, "one\n")
  const head = git(desk, ["rev-parse", "HEAD"])
  const index = git(desk, ["ls-files", "--stage"])
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await onDisk(desk), "one\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(git(desk, ["ls-files", "--stage"]), index)
})

test("#3731: a file holding any version main has since replaced doesn't stop the catch-up", async () => {
  for (const copy of ["one\n", "two\n", "three\n"]) {
    const { desk, fetch } = await published("one\n", "two\n", "three\n", "four\n")
    fetch()
    await write(desk, FILE, copy)
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up", copy)
    assert.equal(await onDisk(desk), "four\n")
    assertCurrent(desk)
  }
})

test("#3731: an old copy of a file main has since archived goes with it, and other work is left alone", async () => {
  const { desk, elsewhere, fetch } = await published("one\n")
  await fs.mkdir(path.join(elsewhere, "_archive"))
  git(elsewhere, ["mv", FILE, "_archive/shared.md"])
  git(elsewhere, ["commit", "-qm", "archive"])
  fetch()
  await write(desk, FILE, "one\n")
  await write(desk, "other.md", "staged elsewhere\n")
  git(desk, ["add", "other.md"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(existsSync(path.join(desk, FILE)), false)
  assert.equal(await onDisk(desk, "_archive/shared.md"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]).trim(), "A  other.md")
})

test("#3731: an untracked old copy of a file that is new on main doesn't stop the catch-up", async () => {
  const { desk, elsewhere, fetch } = await published()
  await commit(elsewhere, "new.md", "one\n", "add")
  await commit(elsewhere, "new.md", "two\n", "change")
  fetch()
  await write(desk, "new.md", "one\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await onDisk(desk, "new.md"), "two\n")
  assertCurrent(desk)
})

test("#3731: an old copy is found when it reached main through a merge, and beside a save that is still to go out", async () => {
  const { desk, elsewhere, fetch } = await published()
  git(elsewhere, ["checkout", "-q", "-b", "side"])
  await commit(elsewhere, FILE, "one\n", "side one")
  await commit(elsewhere, FILE, "two\n", "side two")
  git(elsewhere, ["checkout", "-q", "main"])
  git(elsewhere, ["merge", "-q", "--no-ff", "-m", "merge side", "side"])
  fetch()
  await commit(desk, "saved.md", "saved here\n", "save")
  await write(desk, FILE, "one\n")
  const result = await runPushWorker({ root: desk, clock: instantClock, fileProblem: () => {}, retryDelaysMs: [] })
  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.equal(await onDisk(desk), "two\n")
  assert.equal(await onDisk(desk, "saved.md"), "saved here\n")
  assertCurrent(desk)
})

test("#3731: anything that isn't exactly an old copy still stops the catch-up and is kept", async () => {
  const { desk, fetch } = await published("one\n", "two\n")
  fetch()
  const before = git(desk, ["rev-parse", "HEAD"])
  await write(desk, FILE, "one\nand mine\n")
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await onDisk(desk), "one\nand mine\n")
  // The same text staged was put there by somebody.
  await write(desk, FILE, "one\n")
  git(desk, ["add", FILE])
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(git(desk, ["show", `:${FILE}`]), "one\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), before)
})

test("#3731: a changed mode on an old copy is kept", { skip: process.platform === "win32" }, async () => {
  const { desk, fetch } = await published("one\n", "two\n")
  fetch()
  await write(desk, FILE, "one\n")
  await fs.chmod(path.join(desk, FILE), 0o755)
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await onDisk(desk), "one\n")
  assert.ok((await fs.stat(path.join(desk, FILE))).mode & 0o100)
})

test("#3731: going back to a version this checkout held itself is somebody's edit", async () => {
  const { desk, elsewhere, fetch } = await published("mine before\n", "level\n")
  fetch()
  git(desk, ["merge", "-q", "--ff-only", "@{u}"])
  await commit(elsewhere, FILE, "mine before\n", "revert")
  await commit(elsewhere, FILE, "newest\n", "newest")
  fetch()
  await write(desk, FILE, "mine before\n")
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await onDisk(desk), "mine before\n")
})

test("#3731: beside a real edit nothing moves, and only the edit is named", async () => {
  const { desk, elsewhere, fetch } = await published("one\n", "two\n")
  await commit(elsewhere, "draft.md", "incoming\n", "another file")
  fetch()
  await write(desk, FILE, "one\n")
  await write(desk, "draft.md", "my draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { ...blocked, paths: ["draft.md"] })
  assert.equal(await onDisk(desk), "one\n")
  assert.equal(await onDisk(desk, "draft.md"), "my draft\n")
})

test("#3731: when Git can't read the history, the copy stays and is named", async () => {
  for (const range of [/\.\./u, /^[0-9a-f]{40,64}$/u]) {
    const { desk, fetch } = await published("one\n", "two\n")
    fetch()
    await write(desk, FILE, "one\n")
    let refused = false
    const spawnGit = intercept(args => args.includes("rev-list") && args.includes("--full-history") && args.some(arg => range.test(arg)), () => {
      refused = true
      return { status: 128, stdout: "", stderr: "cannot read history" }
    })
    assert.deepEqual(catchUpBehind({ root: desk, spawnGit }), blocked)
    assert.equal(refused, true)
    assert.equal(await onDisk(desk), "one\n")
  }
})

test("#3731: a link that points where an older one did doesn't stop the catch-up", { skip: process.platform === "win32" }, async () => {
  const { desk, elsewhere, fetch } = await published()
  for (const target of ["one.md", "two.md"]) {
    await fs.rm(path.join(elsewhere, "current.md"), { force: true })
    await fs.symlink(target, path.join(elsewhere, "current.md"))
    git(elsewhere, ["add", "current.md"])
    git(elsewhere, ["commit", "-qm", target])
  }
  fetch()
  await fs.symlink("one.md", path.join(desk, "current.md"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await fs.readlink(path.join(desk, "current.md")), "two.md")
  assertCurrent(desk)
})

test("#3731: a copy that goes away while Desk compares it isn't taken for an old one", async () => {
  const { desk, fetch } = await published("one\n", "two\n")
  fetch()
  const before = git(desk, ["rev-parse", "HEAD"])
  await write(desk, FILE, "one\n")
  let gone = false
  const spawnGit = (command, args, options) => {
    if (!gone && args.includes("rev-list") && args.some(arg => /^[0-9a-f]{40,64}$/u.test(arg))) {
      gone = true
      rmSync(path.join(desk, FILE))
    }
    return spawnSync(command, args, options)
  }
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit }), blocked)
  assert.equal(gone, true)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), before)
})

test("#3731: an edit made while Desk compares the copy is kept", async () => {
  const { desk, fetch } = await published("one\n", "two\n")
  fetch()
  await write(desk, FILE, "one\n")
  let edited = false
  const spawnGit = (command, args, options) => {
    if (!edited && args.includes("update-index") && args.includes("--index-info")) {
      edited = true
      writeFileSync(path.join(desk, FILE), "six\n")
    }
    return spawnSync(command, args, options)
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.equal(edited, true)
  assert.equal(result.state, "behind")
  assert.equal(await onDisk(desk), "six\n")
})

test("#3731: words that Git leaves out when it stores a file are kept, and an exact copy still moves on", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, ".gitattributes", "note.md ident\ncrlf.md text eol=crlf\n", "attributes")
  for (const text of ["starting text\n", "older $Id$\n", "newer text\n"]) {
    await commit(elsewhere, "note.md", text, text.trim())
    await commit(elsewhere, "crlf.md", text, `crlf ${text.trim()}`)
    if (text === "starting text\n") {
      git(elsewhere, ["push", "-q", "origin", "main"])
      git(desk, ["pull", "-q", "--ff-only"])
    }
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const before = git(desk, ["rev-parse", "HEAD"])
  const mine = "older $Id: local draft only $\n"
  await write(desk, "note.md", mine)
  assert.deepEqual(catchUpBehind({ root: desk }), { ...blocked, paths: ["note.md"] })
  assert.equal(await onDisk(desk, "note.md"), mine)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), before)
  // What Git itself writes for that version: the blob's own ID, and Windows line endings.
  const id = git(desk, ["rev-parse", "@{u}~2:note.md"]).trim()
  await write(desk, "note.md", `older $Id: ${id} $\n`)
  await write(desk, "crlf.md", "older $Id$\r\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await onDisk(desk, "note.md"), "newer text\n")
  assert.equal(await onDisk(desk, "crlf.md"), "newer text\r\n")
  assertCurrent(desk)
})

test("#3731: a person's own git log settings don't hide a version this checkout held", async () => {
  for (const setting of [["log.follow", "true"], ["log.diffMerges", "off"], ["log.diffMerges", "combined"], ["log.showRoot", "false"]]) {
    const { desk, elsewhere, fetch } = await published()
    if (setting[0] === "log.showRoot") {
      // Only the first commit of all ever holds this text.
      git(elsewhere, ["checkout", "-q", "--orphan", "older"])
      git(elsewhere, ["rm", "-rfq", "."])
      await commit(elsewhere, "file.md", "held\n", "first of all")
      git(elsewhere, ["checkout", "-q", "main"])
      git(elsewhere, ["merge", "-q", "--allow-unrelated-histories", "-m", "join", "older"])
    } else if (setting[0] === "log.follow") {
      await commit(elsewhere, "before.md", "held\n", "add")
      git(elsewhere, ["mv", "before.md", "file.md"])
      git(elsewhere, ["commit", "-qm", "rename"])
    } else {
      // Only the merge itself ever holds this text.
      await commit(elsewhere, "file.md", "start\n", "add")
      git(elsewhere, ["checkout", "-q", "-b", "side"])
      await commit(elsewhere, "side.md", "side\n", "side")
      git(elsewhere, ["checkout", "-q", "main"])
      git(elsewhere, ["merge", "-q", "--no-ff", "--no-commit", "side"])
      await write(elsewhere, "file.md", "held\n")
      git(elsewhere, ["add", "file.md"])
      git(elsewhere, ["commit", "-qm", "merge"])
    }
    await commit(elsewhere, "file.md", "level\n", "level")
    fetch()
    git(desk, ["merge", "-q", "--ff-only", "@{u}"])
    await commit(elsewhere, "file.md", "held\n", "revert")
    await commit(elsewhere, "file.md", "newest\n", "newest")
    fetch()
    git(desk, ["config", ...setting])
    await write(desk, "file.md", "held\n")
    assert.deepEqual(catchUpBehind({ root: desk }), { ...blocked, paths: ["file.md"] }, setting.join("="))
    assert.equal(await onDisk(desk, "file.md"), "held\n")
  }
})
