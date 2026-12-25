// The unpacked copies of old Desk releases go once nothing uses them, and stay whenever something might.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { listProcesses, markInUse, markOwnCopy, readEnvironment, removeOldRuntimes } from "../../../../../plugins/desk/mcp/src/runtime/old-runtimes.js"
import { mkTempRoot } from "../_temp_roots.js"

const id = (digit) => digit.repeat(64)
const DAY = 24 * 60 * 60 * 1000
const age = (dir, days) => utimesSync(dir, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY))
const alive = (pid) => [process.pid, 501, 502].includes(pid)
const startOf = async (pid) => `start-${pid}`

async function cache() {
  const root = path.join(await mkTempRoot("desk-old-runtimes-"), "desk")
  const pack = (digit) => path.join(root, "1.4.0", "any-any-node-any", id(digit))
  /** `marks` says whether the copy's release marks the copy it runs. */
  const copy = (packDigit, digit, { days = 3, marks = true } = {}) => {
    const dir = path.join(pack(packDigit), "source-mirror", id(digit))
    mkdirSync(path.join(dir, "src", "runtime"), { recursive: true })
    if (marks) writeFileSync(path.join(dir, "src", "runtime", "old-runtimes.js"), "")
    for (const old of [dir, pack(packDigit)]) age(old, days)
    return dir
  }
  const mark = (packDigit, digit, pid, start = `start-${pid}`) => {
    const dir = path.join(pack(packDigit), "source-mirror", id(digit))
    markInUse(pack(packDigit), id(digit), { pid, start })
    if (existsSync(dir)) age(dir, 3)
  }
  return { root, pack, copy, mark, marks: () => readdirSync(path.join(root, "in-use")).sort(), own: copy("a", "1") }
}

const idle = [{ pid: 1, command: "/sbin/launchd" }]
const remove = (own, processes = idle, deps = {}) => removeOldRuntimes({ mirrorPath: own, isAlive: alive, startOf, list: async () => processes, environment: async () => "", ...deps })

test("removes copies nothing uses, and keeps its own, marked, named and recent ones", async () => {
  const { root, pack, copy, mark, marks, own } = await cache()
  const gone = [copy("a", "2"), copy("a", "6"), copy("b", "7"), copy("a", "8", { marks: false }), copy("a", "9")]
  const kept = [own, copy("a", "3"), copy("a", "4"), copy("a", "5", { days: 0.5 }), copy("a", "d")]
  mark("a", "3", 501)
  mkdirSync(path.join(root, "in-use", `502-${id("d")}`), { recursive: true }) // a mark that can't be read still counts
  mark("a", "6", 999999)
  mark("a", "9", 501, "the start of an earlier process with this PID")
  writeFileSync(path.join(root, "in-use", "notes"), "")
  const interrupted = path.join(pack("a"), "source-mirror", `${id("e")}.stage-1-x`)
  const unpacking = path.join(pack("a"), "source-mirror", `${id("f")}.stage-2-x`)
  const interruptedPack = `${pack("e")}.stage-1-x`
  for (const dir of [interrupted, unpacking, interruptedPack]) mkdirSync(dir)
  for (const dir of [interrupted, interruptedPack]) age(dir, 3)

  assert.deepEqual(await remove(own, [...idle, { pid: 77, command: `node ${kept[2]}/scripts/sync-push.js` }]), { removed: 5 })
  for (const dir of [...gone, pack("b"), interrupted, interruptedPack]) assert.equal(existsSync(dir), false, dir)
  for (const dir of [...kept, unpacking]) assert.equal(existsSync(dir), true, dir)
  assert.equal(marks().filter((name) => name.startsWith(`${process.pid}-`)).length, 2, "its copy and its pack")
  assert.deepEqual(marks().filter((name) => !name.startsWith(`${process.pid}-`)), [`501-${id("3")}`, `502-${id("d")}`, "notes"].sort())
  markInUse(pack("a"), id("1"))
  assert.equal(readFileSync(path.join(root, "in-use", `${process.pid}-${id("1")}`), "utf8"), `start-${process.pid}`, "marking again keeps the start time")
})

test("copies from releases that made no marks stay while a server from one could be running", { skip: process.platform === "win32" && "nothing is removed on Windows" }, async () => {
  const { copy, mark, own } = await cache()
  const plugin = async (name) => {
    const root = await mkTempRoot("desk-plugin-")
    mkdirSync(path.join(root, "mcp"))
    if (name !== null) writeFileSync(path.join(root, "mcp", "package.json"), name === "" ? "{broken" : JSON.stringify({ name }))
    return root
  }
  const desk = await plugin("@ourostack/desk-mcp")
  const blocks = async (command, env = "") => {
    const legacy = copy("a", "2", { marks: false })
    const marking = copy("a", "3")
    await remove(own, [...idle, { pid: 80, command }], { environment: async () => env })
    assert.equal(existsSync(marking), false, "a copy whose release makes marks doesn't wait for this")
    return existsSync(legacy)
  }
  for (const command of [
    `/opt/node/bin/node --max-semi-space-size=4 ${desk}/mcp/index.js --root /desk`,
    `/Users/me/Application Support/fnm/node ${desk}/mcp/index.js`,
    `bun ${desk}/mcp/index.js`, "node /gone/plugin/mcp/index.js", `node ${await plugin("")}/mcp/index.js`,
    "node mcp/index.js", "node ./index.js", "node index.js --root /desk", "node C:\\desk\\mcp\\index.js",
  ]) assert.equal(await blocks(command), true, command)
  for (const command of [`node ${await plugin("other")}/mcp/index.js`, `node ${await plugin(null)}/mcp/index.js`, "node /app/dist/index.js"]) assert.equal(await blocks(command), false, command)
  for (const launcher of [`node ${desk}/mcp/bootstrap.cjs --root /desk`, "node bootstrap.cjs", "node -e var roots=[process.env.DESK_PLUGIN_ROOT]"]) {
    assert.equal(await blocks(launcher), true, "its settings can't be read")
    assert.equal(await blocks(launcher, "node x DESK_MCP_IDLE_MS=0 PATH=/bin"), true, "it is the server itself")
    assert.equal(await blocks(launcher, "node x PATH=/bin"), false, "it starts the server as its child")
  }

  const old = { pid: 501, command: `node ${desk}/mcp/index.js` }
  mark("a", "1", 501, "")
  const legacy = copy("a", "2", { marks: false })
  await remove(own, [old])
  assert.equal(existsSync(legacy), true, "a mark without a start time doesn't prove who made it")
  mark("a", "1", 501)
  await remove(own, [old])
  assert.equal(existsSync(legacy), false, "a server that marked its copy isn't from such a release")
})

test("a copy or a pack put to use while it is being removed comes back", async () => {
  const { pack, copy, own, mark } = await cache()
  const whole = copy("a", "2")
  const again = copy("a", "3")
  const legacy = copy("a", "4", { marks: false })
  const packed = copy("b", "5")
  let looks = 0
  const list = async () => {
    looks += 1
    if (looks === 2) {
      assert.equal(existsSync(whole), false, "moved aside")
      mark("a", "2", 501)
      mark("a", "3", 501)
      copy("a", "3")
      return [{ pid: 80, command: "node index.js" }]
    }
    if (looks === 4) markInUse(pack("b"), undefined, { pid: 501 })
    return idle
  }
  assert.deepEqual(await remove(own, idle, { list }), { removed: 2 })
  for (const dir of [whole, again, legacy, pack("b")]) assert.equal(existsSync(dir), true, dir)
  assert.equal(existsSync(packed), false)
  assert.deepEqual(readdirSync(path.join(pack("a"), "source-mirror")).filter((name) => name.includes(".old-")), [])
})

test("removes nothing when processes can't be listed, and puts back what it had moved", async () => {
  const { copy, own } = await cache()
  const old = copy("a", "2")
  assert.deepEqual(await remove(own, null), { removed: 0 })
  await assert.rejects(remove(own, idle, { list: async () => { throw new Error("no ps") } }), /no ps/u)
  let looks = 0
  assert.deepEqual(await remove(own, idle, { startOf: async () => null, list: async () => { if (++looks === 2) throw new Error("no ps"); return idle } }), { removed: 0 })
  assert.equal(looks, 2)
  assert.equal(existsSync(old), true)
})

test("one copy that can't be moved or deleted doesn't stop the others", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { pack, copy, own } = await cache()
  const stuck = copy("b", "2")
  const deep = copy("a", "4")
  const locked = path.join(deep, "src", "runtime")
  const other = copy("c", "3")
  const leftover = path.join(pack("b"), "source-mirror", `${id("5")}.backup-1`)
  mkdirSync(path.join(leftover, "src"), { recursive: true })
  age(leftover, 3)
  chmodSync(path.join(pack("b"), "source-mirror"), 0o555)
  chmodSync(locked, 0o555)
  t.after(() => {
    chmodSync(path.join(pack("b"), "source-mirror"), 0o755)
    for (const name of readdirSync(path.join(pack("a"), "source-mirror"))) chmodSync(path.join(pack("a"), "source-mirror", name, "src", "runtime"), 0o755)
  })
  assert.deepEqual(await remove(own), { removed: 1 })
  assert.equal(existsSync(stuck), true)
  assert.equal(existsSync(other), false)
})

test("a pack another release is still being unpacked into stays", async () => {
  const { pack, own } = await cache()
  mkdirSync(pack("c"), { recursive: true })
  assert.deepEqual(await remove(own), { removed: 0 })
  assert.equal(existsSync(pack("c")), true)
})

test("nothing outside the cache's layout is marked or removed, and a mark that can't be written is no error", async () => {
  const base = await mkTempRoot("desk-old-runtimes-custom-")
  const custom = path.join(base, "a", "b", "custom", "source-mirror", id("1"))
  mkdirSync(custom, { recursive: true })
  assert.deepEqual(await remove(custom), { removed: 0 })
  markInUse(path.join(base, "a", "b", "custom"), id("1"))
  markInUse(path.join(base, "a", "b", id("2")), "not-a-hash")
  assert.deepEqual(readdirSync(base), ["a"])
  writeFileSync(path.join(base, "in-use"), "a file")
  assert.doesNotThrow(() => markInUse(path.join(base, "a", "b", id("2")), id("1")))
})

test("lists the real processes, and reads this one's settings", { skip: process.platform === "win32" }, async () => {
  const self = (await listProcesses()).find(({ pid }) => pid === process.pid)
  assert.match(self.command, /node/u)
  assert.match(await readEnvironment(process.pid), /PATH=/u)
})

test("reads Linux's process files, and lists nothing where it can't", async () => {
  const proc = await mkTempRoot("desk-proc-")
  assert.equal(await listProcesses({ platform: "linux", proc }), null)
  assert.equal(await listProcesses({ platform: "win32" }), null)
  for (const name of ["12", "13", "net"]) mkdirSync(path.join(proc, name))
  writeFileSync(path.join(proc, "12", "cmdline"), "node\0/x/mcp/index.js\0")
  writeFileSync(path.join(proc, "12", "environ"), "PATH=/bin\0DESK_MCP_IDLE_MS=0\0")
  assert.deepEqual((await listProcesses({ platform: "linux", proc })).sort((a, b) => a.pid - b.pid), [{ pid: 12, command: "node /x/mcp/index.js " }, { pid: 13, command: "" }])
  assert.equal(await readEnvironment(12, { platform: "linux", proc }), "PATH=/bin DESK_MCP_IDLE_MS=0 ")
})

test("the server code in a copy marks it, whichever release started it", async () => {
  const { own, marks } = await cache()
  markOwnCopy(path.join(own, "src", "server.js"))
  assert.deepEqual(marks(), [`${process.pid}-${id("1")}`])
})

test("a pack is told apart from the same packages under another version", async () => {
  const { root, own, marks } = await cache()
  const older = path.join(root, "1.3.0", "any-any-node-any", id("a"))
  mkdirSync(older, { recursive: true })
  age(older, 3)
  await remove(own)
  assert.equal(existsSync(older), false)
  assert.equal(marks().length, 2)
})

test("reads macOS's process list and settings from ps", async () => {
  const calls = []
  const run = async (file, args) => { calls.push([file, ...args]); return args[0] === "-axww" ? "    1 /sbin/launchd\n  502 node /x/mcp/index.js --root /desk\n\n" : "node x PATH=/bin\n" }
  assert.deepEqual(await listProcesses({ platform: "darwin", run }), [{ pid: 1, command: "/sbin/launchd" }, { pid: 502, command: "node /x/mcp/index.js --root /desk" }])
  assert.equal(await readEnvironment(502, { platform: "darwin", run }), "node x PATH=/bin\n")
  assert.deepEqual(calls, [["/bin/ps", "-axww", "-o", "pid=,command="], ["/bin/ps", "-Eww", "-o", "command=", "-p", "502"]])
})

test("the settings of a process that can't be read are empty", async () => {
  for (const platform of ["darwin", "linux"]) assert.equal(await readEnvironment(2 ** 30, { platform }), "")
})

test("with the real processes, a copy this process marked stays and one an ended process marked goes", async () => {
  const { copy, mark, marks, own } = await cache()
  const ended = 2 ** 30
  mark("a", "1", ended)
  copy("a", "2")
  const { removed } = await removeOldRuntimes({ mirrorPath: own })
  assert.equal(existsSync(own), true)
  assert.equal(removed, process.platform === "win32" ? 0 : 1)
  assert.deepEqual(marks().filter((name) => name.startsWith(`${ended}-`)), [])
})
