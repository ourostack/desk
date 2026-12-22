import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { updateFileSync } from "../../../../../plugins/desk/mcp/src/util/update-file.js"

const MODULE = new URL("../../../../../plugins/desk/mcp/src/util/update-file.js", import.meta.url).href
const successor = (file, text) => `${file}.next-${createHash("sha256").update(text).digest("hex").slice(0, 32)}`
const add = (word) => (text) => `${text ?? ""}${word}\n`

test("processes that change one file together keep every change and leave nothing beside it", async () => {
  const dir = await mkTempRoot("desk-update-file-")
  const file = path.join(dir, "list")
  const script = `import { updateFileSync } from ${JSON.stringify(MODULE)}
for (let i = 0; i < 20; i += 1) updateFileSync(process.argv[1], (text) => (text ?? "") + process.argv[2] + i + "\\n")`
  const codes = await Promise.all(["a", "b", "c"].map(async (name) => (await once(spawn(process.execPath, ["--input-type=module", "-e", script, file, name], { stdio: "inherit" }), "exit"))[0]))
  assert.deepEqual(codes, [0, 0, 0])
  assert.equal(new Set(readFileSync(file, "utf8").trim().split("\n")).size, 60)
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("a change whose writer died before moving it into place is finished by the next writer", async () => {
  const file = path.join(await mkTempRoot("desk-update-file-"), "list")
  writeFileSync(file, "one\n")
  writeFileSync(successor(file, "one\n"), "one\ntwo\n")
  assert.equal(updateFileSync(file, add("three")), "one\ntwo\nthree\n")
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\nthree\n")
})

test("a change made from a text that has since been replaced is made again from the new one", async () => {
  const file = path.join(await mkTempRoot("desk-update-file-"), "list")
  let interrupted = false
  const link = (from, to) => {
    linkSync(from, to)
    if (!interrupted) writeFileSync(file, "theirs\n")
    interrupted = true
  }
  assert.equal(updateFileSync(file, add("mine"), { link }), "theirs\nmine\n")
  assert.equal(readFileSync(file, "utf8"), "theirs\nmine\n")
})

test("without hard links the file is still replaced whole, and a change of null writes nothing", async () => {
  const dir = await mkTempRoot("desk-update-file-")
  const file = path.join(dir, "list")
  const link = () => { throw Object.assign(new Error("not supported"), { code: "ENOTSUP" }) }
  assert.equal(updateFileSync(file, add("one"), { link }), "one\n")
  assert.equal(updateFileSync(file, () => null), null)
  assert.equal(readFileSync(file, "utf8"), "one\n")
  assert.deepEqual(readdirSync(dir), ["list"])
})

test("a writer that is overtaken at any step keeps both changes and writes neither twice", async () => {
  const exists = () => { throw Object.assign(new Error("exists"), { code: "EEXIST" }) }
  const overtakenBy = async (theirs) => {
    const dir = await mkTempRoot("desk-update-file-")
    const file = path.join(dir, "list")
    writeFileSync(file, "one\n")
    let calls = 0
    const link = (from, to) => ((calls += 1) === 1 ? theirs({ from, to, file }) : linkSync(from, to))
    const written = updateFileSync(file, add("mine"), { link })
    assert.equal(readFileSync(file, "utf8"), written)
    assert.deepEqual(readdirSync(dir), ["list"])
    return written
  }
  assert.equal(await overtakenBy(({ file }) => { writeFileSync(file, "theirs\n"); exists() }), "theirs\nmine\n", "they finished their change")
  assert.equal(await overtakenBy(exists), "one\nmine\n", "someone else moved their change into place")
  assert.equal(await overtakenBy(({ from, to, file }) => { linkSync(from, to); renameSync(to, file) }), "one\nmine\n", "they moved this change into place")
})

test("a file, or a change to it, that cannot be read, moved or taken back is an error", async () => {
  const dir = await mkTempRoot("desk-update-file-")
  assert.throws(() => updateFileSync(dir, add("mine")), "the file is a folder")
  for (const [name, link] of [
    ["unmovable", (_file, to) => { mkdirSync(to); throw Object.assign(new Error("exists"), { code: "EEXIST" }) }],
    ["unremovable", (file, to) => { mkdirSync(to); writeFileSync(file, "theirs\n") }],
  ]) {
    const file = path.join(dir, name)
    writeFileSync(file, "one\n")
    assert.throws(() => updateFileSync(file, add("mine"), { link: (_from, to) => link(file, to) }), name)
  }
})

test("a symlink stays a symlink, a file keeps its permissions, and a new file gets the ones asked for", { skip: process.platform === "win32" && "Windows has no permission bits, and a symlink needs a privilege" }, async () => {
  const dir = await mkTempRoot("desk-update-file-")
  const [file, link, fresh, secret] = ["list", "link", "fresh", "secret"].map((name) => path.join(dir, name))
  const mode = (name) => statSync(name).mode & 0o777
  writeFileSync(file, "one\n")
  chmodSync(file, 0o640)
  symlinkSync(file, link)
  assert.equal(updateFileSync(link, add("two"), { mode: 0o666 }), "one\ntwo\n")
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\n")
  assert.equal(mode(file), 0o640)
  updateFileSync(fresh, add("one"), { mode: 0o644 })
  updateFileSync(secret, add("one"))
  assert.deepEqual([mode(fresh), mode(secret)], [0o644, 0o600])
})
