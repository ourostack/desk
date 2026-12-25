import { after, before, mock, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { NO_POSIX_MODES } from "../_platform.js"

const require = createRequire(import.meta.url)
const childProcess = require("node:child_process")
const account = require("../../../../../scripts/copilot-account.cjs")
let runCommand, active

// Keep the runner in the instrumented test process. Only the external Copilot commands run as stand-ins.
before(async () => {
  const root = await mkTempRoot("eval-package-")
  const fake = path.join(root, "copilot.cjs")
  fs.writeFileSync(fake, `
    const fs = require("node:fs"), path = require("node:path")
    const [mode, ...args] = process.argv.slice(2)
    if (args.includes("--version")) {
      if (mode === "timeout") { setTimeout(() => {}, 10000); return }
      if (mode === "failure") { console.error("cannot unpack"); process.exitCode = 7; return }
      if (mode === "absent") return
      for (const version of mode === "multiple" ? ["1", "2"] : ["1"]) {
        const dir = path.join(process.env.COPILOT_PKG_CACHE_HOME, "pkg", "test", version)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, ".extraction-complete"), "")
        if (mode !== "incomplete") fs.writeFileSync(path.join(dir, "index.js"), "")
        if (mode === "linked") fs.linkSync(path.join(dir, "index.js"), path.join(dir, "alias"))
      }
    } else if (args.includes("-s")) {
      console.log(JSON.stringify({ checks: [{ id: "ok", passed: true, evidence: "Synthetic answer." }] }))
    } else {
      console.log(JSON.stringify({ type: "assistant.message", data: { content: "Synthetic answer." } }))
    }
  `)
  const { spawn, spawnSync } = childProcess
  const host = path.join(root, "host")
  mock.method(account, "copilotEnvironment", () => ({
    PATH: process.env.PATH, COPILOT_HOME: host, COPILOT_CACHE_HOME: host, COPILOT_PKG_CACHE_HOME: host,
    COPILOT_EVENTS_LOG_DIRECTORY: host, COPILOT_PROCESS_LOG_FILE: host, COPILOT_GITHUB_TOKEN: "synthetic",
  }))
  mock.method(childProcess, "spawnSync", (program, args, options) => {
    if (program === "copilot") {
      assert.deepEqual(args, ["--version"])
      return { status: 0, stdout: "GitHub Copilot CLI 1.0.0" }
    }
    if (program === "ps") return { status: 1 }
    assert.equal(program, "git")
    return spawnSync(program, args, options)
  })
  mock.method(childProcess, "spawn", (program, args, options) => {
    const { mode, trace } = active
    const { env } = options
    if (program === "/usr/bin/sandbox-exec") assert.equal(args[2], "copilot")
    else assert.equal(program, "copilot")
    if (args.includes("--version")) {
      assert.deepEqual(args, ["--no-auto-update", "--version"])
      assert.equal(env.COPILOT_SEA_EXTRACT_ONLY, "1")
      assert.equal(env.COPILOT_OFFLINE, "true")
      assert.equal(env.COPILOT_GITHUB_TOKEN, undefined)
      trace.suiteRoot = path.dirname(options.cwd)
      assert.ok(fs.existsSync(trace.suiteRoot))
      trace.extractions.push(env.COPILOT_PKG_CACHE_HOME)
    } else if (args.includes("-s")) {
      assert.equal(env.COPILOT_PKG_CACHE_HOME, host)
      trace.judges++
    } else {
      trace.suiteRoot ??= path.dirname(path.dirname(options.cwd))
      const cache = env.COPILOT_PKG_CACHE_HOME
      const entry = path.join(cache, "pkg", "test", "1", "index.js")
      trace.subjects.push({ program, args, env, entry: fs.existsSync(entry) ? fs.statSync(entry) : null })
    }
    const child = spawn(process.execPath, [fake, mode, ...args], options)
    if (args.includes("--version")) trace.extractor = child
    return child
  })
  runCommand = require("../../../../../scripts/skill-evals-run.cjs").runCommand
})
after(() => mock.reset())

function exercise(t, mode, platform = "linux") {
  const trace = { extractions: [], subjects: [], judges: 0 }
  active = { mode, trace }
  t.after(() => {
    if (!trace.suiteRoot) return
    assert.equal(fs.existsSync(trace.suiteRoot), false, "suite cleanup removes the extraction home and package")
  })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: platform })
  t.after(() => Object.defineProperty(process, "platform", descriptor))
  if (platform === "linux") t.mock.method(process, "getuid", () => mode === "root" ? 0 : 1000)
  if (mode === "replaced") {
    const { lstatSync } = fs
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      const original = lstatSync(file, ...args)
      if (String(file).endsWith(path.join("copilot-runtime", "pkg", "test", "1", "index.js"))) {
        fs.renameSync(file, file + ".original")
        fs.writeFileSync(file, "replacement")
      }
      return original
    })
  }
  const suite = { id: "fixture", sources: [], cases: ["one", "two"].map(id => ({ id, prompt: id, checks: [{ id: "ok", evidenceType: "response" }] })) }
  const api = {
    validateRepo: root => ({ entries: [{ file: path.join(root, "fixture.json"), suite }] }),
    validateReasoningEffort() {}, contractFingerprint: () => "test", fail: message => { throw new Error(message) },
  }
  const run = runCommand(["fixture", "--harness", "copilot", "--no-receipt", "--suite-timeout-seconds", mode === "timeout" ? "3" : "30"], api)
  return { run, trace }
}

test("Linux subjects share a read-only package but never profiles, log paths or general caches", { skip: NO_POSIX_MODES }, async t => {
  const { run, trace } = exercise(t, "ready")
  await run
  assert.equal(trace.extractions.length, 1)
  assert.equal(trace.judges, 2)
  const [a, b] = trace.subjects
  assert.equal(a.env.COPILOT_PKG_CACHE_HOME, b.env.COPILOT_PKG_CACHE_HOME)
  assert.equal(a.entry.ino, b.entry.ino)
  assert.equal(a.entry.mode & 0o222, 0)
  for (const key of ["HOME", "COPILOT_HOME", "XDG_CACHE_HOME", "COPILOT_CACHE_HOME"]) assert.notEqual(a.env[key], b.env[key])
  assert.equal(a.env.COPILOT_EVENTS_LOG_DIRECTORY, undefined)
  assert.equal(a.env.COPILOT_PROCESS_LOG_FILE, undefined)
})

test("macOS confines every subject to read-only access to the published package", async t => {
  const { run, trace } = exercise(t, "ready", "darwin")
  const { rm } = fs
  const refusals = []
  let remainingCases
  const removal = t.mock.method(fs, "rm", (directory, options, done) => {
    if (fs.realpathSync(directory) === trace.suiteRoot) {
      remainingCases = fs.readdirSync(directory).filter(name => name.startsWith("case-"))
    }
    return rm(directory, options, error => {
      if (error) refusals.push({ syscall: error.syscall, code: error.code })
      done(error)
    })
  })
  await run
  assert.equal(trace.subjects.length, 2)
  for (const { program, args, env } of trace.subjects) {
    assert.equal(program, "/usr/bin/sandbox-exec")
    assert.ok(args[1].includes(`(deny file-write* (subpath ${JSON.stringify(env.COPILOT_PKG_CACHE_HOME)}))`))
  }
  assert.deepEqual(refusals, [], "scratch removal failed")
  assert.deepEqual(remainingCases, [], "suite cleanup must not race the removal of its cases")
  // Only the subject platform is simulated. The host filesystem can still refuse a deletion on Windows.
  for (const { arguments: [, options] } of removal.mock.calls) {
    assert.ok(options.maxRetries > 0, "allow Node to retry transient scratch removal errors")
  }
})

for (const mode of ["absent", "linked", "replaced", "root", "windows"]) {
  test(`the ${mode} package path leaves each subject on a private cache`, { skip: mode === "windows" ? false : NO_POSIX_MODES }, async t => {
    const { run, trace } = exercise(t, mode, mode === "windows" ? "win32" : "linux")
    await run
    assert.equal(trace.extractions.length, ["root", "windows"].includes(mode) ? 0 : 1)
    assert.equal(new Set(trace.subjects.map(s => s.env.COPILOT_PKG_CACHE_HOME)).size, 2)
    for (const { env, entry } of trace.subjects) {
      assert.equal(env.COPILOT_PKG_CACHE_HOME, env.COPILOT_CACHE_HOME)
      assert.equal(entry, null)
    }
  })
}

for (const [mode, error] of [["multiple", /more than one runtime/u], ["incomplete", /invalid runtime/u], ["failure", /exited 7: cannot unpack/u], ["timeout", /extraction timed out/u]]) {
  test(`runtime preparation: ${mode} stops before the first case`, async t => {
    const { run, trace } = exercise(t, mode, "darwin")
    await assert.rejects(run, reason => {
      assert.match(reason.message, error)
      assert.match(reason.message, /harness error in fixture: no cases started/u)
      assert.doesNotMatch(reason.message, /knownFailure|Fix the behavior/u)
      return true
    })
    assert.equal(trace.subjects.length + trace.judges, 0)
    if (mode === "timeout") assert.equal(trace.extractor.signalCode, "SIGTERM")
  })
}
