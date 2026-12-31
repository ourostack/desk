// #4249: once an interrupted update can never land, Desk undoes the files it wrote, and only those. Text somebody put back stays,
// even when it is the same as what Desk wrote.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commit, git, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

const STOPS = ["read-tree", "update-ref"]

// Ends Desk before or right after Git writes the files, or just before the branch moves.
function interrupt(desk, at) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      if (${JSON.stringify(at)} === "update-ref" && args.includes("update-ref") && args.includes("-m")) process.exit(79)
      if (${JSON.stringify(at)} === "before" && args.includes("read-tree") && args.includes("-u")) process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (${JSON.stringify(at)} === "read-tree" && args.includes("read-tree") && args.includes("-u") && result.status === 0) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 79, stopped.stderr)
}

/** A desk whose update to a commit that changes `z.txt` and adds `new.md` was interrupted. */
async function interrupted(at, before = () => {}) {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "z.txt", "one\n", "original")
  await commit(elsewhere, "other.md", "old\n", "other")
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  await write(elsewhere, "z.txt", "two\n")
  await write(elsewhere, "new.md", "added\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "interrupted target"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await before(desk)
  interrupt(desk, at)
  return { desk, elsewhere }
}

async function forcePush({ desk, elsewhere }, file = "other.md", text = "incoming\n") {
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  if (file) await commit(elsewhere, file, text, "replacement")
  git(elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
}

async function putBack(desk) {
  await write(desk, "z.txt", "one\n")
  rmSync(path.join(desk, "new.md"))
  await write(desk, "z.txt", "two\n")
  await write(desk, "new.md", "added\n")
}

const read = (desk, file) => existsSync(path.join(desk, file)) ? readFileSync(path.join(desk, file), "utf8") : null
const files = desk => [read(desk, "z.txt"), read(desk, "new.md")]
const note = desk => read(desk, ".git/index.desk-unfinished")
const KEPT = ["two\n", "added\n"]
const UNDONE = ["one\n", null]

async function heldBack(desk, file = "other.md") {
  await write(desk, file, "draft\n")
  const held = catchUpBehind({ root: desk })
  assert.deepEqual([held.state, held.reason, held.paths], ["behind", "local_changes", [file]])
}

async function settle(desk, expected) {
  await write(desk, "other.md", "old\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual(files(desk), expected)
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual([files(desk), note(desk), read(desk, "other.md")], [expected, null, "incoming\n"])
  // Nothing Desk staged is left: what somebody put back is an ordinary edit and an untracked file.
  assert.equal(git(desk, ["status", "--porcelain"]), `${expected[0] === "two\n" ? " M z.txt\n" : ""}${expected[1] ? "?? new.md\n" : ""}`)
}

for (const at of STOPS) for (const restored of [false, true]) {
  test(`#4249: ${restored ? "restored" : "untouched"} files after a blocked force-push (${at})`, async () => {
    const shared = await interrupted(at)
    const { desk } = shared
    await forcePush(shared)
    await heldBack(desk)
    assert.match(note(desk), /^Written: \d+$/mu)
    if (restored) await putBack(desk)
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
    assert.deepEqual(files(desk), KEPT)
    await settle(desk, restored ? KEPT : UNDONE)
  })
}

test("#4249: text put back before the first sync after the interruption stays too", async () => {
  const shared = await interrupted("update-ref")
  await putBack(shared.desk)
  await forcePush(shared)
  await heldBack(shared.desk)
  await settle(shared.desk, KEPT)
})

test("#4249: one file put back does not stop the others being undone", async () => {
  const shared = await interrupted("read-tree")
  await forcePush(shared)
  await heldBack(shared.desk)
  await write(shared.desk, "z.txt", "two\n")
  await settle(shared.desk, ["two\n", null])
})

test("#4384: a version staged over text somebody put back is theirs too, so it stays and the update arrives", async () => {
  const shared = await interrupted("read-tree")
  const { desk } = shared
  await forcePush(shared)
  await heldBack(desk)
  await write(desk, "z.txt", "staged only\n")
  git(desk, ["add", "z.txt"])
  await write(desk, "z.txt", "two\n")
  await write(desk, "other.md", "old\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([git(desk, ["show", ":z.txt"]), read(desk, "z.txt"), read(desk, "other.md")], ["staged only\n", "two\n", "incoming\n"])
})

for (const at of STOPS) test(`#4249: an incoming change to a file somebody put back holds the update back and names it (${at})`, async () => {
  const shared = await interrupted(at)
  const { desk } = shared
  await forcePush(shared, "z.txt", "three\n")
  await write(shared.elsewhere, "other.md", "incoming\n")
  git(shared.elsewhere, ["commit", "-qam", "other"])
  git(shared.elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await heldBack(desk)
  await putBack(desk)
  await write(desk, "other.md", "old\n")
  const held = catchUpBehind({ root: desk })
  assert.deepEqual([held.state, held.reason, held.paths], ["behind", "local_changes", ["z.txt"]])
  assert.deepEqual(files(desk), KEPT)
})

for (const at of STOPS) test(`#4249: with nothing new to bring in, only what Desk wrote is undone (${at})`, async () => {
  const shared = await interrupted(at)
  const { desk } = shared
  await write(desk, "other.md", "draft\n")
  await forcePush(shared, "other.md")
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  await write(desk, "z.txt", "two\n")
  // The replacement goes away again, so the branch is where this checkout already is.
  git(shared.elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  git(shared.elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
  await write(desk, "other.md", "old\n")
  catchUpBehind({ root: desk })
  assert.deepEqual([files(desk), note(desk)], [["two\n", null], null])
  assert.equal(git(desk, ["status", "--porcelain"]), " M z.txt\n")
})

for (const at of STOPS) test(`#4249: an update that writes its files again and is stopped again is still undone (${at})`, async () => {
  const shared = await interrupted(at)
  const { desk } = shared
  await heldBackByLock(desk)
  await write(desk, "z.txt", "one\n")
  rmSync(path.join(desk, "new.md"))
  git(desk, ["reset", "-q"])
  interrupt(desk, at)
  assert.deepEqual(files(desk), KEPT)
  await forcePush(shared)
  await heldBack(desk)
  await settle(desk, UNDONE)
})

// A person's file stays theirs through every later update, whatever Desk writes beside it and wherever it is stopped.
for (const at of ["before", ...STOPS]) for (const newer of [false, true]) {
  test(`#4249: text put back stays when the next update${newer ? " to a newer commit" : ""} is stopped too (${at})`, async () => {
    const shared = await interrupted("read-tree")
    const { desk, elsewhere } = shared
    await heldBack(desk, "z.txt")
    await putBack(desk)
    if (newer) {
      await commit(elsewhere, "newer.md", "newer\n", "newer target")
      git(elsewhere, ["push", "-q"])
      git(desk, ["fetch", "-q"])
    }
    interrupt(desk, at)
    if (newer) git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
    await forcePush(shared)
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    assert.deepEqual([files(desk), read(desk, "newer.md"), note(desk)], [KEPT, null, null])
    assert.equal(git(desk, ["status", "--porcelain"]), " M z.txt\n?? new.md\n")
  })
}

test("#4249: files a refused update put back are still Desk's own", async () => {
  const shared = await interrupted("read-tree")
  const { desk, elsewhere } = shared
  await heldBack(desk, "z.txt")
  await write(desk, "z.txt", "two\n")
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  await write(elsewhere, "z.txt", "three\n")
  await write(elsewhere, "new.md", "replaced\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "replacement"])
  git(elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
  // `z.txt` is somebody's, so it holds the update back until they give it up.
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["z.txt"])
  git(desk, ["checkout", "-q", "HEAD", "--", "z.txt"])
  await heldBackByLock(desk)
  assert.equal(read(desk, "new.md"), "added\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk), git(desk, ["status", "--porcelain"])], [["three\n", "replaced\n"], null, ""])
})

test("#4249: a note another session has locked or changed is left as it is", async () => {
  const shared = await interrupted("update-ref")
  const { desk } = shared
  const file = path.join(desk, ".git", "index.desk-unfinished")
  const plain = note(desk).replace(/^Written: .*\n/mu, "")
  await forcePush(shared)
  await write(desk, "other.md", "draft\n")

  writeFileSync(file, plain)
  writeFileSync(path.join(desk, ".git", "index.lock"), "")
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  assert.equal(note(desk), plain)
  rmSync(path.join(desk, ".git", "index.lock"))

  const changed = `${plain}${git(desk, ["rev-parse", "HEAD"])}\n`
  const held = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    if (args.includes("merge-base") && note(desk) === plain) writeFileSync(file, changed)
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(held.state, "behind")
  assert.equal(note(desk), changed)
  assert.deepEqual(files(desk), KEPT)
})

test("#4249: an update that cannot take the time off its note writes nothing, and the next one finishes", async () => {
  const shared = await interrupted("read-tree")
  const { desk } = shared
  await forcePush(shared)
  await heldBack(desk)
  await write(desk, "other.md", "old\n")
  const before = note(desk)
  // Desk writes the note beside itself first, so a folder of that name refuses it.
  const beside = path.join(desk, ".git", `index.desk-unfinished-${process.pid}`)
  const stopped = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    if (!existsSync(beside) && read(desk, ".git/index.lock")?.includes("repairing")) mkdirSync(beside)
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(existsSync(beside), true)
  rmdirSync(beside)
  assert.deepEqual([stopped.state, stopped.reason], ["behind", "moved"])
  assert.deepEqual([files(desk), read(desk, "other.md"), note(desk)], [KEPT, "old\n", before])
  await settle(desk, UNDONE)
})

test("#4249: files an update wrote before it failed part way are still Desk's own", async () => {
  const shared = await interrupted("read-tree")
  const { desk } = shared
  await heldBackByLock(desk)
  git(desk, ["reset", "-q", "--hard"])
  await forcePush(shared, "z.txt", "two\n")
  const failed = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    if (!args.includes("read-tree") || !args.includes("-u")) return spawnSync(cmd, args, opts)
    writeFileSync(path.join(desk, "z.txt"), "two\n")
    return { status: 128, stdout: "", stderr: "error: unable to create file sub/f.txt: Permission denied\n" }
  } })
  assert.equal(failed.state, "behind")
  assert.equal(read(desk, "z.txt"), "two\n")
  await forcePush(shared, "z.txt", "three\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk), git(desk, ["status", "--porcelain"])], [["three\n", null], null, ""])
})

for (const at of ["before", ...STOPS]) for (const repair of [false, true]) {
  test(`#4284: an ignored file that was there before ${repair ? "a repair" : "an update"} stays once that can never land (${at})`, async () => {
    const shared = await interrupted(at, async desk => {
      await write(desk, ".git/info/exclude", "/new.md\n")
      await write(desk, "new.md", "added\n")
      if (repair) await write(desk, "z.txt", "two\n")
    })
    const { desk } = shared
    await forcePush(shared)
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    assert.deepEqual([files(desk), read(desk, "other.md"), note(desk)], [["one\n", "added\n"], "incoming\n", null])
    assert.equal(git(desk, ["status", "--porcelain"]), "")
  })
}

test("#4284: files an earlier attempt wrote are not taken for ones that were already there", async () => {
  const shared = await interrupted("read-tree")
  const { desk } = shared
  // What Git tells a person to do with a lock left behind.
  rmSync(path.join(desk, ".git", "index.lock"))
  git(desk, ["reset", "-q"])
  await write(desk, "z.txt", "one\n")
  interrupt(desk, "read-tree")
  await forcePush(shared)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk)], [UNDONE, null])
})

test("#4284: after an interrupted update, an ignored script whose permission differs is named", { skip: process.platform === "win32" }, async () => {
  const shared = await interrupted("read-tree", async desk => {
    await write(desk, ".git/info/exclude", "/run.sh\n")
    await write(desk, "run.sh", "run\n")
    chmodSync(path.join(desk, "run.sh"), 0o755)
  })
  await forcePush(shared, "run.sh", "run\n")
  assert.deepEqual(catchUpBehind({ root: shared.desk }), { state: "behind", reason: "local_changes", paths: ["run.sh"] })
  assert.equal(statSync(path.join(shared.desk, "run.sh")).mode & 0o777, 0o755)
})

test("#4284: after an interrupted update, an ignored file that is what Git would write holds nothing back", async () => {
  const shared = await interrupted("read-tree", async desk => {
    await write(desk, ".git/info/exclude", "/mixed.txt\n")
    await write(desk, ".git/info/attributes", "mixed.txt text eol=crlf\n")
    await write(desk, "mixed.txt", "a\r\nb\r\n")
  })
  // Stored with one of each line ending, so storing the file on disk again would not give this.
  await forcePush(shared, "mixed.txt", "a\nb\r\n")
  assert.equal(catchUpBehind({ root: shared.desk }).state, "caught_up")
  assert.deepEqual([read(shared.desk, "mixed.txt"), files(shared.desk)], ["a\r\nb\r\n", UNDONE])
})

/** Force-pushes a history that holds just these files on top of the common one. */
async function rewrite({ desk, elsewhere }, contents) {
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  for (const [file, text] of Object.entries(contents)) await write(elsewhere, file, text)
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "replacement"])
  git(elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
}
const ignoreNew = desk => write(desk, ".git/info/exclude", "/new.md\n")

test("#4284: an ignored file whose text only a later update brings in stays, though an earlier one had that name", async () => {
  const shared = await interrupted("before", ignoreNew)
  const { desk } = shared
  await write(desk, "new.md", "mine\n")
  await rewrite(shared, { "new.md": "mine\n", "b.md": "b\n" })
  interrupt(desk, "read-tree")
  await rewrite(shared, { "c.md": "c\n" })
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([read(desk, "new.md"), read(desk, "b.md"), read(desk, "c.md"), read(desk, "z.txt")], ["mine\n", null, "c\n", "one\n"])
})

for (const again of [false, true]) test(`#4284: an ignored file made after an update stopped stays${again ? " when the next one stops too" : ""}`, async () => {
  const shared = await interrupted("before", ignoreNew)
  const { desk } = shared
  await heldBack(desk, "z.txt")
  await write(desk, "new.md", "added\n")
  await write(desk, "z.txt", "one\n")
  if (again) interrupt(desk, "read-tree")
  await forcePush(shared)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk)], [["one\n", "added\n"], null])
})

test("#4284: an ignored file somebody deleted is Desk's own once an update writes it", async () => {
  const shared = await interrupted("before", async desk => { await ignoreNew(desk); await write(desk, "new.md", "added\n") })
  const { desk } = shared
  rmSync(path.join(desk, "new.md"))
  interrupt(desk, "read-tree")
  assert.equal(read(desk, "new.md"), "added\n")
  await forcePush(shared)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk)], [UNDONE, null])
})

test("#4284: the update goes through once the ignored file it named is moved away", async () => {
  const shared = await interrupted("update-ref", async desk => { await ignoreNew(desk); await write(desk, "new.md", "added\n") })
  const { desk } = shared
  await rewrite(shared, { "new.md": "changed\n" })
  for (let sync = 0; sync < 2; sync += 1) assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["new.md"] })
  assert.equal(read(desk, "new.md"), "added\n")
  rmSync(path.join(desk, "new.md"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual([files(desk), note(desk), git(desk, ["status", "--porcelain"])], [["one\n", "changed\n"], null, ""])
})

// Gives the note its time without moving anything: a branch lock refuses every update.
async function heldBackByLock(desk) {
  const lock = path.join(desk, ".git", "refs", "heads", "main.lock")
  writeFileSync(lock, "")
  try { catchUpBehind({ root: desk }) } finally { rmSync(lock) }
}
