// The Windows suite job is a pull-request gate, so the runner must exit non-zero for a failed test, a failed file or a timeout, and zero only for a clean run.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { load: loadYaml } = require("js-yaml")

const runner = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts", "run-suite-files.mjs")
const {
  runChild,
  parseCreatedMs,
  selectWindowsDescendants,
  buildWindowsKillArgs,
  inspectDescendants,
  killTree,
} = await import(pathToFileURL(runner).href)

const PASSING = `import { test } from "node:test"\ntest("passes", () => {})\n`
const FAILING = `import { test } from "node:test"\nimport assert from "node:assert/strict"\ntest("fails", () => { assert.equal(1, 2) })\n`
const HANGING = `import { test } from "node:test"\ntest("hangs", async () => { await new Promise((resolve) => setTimeout(resolve, 60000)) })\n`

function readPublishedPid(pidFile) {
  if (!existsSync(pidFile)) return null
  const raw = readFileSync(pidFile, "utf8").trim()
  return /^[1-9]\d*$/u.test(raw) ? Number(raw) : null
}

// Terminates a fixture grandchild only if it still exists and (on Windows) its CommandLine still carries this test's unique marker, avoiding recycled-PID kills and taskkill /T traversal after runChild has already stopped it.
function cleanupGrandchild(pidFile, marker) {
  const pid = readPublishedPid(pidFile)
  if (pid === null || pid === process.pid || pid === process.ppid) return
  if (process.platform === "win32") {
    const check = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; if ($p) { [string]$p.CommandLine }`],
    { encoding: "utf8", timeout: 30000, windowsHide: true })
    if (check.status === 0 && (check.stdout ?? "").includes(marker)) {
      spawnSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore", timeout: 30000, windowsHide: true })
    }
    return
  }
  try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
}

function run(files, extra = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-gate-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    for (const [name, body] of Object.entries(files)) writeFileSync(path.join(tests, name), body)
    const out = path.join(dir, "results.json")
    // The runner starts `node --test` itself; the outer test runner's context variable would make those children report to it instead of printing their own results.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [runner, "--shard", "1/1", "--out", out, "--tests-root", tests, ...extra], { encoding: "utf8", timeout: 120000, env })
    return { status: result.status, results: JSON.parse(readFileSync(out, "utf8")).results, summary: readFileSync(path.join(dir, "results-summary.md"), "utf8"), log: result.stdout + result.stderr }
  } finally {
    removeTreeSync(dir)
  }
}

test("a clean run exits zero", () => {
  const { status, results } = run({ "a.test.js": PASSING })
  assert.equal(status, 0)
  assert.equal(results[0].fail, 0)
})

test("a failed test makes the job exit non-zero and is still written to the results and the summary", () => {
  const { status, results, summary } = run({ "a.test.js": PASSING, "b.test.js": FAILING })
  assert.equal(status, 1)
  assert.equal(results.find((r) => r.file === "b.test.js").fail, 1)
  assert.match(summary, /\| 2 \| 1 \| 0 \| 1 \| 1 \|/u)
})

test("pull request groups overlap, keep separate homes and report a failure beside a passing file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-shared-"))
  try {
    const durations = path.join(dir, "weights.json")
    writeFileSync(durations, JSON.stringify({ defaultSeconds: 180, files: {} }))
    const together = `
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { setTimeout } from "node:timers/promises"
test("both groups start before either finishes", async () => {
  const progress = JSON.parse(readFileSync(new URL("../results.json", import.meta.url)))
  assert.deepEqual(progress.runningFiles.map(r => r.file).sort(), ["a.test.js", "b.test.js"])
  const mine = import.meta.url.endsWith("a.test.js") ? "a" : "b"
  const other = new URL(mine === "a" ? "b" : "a", import.meta.url)
  const staged = new URL(mine + ".tmp", import.meta.url)
  writeFileSync(staged, process.env.HOME)
  renameSync(staged, new URL(mine, import.meta.url))
  const deadline = Date.now() + 10000
  while (!existsSync(other) && Date.now() < deadline) await setTimeout(20)
  assert.notEqual(readFileSync(other, "utf8"), process.env.HOME)
})
`
    const { status, results, summary } = run({ "a.test.js": together, "b.test.js": `${together}\ntest("intentional failure", () => assert.fail())` }, ["--pull-request", "--durations", durations])
    assert.equal(status, 1)
    assert.deepEqual(results.map(r => [r.file, r.pass, r.fail]).sort(), [["a.test.js", 1, 0], ["b.test.js", 1, 1]])
    assert.match(summary, /\| 2 \| 1 \| 0 \| 2 \| 1 \|/u)
  } finally {
    removeTreeSync(dir)
  }
})

function failingWriter(reason) {
  return `
import { test } from "node:test"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
test("concurrent writer", async () => {
  const script = "/* private-command desk_factory: Windows ACL protection failed: decoy " + "x".repeat(3400) + " */\\nconsole.error(process.env.REFUSAL); process.exitCode = 1"
  const env = { ...process.env, REFUSAL: "private-token\\nError: desk_factory: Windows ACL protection failed: " + ${JSON.stringify(reason)} + "\\n    at readResponse (file:///C:/Users/private-user/windows-acl.js:539:5)\\n::warning::private-detail" }
  await promisify(execFile)(process.execPath, ["-e", script], { env })
})
`
}

test("the shard reports the writer's ACL refusal even after a long command, without publishing private stderr", () => {
  const refusal = String.raw`Check the access rules, because inherited ones still apply: C:\Users\private-user\factory\consent.json`
  const { status, results, summary, log } = run({ "writer.test.js": failingWriter(refusal) })
  assert.equal(status, 1)
  assert.equal(results[0].fail, 1)
  assert.match(results[0].failures[0].stack, /windows-acl\.js:539:5/u)
  for (const report of [summary, log, results[0].failures[0].error]) {
    assert.match(report, /Windows ACL protection failed/u)
    assert.match(report, /inherited ones still apply/u)
    assert.match(report, /acl_inherited_rules/u)
    assert.match(report, /consent\.json/u)
  }
  assert.doesNotMatch(JSON.stringify({ results, summary, log }), /private-|Users/u)
})

test("an ACL refusal names a staged marker without its identity, and an unknown reason stays private", () => {
  const marker = String.raw`Use a path you own, not one owned by another user (S-1-5-21-123): C:\Users\private-user\factory\markers\private-id.json.12345678-1234-1234-1234-123456789abc.tmp\12345678-1234-1234-1234-123456789abc`
  const { status, results, summary, log } = run({
    "marker.test.js": failingWriter(marker),
    "unknown.test.js": failingWriter("private-account: [private-token](https://example.invalid/)"),
  })
  assert.equal(status, 1)
  assert.match(summary, /acl_foreign_owner/u)
  assert.match(summary, /staged marker/u)
  assert.match(summary, /unknown reason/u)
  assert.doesNotMatch(JSON.stringify({ results, summary, log }), /private-|Users|S-1-5|12345678|example\.invalid/u)
})

test("an inline TAP error keeps the ACL reason but drops the path from every report", () => {
  const inline = `import { test } from "node:test"
test("inline refusal", () => {
  throw new Error("desk_factory: Windows ACL protection failed: Check the access rules, because inherited ones still apply: C:/Users/private-user/factory/status.json")
})`
  const { status, results, summary, log } = run({ "inline.test.js": inline })
  assert.equal(status, 1)
  assert.match(summary, /status\.json.*acl_inherited_rules/u)
  assert.doesNotMatch(JSON.stringify({ results, summary, log }), /private-user|Users/u)
})

test("a timeout midway through a TAP refusal hides the unfinished block but keeps the preceding hang clue", async () => {
  const tap = `not ok 1 - previous writer
  ---
  error: 'desk_factory: Windows ACL protection failed: private-reason'
  ...
# waiting for the writer
not ok 2 - writer
  ---
  error: |-
    Command failed: private-command
    Error: desk_factory: Windows ACL protection failed: Check the access rules, because inherited ones still apply: C:/Users/private-user/factory/consent.json
    private-detail`
  const result = await runChild({
    command: process.execPath,
    args: ["-e", "process.stdout.write(process.env.FIXTURE_TAP); setTimeout(() => {}, 60000)"],
    cwd: process.cwd(), env: { ...process.env, FIXTURE_TAP: tap }, timeoutMs: 1500, relativeFile: "interrupted.test.js",
  })
  assert.equal(result.timedOut, true)
  assert.match(result.tail, /waiting for the writer/u)
  assert.match(result.tail, /consent\.json.*acl_inherited_rules/u)
  assert.doesNotMatch(JSON.stringify(result), /private-/u)
})

test("redacting a writer's refusal leaves the next failure in the same file's excerpts", () => {
  const mixed = failingWriter("Check the access rules, because inherited ones still apply: C:/Users/private-user/factory/consent.json\n...\nnot ok 99 - private-decoy") + `
test("unrelated failure", () => { throw new Error("index was not updated") })`
  const { status, results, summary, log } = run({ "mixed.test.js": mixed })
  assert.equal(status, 1)
  assert.equal(results[0].fail, 2)
  assert.deepEqual(results[0].failedTests, ["concurrent writer", "unrelated failure"])
  for (const excerpt of [results[0].firstFailures, results[0].outputTail]) {
    assert.match(excerpt, /acl_inherited_rules/u)
    assert.match(excerpt, /index was not updated/u)
  }
  assert.doesNotMatch(JSON.stringify({ results, summary, log }), /private-/u)
})

test("a file that hangs past its time limit makes the job exit non-zero", () => {
  const { status, results } = run({ "a.test.js": HANGING }, ["--timeout-ms", "1500"])
  assert.equal(status, 1)
  assert.equal(results[0].timedOut, true)
})

test("runChild settles as timedOut when a child exits 0 while a detached grandchild still holds stdout open", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-orphan-child-"))
  const pidFile = path.join(dir, "grandchild.pid")
  const pidTmp = path.join(dir, "grandchild.pid.tmp")
  const marker = `desk-suite-orphan-child-${process.pid}-${Date.now()}`
  try {
    const script = `
      const { spawn } = require("node:child_process")
      const { renameSync, writeFileSync } = require("node:fs")
      const g = spawn(process.execPath, ["-e", ${JSON.stringify(`/* ${marker} */ setTimeout(() => {}, 90000)`)}], { detached: true, stdio: ["ignore", 1, 2], windowsHide: true })
      writeFileSync(${JSON.stringify(pidTmp)}, String(g.pid))
      renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)})
      process.stdout.write("child exiting while grandchild holds pipe\\n")
      g.unref()
    `
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const started = Date.now()
    const result = await runChild({
      command: process.execPath,
      args: ["-e", script],
      cwd: dir,
      env,
      timeoutMs: 3000,
      settleGraceMs: 500,
      relativeFile: "orphan.test.js",
    })
    const elapsed = Date.now() - started
    assert.equal(result.timedOut, true)
    assert.equal(result.exitCode, 0)
    assert.match(result.tail, /child exiting while grandchild holds pipe/u)
    assert.match(result.firstFailures, /child exiting while grandchild holds pipe/u)
    if (process.platform === "win32") assert.ok(result.stuck.includes(marker), `expected stuck snapshot to capture ${marker}: ${result.stuck}`)
    assert.ok(elapsed < 45000, `runChild took ${elapsed} ms instead of settling before the 90 s grandchild exits`)
  } finally {
    cleanupGrandchild(pidFile, marker)
    removeTreeSync(dir)
  }
})

test("a test file that exits while a detached descendant holds stdout open still times out and does not stall later files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-orphan-stdio-"))
  const pidFile = path.join(dir, "grandchild.pid")
  const pidTmp = path.join(dir, "grandchild.pid.tmp")
  const marker = `desk-suite-orphan-stdio-${process.pid}-${Date.now()}`
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    writeFileSync(path.join(tests, "a_leaks.test.js"), `
import { test } from "node:test"
import { spawn } from "node:child_process"
import { renameSync, writeFileSync } from "node:fs"
test("spawns a detached grandchild inheriting stdout", () => {
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(`/* ${marker} */ setTimeout(() => {}, 90000)`)}], {
    detached: true,
    stdio: ["ignore", 1, 2],
    windowsHide: true,
  })
  writeFileSync(${JSON.stringify(pidTmp)}, String(child.pid))
  renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)})
  child.unref()
})
`)
    writeFileSync(path.join(tests, "b_after.test.js"), PASSING)
    const out = path.join(dir, "results.json")
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [runner, "--shard", "1/1", "--out", out, "--tests-root", tests, "--timeout-ms", "8000"], { encoding: "utf8", timeout: 60000, env })
    assert.equal(result.error, undefined, `runner stalled instead of settling: ${result.error?.message}`)
    assert.equal(result.status, 1)
    const body = JSON.parse(readFileSync(out, "utf8"))
    assert.equal(body.complete, true)
    assert.deepEqual(body.results.map((r) => r.file), ["a_leaks.test.js", "b_after.test.js"])
    assert.equal(body.results[0].timedOut, true)
    assert.equal(body.results[1].exitCode, 0)
    assert.equal(body.results[1].timedOut, false)
    assert.match(readFileSync(path.join(dir, "results-summary.md"), "utf8"), /\| 2 \| 1 \| 1 \| 1 \| 0 \|/u)
  } finally {
    cleanupGrandchild(pidFile, marker)
    removeTreeSync(dir)
  }
})

test("parseCreatedMs parses Windows CIM /Date(...)/ values, ISO timestamps, and epoch numbers", () => {
  assert.equal(parseCreatedMs("/Date(1797180525696)/"), 1797180525696)
  assert.equal(parseCreatedMs("/Date(1797180525696+0000)/"), 1797180525696)
  assert.equal(parseCreatedMs(1797180525696), 1797180525696)
  assert.equal(parseCreatedMs("2026-12-13T16:48:45.696Z"), Date.parse("2026-12-13T16:48:45.696Z"))
  assert.equal(parseCreatedMs(null), null)
  assert.equal(parseCreatedMs("not-a-date"), null)
})

test("selectWindowsDescendants rejects older trees behind recycled dead parent PIDs and always excludes the caller's ancestors", () => {
  // Mirrors the real windows-2025-vs2026 process tree (wininit.exe has dead ParentProcessId 720) when a descendant reuses PID 720.
  const t0 = 1797180000000
  const processes = [
    { ProcessId: 860, ParentProcessId: 720, Name: "wininit.exe", CreationDate: `/Date(${t0})/`, CommandLine: "" },
    { ProcessId: 952, ParentProcessId: 860, Name: "services.exe", CreationDate: `/Date(${t0 + 500})/`, CommandLine: "" },
    { ProcessId: 2828, ParentProcessId: 952, Name: "cmd.exe", CreationDate: `/Date(${t0 + 10000})/`, CommandLine: "cmd.exe" },
    { ProcessId: 880, ParentProcessId: 2828, Name: "node.exe", CreationDate: `/Date(${t0 + 11000})/`, CommandLine: "run-suite-files.mjs" },
    { ProcessId: 4896, ParentProcessId: 880, Name: "node.exe", CreationDate: `/Date(${t0 + 20000})/`, CommandLine: "node --test windows_suite_gate.test.js" },
    { ProcessId: 1292, ParentProcessId: 4896, Name: "node.exe", CreationDate: `/Date(${t0 + 20100})/`, CommandLine: "windows_suite_gate.test.js" },
    // Timed-out child tree whose grandchild reused PID 720 (wininit.exe's dead ParentProcessId).
    { ProcessId: 5000, ParentProcessId: 1292, Name: "node.exe", CreationDate: `/Date(${t0 + 30000})/`, CommandLine: "node --test a.test.js" },
    { ProcessId: 720, ParentProcessId: 5000, Name: "node.exe", CreationDate: `/Date(${t0 + 30100})/`, CommandLine: "a.test.js" },
    { ProcessId: 5004, ParentProcessId: 720, Name: "node.exe", CreationDate: `/Date(${t0 + 30200})/`, CommandLine: "leaf.js" },
  ]
  const selected = selectWindowsDescendants(processes, 5000, {
    selfPid: 1292,
    selfPpid: 4896,
    spawnedAtMs: t0 + 29950,
    childExited: false,
  })
  // Leaves/newest first, and zero system or runner ancestors adopted through recycled PID 720.
  assert.deepEqual(selected.pids, [5004, 720, 5000])
  assert.doesNotMatch(selected.text, /wininit|services|cmd\.exe|run-suite-files|windows_suite_gate/u)

  // Even if CreationDate is omitted on ancestors, selfPid, selfPpid, and walked ancestors remain protected.
  const withoutDates = processes.map(({ CreationDate: _drop, ...rest }) => rest)
  const selectedNoDates = selectWindowsDescendants(withoutDates, 720, { selfPid: 1292, selfPpid: 4896 })
  for (const ancestor of [860, 952, 2828, 880, 4896, 1292]) {
    assert.equal(selectedNoDates.pids.includes(ancestor), false, `ancestor ${ancestor} must never be targeted`)
  }
})

test("selectWindowsDescendants skips a recycled exited rootPid and its later children while keeping genuine orphaned descendants", () => {
  const t0 = 1797180500000
  const processes = [
    { ProcessId: 4896, ParentProcessId: 880, Name: "node.exe", CreationDate: `/Date(${t0 - 10000})/`, CommandLine: "node --test" },
    { ProcessId: 1292, ParentProcessId: 4896, Name: "node.exe", CreationDate: `/Date(${t0 - 9900})/`, CommandLine: "worker" },
    // Genuine orphan spawned while child 6000 was alive (between t0 and t0 + 100).
    { ProcessId: 6100, ParentProcessId: 6000, Name: "node.exe", CreationDate: `/Date(${t0 + 50})/`, CommandLine: "orphan-grandchild" },
    { ProcessId: 6104, ParentProcessId: 6100, Name: "node.exe", CreationDate: `/Date(${t0 + 80})/`, CommandLine: "orphan-great-grandchild" },
    // Unrelated process that reused PID 6000 after child 6000 exited, and spawned its own child 6200.
    { ProcessId: 6000, ParentProcessId: 952, Name: "unrelated.exe", CreationDate: `/Date(${t0 + 5000})/`, CommandLine: "unrelated" },
    { ProcessId: 6200, ParentProcessId: 6000, Name: "unrelated-child.exe", CreationDate: `/Date(${t0 + 5100})/`, CommandLine: "unrelated-child" },
  ]
  const selected = selectWindowsDescendants(processes, 6000, {
    selfPid: 1292,
    selfPpid: 4896,
    spawnedAtMs: t0,
    childExited: true,
    childExitedAtMs: t0 + 100,
  })
  assert.deepEqual(selected.pids, [6104, 6100])
})

test("buildWindowsKillArgs kills validated PIDs directly without /T, skips exited rootPid, and protects self and parent PIDs", () => {
  // Trusted listing: kills exact PIDs without /T, never adds dead rootPid, excludes self/parent.
  assert.deepEqual(
    buildWindowsKillArgs(6000, [6104, 6100, 1292, 4896], { childExited: true, descendantsTrusted: true, selfPid: 1292, selfPpid: 4896 }),
    ["/F", "/PID", "6104", "/PID", "6100"],
  )
  assert.equal(
    buildWindowsKillArgs(6000, [], { childExited: true, descendantsTrusted: true, selfPid: 1292, selfPpid: 4896 }),
    null,
  )
  // Listing unavailable: falls back to /T only when direct child is still live and not protected.
  assert.deepEqual(
    buildWindowsKillArgs(6000, [], { childExited: false, descendantsTrusted: false, selfPid: 1292, selfPpid: 4896 }),
    ["/PID", "6000", "/T", "/F"],
  )
  assert.equal(
    buildWindowsKillArgs(6000, [], { childExited: true, descendantsTrusted: false, selfPid: 1292, selfPpid: 4896 }),
    null,
  )
  assert.equal(
    buildWindowsKillArgs(4896, [1292], { childExited: false, descendantsTrusted: false, selfPid: 1292, selfPpid: 4896 }),
    null,
  )
  if (process.platform === "win32") {
    // Prove taskkill /F /PID <missing> /PID <live> terminates the live target even when an earlier PID is absent (999999 is not a multiple of 4, so Windows never assigns it).
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true })
    try {
      killTree(live.pid, [999999, live.pid], { childExited: false, descendantsTrusted: true })
      const deadline = Date.now() + 10000
      let alive = true
      while (Date.now() < deadline) {
        try { process.kill(live.pid, 0) } catch { alive = false; break }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
      }
      assert.equal(alive, false, `expected live child ${live.pid} to be terminated alongside missing pid 999999`)
    } finally {
      if (live.exitCode === null && live.signalCode === null) live.kill()
    }
  }
})

test("the results are on disk while a file runs, so a cancelled shard still reports what finished and names the file it was on", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-progress-"))
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  let child
  let spawnedAtMs
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    writeFileSync(path.join(tests, "a.test.js"), PASSING)
    writeFileSync(path.join(tests, "b.test.js"), HANGING)
    const out = path.join(dir, "results.json")
    spawnedAtMs = Date.now()
    child = spawn(process.execPath, [runner, "--shard", "1/1", "--out", out, "--tests-root", tests], { env, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true })
    const deadline = Date.now() + 60000
    let seen
    while (Date.now() < deadline) {
      if (existsSync(out)) { const body = JSON.parse(readFileSync(out, "utf8")); if (body.running?.file === "b.test.js") { seen = body; break } }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(seen, "no results were written while the second file was running")
    assert.equal(seen.complete, false)
    assert.deepEqual(seen.expectedFiles, ["a.test.js", "b.test.js"])
    assert.deepEqual(seen.results.map((r) => r.file), ["a.test.js"])
  } finally {
    // The runner's own child is hanging by design: end the validated tree, not just the runner.
    if (child?.pid) {
      const childExited = child.exitCode !== null || child.signalCode !== null
      const descendants = inspectDescendants(child.pid, { spawnedAtMs, childExited })
      killTree(child.pid, descendants.pids, { childExited, descendantsTrusted: descendants.ok })
    }
    removeTreeSync(dir)
  }
})

test("a finished file's result is on disk by the time the runner reports it, not only when the next file starts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-boundary-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"]
    for (const name of names) writeFileSync(path.join(tests, `${name}.test.js`), PASSING)
    const out = path.join(dir, "results.json")
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const child = spawn(process.execPath, [runner, "--shard", "1/1", "--out", out, "--tests-root", tests], { env, stdio: ["ignore", "pipe", "ignore"] })
    const stale = []
    let pending = ""
    child.stdout.on("data", (chunk) => {
      pending += chunk
      const lines = pending.split("\n")
      pending = lines.pop()
      for (const line of lines) {
        const file = /^ok\s+(\S+\.test\.js) /u.exec(line)?.[1]
        if (!file) continue
        const body = JSON.parse(readFileSync(out, "utf8"))
        if (!body.results.some((r) => r.file === file)) stale.push({ file, running: body.running?.file ?? null })
      }
    })
    await new Promise((resolve) => child.on("close", resolve))
    assert.deepEqual(stale, [])
  } finally {
    removeTreeSync(dir)
  }
})

test("a finished run marks its results complete with no running file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-complete-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    writeFileSync(path.join(tests, "a.test.js"), PASSING)
    const out = path.join(dir, "results.json")
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    spawnSync(process.execPath, [runner, "--shard", "1/1", "--out", out, "--tests-root", tests], { env, timeout: 120000 })
    const body = JSON.parse(readFileSync(out, "utf8"))
    assert.equal(body.complete, true)
    assert.equal(body.running, undefined)
  } finally {
    removeTreeSync(dir)
  }
})

// The aggregate "Windows suite" job counts the uploaded per-file results against the suite's own file list, so it is red for a failure the shard jobs did not report, for a shard that ran nothing and for a file no shard ran.
const verdictScript = path.resolve(path.dirname(runner), "windows-suite-verdict.mjs")

// `shards` maps a folder name to its results file: { shard, results }. `suite` is the test files that exist in the checkout.
function verdictOf(shards, expected, suite = ["a.test.js", "b.test.js"], extra = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-suite-verdict-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(path.join(tests, "sub"), { recursive: true })
    for (const file of suite) writeFileSync(path.join(tests, ...file.split("/")), "")
    writeFileSync(path.join(tests, "helper.js"), "")
    const results = path.join(dir, "results")
    for (const [name, body] of Object.entries(shards)) {
      mkdirSync(path.join(results, name), { recursive: true })
      writeFileSync(path.join(results, name, "results.json"), JSON.stringify(body))
    }
    const result = spawnSync(process.execPath, [verdictScript, results, String(expected), tests, ...extra], { encoding: "utf8" })
    return { status: result.status, out: result.stdout }
  } finally {
    removeTreeSync(dir)
  }
}

const ok = (file) => ({ file, exitCode: 0, timedOut: false, pass: 1, fail: 0, skipped: 0 })
const two = (a, b) => ({ "windows-standard-shard-1": { shard: "1/2", results: a }, "windows-standard-shard-2": { shard: "2/2", results: b } })

test("the aggregate verdict is zero only when every shard reported its number and the shards ran exactly the suite's files, all passing", () => {
  assert.equal(verdictOf(two([ok("a.test.js")], [ok("b.test.js")]), 2).status, 0)
})

test("the aggregate verdict fails for a failed file, a failed test, a timeout and a missing shard", () => {
  const run = (extra) => verdictOf(two([ok("a.test.js")], [extra]), 2)
  assert.equal(run({ ...ok("b.test.js"), exitCode: 1 }).status, 1)
  assert.equal(run({ ...ok("b.test.js"), fail: 1 }).status, 1)
  const timeout = run({ ...ok("b.test.js"), exitCode: null, timedOut: true })
  assert.equal(timeout.status, 1)
  assert.match(timeout.out, /b\.test\.js timed out/u)
  const missing = verdictOf({ "windows-standard-shard-1": { shard: "1/2", results: [ok("a.test.js"), ok("b.test.js")] } }, 2)
  assert.equal(missing.status, 1)
  assert.match(missing.out, /1 of 2 shards reported/u)
})

test("a passing file near the time limit is named without failing the pull request, including an earlier repeat", () => {
  const run = (result) => verdictOf(two([ok("a.test.js")], [result]), 2)
  assert.doesNotMatch(run({ ...ok("b.test.js"), ms: 449999 }).out, /::warning::/u)
  const slow = run({ ...ok("b.test.js"), ms: 450000 })
  assert.equal(slow.status, 0, slow.out)
  assert.match(slow.out, /::warning::.*b\.test\.js took 450 s of the 1600 s/u)
  const repeated = run({ ...ok("b.test.js"), ms: 1000, runs: [{ ms: 451000 }, { ms: 1000 }] })
  assert.equal(repeated.status, 0, repeated.out)
  assert.match(repeated.out, /::warning::.*b\.test\.js took 451 s/u)
})

test("shards that all upload no results do not pass, and every unreported file is named", () => {
  const empty = verdictOf(two([], []), 2, ["a.test.js", "sub/b.test.js"])
  assert.equal(empty.status, 1)
  assert.match(empty.out, /a\.test\.js: no shard reported it/u)
  assert.match(empty.out, /sub\/b\.test\.js: no shard reported it/u)
  const partial = verdictOf(two([ok("a.test.js")], []), 2)
  assert.equal(partial.status, 1)
  assert.match(partial.out, /b\.test\.js: no shard reported it/u)
})

test("a results file whose shard number does not match its folder, or a file reported twice or not in the suite, fails", () => {
  const outside = verdictOf({ "windows-standard-shard-3": { shard: "3/2", results: [ok("a.test.js")] }, "windows-standard-shard-2": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(outside.status, 1, "an extra machine cannot stand in for a missing one even with all files present")
  const wrong = verdictOf({ "windows-standard-shard-1": { shard: "2/2", results: [ok("a.test.js")] }, "windows-standard-shard-2": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(wrong.status, 1)
  assert.match(wrong.out, /windows-standard-shard-1: its results say shard 2\/2, not 1\/2/u)
  const total = verdictOf({ "windows-standard-shard-1": { shard: "1/6", results: [ok("a.test.js")] }, "windows-standard-shard-2": { shard: "2/6", results: [ok("b.test.js")] } }, 2)
  assert.equal(total.status, 1)
  const twice = verdictOf(two([ok("a.test.js"), ok("b.test.js")], [ok("b.test.js")]), 2)
  assert.equal(twice.status, 1)
  assert.match(twice.out, /b\.test\.js: reported by 2 shards/u)
  const stray = verdictOf(two([ok("a.test.js")], [ok("b.test.js"), ok("ghost.test.js")]), 2)
  assert.equal(stray.status, 1)
  assert.match(stray.out, /ghost\.test\.js: reported but not a test file/u)
  const sameShard = verdictOf({ "x-shard-1": { shard: "1/2", results: [ok("a.test.js")] }, "y-shard-1": { shard: "1/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(sameShard.status, 1)
  assert.match(sameShard.out, /name the same shard/u)
})

test("each shard is judged by its latest run attempt, so a passing rerun of a failed shard counts and a failing rerun is not hidden", () => {
  const failed = { ...ok("b.test.js"), fail: 1 }
  const shard1 = { "windows-standard-shard-1-attempt-1": { shard: "1/2", results: [ok("a.test.js")] } }
  const rerunPassed = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-1": { shard: "2/2", results: [failed] }, "windows-standard-shard-2-attempt-2": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(rerunPassed.status, 0, rerunPassed.out)
  const rerunFailed = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-1": { shard: "2/2", results: [ok("b.test.js")] }, "windows-standard-shard-2-attempt-2": { shard: "2/2", results: [failed] } }, 2)
  assert.equal(rerunFailed.status, 1)
  assert.match(rerunFailed.out, /windows-standard-shard-2-attempt-2: b\.test\.js failed/u)
  // Attempt 10 is later than attempt 9 (numbers, not text), and an unsuffixed folder counts as before every attempt.
  const tenth = verdictOf({ ...shard1, "windows-standard-shard-2": { shard: "2/2", results: [failed] }, "windows-standard-shard-2-attempt-9": { shard: "2/2", results: [failed] }, "windows-standard-shard-2-attempt-10": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(tenth.status, 0, tenth.out)
  const wrong = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-3": { shard: "1/2", results: [ok("b.test.js")] } }, 2)
  assert.match(wrong.out, /windows-standard-shard-2-attempt-3: its results say shard 1\/2, not 2\/2/u)
})

test("an upload retry suffix (-retry) counts for its attempt, beats an earlier primary upload of the same attempt, and yields to a newer run attempt", () => {
  const failed = { ...ok("b.test.js"), fail: 1 }
  const shard1 = { "windows-standard-shard-1-attempt-1": { shard: "1/2", results: [ok("a.test.js")] } }
  // Primary upload never finalized (run 49042044847), so only the -retry artifact exists.
  const retryOnly = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-1-retry": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(retryOnly.status, 0, retryOnly.out)
  // If both primary and retry finalized for the same attempt, retry wins without reporting a duplicate shard.
  const retryWins = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-1": { shard: "2/2", results: [failed] }, "windows-standard-shard-2-attempt-1-retry": { shard: "2/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(retryWins.status, 0, retryWins.out)
  // A newer run attempt still beats an earlier attempt's -retry upload.
  const newerAttemptWins = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-1-retry": { shard: "2/2", results: [ok("b.test.js")] }, "windows-standard-shard-2-attempt-2": { shard: "2/2", results: [failed] } }, 2)
  assert.equal(newerAttemptWins.status, 1)
  assert.match(newerAttemptWins.out, /windows-standard-shard-2-attempt-2: b\.test\.js failed/u)
  const wrongRetry = verdictOf({ ...shard1, "windows-standard-shard-2-attempt-3-retry": { shard: "1/2", results: [ok("b.test.js")] } }, 2)
  assert.equal(wrongRetry.status, 1)
  assert.match(wrongRetry.out, /windows-standard-shard-2-attempt-3-retry: its results say shard 1\/2, not 2\/2/u)
})

test("a shard whose results say it did not finish fails and names the file it was running, while its finished files stay judged", () => {
  const unfinished = { shard: "2/2", complete: false, running: { file: "b.test.js", startedAt: "2026-11-28T04:50:00.000Z" }, results: [] }
  const result = verdictOf({ "windows-standard-shard-1": { shard: "1/2", results: [ok("a.test.js")] }, "windows-standard-shard-2": unfinished }, 2)
  assert.equal(result.status, 1)
  assert.match(result.out, /windows-standard-shard-2: the shard did not finish \(0 files reported, b\.test\.js was running since 2026-11-28T04:50:00\.000Z\)/u)
  assert.match(result.out, /b\.test\.js: no shard reported it/u)
})

test("an interrupted shared machine reports every unfinished group", () => {
  const runningFiles = ["a.test.js", "b.test.js"].map(file => ({ file, startedAt: "2027-01-01T12:00:00Z" }))
  const result = verdictOf({ "windows-standard-shard-1": { shard: "1/1", complete: false, results: [], runningFiles } }, 1)
  assert.equal(result.status, 1)
  for (const { file, startedAt } of runningFiles) assert.ok(result.out.includes(`${file} was running since ${startedAt}`))
})

test("a file that ran no tests fails, and a file whose tests were all skipped does not", () => {
  const none = (file) => ({ ...ok(file), pass: 0 })
  const empty = verdictOf(two([ok("a.test.js")], [none("b.test.js")]), 2)
  assert.notEqual(empty.status, 0)
  assert.match(empty.out, /b\.test\.js ran no tests/u)
  const skipped = verdictOf(two([ok("a.test.js")], [{ ...none("b.test.js"), skipped: 3 }]), 2)
  assert.equal(skipped.status, 0, skipped.out)
})

test("with an only filter, the suite is the files the filter selects", () => {
  assert.equal(verdictOf(two([ok("a.test.js")], []), 2, ["a.test.js", "b.test.js"], ["^a"]).status, 0)
})

test("the workflow has one verdict job, named Windows suite only for a full run, that needs the shards and runs the verdict script", () => {
  const workflow = readFileSync(path.resolve(path.dirname(runner), "..", "workflows", "desk-windows-suite.yml"), "utf8").replace(/\r\n/gu, "\n")
  assert.match(workflow, /name: \$\{\{ inputs\.only != '' && 'Part of the Windows suite' \|\| 'Windows suite' \}\}\n\s+needs: \[scope, windows-suite\]\n\s+if: \$\{\{ always\(\) && !inputs\.judged-by-caller \}\}/u)
  assert.match(workflow, /windows-suite-verdict\.mjs shard-results \$\{\{ needs\.scope\.outputs\.shards \}\} /u)
  // Each attempt keeps its own results, and retry steps use a distinct -retry name instead of overwrite: true so an unfinalized primary upload cannot cause 409 Conflict.
  assert.match(workflow, /name: windows-\$\{\{ matrix\.mode \}\}-shard-\$\{\{ matrix\.shard \}\}-attempt-\$\{\{ github\.run_attempt \}\}\n/u)
  assert.match(workflow, /name: windows-\$\{\{ matrix\.mode \}\}-shard-\$\{\{ matrix\.shard \}\}-attempt-\$\{\{ github\.run_attempt \}\}-retry\n/u)
  const parsedWindows = loadYaml(workflow)
  const windowsUploads = parsedWindows.jobs["windows-suite"].steps.filter((s) => /^actions\/upload-artifact@/u.test(s.uses ?? ""))
  assert.equal(windowsUploads.length, 4)
  for (const step of windowsUploads) {
    assert.ok(Number.isInteger(step["timeout-minutes"]) && step["timeout-minutes"] > 0, `Windows upload step "${step.name}" must set timeout-minutes`)
    assert.notEqual(step.with?.overwrite, true, `Windows upload step "${step.name}" must not use overwrite: true`)
  }
  // Every retry upload across workflows and composite actions must use <primary>-retry without overwrite: true.
  const githubRoot = path.resolve(path.dirname(runner), "..")
  for (const relative of ["workflows/desk-windows-suite.yml", "workflows/desk-mcp-tests.yml", "actions/build-runtime-pack/action.yml"]) {
    const doc = loadYaml(readFileSync(path.join(githubRoot, relative), "utf8"))
    const stepLists = doc.jobs ? Object.values(doc.jobs).map((job) => job.steps ?? []) : [doc.runs?.steps ?? []]
    let retryCount = 0
    for (const steps of stepLists) {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        if (!/\(retry\)$/u.test(step.name ?? "") || !/^actions\/upload-artifact@/u.test(step.uses ?? "")) continue
        retryCount += 1
        const primary = steps[i - 1]
        assert.ok(primary && /^actions\/upload-artifact@/u.test(primary.uses ?? ""), `${relative}: "${step.name}" must follow its primary upload step`)
        assert.notEqual(primary.with?.overwrite, true, `${relative}: primary "${primary.name}" must not set overwrite: true`)
        assert.notEqual(step.with?.overwrite, true, `${relative}: retry "${step.name}" must not set overwrite: true`)
        assert.equal(step.with?.name, `${primary.with?.name}-retry`, `${relative}: retry "${step.name}" must upload under <primary>-retry`)
        if (doc.jobs) {
          assert.ok(Number.isInteger(primary["timeout-minutes"]) && primary["timeout-minutes"] > 0, `${relative}: primary "${primary.name}" must set timeout-minutes`)
        }
      }
    }
    assert.ok(retryCount > 0, `${relative} should contain upload retry steps`)
  }
})

test("required workflow artifact downloads bound attempt 1, clean partial files on failure, and retry without continue-on-error", () => {
  const githubRoot = path.resolve(path.dirname(runner), "..")
  const shellPathFor = (artifactPath) => {
    const translated = artifactPath.replace(/\$\{\{\s*runner\.temp\s*\}\}/gu, "$RUNNER_TEMP")
    return translated.includes("$") ? `"${translated}"` : translated
  }
  const unwrapExpression = (expr) => (typeof expr === "string" ? expr.replace(/^\$\{\{\s*|\s*\}\}$/gu, "").trim() : "")

  for (const relative of ["workflows/desk-windows-suite.yml", "workflows/desk-mcp-tests.yml", "workflows/desk-release.yml"]) {
    const doc = loadYaml(readFileSync(path.join(githubRoot, relative), "utf8"))
    let downloadRetryPairs = 0
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      const steps = job.steps ?? []
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        if (!/^actions\/download-artifact@/u.test(step.uses ?? "")) continue
        if (/\(retry\)$/u.test(step.name ?? "")) {
          // Every retry must belong to a primary + cleanup + retry triple checked below.
          const primary = steps[i - 2]
          assert.ok(primary && /^actions\/download-artifact@/u.test(primary.uses ?? ""), `${relative} (${jobId}): "${step.name}" must follow its primary download and cleanup step`)
          continue
        }

        downloadRetryPairs += 1
        // The standalone verdict also has to fetch shard results within its existing ten-minute budget.
        const verdictCopy = relative === "workflows/desk-windows-suite.yml" && jobId === "windows-suite-result" && step.id === "download-copy"
        const [primaryLimit, retryLimit] = verdictCopy ? [1, 1] : [2, 3]
        assert.ok(typeof step.id === "string" && step.id.length > 0, `${relative} (${jobId}): primary "${step.name}" must set id`)
        assert.equal(step["continue-on-error"], true, `${relative} (${jobId}): primary "${step.name}" must set continue-on-error: true`)
        assert.equal(step["timeout-minutes"], primaryLimit, `${relative} (${jobId}): primary "${step.name}" must set timeout-minutes: ${primaryLimit}`)
        assert.ok(typeof step.with?.path === "string" && step.with.path.length > 0, `${relative} (${jobId}): primary "${step.name}" must set with.path`)

        const cleanup = steps[i + 1]
        const retry = steps[i + 2]
        assert.ok(cleanup, `${relative} (${jobId}): "${step.name}" must be followed by a cleanup step`)
        assert.equal(cleanup.uses, undefined, `${relative} (${jobId}): cleanup "${cleanup.name}" must be a shell step`)
        assert.equal(cleanup["continue-on-error"], undefined, `${relative} (${jobId}): cleanup "${cleanup.name}" must not set continue-on-error`)
        assert.equal(cleanup.run?.trim(), `rm -rf ${shellPathFor(step.with.path)}`, `${relative} (${jobId}): cleanup "${cleanup.name}" must remove only the download target path`)

        assert.ok(retry, `${relative} (${jobId}): "${step.name}" must be followed by a retry step after cleanup`)
        assert.equal(retry.name, `${step.name} (retry)`, `${relative} (${jobId}): retry step must be named "<primary> (retry)"`)
        assert.equal(retry.uses, step.uses, `${relative} (${jobId}): retry "${retry.name}" must use the same action version`)
        assert.deepEqual(retry.with, step.with, `${relative} (${jobId}): retry "${retry.name}" must use identical download inputs`)
        assert.equal(retry["timeout-minutes"], retryLimit, `${relative} (${jobId}): retry "${retry.name}" must set timeout-minutes: ${retryLimit}`)
        assert.equal(retry["continue-on-error"], undefined, `${relative} (${jobId}): retry "${retry.name}" must not set continue-on-error`)

        const primaryIf = unwrapExpression(step.if)
        const expectedOutcomeCheck = `steps.${step.id}.outcome == 'failure'`
        const expectedIf = primaryIf ? `${primaryIf} && ${expectedOutcomeCheck}` : expectedOutcomeCheck
        assert.equal(unwrapExpression(cleanup.if), expectedIf, `${relative} (${jobId}): cleanup "${cleanup.name}" must preserve primary if and run only on failure`)
        assert.equal(unwrapExpression(retry.if), expectedIf, `${relative} (${jobId}): retry "${retry.name}" must preserve primary if and run only on failure`)

        if (Number.isInteger(job["timeout-minutes"])) {
          assert.ok(step["timeout-minutes"] + retry["timeout-minutes"] < job["timeout-minutes"], `${relative} (${jobId}): job timeout (${job["timeout-minutes"]}m) must exceed combined download timeouts`)
        }
      }
    }
    assert.ok(downloadRetryPairs > 0, `${relative} should contain bounded download retry steps`)
  }
})

test("run-as-standard-user uses D:\\deskstd-tmp only when D: is NTFS and falls back to C:\\deskstd-tmp otherwise", () => {
  const script = readFileSync(path.resolve(path.dirname(runner), "run-as-standard-user.ps1"), "utf8")
  assert.match(script, /\[IO\.DriveInfo\]::new\(\$Letter\)/u)
  assert.match(script, /\(Test-Path 'D:\\'\)\s+-and\s+\(\$dFormat\s+-ceq\s+'NTFS'\)/u)
  assert.match(script, /'D:\\deskstd-tmp'\s*\}\s*else\s*\{\s*'C:\\deskstd-tmp'/u)
  assert.match(script, /Write-Host "standard-user temp dir: \$TempDir \(C:=\$cFormat, D:=\$dFormat\)"/u)
})

test("run-as-standard-user terminates its child tree and remaining standard-user processes in finally, and parses cleanly in PowerShell", (t) => {
  const scriptPath = path.resolve(path.dirname(runner), "run-as-standard-user.ps1")
  const script = readFileSync(scriptPath, "utf8")
  const finallyIdx = script.lastIndexOf("finally {")
  assert.ok(finallyIdx > 0, "run-as-standard-user.ps1 must have a finally cleanup block")
  const cleanup = script.slice(finallyIdx)
  assert.match(script, /\$p = \$null/u)
  assert.match(cleanup, /& taskkill \/PID \$p\.Id \/T \/F/u)
  assert.match(cleanup, /& taskkill \/FI "USERNAME eq \$env:COMPUTERNAME\\\$userName" \/F/u)
  assert.ok(cleanup.indexOf("taskkill /FI") < cleanup.indexOf("Remove-LocalUser"), "remaining deskstd processes must be terminated before removing the local user")
  const check = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
    `$e = $null; $t = $null; [void][Management.Automation.Language.Parser]::ParseFile('${scriptPath.replaceAll("'", "''")}', [ref]$t, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`],
  { encoding: "utf8", timeout: 60000 })
  if (check.error?.code === "ENOENT") {
    if (process.platform === "win32") assert.fail("pwsh must be available on Windows runners")
    t.diagnostic("pwsh not installed locally; native PowerShell syntax parse runs on Windows CI")
    return
  }
  assert.equal(check.status, 0, check.stderr)
})
