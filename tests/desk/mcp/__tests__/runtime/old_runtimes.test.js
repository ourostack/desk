// The unpacked copies of old Desk releases go once nothing uses them, and stay whenever something might.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { markRuntimeInUse, removeOldRuntimes } from "../../../../../plugins/desk/mcp/src/runtime/old-runtimes.js"
import { mkTempRoot } from "../_temp_roots.js"

const id = (digit) => digit.repeat(64)
const DAYS = 24 * 60 * 60 * 1000
const age = (dir, days) => utimesSync(dir, new Date(Date.now() - days * DAYS), new Date(Date.now() - days * DAYS))
const alive = (pid) => pid === process.pid || pid === 501

async function cache() {
  const root = path.join(await mkTempRoot("desk-old-runtimes-"), "desk")
  const pack = (digit) => path.join(root, "1.4.0", "any-any-node-any", id(digit))
  const copy = (packDigit, digit, days = 3) => {
    const dir = path.join(pack(packDigit), "source-mirror", id(digit))
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "index.js"), "")
    age(dir, days)
    age(pack(packDigit), days)
    return dir
  }
  return { root, pack, copy, own: copy("a", "1") }
}

/** A plugin folder whose Desk server is running; `marks` says whether its release marks the copy it runs. */
async function plugin({ marks = false, name = "@ourostack/desk-mcp" } = {}) {
  const root = await mkTempRoot("desk-plugin-")
  mkdirSync(path.join(root, "mcp", "src", "runtime"), { recursive: true })
  if (name !== null) writeFileSync(path.join(root, "mcp", "package.json"), JSON.stringify({ name }))
  if (marks) writeFileSync(path.join(root, "mcp", "src", "runtime", "old-runtimes.js"), "")
  return root
}

const server = (pid, root) => `${pid} /opt/node/bin/node --max-semi-space-size=4 ${root}/mcp/index.js --root /desk\n`
const remove = (own, processes, deps = {}) => removeOldRuntimes({ mirrorPath: own, isAlive: alive, list: async () => processes, ...deps })

test("removes copies nothing uses, and keeps its own, marked, named and recent ones", async () => {
  const { pack, copy, own } = await cache()
  const unused = copy("a", "2")
  const marked = copy("a", "3")
  const named = copy("a", "4")
  const recent = copy("a", "5", 0.5)
  const stopped = copy("a", "6")
  const emptied = copy("b", "7")
  markRuntimeInUse(marked, 501)
  markRuntimeInUse(stopped, 999999)
  for (const dir of [marked, stopped]) age(dir, 3)
  age(own, 3)
  writeFileSync(path.join(pack("a"), "in-use", "notes"), "")
  mkdirSync(path.join(pack("a"), "source-mirror", `${id("8")}.stage-1`))

  const processes = `1 /sbin/launchd\n77 /opt/node/bin/node ${named}/scripts/sync-push.js\n${server(501, "/gone/plugin")}${server(78, await plugin({ marks: true }))}${server(79, await plugin({ name: "other" }))}`
  assert.deepEqual(await remove(own, processes), { removed: 3 })
  for (const dir of [unused, stopped, emptied, pack("b")]) assert.equal(existsSync(dir), false, dir)
  for (const dir of [own, marked, named, recent]) assert.equal(existsSync(dir), true, dir)
  assert.deepEqual(readdirSync(path.join(pack("a"), "in-use")).sort(), [`${process.pid}-${id("1")}`, `501-${id("3")}`, "notes"].sort(), "its own mark is there and the stopped server's is gone")
})

test("removes nothing while a server that can't say which copy it runs is up, or when processes can't be listed", async () => {
  const { copy, own } = await cache()
  const old = copy("a", "2")
  for (const processes of [server(80, await plugin()), server(80, await plugin({ name: null })), "", " \n"]) {
    assert.deepEqual(await remove(own, processes), { removed: 0 })
    assert.equal(existsSync(old), true)
  }
  await assert.rejects(remove(own, "", { list: async () => { throw new Error("no ps") } }), /no ps/u)
  assert.equal(existsSync(old), true)
})

test("a pack another release is still being unpacked into stays", async () => {
  const { pack, own } = await cache()
  mkdirSync(pack("c"), { recursive: true })
  assert.deepEqual(await remove(own, "1 /sbin/launchd\n"), { removed: 0 })
  assert.equal(existsSync(pack("c")), true)
})

test("a copy outside the cache's layout is left alone, and a mark that can't be written is no error", async () => {
  const base = await mkTempRoot("desk-old-runtimes-custom-")
  const custom = path.join(base, "source-mirror", id("1"))
  mkdirSync(custom, { recursive: true })
  assert.deepEqual(await remove(custom, "1 /sbin/launchd\n"), { removed: 0 })
  assert.equal(existsSync(path.join(base, "in-use")), false)
  writeFileSync(path.join(base, "in-use"), "a file")
  assert.doesNotThrow(() => markRuntimeInUse(custom))
})

test("the real process list keeps a copy that a running process names", { skip: process.platform === "win32" }, async () => {
  const { own } = await cache()
  const { removed } = await removeOldRuntimes({ mirrorPath: own })
  assert.equal(removed, 0)
  assert.equal(existsSync(own), true)
})
