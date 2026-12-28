import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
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

test("only complete records of confirmed-dead runners are removed", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-check-"))
  try {
    const make = (name, record) => {
      const directory = fs.mkdtempSync(path.join(root, `skill-eval-${name}-`))
      if (record !== undefined) fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), record)
      return directory
    }
    const start = process.platform === "darwin" ? "darwin:2026-01-01T00:00:00.000Z" : "linux:00000000-0000-0000-0000-000000000001:123"
    const later = process.platform === "darwin" ? "darwin:2026-01-01T00:00:01.000Z" : "linux:00000000-0000-0000-0000-000000000001:456"
    const record = (pid, started = start, isolated = false) => JSON.stringify({ pid, start: started, isolated })
    const absent = make("absent", record(101))
    const reused = make("reused", record(102))
    const isolated = make("isolated", record(101, start, true))
    const live = make("live", record(103))
    const unknown = make("unknown", record(104))
    const denied = make("denied", record(105))
    const otherForm = make("other-form", record(106))
    const broken = make("broken", "{")
    const invalid = make("invalid", record(101, "unreadable"))
    const unmarked = make("unmarked")
    const markedByFolder = make("marked-by-folder")
    fs.mkdirSync(path.join(markedByFolder, ".skill-eval-runner.json"))
    const retained = make("retained", record(101))
    const keep = path.join(retained, "results")
    fs.mkdirSync(keep)
    const own = make("own")
    markScratch(own, false)
    const stopped = []
    const removedIsolated = []
    await removeAbandoned(root, {
      keep,
      stop: async (directory, isIsolated) => {
        stopped.push([directory, isIsolated])
        await stopAbandoned(directory, false)
      },
      removeIsolated: directory => {
        assert.ok(stopped.some(([stoppedDirectory, isIsolated]) => stoppedDirectory === directory && isIsolated))
        removedIsolated.push(directory)
        removeTreeSync(directory)
      },
      kill: pid => {
        if (pid === 101) throw Object.assign(new Error("gone"), { code: "ESRCH" })
        if (pid === 105) throw Object.assign(new Error("denied"), { code: "EPERM" })
      },
      startOf: pid => ({ 102: later, 103: start, 104: null, 106: process.platform === "darwin" ? "linux:00000000-0000-0000-0000-000000000001:123" : "darwin:2026-01-01T00:00:00.000Z", [process.pid]: JSON.parse(fs.readFileSync(path.join(own, ".skill-eval-runner.json"))).start })[pid],
    })
    assert.deepEqual(new Set(stopped.map(([directory]) => directory)), new Set([absent, reused, isolated]))
    assert.deepEqual(removedIsolated, [isolated])
    for (const directory of [absent, reused, isolated]) assert.equal(fs.existsSync(directory), false)
    for (const directory of [live, unknown, denied, otherForm, broken, invalid, unmarked, markedByFolder, retained, own]) assert.equal(fs.existsSync(directory), true)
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
