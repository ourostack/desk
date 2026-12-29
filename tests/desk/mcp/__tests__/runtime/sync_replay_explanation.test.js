import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { readSyncStatus, runPushWorker, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { instantClock, mkDiverged } from "./_sync_delivery.js"

test("a silent replay failure is explained to a later session and cleared by a successful sync", async (t) => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("worktree") && args.includes("add")
    ? { status: 128, stdout: "", stderr: "" }
    : spawnSync(cmd, args, opts)
  const options = { root: desk, clock: instantClock, spawnGit, fileProblem() {} }
  assert.equal((await runPushWorker(options)).reason, "replay_failed")
  const record = JSON.parse(readFileSync(syncStatusPath({ root: desk, env: process.env }), "utf8"))
  const status = await desk_status({ deskRoot: desk })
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
  const retryStatus = await desk_status({ deskRoot: desk })
  release()
  await retry
  t.diagnostic(`record: ${JSON.stringify({ reason: record.reason, error: record.error, error_detail: record.error_detail, paths: record.paths })}; status: ${JSON.stringify(status.sync)}`)
  t.diagnostic(`retry record: ${JSON.stringify({ reason: retryRecord.reason, error: retryRecord.error, retry_state: retryRecord.retry_state })}; retry status: ${JSON.stringify(retryStatus.sync)}`)
  assert.match(record.error, /git worktree add exited 128.*no stderr/u)
  assert.equal(record.retry_state, "stopped")
  assert.equal(status.sync.reason, "replay_failed")
  assert.match(status.sync.error, /git worktree add exited 128/u)
  assert.equal(status.sync.retry_state, "stopped")
  assert.equal(retryRecord.retry_state, "trying")
  assert.equal(retryStatus.sync.retry_state, "trying")
  assert.match(JSON.stringify(compactStatus(status)), /git worktree add exited 128/u)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} })).result, "ok")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  assert.equal((await desk_status({ deskRoot: desk })).sync.blocked, false)
})
