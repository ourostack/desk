import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { promisify } from "node:util"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { replayDiagnostic } from "../../../../../plugins/desk/mcp/src/runtime/argv-safe-reason.js"
import { caughtUpStatus, readSyncStatus, replayRetryState, runPushWorker, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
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

test("a silent replay failure is explained to a later session and cleared by a successful sync", async (t) => {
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
  assert.equal(status.sync.reason, "replay_failed", JSON.stringify(status.sync))
  assert.match(status.sync.error, /git worktree add exited 128/u)
  assert.equal(status.sync.retry_state, "stopped")
  assert.equal(retryStatus.sync.retry_state, "trying")
  assert.match(JSON.stringify(status.compact), /git worktree add exited 128/u)
  assert.match(JSON.stringify(retryStatus.compact), /recorded retry is still running/u)
  const stopped = await newSessionStatus(desk)
  const stoppedRecord = readSyncStatus({ root: desk, env: process.env })
  assert.equal(stopped.sync.retry_state, "stopped")
  assert.match(JSON.stringify(stopped.compact), /last recorded attempt stopped/u)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} })).result, "ok")
  const recoveredRecord = readSyncStatus({ root: desk, env: process.env })
  assert.equal(recoveredRecord.blocked, false)
  const recovered = await newSessionStatus(desk)
  assert.equal(recovered.sync.blocked, false)
  assert.doesNotMatch(JSON.stringify(recovered.compact), /replay_failed|worktree add exited/u)
  const facts = (saved, seen) => ({
    record: { blocked: saved.blocked, reason: saved.reason, error: saved.error },
    status: { blocked: seen.sync.blocked, reason: seen.sync.reason ?? null, error: seen.sync.error ?? null, retry_state: seen.sync.retry_state ?? null },
  })
  t.diagnostic(`retry: ${JSON.stringify(facts(retryRecord, retryStatus))}`)
  t.diagnostic(`stopped: ${JSON.stringify(facts(stoppedRecord, stopped))}`)
  t.diagnostic(`success: ${JSON.stringify(facts(recoveredRecord, recovered))}`)
})

test("replay diagnostics retain useful text but not paths, credentials or file contents", async (t) => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("read-tree") && args.includes("-mu")
    ? { status: 128, stdout: "private file contents", stderr: "fatal: unable to write '/private/example/notes.txt': no space left on device token=fixture-secret\nprivate file contents\n" }
    : spawnSync(cmd, args, opts)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem() {} })).reason, "replay_failed")
  const record = readFileSync(syncStatusPath({ root: desk, env: process.env }), "utf8")
  const status = await newSessionStatus(desk)
  t.diagnostic(`diagnostic: ${JSON.stringify({ record_error: JSON.parse(record).error, status_error: status.sync.error })}`)
  for (const output of [record, JSON.stringify(status.sync), JSON.stringify(status.compact)]) {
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
  // A timeout is tried again like any other, but it still says which step stopped and whether a try is running (#4489).
  assert.deepEqual([status.sync.reason, status.sync.retry_state], ["deadline", "stopped"])
  assert.match(JSON.stringify(status.compact), /last recorded attempt stopped/u)

  // A timeout anywhere else has no replay to explain, even when an older replay's words are still in the record.
  updateSyncStatus(desk, process.env, { error: "git fetch failed (ETIMEDOUT)" })
  const other = await newSessionStatus(desk)
  assert.deepEqual([other.sync.reason, other.sync.retry_state, other.sync.error], ["deadline", undefined, undefined])
})

test("a replay stops and says so when Git answers without the sparse-checkout file", async () => {
  const { desk } = await mkDiverged()
  const spawnGit = (cmd, args, opts) => args.includes("info/sparse-checkout")
    ? { status: 0, stdout: "\n", stderr: "" }
    : spawnSync(cmd, args, opts)
  assert.equal((await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem() {} })).reason, "replay_failed")
  assert.match(readSyncStatus({ root: desk, env: process.env }).error, /could not locate the replay worktree's sparse-checkout file/u)
})

test("an old replay record claims neither a retry state nor private text", async (t) => {
  const { desk } = await mkDiverged()
  updateSyncStatus(desk, process.env, { blocked: true, reason: "replay_failed", error: "", error_detail: null, paths: [], unpushed: 1 })
  let status = await newSessionStatus(desk)
  assert.equal(status.sync.retry_state, "unknown")
  assert.equal(status.sync.error, undefined)
  t.diagnostic(`old record: ${JSON.stringify({ blocked: status.sync.blocked, reason: status.sync.reason, error: status.sync.error ?? null, retry_state: status.sync.retry_state })}`)
  assert.match(JSON.stringify(status.compact), /attempt is running is unknown/u)
  updateSyncStatus(desk, process.env, { error: "fatal: no space left on device; private file contents" })
  status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.error, "no space left on device")
  assert.doesNotMatch(JSON.stringify(status.sync), /private file contents/u)
  updateSyncStatus(desk, process.env, { error: "private file contents", replay_safe_error: "git worktree add exited 128" })
  status = await desk_status({ deskRoot: desk })
  assert.equal(status.sync.error, undefined)
})

test("the retry state follows the processes that are really retrying this failure", async () => {
  const { desk } = await mkDiverged()
  const state = { root: desk, env: process.env }
  const file = syncStatusPath(state).replace(/\.status\.json$/u, ".replays.json")
  const failedAt = () => readSyncStatus(state).at
  const retry = () => replayRetryState({ ...state, failedAt: failedAt() })
  const seen = []
  const noTree = (cmd, args, opts) => args.includes("worktree") && args.includes("add")
    ? { status: 128, stdout: "", stderr: "" }
    : spawnSync(cmd, args, opts)
  const run = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: noTree, fileProblem: () => seen.push(retry()) })
  const at = new Date().toISOString()
  const ended = spawnSync(process.execPath, ["--eval", ""]).pid

  // An earlier failure's list must not make a new one read as stopped while its worker goes on.
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ failed_at: at, retries: [] }))
  assert.equal((await run()).reason, "replay_failed")
  assert.deepEqual(seen, ["trying"])
  assert.equal(retry(), "stopped")
  assert.equal(replayRetryState({ ...state, failedAt: at.replace(/^20/u, "19") }), "unknown")

  // A killed worker leaves its entry behind, and another worker is still retrying when this one ends.
  writeFileSync(file, JSON.stringify({ failed_at: failedAt(), retries: [{ pid: ended, at }] }))
  assert.equal(retry(), "stopped")
  writeFileSync(file, JSON.stringify({ failed_at: failedAt(), retries: [{ pid: ended, at }, { pid: process.ppid, at }] }))
  assert.equal((await run()).reason, "replay_failed")
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).retries, [{ pid: process.ppid, at }])
  assert.equal(retry(), "trying")
  assert.equal(replayRetryState({ ...state, failedAt: failedAt(), now: Date.parse(at) + 3_600_000 }), "unknown")

  // A record nobody can use never stops a delivery.
  writeFileSync(file, JSON.stringify({ retries: "damaged" }))
  assert.equal(retry(), "unknown")
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} }), { result: "ok" })
})

test("a checkout that has every save clears a failed replay", () => {
  const blocked = { blocked: true, reason: "replay_failed", unpushed: 1, error: "git worktree add exited 128" }
  assert.equal(caughtUpStatus(blocked, { state: "caught_up", followed: "a".repeat(40) }, blocked).blocked, false)
  assert.equal(caughtUpStatus(blocked, { state: "caught_up" }, blocked).blocked, undefined)
})

test("a replay diagnostic gives Git's cause and nothing around it", () => {
  for (const [input, expected] of [
    [`fatal: bad object ${"a".repeat(40)} private file contents`, "fatal: bad object <oid>"],
    ["error: unable to write file /private/example: Permission denied", "unable to write file: Permission denied"],
    ["error: file write error: No space left on device\nfatal: unable to write file /private/example", "No space left on device"],
    ["fatal: Unable to create '/private/example/index.lock': File exists.\n\nAnother git process seems to be running", "File exists"],
    ["Author identity unknown\n\n*** Please tell me who you are.", "Author identity unknown"],
    ["error: unable to write file private.md", "unable to write file"],
    [`error: could not apply ${"a".repeat(8)}... door: Permission denied for visitors`, null],
    ["warning: unable to access '/private/example/attributes': Permission denied\nfatal: unable to read tree", null],
    ["private notes about permission denied errors", null],
    [undefined, null],
  ]) assert.equal(replayDiagnostic(input), expected)
})
