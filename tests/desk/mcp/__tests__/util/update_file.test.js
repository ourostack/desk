import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { ensureDeskIgnores } from "../../../../../plugins/desk/mcp/src/util/desk-ignores.js"
import { updateFile, updateFileSync } from "../../../../../plugins/desk/mcp/src/util/update-file.js"

const MODULE = new URL("../../../../../plugins/desk/mcp/src/util/update-file.js", import.meta.url).href
const successor = (file, text, prefix = "after") => `${file}.${prefix}-${createHash("sha256").update(text).digest("hex").slice(0, 32)}`
const add = (word) => (text) => (text?.split("\n").includes(word) ? null : `${text ?? ""}${word}\n`)
const lines = (file) => readFileSync(file, "utf8").trim().split("\n").sort()
const setUp = async (text) => {
  const dir = await mkTempRoot("desk-update-file-")
  const file = path.join(dir, "list")
  if (text !== undefined) writeFileSync(file, text)
  return { dir, file }
}

test("eight processes adding to one file at once land every entry exactly once and leave nothing beside it", async () => {
  const { dir, file } = await setUp()
  // Each says "ready", then adds one entry a round, all starting the round at the same moment.
  const script = `import { updateFileSync } from ${JSON.stringify(MODULE)}
const [file, name, start] = process.argv.slice(1)
for (let i = 0; i < 50; i += 1) {
  while (Date.now() < Number(start) + i * 20);
  const entry = name + i
  updateFileSync(file, (text) => (text?.split("\\n").includes(entry) ? null : (text ?? "") + entry + "\\n"))
}`
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"]
  const start = String(Date.now() + 1500)
  const codes = await Promise.all(names.map(async (name) => (await once(spawn(process.execPath, ["--input-type=module", "-e", script, file, name, start], { stdio: "inherit" }), "exit"))[0]))
  assert.deepEqual(codes, names.map(() => 0))
  assert.deepEqual(lines(file), names.flatMap((name) => Array.from({ length: 50 }, (_, i) => `${name}${i}`)).sort())
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("a writer that stops just before its move never puts another text over what was written meanwhile", async () => {
  const { dir, file } = await setUp("start\n")
  let order = ""
  // `d` reads "start" and is about to claim its place. `a` claims and lands first, but stops just before moving its change; `b` moves it for
  // `a` and adds its own; `d` claims the place `a` had; then `a` goes on.
  const d = (from, to) => {
    if (order !== "") return renameSync(from, to)
    const a = (fromA, toA) => {
      if (toA === file && order === "") {
        order = "b"
        updateFileSync(file, add("b"))
        assert.deepEqual(lines(file), ["a", "b", "start"])
        renameSync(from, to)
        order = "bd"
      }
      renameSync(fromA, toA)
    }
    updateFileSync(file, add("a"), { rename: a })
  }
  updateFileSync(file, add("d"), { rename: d })
  assert.equal(order, "bd")
  assert.deepEqual(lines(file), ["a", "b", "d", "start"])
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("a change whose writer died before moving it into place is finished by the next writer", async () => {
  const { dir, file } = await setUp("one\n")
  mkdirSync(successor(file, "one\n"))
  writeFileSync(path.join(successor(file, "one\n"), "theirs"), "one\ntwo\n")
  assert.equal(updateFileSync(file, add("three")), "one\ntwo\nthree\n")
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\nthree\n")
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("an empty durable successor leaves the current revision intact and does not block the next write", async () => {
  const { dir, file } = await setUp("one\n")
  mkdirSync(successor(file, "one\n", "next"))
  assert.equal(updateFileSync(file, add("two"), { durable: true }), "one\ntwo\n")
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\n")
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("what a killed writer left beside a file goes with a later write in that folder once it is ten minutes old, and Git never sees it", async () => {
  const { dir, file } = await setUp("now\n")
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0)
  const module = JSON.stringify(MODULE)
  // Killed before the claim, and after it when the file had already moved on.
  for (const [seen, at] of [["", 1], ["before\n", 2]]) {
    const script = `import fs from "node:fs"
import { updateFileSync } from ${module}
let moves = 0
const rename = (from, to) => {
  moves += 1
  if (moves === ${at}) process.kill(process.pid, "SIGKILL")
  fs.renameSync(from, to)
  if (${at} === 2) fs.writeFileSync(${JSON.stringify(file)}, "now\\n")
}
${at} === 2 && fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(seen)})
const kill = () => process.kill(process.pid, "SIGKILL")
if (${at} === 2) fs.unlinkSync = kill
updateFileSync(${JSON.stringify(file)}, (text) => text + "lost\\n", { rename })`
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script])
    assert.notEqual(child.status, 0)
  }
  const left = () => readdirSync(dir).filter((name) => name.startsWith("list."))
  assert.equal(left().length, 2)
  assert.equal(ensureDeskIgnores(dir), true)
  assert.equal(spawnSync("git", ["-C", dir, "status", "--porcelain", "-uall"], { encoding: "utf8" }).stdout, "?? list\n")

  updateFileSync(path.join(dir, "other"), add("young"))
  assert.equal(left().length, 2)
  const old = new Date(Date.now() - 11 * 60 * 1000)
  for (const name of left()) for (const each of [...readdirSync(path.join(dir, name)).map((entry) => path.join(dir, name, entry)), path.join(dir, name)]) utimesSync(each, old, old)
  mkdirSync(path.join(dir, "notes.tmp"))
  utimesSync(path.join(dir, "notes.tmp"), old, old)
  // A change that is still young keeps the old folder it waits in.
  const waiting = successor(path.join(dir, "third"), "")
  mkdirSync(waiting)
  writeFileSync(path.join(waiting, "young"), "")
  utimesSync(waiting, old, old)
  updateFileSync(path.join(dir, "other"), add("old"))
  assert.deepEqual(readdirSync(dir).sort(), [".git", "list", "notes.tmp", "other", path.basename(waiting)])
  assert.equal(readFileSync(file, "utf8"), "now\n")
})

test("a change is taken back and made again when the file changed before it was moved", async () => {
  const { dir, file } = await setUp("one\n")
  let changed = false
  const rename = (from, to) => {
    renameSync(from, to)
    if (!changed) writeFileSync(file, "theirs\n")
    changed = true
  }
  assert.equal(updateFileSync(file, add("mine"), { rename }), "theirs\nmine\n")
  assert.equal(readFileSync(file, "utf8"), "theirs\nmine\n")
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("a change that is gone when the file is read again is made again, unless the newest write is meant to win", async () => {
  const over = (file) => {
    let done = false
    return (from, to) => {
      renameSync(from, to)
      if (to === file && !done) {
        done = true
        writeFileSync(file, "theirs\n")
      }
    }
  }
  const { file } = await setUp("one\n")
  assert.equal(updateFileSync(file, add("mine"), { rename: over(file) }), "theirs\nmine\n")
  assert.equal(readFileSync(file, "utf8"), "theirs\nmine\n")
  const { file: record } = await setUp("one\n")
  assert.equal(updateFileSync(record, () => "mine\n", { rename: over(record), newestWins: true }), "mine\n")
  assert.equal(readFileSync(record, "utf8"), "theirs\n")
})

test("a writer that sleeps past ten minutes with its change cleared away never says it was written", async (t) => {
  const { dir, file } = await setUp("now\n")
  let clock = Date.now()
  t.mock.method(Date, "now", () => clock)
  // The laptop sleeps right after the change is claimed, and another writer in the folder clears it before this one wakes.
  const sleepy = () => {
    let moves = 0
    return (from, to) => {
      renameSync(from, to)
      if (++moves > 1) return
      clock += 11 * 60 * 1000
      updateFileSync(path.join(dir, "other"), (text) => `${text ?? ""}x\n`)
    }
  }
  assert.throws(() => updateFileSync(file, add("late"), { newestWins: true, rename: sleepy() }), { code: "change_expired" })
  assert.equal(readFileSync(file, "utf8"), "now\n")
  updateFileSync(file, add("late"), { rename: sleepy() })
  assert.deepEqual(lines(file), ["late", "now"], "a change that is checked after writing is made again")
})

test("a change of null, or one the file already holds, writes nothing", async () => {
  const { file } = await setUp("one\n")
  const rename = () => assert.fail("nothing is written")
  assert.equal(updateFileSync(file, add("one"), { rename }), null)
  assert.equal(updateFileSync(file, (text) => text, { rename }), "one\n")
})

test("a file that cannot be read, or a change that cannot be moved, is an error and leaves nothing half made", async () => {
  const { dir, file } = await setUp("one\n")
  assert.throws(() => updateFileSync(dir, add("mine")), "the file is a folder")
  const rename = () => { throw Object.assign(new Error("no room"), { code: "ENOSPC" }) }
  assert.throws(() => updateFileSync(file, add("mine"), { rename }), { code: "ENOSPC" })
  assert.deepEqual(readdirSync(dir), ["list"])
  const stuck = (from, to) => (to === file ? rename() : renameSync(from, to))
  assert.throws(() => updateFileSync(file, add("mine"), { rename: stuck }), { code: "ENOSPC" })
  assert.equal(updateFileSync(file, add("next")), "one\nmine\nnext\n", "the next writer finishes a claimed change")
})

test("a symlink stays a symlink, a file keeps its permissions, and a new file gets the ones asked for", { skip: process.platform === "win32" && "Windows has no permission bits, and a symlink needs a privilege" }, async () => {
  const { dir } = await setUp()
  const [file, link, fresh, secret] = ["list", "link", "fresh", "secret"].map((name) => path.join(dir, name))
  const mode = (name) => statSync(name).mode & 0o777
  writeFileSync(file, "one\n")
  chmodSync(file, 0o640)
  symlinkSync(file, link)
  assert.equal(updateFileSync(link, add("two"), { mode: 0o666 }), "one\ntwo\n")
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\n")
  assert.equal(mode(file), 0o640)
  const dangling = path.join(dir, "dangling")
  symlinkSync(path.join(dir, "nowhere"), dangling)
  updateFileSync(dangling, add("one"))
  assert.equal(lstatSync(dangling).isFile(), true, "a link to nothing is replaced")
  updateFileSync(fresh, add("one"), { mode: 0o644 })
  updateFileSync(secret, add("one"))
  assert.deepEqual([mode(fresh), mode(secret)], [0o644, 0o600])
})

for (const code of ["EEXIST", "ENOTEMPTY"]) {
  test(`protection that fails with ${code} is a failure, not a lost race: nothing goes in unprotected`, async () => {
    const { dir, file } = await setUp("start\n")
    let asked = 0
    const protect = async () => {
      asked += 1
      throw Object.assign(new Error("not protected"), { code })
    }
    await assert.rejects(updateFile(file, add("a"), { protect }), { code, message: "not protected" })
    assert.equal(asked, 1)
    assert.deepEqual(lines(file), ["start"])
    assert.deepEqual(readdirSync(dir), ["list"])
  })
}
