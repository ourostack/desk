import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { readSyncStatus, runPushWorker, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { instantClock, mkDiverged } from "./_sync_delivery.js"

async function newSessionStatus(root) {
  const statusUrl = new URL("../../../../../plugins/desk/mcp/src/tools/status.js", import.meta.url)
  const compactUrl = new URL("../../../../../plugins/desk/mcp/src/runtime/status-compact.js", import.meta.url)
  const code = `(async () => {
const { desk_status } = await import(${JSON.stringify(statusUrl.href)})
const { compactStatus } = await import(${JSON.stringify(compactUrl.href)})
const status = await desk_status({ deskRoot: process.argv[1] })
console.log(JSON.stringify({ sync: status.sync, compact: compactStatus(status) }))
})()`
  const { stdout } = await promisify(execFile)(process.execPath, ["--eval", code, root])
  return JSON.parse(stdout)
}

test("a silent replay failure is explained to a later session and cleared by a successful sync", async () => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("worktree") && args.includes("add")
    ? { status: 128, stdout: "", stderr: "" }
    : spawnSync(cmd, args, opts)
  const options = { root: desk, clock: instantClock, spawnGit, fileProblem() {} }
  assert.equal((await runPushWorker(options)).reason, "replay_failed")
  const record = JSON.parse(readFileSync(syncStatusPath({ root: desk, env: process.env }), "utf8"))
  const status = await newSessionStatus(desk)
  let release
  let started
  const waiting = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  let firstSleep = true
  const retry = runPushWorker({ ...options, clock: { sleep: () => {
    if (!firstSleep) return Promise.resolve()
    firstSleep = false
    started()
    return gate
  } } })
  await waiting
  const retryRecord = readSyncStatus({ root: desk, env: process.env })
  const retryStatus = await newSessionStatus(desk)
  release()
  await retry
  assert.match(record.error, /git worktree add exited 128.*no stderr/u)
  assert.equal(record.last_replay_attempt, "finished")
  assert.deepEqual(record.replay_attempts, [])
  assert.equal(status.sync.reason, "replay_failed", JSON.stringify(status.sync))
  assert.match(status.sync.error, /git worktree add exited 128/u)
  assert.equal(status.sync.retry_state, "stopped")
  assert.equal(retryRecord.replay_attempts.length, 1)
  assert.ok(["trying", ...(process.platform === "linux" ? [] : ["unknown"])].includes(retryStatus.sync.retry_state))
  assert.match(JSON.stringify(status.compact), /git worktree add exited 128/u)
  assert.match(JSON.stringify(retryStatus.compact), retryStatus.sync.retry_state === "trying" ? /recorded retry is still running/u : /attempt is running is unknown/u)
  const stopped = await newSessionStatus(desk)
  assert.equal(stopped.sync.retry_state, "stopped")
  assert.match(JSON.stringify(stopped.compact), /last recorded attempt stopped/u)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} })).result, "ok")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  const recovered = await newSessionStatus(desk)
  assert.equal(recovered.sync.blocked, false)
  assert.doesNotMatch(JSON.stringify(recovered.compact), /replay_failed|worktree add exited/u)
})

test("replay diagnostics retain useful text but not paths, credentials or file contents", async () => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("read-tree") && args.includes("-mu")
    ? { status: 128, stdout: "private file contents", stderr: "fatal: unable to write '/private/example/notes.txt': no space left on device token=fixture-secret\nprivate file contents\n" }
    : spawnSync(cmd, args, opts)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem() {} })).reason, "replay_failed")
  const record = readFileSync(syncStatusPath({ root: desk, env: process.env }), "utf8")
  const status = await desk_status({ deskRoot: desk })
  for (const output of [record, JSON.stringify(status.sync), JSON.stringify(compactStatus(status))]) {
    assert.match(output, /git read-tree exited 128/u)
    assert.match(output, /no space left on device/u)
    assert.doesNotMatch(output, /fixture-secret|private file contents|notes\.txt/u)
  }
  const unknownDiagnostic = (cmd, args, opts) => args.includes("worktree") && args.includes("add")
    ? { status: 128, stdout: "", stderr: "private file contents\n" }
    : spawnSync(cmd, args, opts)
  await runPushWorker({ root: desk, clock: instantClock, spawnGit: unknownDiagnostic, fileProblem() {} })
  const unknownRecord = readFileSync(syncStatusPath({ root: desk, env: process.env }), "utf8")
  const unknownStatus = await newSessionStatus(desk)
  assert.match(unknownRecord, /diagnostic withheld/u)
  assert.doesNotMatch(unknownRecord + JSON.stringify(unknownStatus), /private file contents/u)
})

test("a silent interrupted replay reports only its known timeout and signal", async () => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("worktree") && args.includes("add")
    ? { status: null, stdout: "", stderr: "", signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    : spawnSync(cmd, args, opts)
  await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem() {} })
  const record = readSyncStatus({ root: desk, env: process.env })
  const status = await newSessionStatus(desk)
  for (const error of [record.error, status.sync.error]) assert.match(error, /git worktree add failed \(ETIMEDOUT, signal SIGTERM\)/u)
})

test("old replay records and interrupted attempts do not claim a known retry state", async () => {
  const { desk } = await mkDiverged()
  updateSyncStatus(desk, process.env, { blocked: true, reason: "replay_failed", error: "", error_detail: null, paths: [], unpushed: 1 })
  let status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.retry_state, "unknown")
  assert.equal(status.sync.error, undefined)
  assert.match(JSON.stringify(compactStatus(status)), /attempt is running is unknown/u)
  updateSyncStatus(desk, process.env, { error: "fatal: no space left on device; private file contents" })
  status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.error, "no space left on device")
  assert.doesNotMatch(JSON.stringify(status.sync), /private file contents/u)
  const at = "2026-01-01T00:00:00.000Z"
  updateSyncStatus(desk, process.env, { at, replay_attempt_at: at, replay_attempts: [{ id: "interrupted", pid: process.pid, start: "not-the-process-start" }] })
  status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.retry_state, "unknown")
  updateSyncStatus(desk, process.env, {
    at: "2026-01-02T00:00:00.000Z", replay_attempts: [], last_replay_attempt: "finished",
    error: "private file contents", replay_safe_error: "git worktree add exited 128",
  })
  status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.retry_state, "unknown")
  assert.equal(status.sync.error, undefined)
})
