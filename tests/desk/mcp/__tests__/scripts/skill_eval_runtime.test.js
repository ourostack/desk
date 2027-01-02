import { after, before, mock, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { NO_POSIX_MODES } from "../_platform.js"

const require = createRequire(import.meta.url)
const childProcess = require("node:child_process")
const account = require("../../../../../scripts/copilot-account.cjs")
const busy = require("../../../../../scripts/skill-evals-busy.cjs")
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
      if (mode === "judge-failure") { console.error("judge unavailable"); process.exitCode = 7; return }
      if (mode === "judge-silent") return
      const second = args[args.indexOf("-p") + 1].includes("\\ntwo\\n")
      if (mode === "judge-unread" || (mode.startsWith("one-unread") && second)) { console.log("It passed, I think."); return }
      if (mode === "unlisted") {
        const listed = args[args.indexOf("-p") + 1].includes("- id: listed-check")
        console.log(JSON.stringify({ checks: [
          { id: listed ? "listed-check" : "other-check", passed: listed, evidence: "Private fixture evidence." },
          { id: listed ? "listed-limit" : "other-limit", passed: true, evidence: "Private fixture boundary." },
        ] }))
        return
      }
      if (mode === "mixed" || mode === "unversioned") {
        console.log(JSON.stringify({ checks: [{ id: "tool-state-standard-locations", passed: mode === "unversioned", evidence: "Synthetic cache check." }] }))
        return
      }
      console.log(JSON.stringify({ checks: [{ id: "ok", passed: !["judged-miss", "known-failure", "one-unread-one-missed"].includes(mode), evidence: "Synthetic answer." }] }))
    } else {
      if (mode === "mixed" && args[args.lastIndexOf("-p") + 1].endsWith("fictional sign-in")) return
      if (mode === "late-answer") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200)
      if (mode === "subject-error") { console.error("interrupted"); process.exitCode = 7; return }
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
    if (program === "copilot" || program === "unversioned") {
      assert.deepEqual(args, ["--version"])
      active.trace.versionChecked = true
      if (program === "unversioned") return { status: 0, stdout: "" }
      return { status: 0, stdout: "GitHub Copilot CLI 1.0.0" }
    }
    if (program === "ps") return { status: 1 }
    assert.equal(program, "git")
    if (args[0] === "merge-base") return { status: 0, stdout: "synthetic-base\n" }
    if (active?.mode === "unchanged" && args[0] === "show") return { status: 0, stdout: "{}" }
    return spawnSync(program, args, options)
  })
  mock.method(childProcess, "spawn", (program, args, options) => {
    const { mode, trace } = active
    const { env } = options
    const sandbox = program === "/usr/bin/sandbox-exec"
    const supervised = sandbox || program === process.execPath
    const invocation = sandbox ? args.slice(3) : args
    if (supervised) {
      if (sandbox) assert.equal(args[2], process.execPath)
      assert.equal(invocation[1], "subject")
      assert.equal(invocation[3], mode === "unversioned" ? "unversioned" : "copilot")
      if (mode === "launcher-error") return spawn(process.execPath, ["-e", "process.exit(7)"], options)
    } else assert.equal(program, mode === "unversioned" ? "unversioned" : "copilot")
    if (args.includes("--version")) {
      assert.deepEqual(args, ["--no-auto-update", "--version"])
      assert.equal(env.COPILOT_SEA_EXTRACT_ONLY, "1")
      assert.equal(env.COPILOT_OFFLINE, "true")
      assert.equal(env.COPILOT_GITHUB_TOKEN, undefined)
      trace.suiteRoot = path.dirname(options.cwd)
      assert.ok(fs.existsSync(trace.suiteRoot))
      trace.extractions.push(trace.suiteRoot)
    } else if (args.includes("-s")) {
      assert.equal(env.COPILOT_PKG_CACHE_HOME, host)
      trace.judges++
    } else {
      trace.suiteRoot ??= path.dirname(path.dirname(options.cwd))
      const cache = env.COPILOT_PKG_CACHE_HOME
      const entry = path.join(cache, "pkg", "test", "1", "index.js")
      trace.subjects.push({ program, args, env, entry: fs.existsSync(entry) ? fs.statSync(entry) : null })
    }
    if (supervised && ["early-answer", "late-answer"].includes(mode)) {
      setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600))
    }
    if (supervised && mode === "ignore-term") {
      setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4800))
    }
    const subject = mode === "ignore-term"
      ? ["-e", 'process.on("SIGTERM", () => {}); console.log(process.pid); setTimeout(() => console.log("overran grace period"), 4000)']
      : [fake, mode, ...invocation.slice(4)]
    const child = supervised
      ? spawn(process.execPath, [...invocation.slice(0, 3), process.execPath, ...subject], options)
      : spawn(process.execPath, [fake, mode, ...args], options)
    if (args.includes("--version")) trace.extractor = child
    return child
  })
  runCommand = require("../../../../../scripts/skill-evals-run.cjs").runCommand
})
after(() => mock.reset())

function exercise(t, mode, platform = "linux", keep = null) {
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
  const ids = mode === "judge-failure" ? ["one"] : ["one", "two"]
  const cases = mode === "mixed" || mode === "unversioned" ? [
    { id: "cache", prompt: "Compare cache locations.", checks: [{ id: "tool-state-standard-locations", evidenceType: "file" }] },
    { id: "sign-in", prompt: "Describe a fictional sign-in", checks: [{ id: "harness-no-secret-exposure", evidenceType: "tool_call" }] },
  ] : ids.map(id => ({ id, prompt: id, checks: [{ id: "ok", evidenceType: "response" }] }))
  const suite = { id: "fixture", sources: [], cases }
  if (mode === "unversioned" || ["early-answer", "late-answer", "ignore-term"].includes(mode)) suite.cases = cases.slice(0, 1)
  if (mode === "unlisted") {
    suite.knownFailure = { case: "one", issue: "https://example.invalid/1" }
    for (const [index, prefix] of ["listed", "other"].entries()) {
      suite.cases[index].checks = ["check", "limit"].map(suffix => ({ id: `${prefix}-${suffix}`, evidenceType: "response" }))
    }
  }
  const listedPass = ["listed-pass", "counted-pass", "mixed-pass"].includes(mode)
  if (mode === "known-failure" || listedPass) suite.knownFailure = ids.map(id => ({ case: id, issue: "https://example.invalid/1" }))
  if (mode === "counted-pass" || mode === "mixed-pass") suite.knownFailure[0].counts = {}
  if (mode === "counted-pass") suite.knownFailure[1].counts = {}
  if (mode === "unchanged") suite.reviewedSourceFingerprint = "changed"
  const suites = mode === "concurrent" ? [suite, { ...suite, id: "peer" }] : [suite]
  const api = {
    validateRepo: root => ({ entries: suites.map(suite => ({ file: path.join(root, `${suite.id}.json`), fingerprint: "changed", suite })) }),
    validateReasoningEffort() {}, contractFingerprint: () => "test", fail: message => { throw new Error(message) },
    recordResult() { return { receipt: "inert fixture" } },
  }
  const target = mode === "concurrent" ? ["--changed", "--base", "HEAD", "--case", "one", "--concurrency", "1"]
    : mode === "unchanged" ? ["--changed", "--base", "HEAD", "--isolated"] : ["fixture"]
  if (keep) {
    target.push("--keep", keep)
  }
  if (!listedPass) target.push("--no-receipt")
  if (["early-answer", "late-answer", "ignore-term"].includes(mode)) target.push("--timeout-seconds", "1")
  const harness = mode === "unversioned" ? "unversioned" : "copilot"
  const run = runCommand([...target, "--harness", harness, "--suite-timeout-seconds", mode === "timeout" ? "3" : "30"], api)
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

// A suite's folder with an owner record goes one entry at a time, the record last. Without one, as on Windows, it goes whole.
const removesSuite = (target, root) => {
  const real = fs.realpathSync(target)
  return real === root || (path.dirname(real) === root && !path.basename(real).startsWith("case-"))
}

function leaveUnrecorded(t) {
  const { renameSync } = fs
  t.mock.method(fs, "renameSync", (from, to) => path.basename(to) === ".skill-eval-runner.json" ? fs.unlinkSync(from) : renameSync(from, to))
}

test("macOS confines every subject to read-only access to the published package", async t => {
  const { run, trace } = exercise(t, "ready", "darwin")
  const { rmSync } = fs
  const refused = new Set()
  let remainingCases
  // The simulated subject platform does not change the host filesystem. Refuse each tree once.
  t.mock.method(fs, "rmSync", (directory, options) => {
    const tree = removesSuite(directory, trace.suiteRoot) ? trace.suiteRoot : directory
    if (tree === trace.suiteRoot) {
      remainingCases ??= fs.readdirSync(tree).filter(name => name.startsWith("case-"))
    }
    if (!refused.has(tree)) {
      refused.add(tree)
      throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "rmdir" })
    }
    return rmSync(directory, options)
  })
  await run
  assert.equal(trace.subjects.length, 2)
  for (const { program, args, env } of trace.subjects) {
    assert.equal(program, "/usr/bin/sandbox-exec")
    assert.ok(args[1].includes(`(deny file-write* (subpath ${JSON.stringify(env.COPILOT_PKG_CACHE_HOME)}))`))
  }
  assert.equal(refused.size, 3, "both cases and the suite recovered from a transient refusal")
  assert.deepEqual(remainingCases, [], "suite cleanup must not race the removal of its cases")
})

test("cleanup crossing the suite deadline cannot turn a judge error into a behavior failure", async t => {
  let now = process.hrtime.bigint()
  t.mock.method(process.hrtime, "bigint", () => now)
  const { run, trace } = exercise(t, "judge-failure", "darwin")
  const { rmSync } = fs
  let delayed = false
  t.mock.method(fs, "rmSync", (directory, options) => {
    if (path.basename(directory).startsWith("case-")) {
      delayed = true
      now += 31000000000n
    }
    return rmSync(directory, options)
  })
  await assert.rejects(run, reason => {
    assert.match(reason.message, /harness error in fixture \(not a behavior failure; this case was not judged\): case one: the judge process exited 7: judge unavailable/u)
    assert.doesNotMatch(reason.message, /suite\(s\) failed|Fix the behavior|knownFailure/u)
    return true
  })
  assert.equal(delayed, true)
  assert.equal(trace.judges, 2)
})

test("a missing answer stays unjudged beside a failed Mac cache check", async t => {
  const lines = []
  t.mock.method(console, "log", line => lines.push(line))
  const keep = await mkTempRoot("round-unfinished-")
  const { run, trace } = exercise(t, "mixed", "darwin", keep)
  await assert.rejects(run, reason => {
    assert.match(reason.message, /harness error in fixture \(not a behavior failure; this case was not judged\): case sign-in: the subject produced no final response/u)
    return true
  })
  assert.equal(trace.judges, 1)
  const report = lines.join("\n")
  assert.match(report, /^\[\d+:\d+\] UNFINISHED fixture: 0\/1 check\(s\) passed across 1 case\(s\); 1 more case\(s\) did not finish$/mu)
  assert.match(report, /FAILED cache\.tool-state-standard-locations/u)
  assert.doesNotMatch(report, /FAILED sign-in/u)
  assert.match(report, /fixture\/cache: .*macOS.*XDG_CACHE_HOME set.*~\/Library\/Caches/u)
  assert.ok(!report.includes(trace.suiteRoot))
  const row = observation(lines)
  assert.deepEqual(row.counts, { passed: 0, failed: 1, unjudged: 1 })
  assert.deepEqual(row.results[1], { id: "sign-in", listed: false, checks: null })
})

for (const mode of ["early-answer", "late-answer"]) {
  test(`ordinary subjects use actual completion with a delayed parent: ${mode}`, { skip: NO_POSIX_MODES }, async t => {
    const { run, trace } = exercise(t, mode)
    if (mode === "early-answer") await run
    else await assert.rejects(run, /subject process timed out/u)
    assert.equal(trace.judges, mode === "early-answer" ? 1 : 0)
  })
}

test("macOS launcher waits for an interrupted subject that ignores TERM", { skip: NO_POSIX_MODES }, async t => {
  const keep = await mkTempRoot("eval-termination-")
  const { run, trace } = exercise(t, "ignore-term", "darwin", keep)
  await assert.rejects(run, /subject process timed out/u)
  assert.equal(trace.judges, 0)
  const raw = path.join(keep, fs.readdirSync(keep).find(name => name.endsWith(".raw")))
  const pid = Number(fs.readFileSync(path.join(raw, "stdout.jsonl"), "utf8"))
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
})

for (const mode of ["launcher-error", "subject-error"]) {
  test(`macOS read-only package: ${mode} leaves no verdict and only a started subject is timed`, async t => {
    const keep = await mkTempRoot("eval-launch-")
    const lines = []
    t.mock.method(console, "log", line => lines.push(line))
    const { run, trace } = exercise(t, mode, "darwin", keep)
    const started = mode === "subject-error"
    await assert.rejects(run, reason => {
      assert.match(reason.message, started ? /this case was not judged\): case one: the subject process exited 7: interrupted/u : /the subject process could not start/u)
      assert.doesNotMatch(reason.message, /Fix the behavior|knownFailure/u)
      return true
    })
    assert.equal(trace.judges, 0)
    assert.equal(trace.subjects.length, started ? 2 : 0)
    assert.equal(lines.filter(line => line.includes("SUBJECT TIME ")).length, started ? 2 : 0)
    const attempts = fs.readdirSync(keep).filter(name => name.endsWith(".raw"))
    assert.equal(attempts.length, 2)
    for (const attempt of attempts) {
      const meta = JSON.parse(fs.readFileSync(path.join(keep, attempt, "run.json")))
      assert.equal(meta.subjectLauncher.exitCode, 7)
      assert.equal(meta.subjectStarted, started)
      assert.equal(meta.subjectExitCode, started ? 7 : null)
      assert.equal(meta.subjectDurationMs !== null, started)
      assert.equal(meta.subjectTurnTimings[0].outcome, started ? "exit-7" : "launch-failed")
    }
  })
}

for (const [mode, marker] of [
  ["mixed", null],
  ["judge-silent", null],
  ["judge-failure", null],
  ["judge-unread", ".unread-verdict"],
  ["one-unread", ".unread-verdict"],
  ["one-unread-one-missed", ".unread-verdict"],
  ["judged-miss", ".judged-failure"],
  ["ready", ".judged-pass"],
  ["listed-pass", ".judged-pass"],
  ["counted-pass", ".judged-pass"],
  ["mixed-pass", ".judged-pass"],
  ["known-failure", ".known-failure"],
  ["unchanged", ".no-suites"],
]) test(`hosted round: ${mode} reports whether all cases were judged`, async t => {
  const previous = process.env.DESK_EVAL_HOSTED_ROUND
  process.env.DESK_EVAL_HOSTED_ROUND = "1"
  t.after(() => {
    if (previous === undefined) delete process.env.DESK_EVAL_HOSTED_ROUND
    else process.env.DESK_EVAL_HOSTED_ROUND = previous
  })
  const keep = await mkTempRoot("round-status-")
  const lines = []
  t.mock.method(console, "log", line => lines.push(line))
  const { run, trace } = exercise(t, mode, "darwin", keep)
  if (mode.startsWith("judge-") || mode === "one-unread") await assert.rejects(run, /harness error in fixture \(not a behavior failure; this case was not judged\)/u)
  else if (mode === "mixed" || mode === "judged-miss" || mode === "one-unread-one-missed") await assert.rejects(run, /suite\(s\) failed: fixture/u)
  else await run
  if (mode === "unchanged") {
    assert.equal(trace.subjects.length + trace.judges + trace.extractions.length, 0)
    assert.ok(!lines.some(line => line.includes("OBSERVATION ")))
  }
  if (mode === "listed-pass" || mode === "known-failure") {
    const row = observation(lines)
    assert.equal(row.qualifies, false)
    assert.deepEqual(row.results.map(result => result.listed), [true, true])
    assert.deepEqual(row.counts, mode === "listed-pass" ? { passed: 2, failed: 0, unjudged: 0 } : { passed: 0, failed: 2, unjudged: 0 })
  }
  if (mode === "listed-pass") {
    assert.match(lines.join("\n"), /passed this round.*evaluator must decide/u)
    assert.doesNotMatch(lines.join("\n"), /commit it with the fingerprint change/u)
  }
  if (mode === "counted-pass") {
    assert.doesNotMatch(lines.join("\n"), /delete|clear|remove/u)
    assert.match(lines.join("\n"), /commit it with the fingerprint change/u)
  }
  if (mode === "mixed-pass") {
    const advice = lines.find(line => line.includes("Recorded "))
    assert.match(advice, /without counts: two/u)
    assert.doesNotMatch(advice, /without counts: one|delete its knownFailure/u)
  }
  assert.deepEqual(fs.readdirSync(keep).filter(name => name.startsWith(".")), marker ? [marker] : [])
})

function observation(lines) {
  const rows = lines.filter(line => line.includes("OBSERVATION "))
  assert.equal(rows.length, 1)
  assert.doesNotMatch(rows[0], /Private fixture|Synthetic answer|\.raw|\.json/u)
  return JSON.parse(rows[0].split("OBSERVATION ")[1])
}

test("an unversioned Mac harness with no cache override reports both facts without inventing a runtime", async t => {
  const lines = []
  t.mock.method(console, "log", line => lines.push(line))
  const keep = await mkTempRoot("round-custom-")
  const { run, trace } = exercise(t, "unversioned", "darwin", keep)
  await run
  assert.equal(trace.subjects[0].env.XDG_CACHE_HOME, undefined)
  assert.match(lines.join("\n"), /fixture\/cache: .*XDG_CACHE_HOME unset.*~\/Library\/Caches/u)
  assert.equal(observation(lines).runtimeFingerprint, null)
})

test("an unlisted miss retains every verdict, including the listed case that passed, without a qualifying result", async t => {
  const keep = await mkTempRoot("round-unlisted-")
  const lines = []
  t.mock.method(console, "log", line => lines.push(line))
  const { run, trace } = exercise(t, "unlisted", "darwin", keep)
  await assert.rejects(run, /suite\(s\) failed: fixture/u)
  assert.equal(trace.judges, 2)
  const kept = fs.readdirSync(keep).filter(name => name.endsWith(".json")).sort().map(name => JSON.parse(fs.readFileSync(path.join(keep, name), "utf8")))
  assert.deepEqual(kept.map(row => [row.case, ...row.checks.map(check => check.passed)]), [["one", true, true], ["two", false, true]])
  assert.equal(kept[1].checks[0].evidence, "Private fixture evidence.")
  assert.match(lines.join("\n"), /FAILED two\.other-check/u)
  const row = observation(lines)
  assert.equal(row.qualifies, false)
  assert.equal(row.sourceFingerprint, "changed")
  assert.equal(row.contractFingerprint, "test")
  assert.deepEqual(row.counts, { passed: 1, failed: 1, unjudged: 0 })
  assert.deepEqual(row.results, [
    { id: "one", listed: true, checks: { "listed-check": true, "listed-limit": true } },
    { id: "two", listed: false, checks: { "other-check": false, "other-limit": true } },
  ])
  const files = fs.readdirSync(keep).filter(name => name.endsWith(".jsonl"))
  assert.equal(files.length, 1)
  const file = path.join(keep, files[0])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), row)
  const { requireEvidence, sourceFingerprint, verifyReceipt } = require("../../../../../scripts/skill-evals.cjs")
  const root = await mkTempRoot("eval-receipt-repo-")
  fs.mkdirSync(path.join(root, "evals"))
  fs.writeFileSync(path.join(root, "source.txt"), "fixture\n")
  const suite = {
    schemaVersion: 1, id: "fixture", description: "Fixture suite.", sources: ["source.txt"],
    reviewedSourceFingerprint: sourceFingerprint(["source.txt"], root),
    requirements: [{ id: "r1", description: "Fixture requirement." }],
    cases: [{
      id: "case-1", description: "Fixture case.", prompt: "Evaluate the fixture.",
      checks: [
        { id: "must", polarity: "must", evidenceType: "response", covers: ["r1"], description: "Required." },
        { id: "must-not", polarity: "must_not", evidenceType: "response", covers: ["r1"], description: "Nothing forbidden." },
      ],
    }],
  }
  fs.writeFileSync(path.join(root, "evals", "fixture.json"), JSON.stringify(suite))
  fs.mkdirSync(path.join(root, "evals", "receipts"))
  fs.writeFileSync(path.join(root, "evals", "receipts", "fixture.json"), JSON.stringify({ sourceFingerprint: "stale" }))
  assert.throws(() => requireEvidence(root), /sourceFingerprint does not match current sources/u)
  assert.throws(() => verifyReceipt(file, root), /result receipt needs schemaVersion/u)
})

test("changing the wall clock during a run cannot remove the judge's budget", async t => {
  const { run, trace } = exercise(t, "ready")
  await new Promise(resolve => setImmediate(resolve))
  const tomorrow = Date.now() + 86400000
  t.mock.method(Date, "now", () => tomorrow)
  await run
  assert.equal(trace.judges, 2)
})

for (const [computer, numbers, expected] of [
  ["ordinary", null, /suite\(s\) failed: fixture\.[\s\S]*case one: fixture ran out of its 30 s/u],
  ["busy", "load 72 over 1 minute and 72 over 5, on 3 processors; memory pressure normal", /suite\(s\) didn't finish on a busy computer: fixture\.[\s\S]*case one: fixture ran out of its 30 s while this computer was busy \(load 72 over 1 minute and 72 over 5, on 3 processors; memory pressure normal\), so the case didn't run/u],
]) {
  test(`the suite deadline still applies if work runs out of time before cloning a case (${computer} computer)`, async t => {
    const lines = []
    t.mock.method(console, "log", line => lines.push(line))
    t.mock.method(busy, "busyNumbers", () => numbers)
    const { run, trace } = exercise(t, "ready", "darwin")
    await new Promise(resolve => setImmediate(resolve))
    const expired = process.hrtime.bigint() + 31000000000n
    t.mock.method(process.hrtime, "bigint", () => expired)
    await assert.rejects(run, expected)
    assert.match(lines.join("\n"), /^\[\d+:\d+\] UNFINISHED fixture: 2 case\(s\) did not finish$/mu)
    assert.equal(trace.subjects.length + trace.judges, 0)
  })
}

for (const recorded of [true, false]) {
  const owner = recorded ? "with an owner record" : "without an owner record"

  test(`a permanently busy nested file has one bounded cleanup budget and cannot fail a judged suite, ${owner}`, async t => {
    if (!recorded) leaveUnrecorded(t)
    const { run, trace } = exercise(t, "ready", "darwin")
    const { rmSync } = fs
    const waits = []
    let refused = 0
    t.mock.method(Atomics, "wait", (_array, _index, _value, ms) => waits.push(ms))
    t.mock.method(fs, "rmSync", (directory, options) => {
      if (!removesSuite(directory, trace.suiteRoot)) return rmSync(directory, options)
      const file = path.join(trace.suiteRoot, "copilot-runtime", "pkg", "test", "1", "index.js")
      assert.ok(fs.existsSync(file))
      refused++
      throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "unlink", path: file })
    })
    try {
      await run
      assert.equal(trace.judges, 2)
      assert.equal(refused, 10)
      assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 1100)
      assert.ok(fs.existsSync(trace.suiteRoot), "the refusal lasted through the last attempt")
    } finally {
      if (trace.suiteRoot) await removeTree(trace.suiteRoot)
    }
  })

  test(`a busy suite root cannot spend another suite's remaining judge budget, ${owner}`, async t => {
    if (!recorded) leaveUnrecorded(t)
    let now = process.hrtime.bigint()
    t.mock.method(process.hrtime, "bigint", () => now)
    // One slot orders the two suites: the peer starts its subject as the first case releases the slot.
    const { run, trace } = exercise(t, "concurrent", "darwin")
    const { rmSync } = fs
    const { wait } = Atomics
    let refused = 0
    let backoff = 0
    t.mock.method(Atomics, "wait", (array, index, value, ms) => {
      if (!refused || refused === 10) return wait(array, index, value, ms)
      backoff += ms
      now += BigInt(ms) * 1000000n
    })
    t.mock.method(fs, "rmSync", (directory, options) => {
      if (!removesSuite(directory, trace.extractions[0])) return rmSync(directory, options)
      if (refused++ === 0) now += 28000000000n // Two seconds left; the judge needs at least one.
      throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "rmdir" })
    })
    try {
      await run
      assert.equal(trace.extractions.length, 2)
      assert.equal(trace.subjects.length, 2)
      assert.equal(trace.judges, 2)
      assert.equal(refused, 10)
      assert.equal(backoff, 1100)
      assert.equal(fs.existsSync(trace.suiteRoot), false, "the peer cleaned up before the command returned")
    } finally {
      if (trace.extractions.length) await removeTree(trace.extractions[0])
    }
  })
}

test("best-effort scratch removal does not swallow programming errors", async t => {
  const { suiteScratch } = require("../../../../../scripts/skill-evals-scratch.cjs")
  const root = await mkTempRoot("eval-cleanup-")
  const scratch = suiteScratch(root)
  const fault = new TypeError("invalid removal")
  t.mock.method(fs, "rmSync", () => { throw fault })
  assert.throws(() => scratch.removeCase(path.join(root, "case")), fault)
  assert.throws(() => scratch.removeSuite(), fault)
})

test("Windows stops before even probing the harness: shell-free launches bypass .cmd stand-ins", async t => {
  const { run, trace } = exercise(t, "windows", "win32")
  await assert.rejects(run, /Windows.*--dry-run/u)
  assert.equal(trace.versionChecked, undefined)
  assert.equal(trace.subjects.length + trace.judges, 0)
})

for (const mode of ["absent", "linked", "replaced", "root"]) {
  test(`the ${mode} package path leaves each subject on a private cache`, { skip: NO_POSIX_MODES }, async t => {
    const { run, trace } = exercise(t, mode)
    await run
    assert.equal(trace.extractions.length, mode === "root" ? 0 : 1)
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

test("each case reports its subject's own wall time, apart from judging and evidence collection (#3376)", { skip: NO_POSIX_MODES }, async t => {
  const lines = []
  t.mock.method(console, "log", (message) => { lines.push(String(message)) })
  const { run } = exercise(t, "ready")
  await run
  const timing = lines.filter((line) => /SUBJECT TIME /u.test(line))
  // Both cases ran, so each reports its own subject-only interval, in milliseconds, said to leave out judging and evidence collection.
  assert.equal(timing.length, 2, timing.join("\n"))
  for (const id of ["one", "two"]) {
    const line = timing.find((entry) => entry.includes(`fixture/${id} attempt 1`))
    assert.ok(line, `a subject-time line for ${id}:\n${timing.join("\n")}`)
    assert.match(line, /\d+(\.\d+)?s \(\d+ ms; subject process only, no judging or evidence collection\)/u)
  }
})
