import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { createStatusDiagnostics, finishStatusFixture, statusProcessDiagnostic } from "./_status_diagnostics.js"
import { mkTempRoot } from "../_temp_roots.js"

test("late runtime stages retain the initiating request while another request finishes", async () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  let release
  const held = new Promise((resolve) => { release = resolve })
  diagnostics.start(11)
  const pending = diagnostics.run(11, () => diagnostics.stage("runtime_detail", async () => {
    await held
    return diagnostics.stage("root_inspection", () => "root")
  }))
  diagnostics.finish(11)
  diagnostics.start(12)
  await diagnostics.run(12, () => diagnostics.stage("session_dispatch", () => "response"))
  diagnostics.finish(12)
  release()
  assert.equal(await pending, "root")
  const output = diagnostics.snapshot()
  assert.deepEqual(output.requests.map((entry) => entry.requestId), [11, 12])
  assert.equal(output.stages.find((entry) => entry.stage === "root_inspection").requestId, 11)
  assert.equal(output.stages.find((entry) => entry.stage === "session_dispatch").requestId, 12)
  assert.ok(output.stages.find((entry) => entry.stage === "runtime_detail").endMs >= output.requests[0].endMs)
  assert.ok(output.requests[0].metrics.processCpuUs.user >= 0)
  assert.match(output.limitations, /not request-only/)
})

test("synchronous work retains its origin and can be matched to the call it blocked", () => {
  let now = 0
  const diagnostics = createStatusDiagnostics({ enabled: true, metrics: { now: () => ++now } })
  diagnostics.start(10)
  diagnostics.finish(10)
  diagnostics.start(11)
  const handle = {}
  assert.equal(diagnostics.run(10, () => diagnostics.stageSync("search_start", () => handle)), handle)
  const failure = new Error("private fixture path")
  assert.throws(() => diagnostics.stageSync("index_pragma", () => { throw failure }), (error) => error === failure)
  diagnostics.finish(11)
  const { requests, stages } = diagnostics.snapshot()
  assert.deepEqual(stages.map(({ requestId, outcome }) => [requestId, outcome]), [[10, "ok"], [null, "error"]])
  for (const stage of stages) {
    assert.ok(stage.synchronous && stage.startMs > requests[1].startMs && stage.endMs < requests[1].endMs)
  }
  assert.doesNotMatch(JSON.stringify(stages), /private fixture path/u)
})

test("the failed status call's log preserves work that overlaps it even if the artifact is lost", () => {
  const slowest = { call: 7, destination: "A", wallMs: 200 }
  const request = { requestId: 7, startMs: 30, endMs: 220, metrics: { mainThreadCpuUs: null } }
  const prior = { requestId: 5, stage: "root_inspection", startMs: 10, endMs: 240 }
  const background = { requestId: null, stage: "index_exec", synchronous: true, startMs: 41, endMs: 215 }
  const pending = { requestId: 7, stage: "runtime_detail", startMs: 32, endMs: null, metrics: null }
  const trace = {
    requests: [{ requestId: 5, startMs: 5, endMs: 20 }, request],
    stages: [{ ...prior, endMs: 29 }, prior, background, pending, { ...pending, startMs: 221 }],
    dropped: { requests: 0, stages: 1 },
  }
  assert.deepEqual(statusProcessDiagnostic(slowest, trace, 200), {
    slowest, overlap: { request, stages: [prior, background, pending], dropped: trace.dropped },
  })
  const passing = { ...slowest, wallMs: 199 }
  assert.deepEqual(statusProcessDiagnostic(passing, trace, 200), { slowest: passing })
  assert.equal(statusProcessDiagnostic(slowest, null, 200).overlap, null)
  const overflow = { ...trace, requests: [], dropped: { requests: 1, stages: 1 } }
  assert.deepEqual(statusProcessDiagnostic(slowest, overflow, 200).overlap, {
    request: null, stages: null, dropped: overflow.dropped,
  })
  const unfinished = { ...trace, requests: [{ ...request, endMs: null }] }
  assert.equal(statusProcessDiagnostic(slowest, unfinished, 200).overlap.stages, null)
  assert.deepEqual(statusProcessDiagnostic(slowest, { ...trace, stages: [] }, 200).overlap.stages, [])
})

test("disabled diagnostics call no measurement API and preserve the operation result", async () => {
  const forbidden = () => { throw new Error("measurement must stay disabled") }
  const diagnostics = createStatusDiagnostics({ enabled: false, metrics: {
    now: forbidden, cpuUsage: forbidden, threadCpuUsage: forbidden, eventLoopUtilization: forbidden,
  } })
  diagnostics.start(1)
  const result = { unchanged: true }
  assert.equal(diagnostics.stageSync("search_start", () => result), result)
  assert.equal(await diagnostics.run(1, () => diagnostics.stage("root_inspection", () => result)), result)
  diagnostics.finish(1)
  assert.deepEqual(diagnostics.snapshot().requests, [])
  assert.deepEqual(diagnostics.snapshot().stages, [])
})

test("unsupported main-thread metrics remain explicitly unavailable", async () => {
  let now = 0
  const diagnostics = createStatusDiagnostics({ enabled: true, metrics: {
    now: () => ++now, cpuUsage: () => ({ user: now, system: 0 }),
  } })
  diagnostics.start(3)
  await diagnostics.run(3, () => diagnostics.stage("root_inspection", () => true))
  diagnostics.finish(3)
  assert.equal(diagnostics.snapshot().requests.length, 1)
  assert.equal(diagnostics.snapshot().stages.length, 1)
  for (const entry of [...diagnostics.snapshot().requests, ...diagnostics.snapshot().stages]) {
    assert.equal(entry.metrics.mainThreadCpuUs, null)
    assert.equal(entry.metrics.mainThreadEventLoop, null)
    assert.ok(entry.startMs <= entry.endMs)
  }
})

test("stage failures retain the original error and a completed correlated record", async () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  const failure = new Error("inspection failed")
  diagnostics.start(9)
  await assert.rejects(async () => diagnostics.run(9, () => diagnostics.stage("root_inspection", () => { throw failure })), (error) => error === failure)
  diagnostics.finish(9)
  const entry = diagnostics.snapshot().stages[0]
  assert.equal(entry.requestId, 9)
  assert.equal(entry.outcome, "error")
  assert.ok(entry.endMs >= entry.startMs)
})

test("request and stage buffers stay bounded and disclose dropped measurements", async () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  for (let requestId = 1; requestId <= 129; requestId++) {
    diagnostics.start(requestId)
    await diagnostics.run(requestId, () => diagnostics.stage("session_dispatch", () => true))
    diagnostics.finish(requestId)
  }
  for (let index = 0; index < 2049; index++) {
    await diagnostics.run(1, () => diagnostics.stage("root_inspection", () => true))
  }
  const before = diagnostics.snapshot().dropped.stages
  assert.ok(before > 0)
  assert.equal(diagnostics.stageSync("index_pragma", () => "executed"), "executed")
  const output = diagnostics.snapshot()
  assert.equal(output.requests.length, 128)
  assert.equal(output.stages.length, 2048)
  assert.ok(output.dropped.requests > 0)
  assert.equal(output.dropped.stages, before + 1)
})

test("a stage outside a measured request cannot be attributed to the previous request", async () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  diagnostics.start(5)
  await diagnostics.run(5, () => diagnostics.stage("session_dispatch", () => true))
  diagnostics.finish(5)
  assert.equal(await diagnostics.stage("unrelated_background", () => "unrelated"), "unrelated")
  assert.equal(diagnostics.snapshot().stages.length, 1)
  assert.equal(diagnostics.snapshot().dropped.unattributedStages, 1)
  assert.equal(diagnostics.snapshot().dropped.stages, 1)
})

test("a request beyond the cap counts its unrecorded stages and executes each operation once", async () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  for (let id = 1; id <= 129; id++) diagnostics.start(id)
  let calls = 0
  assert.equal(await diagnostics.run(129, () => diagnostics.stage("root_inspection", () => ++calls)), 1)
  const output = diagnostics.snapshot()
  assert.equal(calls, 1)
  assert.equal(output.requests.length, 128)
  assert.equal(output.stages.length, 0)
  assert.equal(output.dropped.unrecordedRequestStages, 1)
  assert.equal(output.dropped.stages, 1)
})

test("disabled missing scopes do not count dropped stages or repeat operations", () => {
  const diagnostics = createStatusDiagnostics()
  let calls = 0
  assert.equal(diagnostics.stage("unrelated", () => ++calls), 1)
  assert.equal(diagnostics.run(129, () => diagnostics.stage("root_inspection", () => ++calls)), 2)
  assert.equal(diagnostics.snapshot().dropped.stages, 0)
})

test("unfinished requests remain explicit rather than inventing response measurements", () => {
  const diagnostics = createStatusDiagnostics({ enabled: true })
  diagnostics.start(7)
  const record = diagnostics.snapshot().requests[0]
  assert.equal(record.endMs, null)
  assert.equal(record.metrics, null)
})

test("a reader that exits during diagnostic publication still fails the shutdown check", async () => {
  const children = new Set(["on-time", "late"])
  const receipts = []
  await assert.rejects(finishStatusFixture({
    children,
    close: async () => { children.delete("on-time") },
    publish: async () => {
      children.delete("late")
      receipts.push("trace")
    },
  }), /status qualification leaked 1 owned/u)
  assert.deepEqual(receipts, ["trace"])
  assert.equal(children.size, 0)
})

test("a diagnostics write failure does not replace a prior shutdown or assertion failure", async () => {
  const root = await mkTempRoot("status-publication-errors-")
  let assertion
  try { assert.fail("original shutdown assertion") } catch (error) { assertion = error }
  let writeFailure
  await assert.rejects(finishStatusFixture({
    close: async () => { throw assertion },
    publish: () => {
      try { appendFileSync(path.join(root, "missing", "receipt.jsonl"), "{}\n") }
      catch (error) { writeFailure = error; throw error }
    },
  }), (error) => error instanceof AggregateError && error.errors[0] === assertion &&
    error.errors[1] === writeFailure && /original shutdown assertion/.test(error.message) && /ENOENT/.test(error.message))
})

test("a diagnostics reporting failure alone remains a failed fixture", async () => {
  const failure = new Error("diagnostic reporter refused output")
  await assert.rejects(finishStatusFixture({ close: async () => {}, publish: () => { throw failure } }), (error) => error === failure)
})

test("the workflow copies the exact staged receipt after a failed fixture shutdown", async () => {
  const root = await mkTempRoot("status-publication-copy-")
  const staged = path.join(root, "status-request-diagnostics-7.jsonl")
  const destination = path.join(root, "runner-temp", "desk-coverage-shards", "desk-coverage-shard-7-attempt-2", "status-request-diagnostics.jsonl")
  mkdirSync(path.dirname(destination), { recursive: true })
  const failure = new Error("shutdown failed before publication")
  const receipt = '{"requestId":4,"endMs":null}\n'
  await assert.rejects(finishStatusFixture({
    close: async () => { throw failure },
    publish: () => appendFileSync(staged, receipt),
  }), (error) => error === failure)
  const workflow = readFileSync(new URL("../../../../../.github/workflows/desk-mcp-tests.yml", import.meta.url), "utf8")
  const block = workflow.split("      - name: Retain status request diagnostics\n")[1]?.split("\n      - name:")[0]
  assert.ok(block, "workflow must retain the receipt after the covered runner step")
  const script = block.split("        run: |\n")[1].split("\n").map(line => line.replace(/^          /, "")).join("\n")
  const copied = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8", env: { ...process.env, SHARDS: "3 7", GITHUB_RUN_ATTEMPT: "2", GITHUB_WORKSPACE: root, RUNNER_TEMP: path.join(root, "runner-temp") },
  })
  assert.equal(copied.status, 0, copied.stderr)
  assert.equal(readFileSync(destination, "utf8"), receipt)
  const refused = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8", env: { ...process.env, SHARDS: "3 7", GITHUB_RUN_ATTEMPT: "2", GITHUB_WORKSPACE: root, RUNNER_TEMP: path.join(root, "absent-runner-temp") },
  })
  assert.notEqual(refused.status, 0, "copy failure must not be silent success")
})
