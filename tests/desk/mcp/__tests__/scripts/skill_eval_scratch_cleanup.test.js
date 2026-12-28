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

test("only complete records of confirmed-dead runners are removed on Linux and macOS", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-check-"))
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  try {
    for (const osPlatform of ["linux", "darwin"]) {
      Object.defineProperty(process, "platform", { value: osPlatform })
      const start = osPlatform === "darwin" ? "darwin:2026-01-01T00:00:00.000Z" : "linux:00000000-0000-0000-0000-000000000001:123"
      const later = osPlatform === "darwin" ? "darwin:2026-01-01T00:00:01.000Z" : "linux:00000000-0000-0000-0000-000000000001:456"
      const make = (name, value) => {
        const directory = fs.mkdtempSync(path.join(root, `skill-eval-${osPlatform}-${name}-`))
        if (value !== undefined) fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), value)
        return directory
      }
      const record = (pid, recordedStart = start, isolated = false) => JSON.stringify({ pid, start: recordedStart, isolated })
      const absent = make("absent", record(101))
      const reused = make("reused", record(102))
      const isolated = make("isolated", record(101, start, true))
      const live = make("live", record(103))
      const unknown = make("unknown", record(104))
      const denied = make("denied", record(105))
      const broken = make("broken", "{")
      const invalid = make("invalid", record(101, "unreadable"))
      const unmarked = make("unmarked")
      const retained = make("retained", record(101))
      const keep = path.join(retained, "results")
      fs.mkdirSync(keep)
      const own = make("own", record(process.pid))
      const stopped = []
      const removedIsolated = []
      await removeAbandoned(root, {
        keep,
        stop: async (directory, isIsolated) => stopped.push([directory, isIsolated]),
        removeIsolated: directory => {
          assert.ok(stopped.some(([stoppedDirectory, isIsolated]) => stoppedDirectory === directory && isIsolated))
          removedIsolated.push(directory)
          removeTreeSync(directory)
        },
        kill: pid => {
          if (pid === 101) throw Object.assign(new Error("gone"), { code: "ESRCH" })
          if (pid === 105) throw Object.assign(new Error("denied"), { code: "EPERM" })
        },
        startOf: pid => ({ 102: later, 103: start, 104: null, [process.pid]: start })[pid],
      })
      assert.deepEqual(new Set(stopped.map(([directory]) => directory)), new Set([absent, reused, isolated]))
      assert.deepEqual(removedIsolated, [isolated])
      for (const directory of [absent, reused, isolated]) assert.equal(fs.existsSync(directory), false)
      for (const directory of [live, unknown, denied, broken, invalid, unmarked, retained, own]) assert.equal(fs.existsSync(directory), true)
    }

    Object.defineProperty(process, "platform", { value: "win32" })
    const windows = fs.mkdtempSync(path.join(root, "skill-eval-win32-"))
    markScratch(windows, false)
    assert.equal(fs.existsSync(path.join(windows, ".skill-eval-runner.json")), false)
    fs.writeFileSync(path.join(windows, ".skill-eval-runner.json"), JSON.stringify({ pid: 101, start: "darwin:2026-01-01T00:00:00.000Z", isolated: false }))
    await removeAbandoned(root, { stop: async () => assert.fail("an unsupported platform must not remove scratch"), removeIsolated: () => {} })
    assert.equal(fs.existsSync(windows), true)
  } finally {
    Object.defineProperty(process, "platform", platform)
    removeTreeSync(root)
  }
})

test("a later start removes a killed run while a concurrent run stays", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-runs-"))
  const children = []
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const { markScratch, removeAbandoned } = require(${JSON.stringify(scratchPath)})
    const { stopScratchProcesses } = require(${JSON.stringify(runnerPath)})
    ;(async () => {
      const root = process.argv[1]
      await removeAbandoned(root, { stop: (dir) => stopScratchProcesses(dir, { delayMs: 20 }), removeIsolated: () => {} })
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
