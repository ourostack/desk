import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { syncBuiltinESMExports } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { once } from "node:events"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const scratchPath = require.resolve("../../../../../scripts/skill-evals-scratch.cjs")
const runnerPath = require.resolve("../../../../../scripts/skill-evals-run.cjs")
const { markScratch, removeAbandoned } = require(scratchPath)
const { stopAbandoned } = require(runnerPath)
const childProcesses = require("node:child_process")

const startAt = time => process.platform === "win32" ? `win32:${time}` : process.platform === "darwin" ? `darwin:${time}` : `linux:00000000-0000-0000-0000-000000000001:${Date.parse(time)}`
const tempEnv = temp => ({ ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp })

test("only complete records of confirmed-dead runners are removed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-check-"))
  try {
    const make = (name, record) => {
      const directory = fs.mkdtempSync(path.join(root, `skill-eval-${name}-`))
      if (record !== undefined) fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), record)
      return directory
    }
    const start = startAt("2026-01-01T00:00:00.000Z")
    const later = startAt("2026-01-01T00:00:01.000Z")
    const record = (pid, started = start, isolated = false) => JSON.stringify({ pid, start: started, isolated })
    const absent = make("absent", record(101))
    const reused = make("reused", record(102))
    const isolated = make("isolated", record(101, start, true))
    const live = make("live", record(103))
    const unknown = make("unknown", record(104))
    const denied = make("denied", record(105))
    const otherForm = make("other-form", record(106))
    const changed = make("changed", record(107))
    const isolatedChanged = make("isolated-changed", record(108, start, true))
    const broken = make("broken", "{")
    const invalid = make("invalid", record(101, "unreadable"))
    const unmarked = make("unmarked")
    const markedByFolder = make("marked-by-folder")
    fs.mkdirSync(path.join(markedByFolder, ".skill-eval-runner.json"))
    const retained = make("retained", record(101))
    const keep = path.join(retained, "results")
    fs.mkdirSync(keep)
    const emptied = path.join(root, "skill-eval-emptied.removing")
    fs.mkdirSync(emptied)
    const used = path.join(root, "skill-eval-used.removing")
    fs.mkdirSync(path.join(used, "case"), { recursive: true })
    const own = make("own")
    markScratch(own, false)
    const stopped = []
    const removedIsolated = []
    await removeAbandoned(root, {
      keep,
      stop: async (directory, isIsolated) => {
        stopped.push([directory, isIsolated])
        if (directory === isolatedChanged) {
          fs.renameSync(path.join(directory, ".skill-eval-runner.json"), path.join(directory, "old-record.json"))
          fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), record(108, later, true))
        }
        await stopAbandoned(directory, false)
      },
      removeIsolated: directory => {
        assert.ok(stopped.some(([stoppedDirectory, isIsolated]) => stoppedDirectory === directory && isIsolated))
        removedIsolated.push(directory)
        removeTreeSync(directory)
      },
      kill: pid => {
        if (pid === 101 || pid === 108) throw Object.assign(new Error("gone"), { code: "ESRCH" })
        if (pid === 105) throw Object.assign(new Error("denied"), { code: "EPERM" })
        if (pid === 107) {
          fs.renameSync(path.join(changed, ".skill-eval-runner.json"), path.join(changed, "old-record.json"))
          fs.writeFileSync(path.join(changed, ".skill-eval-runner.json"), record(107, later))
          throw Object.assign(new Error("gone"), { code: "ESRCH" })
        }
      },
      startOf: pid => ({ 102: later, 103: start, 104: null, 106: process.platform === "darwin" ? "linux:00000000-0000-0000-0000-000000000001:123" : "darwin:2026-01-01T00:00:00.000Z", [process.pid]: JSON.parse(fs.readFileSync(path.join(own, ".skill-eval-runner.json"))).start })[pid],
    })
    assert.deepEqual(new Set(stopped.map(([directory]) => directory)), new Set([absent, reused, isolated, isolatedChanged]))
    assert.deepEqual(removedIsolated, [isolated])
    for (const directory of [absent, reused, isolated, emptied]) assert.equal(fs.existsSync(directory), false)
    for (const directory of [live, unknown, denied, otherForm, changed, isolatedChanged, broken, invalid, unmarked, markedByFolder, retained, used, own]) assert.equal(fs.existsSync(directory), true)
  } finally {
    removeTreeSync(root)
  }
})

test("a runner that can't say when it started leaves no marker", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-mark-"))
  t.after(() => removeTreeSync(directory))
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { ...platform, value: "unsupported" })
  try {
    markScratch(directory, false)
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
  assert.deepEqual(fs.readdirSync(directory), [])
})

test("Windows cleanup preserves scratch when either owner cannot be confirmed", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-owner-"))
  const directory = path.join(root, "skill-eval-owner's")
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), JSON.stringify({ pid: 101, start: "win32:2020-01-01T00:00:00.123Z", isolated: false }))
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  const spawnSync = childProcesses.spawnSync
  let reply
  t.mock.method(childProcesses, "spawnSync", (file, args, options) => {
    if (!args.includes("-EncodedCommand")) return spawnSync(file, args, options)
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le")
    assert.ok(script.includes("skill-eval-owner''s"))
    assert.match(script, /\$folder -eq \$self -and \$file -eq \$self/u)
    return reply
  })
  syncBuiltinESMExports()
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    for (reply of [{ status: 0, stdout: "" }, { status: 1, stdout: "owned" }, { status: null, stdout: "" }]) {
      await removeAbandoned(root, {
        kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) },
        stop: () => assert.fail("an unconfirmed owner cannot be removed"),
      })
      assert.equal(fs.existsSync(directory), true)
    }
  } finally {
    Object.defineProperty(process, "platform", platform)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    removeTreeSync(root)
  }
})

test("a record that can't be published leaves nothing half-written", { skip: process.platform === "win32" }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-mark-"))
  t.after(() => removeTreeSync(directory))
  fs.mkdirSync(path.join(directory, ".skill-eval-runner.json"))
  assert.throws(() => markScratch(directory, false), { syscall: "rename" })
  assert.deepEqual(fs.readdirSync(directory), [".skill-eval-runner.json"])
})

test("cleanup leaves a folder replaced while its processes stopped, and passes on a real fault", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-swap-"))
  try {
    const directory = path.join(root, "skill-eval-swap")
    fs.mkdirSync(directory)
    markScratch(directory, false)
    const gone = () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) }
    await assert.rejects(removeAbandoned(root, { kill: gone, stop: async () => { throw new Error("stop is broken") } }), /stop is broken/u)
    await removeAbandoned(root, {
      kill: gone,
      stop: async () => {
        fs.renameSync(directory, path.join(root, "moved"))
        fs.mkdirSync(directory)
      },
    })
    assert.equal(fs.existsSync(directory), true)
    const replaced = deadScratch(root, "marker-swap", false)
    const record = path.join(replaced, ".skill-eval-runner.json")
    await removeAbandoned(root, {
      kill: gone,
      stop: () => {
        fs.renameSync(record, path.join(replaced, "old-record.json"))
        markScratch(replaced, false)
      },
    })
    assert.equal(fs.readFileSync(path.join(replaced, "case", "file.txt"), "utf8"), "x")
    assert.notEqual(JSON.parse(fs.readFileSync(record, "utf8")).start, deadStart)
    await removeAbandoned(path.join(root, "missing"))
  } finally {
    removeTreeSync(root)
  }
})

test("a later start removes a killed run while a concurrent run stays", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-runs-"))
  const children = []
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const { markScratch, removeAbandoned } = require(${JSON.stringify(scratchPath)})
    const { stopAbandoned } = require(${JSON.stringify(runnerPath)})
    ;(async () => {
      const root = process.argv[1]
      await removeAbandoned(root, { stop: stopAbandoned, removeIsolated: () => {} })
      const dir = fs.mkdtempSync(path.join(root, "skill-eval-"))
      markScratch(dir, false)
      process.send(dir)
      setInterval(() => {}, 1000)
    })().catch(error => { console.error(error); process.exit(1) })
  `
  const start = async () => {
    const child = spawn(process.execPath, ["-e", program, root], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
    children.push(child)
    const [directory] = await once(child, "message")
    return { child, directory }
  }
  try {
    const first = await start()
    const second = await start()
    const reader = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000)", first.directory], { stdio: ["ignore", "ignore", "ignore", "ipc"] })
    children.push(reader)
    await once(reader, "message")
    const readerExit = once(reader, "exit")
    first.child.kill("SIGKILL")
    await once(first.child, "exit")
    const third = await start()
    assert.equal(fs.existsSync(first.directory), false)
    assert.equal(fs.existsSync(second.directory), true)
    assert.equal(fs.existsSync(third.directory), true)
    await readerExit
    const simultaneous = await Promise.all([start(), start(), start()])
    for (const { directory } of [second, third, ...simultaneous]) assert.equal(fs.existsSync(directory), true)
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
      const exit = once(child, "exit")
      child.kill("SIGKILL")
      return exit
    }))
    removeTreeSync(root)
  }
})

// The harness's own tests (scripts/test-skill-evals.cjs) keep their folders in one marked scratch folder, never in the checkout.
const repository = path.resolve(path.dirname(scratchPath), "..")
const testScratchPath = path.join(repository, "scripts", "test-skill-evals-scratch.cjs")
const families = [".skill-evals-test-", ".plugins-root-main-", ".plugins-root-second-", ".validate-wiring-", ".prevalidate-", ".harness-dirs-"]

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const untracked = checkout => git(checkout, "status", "--porcelain").split("\n").filter(line => line.startsWith("??"))
const exited = child => child.exitCode !== null || child.signalCode !== null

async function killGroups(children) {
  for (const child of children) {
    if (process.platform === "win32") {
      if (!exited(child)) {
        const exit = once(child, "exit")
        child.kill("SIGKILL")
        await exit
      }
      continue
    }
    const exit = exited(child) ? null : once(child, "exit")
    try { process.kill(-child.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH" && error.code !== "EPERM") throw error }
    await exit
  }
}

test("every folder family stays out of the checkout and goes on a normal exit, and a stopped run's go at the next start", { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-families-"))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  const program = `
    const { openScratch } = require(${JSON.stringify(testScratchPath)})
    const fs = require("node:fs"), path = require("node:path")
    const [checkout, mode, ...families] = process.argv.slice(1)
    const scratch = openScratch(checkout)
    for (const family of families) fs.writeFileSync(path.join(scratch.make(family), "file.txt"), "x")
    const refused = families.map(family => { try { fs.mkdtempSync(path.join(checkout, family)); return null } catch (error) { return error.message } })
    const made = fs.readdirSync(scratch.directory)
    if (mode === "finish") scratch.remove()
    process.send({ directory: scratch.directory, made, refused })
    if (mode === "finish") process.disconnect()
    else setInterval(() => {}, 1000)
  `
  const start = async mode => {
    const child = spawn(process.execPath, ["-e", program, checkout, mode, ...families], { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "inherit", "ipc"], env: tempEnv(temp) })
    children.push(child)
    const exit = once(child, "exit")
    const [message] = await Promise.race([once(child, "message"), exit.then(([code]) => assert.fail(`the fixture run ended early with ${code}`))])
    return { child, exit, ...message }
  }
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    git(checkout, "init", "-q")
    const finished = await start("finish")
    assert.deepEqual((await finished.exit)[0], 0)
    for (const family of families) assert.ok(finished.made.some(name => name.startsWith(family)), family)
    for (const message of finished.refused) assert.match(message ?? "nothing refused it", /would be made inside the checkout.*scratch\.make/u)
    assert.deepEqual(fs.readdirSync(temp), [])
    assert.deepEqual(untracked(checkout), [])

    const unrelated = path.join(temp, "skill-eval-tests-notes")
    fs.mkdirSync(unrelated)
    const live = await start("hold")
    for (const signal of ["SIGKILL", "SIGTERM", "SIGINT"]) {
      const stopped = await start("hold")
      assert.equal(stopped.child.kill(signal), true, `send ${signal} to the fixture`)
      assert.deepEqual(await stopped.exit, [null, signal], `the fixture exited on ${signal}`)
      assert.deepEqual(untracked(checkout), [], signal)
      assert.equal(fs.existsSync(stopped.directory), true, "the stopped run left its scratch for the next one")
      assert.deepEqual(await (await start("finish")).exit, [0, null], `the next run finished after ${signal}`)
      assert.equal(fs.existsSync(stopped.directory), false, `scratch remained after the run following ${signal}`)
      const kept = fs.readdirSync(live.directory)
      for (const family of families) assert.ok(kept.some(name => name.startsWith(family)), `a run still going keeps ${family}`)
      assert.equal(fs.existsSync(unrelated), true)
    }
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})

test("a stopped run's own temp folders go at the next start, and a finished run leaves none", { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-process-"))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  // The git settings every run makes, and the sockets and filter an isolated run makes on Linux.
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const [mode, repo] = process.argv.slice(1)
    fs.mkdirSync(repo)
    require(${JSON.stringify(runnerPath)}).commitBaseline(repo)
    if (process.platform !== "win32") require(${JSON.stringify(path.join(repository, "scripts", "skill-evals-walls-linux.cjs"))}).modelSocketPath()
    process.send(fs.readdirSync(require("node:os").tmpdir()))
    if (mode === "finish") process.disconnect()
    else setInterval(() => {}, 1000)
  `
  const start = async (mode, name) => {
    const child = spawn(process.execPath, ["-e", program, mode, path.join(base, name)], { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "inherit", "ipc"], env: tempEnv(temp) })
    children.push(child)
    const exit = once(child, "exit")
    const [made] = await Promise.race([once(child, "message"), exit.then(([code]) => assert.fail(`the fixture run ended early with ${code}`))])
    return { child, exit, made }
  }
  const kinds = names => names.map(name => name.replace(/-[^-]+$/u, "")).sort()
  const both = process.platform === "win32" ? ["skill-eval-gitconfig"] : ["skill-eval-gitconfig", "skill-eval-walls"]
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    const finished = await start("finish", "finished")
    assert.deepEqual(kinds(finished.made), both)
    assert.deepEqual((await finished.exit)[0], 0)
    assert.deepEqual(fs.readdirSync(temp), [])

    const live = await start("hold", "live")
    const stopped = await start("hold", "stopped")
    stopped.child.kill("SIGKILL")
    await stopped.exit
    assert.deepEqual(kinds(fs.readdirSync(temp)), [...both, ...both].sort())
    const next = openAndFinish(checkout, temp)
    assert.equal(next.status, 0, next.stderr)
    assert.deepEqual(fs.readdirSync(temp).sort(), live.made.sort())
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})

const deadStart = startAt("2020-01-01T00:00:00.000Z")
function deadScratch(root, name, isolated) {
  const directory = path.join(root, `skill-eval-${name}`)
  fs.mkdirSync(path.join(directory, "case"), { recursive: true })
  fs.writeFileSync(path.join(directory, "case", "file.txt"), "x")
  // This process's pid with another start: the run that wrote it is gone.
  fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), JSON.stringify({ pid: process.pid, start: deadStart, isolated }))
  return directory
}

test("startup retries a briefly busy runner record but leaves one it cannot read", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-busy-record-"))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    removeTreeSync(root)
  })
  const opened = deadScratch(root, "retry-open", false)
  const read = deadScratch(root, "retry-read", false)
  const readable = deadScratch(root, "readable", false)
  const busy = [deadScratch(root, "retain-one", false), deadScratch(root, "retain-two", false)]
  const live = deadScratch(root, "live", false)
  const replaced = deadScratch(root, "replaced-record", false)
  const replacedOnRemove = deadScratch(root, "replaced-on-remove", false)
  const unrelated = path.join(root, "skill-eval-unrelated")
  fs.mkdirSync(unrelated)
  const recordPath = directory => path.join(directory, ".skill-eval-runner.json")
  const retryOpenRecord = recordPath(opened)
  const lockedOpenRecord = recordPath(busy[0])
  const retryReadInode = fs.statSync(recordPath(read)).ino
  const lockedReadInode = fs.statSync(recordPath(busy[1])).ino
  const replacedInode = fs.statSync(recordPath(replaced)).ino
  const replacedExactInode = fs.statSync(recordPath(replaced), { bigint: true }).ino
  const livePid = process.pid + 1
  const liveRecord = JSON.stringify({ pid: livePid, start: deadStart, isolated: false })
  fs.writeFileSync(recordPath(live), liveRecord)
  const { openSync, readSync, lstatSync, fstatSync, rmSync } = fs
  const sharingViolation = syscall => Object.assign(new Error("sharing violation"), { code: "EBUSY", syscall })
  let brieflyBusyOpen = true
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === lockedOpenRecord || (file === retryOpenRecord && brieflyBusyOpen)) {
      if (file === retryOpenRecord) brieflyBusyOpen = false
      throw sharingViolation("open")
    }
    return openSync(file, ...args)
  })
  let brieflyBusyRead = true
  let recordMoved = false
  // These distinct IDs collapse to the same Number.
  const originalId = 2n ** 53n + 4n
  t.mock.method(fs, "lstatSync", (file, options) => {
    const entry = lstatSync(file, options)
    if (entry && file === recordPath(replaced) && options?.bigint) entry.ino = recordMoved ? originalId + 1n : originalId
    return entry
  })
  t.mock.method(fs, "fstatSync", (fd, options) => {
    const entry = fstatSync(fd, options)
    if (options?.bigint && entry.ino === replacedExactInode) entry.ino = originalId
    return entry
  })
  const replace = directory => {
    fs.renameSync(recordPath(directory), path.join(directory, "old-record.json"))
    fs.writeFileSync(recordPath(directory), liveRecord)
  }
  t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
    const { ino } = fs.fstatSync(fd)
    if (ino === lockedReadInode) throw sharingViolation("read")
    if (ino === replacedInode && !recordMoved) {
      recordMoved = true
      replace(replaced)
      throw sharingViolation("read")
    }
    if (ino === retryReadInode && brieflyBusyRead) {
      if (position === 0) return readSync(fd, buffer, offset, 5, position)
      brieflyBusyRead = false
      throw sharingViolation("read")
    }
    return readSync(fd, buffer, offset, length, position)
  })
  let removeBusy = true
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target === path.join(replacedOnRemove, "case")) {
      replace(replacedOnRemove)
      throw sharingViolation("rmdir")
    }
    if (target === path.join(readable, "case") && removeBusy) {
      removeBusy = false
      throw sharingViolation("rmdir")
    }
    return rmSync(target, options)
  })
  const { spawnSync } = childProcesses
  let ownershipProbes = 0
  t.mock.method(childProcesses, "spawnSync", (file, args, options) => {
    if (args.includes("-EncodedCommand")) ownershipProbes += 1
    return spawnSync(file, args, options)
  })
  syncBuiltinESMExports()
  const stopped = []
  await removeAbandoned(root, {
    kill: pid => {
      if (pid !== livePid) throw Object.assign(new Error("gone"), { code: "ESRCH" })
    },
    startOf: () => deadStart,
    stop: directory => { stopped.push(directory) },
  })
  assert.deepEqual(new Set(stopped), new Set([readable, opened, read, replacedOnRemove]))
  assert.equal(ownershipProbes, process.platform === "win32" ? 8 : 0, "a busy record must not repeat ownership checks")
  const retained = [...busy, live, replaced, replacedOnRemove]
  assert.deepEqual(fs.readdirSync(root).sort(), [...retained, unrelated].map(directory => path.basename(directory)).sort())
  for (const directory of retained) assert.equal(fs.readFileSync(path.join(directory, "case", "file.txt"), "utf8"), "x")
  for (const directory of [replaced, replacedOnRemove]) assert.equal(fs.readFileSync(recordPath(directory), "utf8"), liveRecord)
})

test("startup requires a complete runner record, not a valid prefix", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-record-end-"))
  t.after(() => {
    t.mock.restoreAll()
    removeTreeSync(root)
  })
  const readable = deadScratch(root, "readable", false)
  const oversized = deadScratch(root, "oversized-record", false)
  const growing = deadScratch(root, "growing-record", false)
  const changedAfterRead = deadScratch(root, "changed-after-eof", false)
  const swappedBeforeOpen = deadScratch(root, "swapped-before-open", false)
  const swappedAfterOpen = deadScratch(root, "swapped-after-open", false)
  const refusedOpen = deadScratch(root, "refused-open", false)
  const recordPath = directory => path.join(directory, ".skill-eval-runner.json")
  const swap = directory => {
    fs.renameSync(recordPath(directory), path.join(directory, "old-record.json"))
    fs.writeFileSync(recordPath(directory), JSON.stringify({ pid: process.pid, start: deadStart, isolated: false }))
  }
  const { openSync } = fs
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === recordPath(refusedOpen)) throw Object.assign(new Error("denied"), { code: "EACCES", syscall: "open" })
    if (file === recordPath(swappedBeforeOpen)) swap(swappedBeforeOpen)
    const fd = openSync(file, ...args)
    if (file === recordPath(swappedAfterOpen)) swap(swappedAfterOpen)
    return fd
  })
  fs.appendFileSync(recordPath(oversized), " ".repeat(8192))
  const growingInode = fs.statSync(recordPath(growing)).ino
  const changingInode = fs.statSync(recordPath(changedAfterRead)).ino
  const { readSync } = fs
  let appended = false
  t.mock.method(fs, "readSync", (fd, ...args) => {
    const { ino } = fs.fstatSync(fd)
    if (!appended && ino === growingInode) {
      appended = true
      fs.appendFileSync(recordPath(growing), "x")
    }
    const count = readSync(fd, ...args)
    if (count === 0 && ino === changingInode) queueMicrotask(() => fs.appendFileSync(recordPath(changedAfterRead), "x"))
    return count
  })
  const stopped = []
  await removeAbandoned(root, {
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) },
    stop: directory => { stopped.push(directory) },
  })
  assert.deepEqual(stopped, [readable])
  for (const directory of [growing, oversized, changedAfterRead, swappedBeforeOpen, swappedAfterOpen, refusedOpen]) assert.equal(fs.readFileSync(path.join(directory, "case", "file.txt"), "utf8"), "x")
})

test("startup recognises a runner record whose stat by name has no volume", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-no-volume-"))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    removeTreeSync(root)
  })
  const dead = deadScratch(root, "dead", false)
  const live = deadScratch(root, "live", false)
  const livePid = process.pid + 1
  fs.writeFileSync(path.join(live, ".skill-eval-runner.json"), JSON.stringify({ pid: livePid, start: deadStart, isolated: false }))
  const { lstatSync } = fs
  // Some Windows builds report dev 0 by name while an open handle reports the volume.
  t.mock.method(fs, "lstatSync", (file, options) => {
    const entry = lstatSync(file, options)
    if (entry && options?.bigint) entry.dev = 0n
    return entry
  })
  syncBuiltinESMExports()
  const stopped = []
  await removeAbandoned(root, {
    kill: pid => { if (pid !== livePid) throw Object.assign(new Error("gone"), { code: "ESRCH" }) },
    startOf: () => deadStart,
    stop: directory => { stopped.push(directory) },
  })
  assert.deepEqual(stopped, [dead])
  assert.equal(fs.existsSync(dead), false)
  assert.equal(fs.readFileSync(path.join(live, "case", "file.txt"), "utf8"), "x")
})

const openAndFinish = (checkout, temp) => spawnSync(process.execPath, ["-e", `require(${JSON.stringify(testScratchPath)}).openScratch(process.argv[1]).remove()`, checkout], { encoding: "utf8", env: tempEnv(temp) })

test("a start clears dead isolated and ordinary scratch and leaves the rest", { skip: process.platform === "win32", timeout: 120000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-kinds-"))
  try {
    const checkout = path.join(base, "checkout")
    const temp = path.join(base, "temp")
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    deadScratch(temp, "isolated", true)
    deadScratch(temp, "ordinary", false)
    fs.mkdirSync(path.join(temp, "skill-eval-emptied.removing"))
    const live = path.join(temp, "skill-eval-live")
    fs.mkdirSync(live)
    markScratch(live, true)
    for (const name of ["skill-eval-unmarked", "skill-eval-used.removing", "other.removing"]) fs.mkdirSync(path.join(temp, name))
    fs.writeFileSync(path.join(temp, "skill-eval-used.removing", "file.txt"), "x")
    const run = openAndFinish(checkout, temp)
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(fs.readdirSync(temp).sort(), ["other.removing", "skill-eval-live", "skill-eval-unmarked", "skill-eval-used.removing"])
  } finally {
    removeTreeSync(base)
  }
})

test("a removal killed after any one deletion is finished by the next run", { skip: process.platform === "win32", timeout: 300000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-halfway-"))
  // Deletes a tree one entry at a time, in name order, and kills the process after the entry it was told to stop at.
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const [mode, last, temp, checkout] = process.argv.slice(1)
    let done = 0
    const step = name => { const real = fs[name]; fs[name] = (...args) => { real(...args); if (armed && ++done === Number(last)) { process.kill(process.pid, "SIGKILL"); for (;;); } } }
    let armed = false
    for (const name of ["renameSync", "unlinkSync", "rmdirSync"]) step(name)
    fs.rmSync = target => {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (stat === undefined) return
      if (!stat.isDirectory()) return fs.unlinkSync(target)
      for (const name of fs.readdirSync(target).sort()) fs.rmSync(path.join(target, name))
      fs.rmdirSync(target)
    }
    if (mode === "own") {
      const scratch = require(${JSON.stringify(testScratchPath)}).openScratch(checkout)
      fs.writeFileSync(path.join(scratch.make("case-"), "file.txt"), "x")
      armed = true
      scratch.remove()
    } else {
      const { removeShared } = require(${JSON.stringify(path.join(repository, "scripts", "skill-evals-isolation.cjs"))})
      armed = true
      require(${JSON.stringify(scratchPath)}).removeAbandoned(temp, { stop: async () => {}, removeIsolated: removeShared })
    }
  `
  const checkout = path.join(base, "checkout")
  try {
    fs.mkdirSync(checkout)
    for (const mode of ["own", "ordinary", "isolated"]) {
      let killed = 0
      for (let last = 1; ; last += 1) {
        const temp = path.join(base, `${mode}-${last}`)
        fs.mkdirSync(temp)
        if (mode !== "own") deadScratch(temp, mode, mode === "isolated")
        const run = spawnSync(process.execPath, ["-e", program, mode, String(last), temp, checkout], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } })
        if (run.signal === null) {
          assert.equal(run.status, 0, run.stderr)
          assert.deepEqual(fs.readdirSync(temp), [], `${mode}: a removal that isn't stopped leaves nothing`)
          break
        }
        assert.equal(run.signal, "SIGKILL")
        killed += 1
        const next = openAndFinish(checkout, temp)
        assert.equal(next.status, 0, next.stderr)
        assert.deepEqual(fs.readdirSync(temp), [], `${mode}: stopped after deletion ${last}`)
      }
      assert.ok(killed > 2, `${mode}: the removal was stopped partway`)
    }
  } finally {
    removeTreeSync(base)
  }
})

test("a normal finish that can't remove its scratch fails and names it", { skip: process.platform === "win32" || process.getuid() === 0, timeout: 60000 }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-stuck-")))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  let stuck
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    const run = spawnSync(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path")
      const scratch = require(${JSON.stringify(testScratchPath)}).openScratch(process.argv[1])
      const held = scratch.make("held-")
      fs.writeFileSync(path.join(held, "file.txt"), "x")
      fs.chmodSync(held, 0o500)
      console.log(held)
      scratch.remove()
    `, checkout], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } })
    stuck = run.stdout.trim()
    assert.equal(run.status, 1)
    assert.ok(run.stderr.includes(path.dirname(stuck)), run.stderr)
    assert.ok(fs.existsSync(path.join(path.dirname(stuck), ".skill-eval-runner.json")), "a later run can still recognise it")
  } finally {
    if (stuck) fs.chmodSync(stuck, 0o700)
    removeTreeSync(base)
  }
})

test("a removal refused after its record has gone is tried again, unless its folder changed meanwhile", { skip: process.platform === "win32" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-refused-"))
  t.after(() => removeTreeSync(root))
  const directory = deadScratch(root, "refused", false)
  const vanished = deadScratch(root, "vanished", false)
  const replaced = deadScratch(root, "replaced", false)
  const moved = path.join(root, "moved-away")
  const { rmdirSync } = fs
  const left = new Map()
  // Node 22's rmSync calls fs.rmdirSync too, so refuse only the folders the records have left.
  t.mock.method(fs, "rmdirSync", (target, ...rest) => {
    const owner = [directory, vanished, replaced].find(candidate => String(target) === `${candidate}.removing`)
    if (owner !== undefined && !left.has(owner)) {
      left.set(owner, fs.readdirSync(target))
      if (owner === vanished) fs.renameSync(target, moved)
      if (owner === replaced) {
        fs.renameSync(target, path.join(root, "replaced-original"))
        fs.mkdirSync(path.join(target, "new"), { recursive: true })
      }
      throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "rmdir" })
    }
    return rmdirSync(target, ...rest)
  })
  await removeAbandoned(root, {
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) },
    startOf: () => deadStart,
    stop: () => {},
  })
  assert.deepEqual([...left.values()], [[], [], []])
  assert.deepEqual(fs.readdirSync(root).sort(), ["moved-away", "replaced-original", "skill-eval-replaced.removing"])
  assert.deepEqual(fs.readdirSync(path.join(root, "skill-eval-replaced.removing")), ["new"])
})

test("the real harness tests, killed partway in a disposable checkout, leave nothing untracked and are cleared by the next run", { timeout: 300000 }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-harness-")))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  // Another run may rename a scratch folder to `.removing` and delete it between the two reads, so a folder that is gone holds no fixture.
  const entries = directory => {
    try { return fs.readdirSync(directory) } catch (error) { if (error.code === "ENOENT") return []; throw error }
  }
  const scratchWithFixture = known => fs.readdirSync(temp).map(name => path.join(temp, name))
    .find(directory => !known.includes(directory) && path.basename(directory).startsWith("skill-eval-tests-") && !directory.endsWith(".removing") && entries(directory).some(name => name.startsWith(families[0])))
  const start = async (known = []) => {
    const child = spawn(process.execPath, ["scripts/test-skill-evals.cjs"], { cwd: checkout, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"], env: tempEnv(temp) })
    children.push(child)
    let stderr = ""
    child.stderr.on("data", data => { stderr = `${stderr}${data}`.slice(-8000) })
    for (;;) {
      const inCheckout = fs.readdirSync(checkout).some(name => name.startsWith(families[0]))
      const directory = scratchWithFixture(known)
      if (inCheckout || directory !== undefined) return { child, directory }
      assert.equal(exited(child), false, `the harness tests ended before making a folder: ${stderr}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    fs.mkdirSync(temp)
    git(base, "clone", "-q", "--shared", repository, checkout)
    // A draft waiting for evaluation must reach the harness tests too.
    removeTreeSync(path.join(checkout, "evals", "receipts"))
    for (const name of ["test-skill-evals.cjs", "test-skill-evals-scratch.cjs", "skill-evals-scratch.cjs", "skill-evals-isolation.cjs"]) fs.copyFileSync(path.join(repository, "scripts", name), path.join(checkout, "scripts", name))
    git(checkout, "add", "-A")
    const unmarked = path.join(temp, "skill-eval-tests-unmarked")
    fs.mkdirSync(unmarked)
    fs.writeFileSync(path.join(unmarked, "keep.txt"), "unmarked")
    // Hold a real harness scratch owner at a fixture, so unrelated assertions later in the full script cannot end the live control.
    const liveChild = spawn(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path")
      const scratch = require(${JSON.stringify(testScratchPath)}).openScratch(process.argv[1])
      fs.writeFileSync(path.join(scratch.make(${JSON.stringify(families[0])}), "keep.txt"), "live")
      process.send(scratch.directory)
      setInterval(() => {}, 1000)
    `, checkout], { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "inherit", "ipc"], env: tempEnv(temp) })
    children.push(liveChild)
    const liveExit = once(liveChild, "exit")
    const [liveDirectory] = await Promise.race([once(liveChild, "message"), liveExit.then(([code]) => assert.fail(`the live control ended early with ${code}`))])
    const liveContents = fs.readdirSync(liveDirectory)
    const first = await start([liveDirectory])
    const exit = once(first.child, "exit")
    first.child.kill("SIGKILL")
    await exit
    assert.deepEqual(untracked(checkout), [])
    const second = await start([liveDirectory, first.directory])
    assert.equal(fs.existsSync(first.directory), false, "the next run removed what the killed one left")
    assert.equal(exited(liveChild), false)
    assert.deepEqual(fs.readdirSync(liveDirectory), liveContents, "a run still going keeps its files")
    assert.notEqual(second.directory, liveDirectory)
    assert.equal(fs.readFileSync(path.join(unmarked, "keep.txt"), "utf8"), "unmarked")
    assert.deepEqual(untracked(checkout), [])
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})
