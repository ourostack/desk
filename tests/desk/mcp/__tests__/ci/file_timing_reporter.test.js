import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { readFile as readFileAsync } from "node:fs/promises"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readFileWithRetryAsync } from "../../../../../plugins/desk/mcp/src/util/rename-retry.js"
import fileTimingReporter from "../_file_timing_reporter.mjs"
import { mkTempRoot } from "../_temp_roots.js"
import { waitForProcessesGone } from "../runtime/_controller_exit.js"

const ownFile = fileURLToPath(import.meta.url)
const reporter = pathToFileURL(path.resolve(path.dirname(ownFile), "../_file_timing_reporter.mjs")).href
const event = (type, file, duration_ms, extra = {}) => ({
  type, data: { file, name: file, nesting: 0, details: { duration_ms }, ...extra },
})
const drain = async (source) => {
  const chunks = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks.join("")
}
const readSnapshot = async (timingsPath) => JSON.parse(
  await readFileWithRetryAsync(timingsPath, "utf8", {
    readFile: readFileAsync,
    sleep: delay,
    platform: process.platform,
  }),
)

test("a pending file retains completed timings and its running identity before the source ends", async () => {
  const root = await mkTempRoot("file-timing-pending-")
  const timingsPath = path.join(root, "timings.json")
  const first = path.resolve(path.dirname(ownFile), "first.test.js")
  const second = path.resolve(path.dirname(ownFile), "second.test.js")
  let ready
  let release
  const reached = new Promise((resolve) => { ready = resolve })
  const blocked = new Promise((resolve) => { release = resolve })
  async function* events() {
    yield event("test:dequeue", first)
    yield event("test:complete", first, 1200)
    yield event("test:dequeue", second)
    yield event("test:complete", second, 3, { name: "a test within the pending file" })
    ready()
    await blocked
  }
  const consuming = drain(fileTimingReporter(events(), { timingsPath }))
  try {
    await reached
    assert.ok(existsSync(timingsPath), "the timing snapshot must exist before the source ends")
    const snapshot = JSON.parse(readFileSync(timingsPath, "utf8"))
    assert.equal(snapshot.file_seconds["tests/desk/mcp/__tests__/ci/first.test.js"], 1.2)
    assert.equal(snapshot.running_files.length, 1)
    assert.equal(snapshot.running_files[0].file, "tests/desk/mcp/__tests__/ci/second.test.js")
    assert.ok(Number.isFinite(Date.parse(snapshot.running_files[0].started_at)))
    assert.equal(snapshot.running_files[0].runner_pid, process.pid)
    assert.ok(snapshot.running_files[0].runner_cpu_ms_at_start >= 0)
    assert.equal(snapshot.running_files[0].worker_summary, undefined)
  } finally {
    release()
    await consuming
  }
})

test("the runner records worker summaries before file completion and still fails for a failed child", async () => {
  const root = await mkTempRoot("file-timing-summary-")
  const timingsPath = path.join(root, "timings.json")
  const files = ["first", "second"].map((name) => path.join(root, `${name}.test.mjs`))
  writeFileSync(files[0], 'import { test } from "node:test"; test("passes", () => {});\n')
  writeFileSync(files[1], 'import { test } from "node:test"; test("fails", () => { throw Error("private fixture text") });\n')
  const observer = path.join(root, "observer.mjs")
  const readHelper = new URL("../../../../../plugins/desk/mcp/src/util/rename-retry.js", import.meta.url)
  // Read the real on-disk evidence at the last point before the reporter can mark a file complete.
  writeFileSync(observer, `import { readFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { readFileWithRetryAsync } from ${JSON.stringify(readHelper.href)}
import reporter from ${JSON.stringify(reporter)}
async function* watch(source) {
  for await (const event of source) {
    if (event.type === "test:complete" && event.data.name === event.data.file) {
      const raw = await readFileWithRetryAsync(process.env.DESK_COVERAGE_TIMINGS_PATH, "utf8", { readFile, sleep, platform: process.platform })
      console.log(JSON.stringify(JSON.parse(raw)))
    }
    yield event
  }
}
export default (source) => reporter(watch(source))
`)
  const env = { ...process.env, NODE_OPTIONS: "", DESK_COVERAGE_TIMINGS_PATH: timingsPath }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [
    "--test", "--test-concurrency=1", `--test-reporter=${pathToFileURL(observer).href}`, ...files,
  ], { env, encoding: "utf8", timeout: 15000 })
  assert.equal(result.status, 1, result.stderr)
  assert.doesNotMatch(result.stdout, /private fixture text/u)
  const snapshots = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line))
  assert.equal(snapshots.length, files.length)
  for (const [index, { file_seconds, running_files }] of snapshots.entries()) {
    assert.equal(Object.keys(file_seconds).length, index)
    assert.equal(running_files.length, 1)
    const current = running_files[0]
    assert.equal(path.basename(current.file), path.basename(files[index]))
    assert.equal(current.runner_pid, result.pid)
    assert.equal(current.worker_summary.tests, 1)
    assert.equal(current.worker_summary.failed, index)
    assert.ok(Number.isFinite(Date.parse(current.worker_summary.received_at)))
    assert.ok(current.worker_summary.runner_cpu_ms >= current.runner_cpu_ms_at_start)
  }
  const final = await readSnapshot(timingsPath)
  assert.deepEqual(final.running_files, [])
  assert.equal(Object.keys(final.file_seconds).length, 2)
})

test("unconfigured reporting preserves the longest top-level duration and existing JSON schema", async () => {
  async function* events() {
    yield event("test:complete", ownFile, 1250)
    yield event("test:complete", ownFile, 100)
    yield event("test:complete", ownFile, 9000, { nesting: 1 })
    yield event("test:pass", ownFile, 9000)
  }
  const output = await drain(fileTimingReporter(events(), { timingsPath: null }))
  assert.deepEqual(JSON.parse(output), {
    schema_version: 1,
    file_seconds: { "tests/desk/mcp/__tests__/ci/file_timing_reporter.test.js": 1.3 },
  })
})

test("an unwritable snapshot fails reporting instead of silently losing evidence", async () => {
  const root = await mkTempRoot("file-timing-error-")
  async function* events() {
    yield event("test:dequeue", ownFile)
  }
  await assert.rejects(drain(fileTimingReporter(events(), {
    timingsPath: path.join(root, "missing", "timings.json"),
  })), { code: "ENOENT" })
})

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`transient Windows ${code} during snapshot replacement retries boundedly and writes valid JSON`, async () => {
    const root = await mkTempRoot(`file-timing-transient-${code.toLowerCase()}-`)
    const timingsPath = path.join(root, "timings.json")
    const first = path.resolve(path.dirname(ownFile), "first.test.js")
    const second = path.resolve(path.dirname(ownFile), "second.test.js")
    const slept = []
    let publishes = 0
    let remainingRefusals = 2
    let dequeuedSnapshot
    const rename = (source, destination) => {
      assert.notEqual(source, destination)
      assert.equal(destination, timingsPath)
      // Refuse the fourth snapshot (test:dequeue for second.test.js) twice before succeeding.
      if (publishes === 3 && remainingRefusals > 0) {
        remainingRefusals -= 1
        throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code })
      }
      publishes += 1
      renameSync(source, destination)
      if (publishes === 4) dequeuedSnapshot = JSON.parse(readFileSync(timingsPath, "utf8"))
    }
    async function* events() {
      yield event("test:dequeue", first)
      yield event("test:complete", first, 1200)
      yield event("test:dequeue", second)
      yield event("test:complete", second, 400)
    }
    await drain(fileTimingReporter(events(), {
      timingsPath,
      rename,
      sleep: (ms) => slept.push(ms),
      platform: "win32",
    }))
    assert.deepEqual(slept, [25, 50])
    assert.equal(dequeuedSnapshot.file_seconds["tests/desk/mcp/__tests__/ci/first.test.js"], 1.2)
    assert.equal(dequeuedSnapshot.running_files.length, 1)
    assert.equal(dequeuedSnapshot.running_files[0].file, "tests/desk/mcp/__tests__/ci/second.test.js")
    assert.deepEqual(JSON.parse(readFileSync(timingsPath, "utf8")), {
      schema_version: 1,
      file_seconds: {
        "tests/desk/mcp/__tests__/ci/first.test.js": 1.2,
        "tests/desk/mcp/__tests__/ci/second.test.js": 0.4,
      },
      running_files: [],
    })
    assert.deepEqual(readdirSync(root), ["timings.json"])
  })
}

test("persistent Windows EPERM fails explicitly, cleans up the temp file, and preserves the prior snapshot", async () => {
  const root = await mkTempRoot("file-timing-persistent-eperm-")
  const timingsPath = path.join(root, "timings.json")
  const first = path.resolve(path.dirname(ownFile), "first.test.js")
  const second = path.resolve(path.dirname(ownFile), "second.test.js")
  const slept = []
  let publishes = 0
  let failingAttempts = 0
  let priorRaw
  const rename = (source, destination) => {
    assert.notEqual(source, destination)
    if (publishes >= 3) {
      failingAttempts += 1
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    }
    publishes += 1
    renameSync(source, destination)
    if (publishes === 3) priorRaw = readFileSync(timingsPath, "utf8")
  }
  async function* events() {
    yield event("test:dequeue", first)
    yield event("test:complete", first, 1200)
    yield event("test:dequeue", second)
  }
  await assert.rejects(drain(fileTimingReporter(events(), {
    timingsPath,
    rename,
    sleep: (ms) => slept.push(ms),
    platform: "win32",
  })), { code: "EPERM" })
  assert.equal(failingAttempts, 10)
  assert.deepEqual(slept, [25, 50, 75, 100, 125, 150, 175, 200, 200])
  assert.equal(readFileSync(timingsPath, "utf8"), priorRaw)
  assert.deepEqual(JSON.parse(priorRaw), {
    schema_version: 1,
    file_seconds: { "tests/desk/mcp/__tests__/ci/first.test.js": 1.2 },
    running_files: [],
  })
  assert.deepEqual(readdirSync(root), ["timings.json"])
})

test("non-Windows EPERM fails immediately without retrying and leaves the prior snapshot intact", async () => {
  const root = await mkTempRoot("file-timing-linux-eperm-")
  const timingsPath = path.join(root, "timings.json")
  const first = path.resolve(path.dirname(ownFile), "first.test.js")
  const second = path.resolve(path.dirname(ownFile), "second.test.js")
  const slept = []
  let publishes = 0
  let failingAttempts = 0
  let priorRaw
  const rename = (source, destination) => {
    if (publishes >= 3) {
      failingAttempts += 1
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    }
    publishes += 1
    renameSync(source, destination)
    if (publishes === 3) priorRaw = readFileSync(timingsPath, "utf8")
  }
  async function* events() {
    yield event("test:dequeue", first)
    yield event("test:complete", first, 1200)
    yield event("test:dequeue", second)
  }
  await assert.rejects(drain(fileTimingReporter(events(), {
    timingsPath,
    rename,
    sleep: (ms) => slept.push(ms),
    platform: "linux",
  })), { code: "EPERM" })
  assert.equal(failingAttempts, 1)
  assert.deepEqual(slept, [])
  assert.equal(readFileSync(timingsPath, "utf8"), priorRaw)
  assert.deepEqual(readdirSync(root), ["timings.json"])
})

const lagReporterSource = (delayMs) => `import fileTimingReporter from ${JSON.stringify(reporter)}
const delayed = async function* (source) {
  for await (const event of source) {
    if (event.type === "test:dequeue" && event.data?.name?.endsWith("second.test.mjs")) {
      await new Promise((resolve) => setTimeout(resolve, ${delayMs}))
    }
    yield event
  }
}
export default (source, options) => fileTimingReporter(delayed(source), options)
`

const readBlockedPid = (pidPath) => {
  let raw
  try {
    raw = readFileSync(pidPath, "utf8").trim()
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
  return /^[1-9]\d*$/u.test(raw) ? Number(raw) : undefined
}

const atomicPidScript = (pidPath) => `import { renameSync, writeFileSync } from "node:fs";
const tmp = ${JSON.stringify(`${pidPath}.tmp`)};
writeFileSync(tmp, String(process.pid));
renameSync(tmp, ${JSON.stringify(pidPath)});
setTimeout(() => process.exit(2), 30000);
`

const delayedEmptyPidScript = (pidPath) => `import { closeSync, openSync, writeFileSync } from "node:fs";
closeSync(openSync(${JSON.stringify(pidPath)}, "w"));
setTimeout(() => writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)), 60);
setTimeout(() => process.exit(2), 30000);
`

// The blocked fixture starts when the runner spawns it; the reporter learns of it from a separate event stream, so the snapshot is read only once it names the file.
// The fixture publishes its PID atomically and the reader accepts only a positive integer, so an empty newly-created pid file never parses as 0 and kills the test runner itself (process.kill(0, "SIGTERM")).
for (const [label, reporterLag, blockedScript] of [
  ["a prompt reporter", 0, atomicPidScript],
  ["a reporter that lags behind the spawned file", 600, atomicPidScript],
  ["a pid file created empty before its digits are flushed", 0, delayedEmptyPidScript],
]) {
  test(`an interrupted real test runner leaves valid timings naming the blocked file, with ${label}`, async () => {
    const root = await mkTempRoot("file-timing-interrupted-")
    const first = path.join(root, "first.test.mjs")
    const second = path.join(root, "second.test.mjs")
    const pidPath = path.join(root, "blocked.pid")
    const timingsPath = path.join(root, "timings.json")
    let reporterUrl = reporter
    if (reporterLag) {
      const lagPath = path.join(root, "lag-reporter.mjs")
      writeFileSync(lagPath, lagReporterSource(reporterLag))
      reporterUrl = pathToFileURL(lagPath).href
    }
    writeFileSync(first, 'import { test } from "node:test"; test("completed", () => {});\n')
    writeFileSync(second, blockedScript(pidPath))
    // These synthetic files contain no measured code; do not multiply the coverage loader's startup in them.
    const env = { ...process.env, NODE_OPTIONS: "", DESK_COVERAGE_TIMINGS_PATH: timingsPath }
    delete env.NODE_TEST_CONTEXT
    const child = spawn(process.execPath, [
      "--test", "--test-concurrency=1",
      `--test-reporter=${reporterUrl}`, "--test-reporter-destination=stdout",
      first, second,
    ], { env, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.stdout.resume()
    const closed = once(child, "close")
    let blockedPid
    try {
      const deadline = Date.now() + 15000
      while ((blockedPid = readBlockedPid(pidPath)) === undefined) {
        assert.equal(child.exitCode, null, stderr)
        assert.ok(Date.now() < deadline, `blocked fixture did not start: ${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      let before
      while (true) {
        assert.ok(existsSync(timingsPath), `no snapshot while the real file is blocked: ${stderr}`)
        before = await readSnapshot(timingsPath)
        if (Object.keys(before.file_seconds).length === 1 && before.running_files.length === 1) break
        assert.equal(child.exitCode, null, stderr)
        assert.ok(Date.now() < deadline, `the snapshot never named the blocked file: ${JSON.stringify(before)} ${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.equal(path.basename(before.running_files[0].file), "second.test.mjs")
      child.kill("SIGTERM")
      await closed
      assert.deepEqual(await readSnapshot(timingsPath), before)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
      await closed
      if (blockedPid === undefined) blockedPid = readBlockedPid(pidPath)
      if (blockedPid !== undefined) {
        assert.ok(Number.isInteger(blockedPid) && blockedPid > 0, `invalid blocked fixture pid: ${blockedPid}`)
        try {
          process.kill(blockedPid, "SIGTERM")
        } catch (error) {
          if (error.code !== "ESRCH") throw error
        }
        await waitForProcessesGone([blockedPid])
      }
    }
  })
}

test("the isolated offline controller stages timings outside the runner home for the workflow to retain", {
  skip: process.platform !== "linux",
}, async () => {
  const root = await mkTempRoot("controller-timings-")
  const home = path.join(root, "runner")
  const runnerTemp = path.join(home, "work", "_temp")
  const shard = path.join(runnerTemp, "desk-coverage-shard")
  const workspace = path.join(root, "workspace")
  const tmp = path.join(root, "tmp")
  for (const dir of [shard, workspace, tmp]) mkdirSync(dir, { recursive: true })
  const staged = path.join(workspace, "controller-failures.jsonl")
  const retained = path.join(shard, "controller-failures.jsonl")
  const repo = path.resolve(path.dirname(ownFile), "../../../../..")
  const result = spawnSync(process.execPath, [
    "--import", new URL("../_isolated_env.mjs", import.meta.url).href,
    "--test", "--test-name-pattern=native deadline and null",
    path.join(repo, "evals/offline/__tests__/controller-failures.test.mjs"),
  ], {
    encoding: "utf8", timeout: 30000,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: tmp, DESK_TEST_REAL_HOME: home,
      DESK_COVERAGE_TIMINGS_PATH: path.join(shard, "timings.json"), DESK_CONTROLLER_FAILURES_OUTPUT: staged,
    },
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(existsSync(retained), false)
  const receipt = readFileSync(staged, "utf8")
  const rows = receipt.trimEnd().split("\n").map(JSON.parse)
  assert.ok(rows.some(row => row.phase === "run" && row.event === "end" && row.reads > 0 && row.runtimeBytes > 0))

  const workflow = readFileSync(path.join(repo, ".github/workflows/desk-mcp-tests.yml"), "utf8")
  const step = workflow.split("      - name: Run desk MCP coverage shard\n")[1].split("\n      - name:")[0]
  assert.ok(step.includes("DESK_CONTROLLER_FAILURES_OUTPUT: ${{ github.workspace }}/controller-failures.jsonl"))
  const retain = workflow.split("      - name: Retain controller failure timings\n")[1].split("\n      - name:")[0]
  assert.ok(retain.includes("if: ${{ !cancelled() }}"), "a failed shard must still retain its progress")
  const script = retain.split("        run: |\n")[1]
  const copied = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runnerTemp },
  })
  assert.equal(copied.status, 0, copied.stderr)
  assert.equal(readFileSync(retained, "utf8"), receipt)
})

test("the watchdog artifact retains the test argument after a long inline loader", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkTempRoot("file-timing-process-dump-")
  mkdirSync(path.join(root, "desk-coverage-shard"))
  const workflowPath = path.resolve(path.dirname(ownFile), "../../../../../.github/workflows/desk-mcp-tests.yml")
  const command = readFileSync(workflowPath, "utf8").split("\n")
    .find((line) => line.trimStart().startsWith("ps ") && line.includes("stuck-process-tree.txt"))
  assert.ok(command, "the watchdog must retain its process evidence")
  const file = "tests/desk/mcp/__tests__/blocked.test.js"
  const loader = `data:text/javascript,${"x".repeat(1500)}`
  let child
  let closed
  try {
    if (process.platform === "linux") {
      child = spawn(process.execPath, [
        "-e", "setTimeout(() => {}, 5000)", "--", loader, file,
      ], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: "ignore" })
      closed = once(child, "close")
      await once(child, "spawn")
    }
    const script = process.platform === "linux" ? command
      : `ps() { printf '%s\\n' "$DUMP"; }\n${command}`
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: root, DUMP: `123 123 1 10 S node --import ${loader} ${file}` },
    })
    assert.equal(result.status, 0, result.stderr)
    const dump = readFileSync(path.join(root, "desk-coverage-shard/stuck-process-tree.txt"), "utf8")
    const line = dump.split("\n").find((entry) => entry.includes(loader))
    assert.ok(line?.endsWith(file), "the retained process command must include the final test argument")
    if (process.platform === "linux") assert.match(dump.split("\n")[0], /\bTIME\b/u, "compare cumulative CPU time with the reporter's last sample")
  } finally {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
      await closed
    }
  }
})
