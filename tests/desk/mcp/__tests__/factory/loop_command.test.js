// The loop worker: the ordered steps, one worker at a time, the time budget, the switches and the printed line.
// Every step is a fake that records its call; nothing starts a real agent CLI, a real network call or a process,
// and every test uses a throwaway HOME and state folder.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, promises as fs, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { osEnv } from "../_os_env.js"

import "../_isolated_env.mjs"
import { LOOP_BUDGET_MS, LOOP_STEP_NAMES, LATER_STEPS_RESERVE_MS, MAX_SCAN_ALLOWANCE_MS, notifyLauncher, runLoopWorker } from "../../../../../plugins/desk/mcp/src/factory/loop-worker.js"
import { main, runLoopCommand, SUPPORTED_COMMANDS } from "../../../../../plugins/desk/mcp/scripts/factory.js"
import { recordStep } from "../../../../../plugins/desk/mcp/src/factory/loop-status.js"
import { conditionOf, observeConditions } from "../../../../../plugins/desk/mcp/src/factory/loop-conditions.js"
import { runMeasureStep } from "../../../../../plugins/desk/mcp/src/factory/loop-health.js"
import { readProcessStart } from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"
import { readWorker, WORKER_STATE_FILE, processAlive, removeEmptyRecord, runningWorkers, startWorker } from "../../../../../plugins/desk/mcp/src/factory/loop-worker-state.js"
import { loopWorkerLine } from "../../../../../plugins/desk/mcp/src/factory/boot-check.js"
import { factoryStateRoot, readStatus, requestEvaluation, setConsent, updateStatus } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { removeTree, removeTreeSync } from "../_remove_tree.js"

const STORE = "ourostack/factory"
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

async function scratch(run, { consent = true } = {}) {
  const base = await fs.realpath(mkdtempSync(path.join(os.tmpdir(), "desk-loop-worker-")))
  const desk = path.join(base, "desk-for-test")
  // The person's own desk ($DESK), so the steps that write this machine's findings run in it.
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state"), PATH: path.join(base, "no-bin"), DESK: desk })
  await fs.mkdir(desk)
  if (consent) await setConsent(env, { store: STORE, contribute: true, account: "someone" })
  try {
    return await run({ env, base, desk })
  } finally {
    removeTreeSync(base)
  }
}

// A clock that starts at the real time.
function fakeClock() {
  const clock = { now: Date.now() }
  clock.read = () => clock.now
  clock.advance = (ms) => { clock.now += ms }
  return clock
}

// Fake steps in the shape of the real ones; the ones that record themselves do so, as the real ones do.
function fakes(log, { clock, over = {} } = {}) {
  const kicks = []
  const selfRecording = (name, key = name) => async (env, options) => {
    log.push([key, options])
    const { ok, result } = over[key]?.result ?? { ok: true, result: "done" }
    await recordStep(env, name, { ok, result, now: options.now })
    return { ok, result }
  }
  const collector = (key) => async (env, options) => {
    log.push([key, options])
    return over[key]?.result ?? { ok: true, result: "done" }
  }
  const impls = {
    evaluate: selfRecording("evaluate"), routeIssues: collector("routeIssues"), routeLocal: collector("routeLocal"),
    mirror: selfRecording("mirror"), reconcile: selfRecording("reconcile"), verify: selfRecording("verify"), measure: selfRecording("measure"),
    // The kick that drains the queue never starts a process in a test.
    kick: async () => { kicks.push(1); return { kicked: false, reason: "test" } },
  }
  impls.kicks = kicks
  for (const [key, value] of Object.entries(over)) if (value.throws) impls[key] = async () => { log.push([key]); throw new Error("PRIVATE boom") }
  return impls
}

const run = (ctx, log, extra = {}, over = {}) => runLoopWorker(ctx.env, {
  deskRoot: ctx.desk, personPrefix: "desks/ari", pluginVersion: "9.9.9", ...extra,
  impls: fakes(log, { over }),
})

const names = (log) => log.map(([name]) => name)

test("the steps run in exactly this order, each with the desk, the person and a time, and measure last with the names of the steps that ran", () => scratch(async (ctx) => {
  const log = []
  const clock = fakeClock()
  const outcome = await run(ctx, log, { clock: clock.read })
  assert.deepEqual(names(log), ["routeIssues", "routeLocal", "evaluate", "mirror", "reconcile", "verify", "measure"])
  assert.deepEqual(LOOP_STEP_NAMES, ["route", "evaluate", "mirror", "reconcile", "verify", "measure"])
  const by = Object.fromEntries(log)
  assert.equal(by.evaluate.pluginVersion, "9.9.9")
  assert.equal(by.evaluate.maxRuns, 1, "one worker generation starts at most one evaluation")
  assert.ok(by.evaluate.deadline.getTime() <= clock.now - 0 + LOOP_BUDGET_MS - LATER_STEPS_RESERVE_MS, "the evaluator's deadline leaves room for the later steps")
  assert.ok(by.evaluate.deadline.getTime() > clock.now, "and is in the future")
  for (const key of ["routeIssues", "routeLocal", "mirror", "verify", "measure"]) {
    assert.equal(by[key].deskRoot, ctx.desk)
    assert.equal(by[key].personPrefix, "desks/ari")
    assert.ok(by[key].now instanceof Date)
  }
  assert.deepEqual(by.reconcile.desks, [ctx.desk])
  assert.equal(by.reconcile.personPrefix, "desks/ari")
  assert.deepEqual(by.measure.attempted, ["route", "evaluate", "mirror", "reconcile", "verify"])
  assert.deepEqual(outcome, {
    result: "completed", ran: 6, skipped: 0, failed: 0,
    steps: { route: "routed", evaluate: "done", mirror: "done", reconcile: "done", verify: "done", measure: "done" },
  })
  const status = await readStatus(ctx.env)
  assert.deepEqual(Object.keys(status.loop.steps).sort(), ["evaluate", "measure", "mirror", "reconcile", "route", "verify"])
  assert.equal(status.loop.steps.route.last_result, "routed")
  assert.equal(status.loop.steps.route.runs, 1, "the route pair records once")
}))

test("in a desk that is not the person's own, the route and measure steps do not run or record", () => scratch(async (ctx) => {
  const other = path.join(ctx.base, "project-desk")
  await fs.mkdir(other)
  const log = []
  const outcome = await run({ ...ctx, desk: other }, log)
  assert.deepEqual(names(log), ["evaluate", "mirror", "reconcile", "verify"])
  assert.equal(outcome.steps.route, "not_own_desk")
  assert.equal(outcome.steps.measure, "not_own_desk")
  const { steps } = (await readStatus(ctx.env)).loop
  assert.equal(steps.route, undefined, "the own desk's next run is not held by the route step's gap")
  assert.equal(steps.measure, undefined, "nor by the measure step's")
  const own = []
  await run(ctx, own)
  // The steps that ran in the other desk are not due yet; route and measure are, in the own desk, at once.
  assert.deepEqual(names(own), ["routeIssues", "routeLocal", "measure"])
}))

test("two runs in a desk that is not the person's own leave a held loop alarm present, so verify cannot close its card as recovered", () => scratch(async (ctx) => {
  const clock = fakeClock()
  await observeConditions(ctx.env, { source: "loop_alarm", present: ["improvement_age"], now: new Date(clock.now) })
  const other = path.join(ctx.base, "project-desk")
  await fs.mkdir(other)
  for (let round = 0; round < 2; round += 1) {
    clock.advance(DAY)
    const impls = { ...fakes([]), measure: runMeasureStep }
    await runLoopWorker(ctx.env, { deskRoot: other, personPrefix: "desks/ari", pluginVersion: "9.9.9", clock: clock.read, impls })
  }
  const condition = conditionOf(await readStatus(ctx.env), "loop_alarm:improvement_age")
  assert.equal(condition.present, true)
  assert.equal(condition.clear_runs ?? 0, 0)
}))

test("a step that throws records a failure and the next step still runs, with nothing of the error kept", () => scratch(async (ctx) => {
  const log = []
  const outcome = await run(ctx, log, {}, { mirror: { throws: true }, evaluate: { throws: true } })
  assert.deepEqual(names(log), ["routeIssues", "routeLocal", "evaluate", "mirror", "reconcile", "verify", "measure"])
  assert.equal(outcome.steps.evaluate, "step_error")
  assert.equal(outcome.steps.mirror, "step_error")
  assert.equal(outcome.steps.reconcile, "done")
  assert.equal(outcome.failed, 2)
  const status = await readStatus(ctx.env)
  assert.equal(status.loop.steps.mirror.last_result, "step_error")
  assert.equal(status.loop.steps.mirror.failures, 1)
  assert.equal(status.loop.steps.mirror.last_ok_at, null)
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE/)
  assert.deepEqual((await run(ctx, [], {}, { measure: { throws: true } })).steps.measure, "step_error")
}))

test("a step that answers in the wrong shape counts as failed with a stable code and is not recorded by the worker", () => scratch(async (ctx) => {
  const impls = fakes([])
  impls.mirror = async () => undefined
  impls.verify = async () => ({ ok: true, result: "Has A Path /x/y" })
  impls.reconcile = async () => ({ ok: "yes", result: "done" })
  const outcome = await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls })
  assert.equal(outcome.steps.mirror, "invalid_result")
  assert.equal(outcome.steps.verify, "invalid_result")
  assert.equal(outcome.steps.reconcile, "invalid_result")
  assert.equal(outcome.failed, 3)
  assert.equal((await readStatus(ctx.env)).loop.steps.mirror, undefined)
}))

test("the route step is recorded once for the pair: ok only when both halves are, and the code says which half failed", () => scratch(async (ctx) => {
  const code = async (over) => {
    const outcome = await run(ctx, [], {}, over)
    const record = (await readStatus(ctx.env)).loop.steps.route
    await fs.rm(path.join(await factoryStateRoot(ctx.env), "status.json"), { force: true })
    return { code: outcome.steps.route, ok: record.last_ok_at !== null, failures: record.failures }
  }
  assert.deepEqual(await code({}), { code: "routed", ok: true, failures: 0 })
  assert.deepEqual(await code({ routeIssues: { result: { ok: false, result: "consent_unreadable" } } }), { code: "issues_failed", ok: false, failures: 1 })
  assert.deepEqual(await code({ routeLocal: { result: { ok: false, result: "status_unavailable" } } }), { code: "local_failed", ok: false, failures: 1 })
  assert.deepEqual(await code({ routeIssues: { result: { ok: false, result: "x" } }, routeLocal: { result: { ok: false, result: "y" } } }), { code: "both_failed", ok: false, failures: 1 })
  assert.deepEqual(await code({ routeIssues: { throws: true } }), { code: "issues_failed", ok: false, failures: 1 })
}))

test("a half that reports a headless session writes no route record", () => scratch(async (ctx) => {
  const outcome = await run(ctx, [], {}, { routeLocal: { result: { ok: false, result: "headless_session" } } })
  assert.equal(outcome.steps.route, "headless_session")
  assert.equal((await readStatus(ctx.env)).loop.steps.route, undefined)
}))

test("steps inside their minimum gap are skipped, leave last_ran_at as it was and are not in the attempted list", () => scratch(async (ctx) => {
  const clock = fakeClock()
  const earlier = new Date(clock.now - 60 * MINUTE)
  await recordStep(ctx.env, "route", { ok: true, result: "routed", now: earlier })
  await recordStep(ctx.env, "reconcile", { ok: true, result: "done", now: earlier })
  const log = []
  const outcome = await run(ctx, log, { clock: clock.read })
  assert.deepEqual(names(log), ["evaluate", "mirror", "verify", "measure"], "route and reconcile are inside their gaps (6 hours and 24 hours)")
  assert.deepEqual(Object.fromEntries(log).measure.attempted, ["evaluate", "mirror", "verify"])
  assert.equal(outcome.steps.route, "skipped")
  assert.equal(outcome.steps.reconcile, "skipped")
  assert.equal(outcome.skipped, 2)
  assert.equal(outcome.ran, 4)
  const status = await readStatus(ctx.env)
  assert.equal(status.loop.steps.route.last_ran_at, earlier.toISOString())
  assert.equal(status.loop.steps.route.runs, 1)
}))

// Another worker's record, for a process that is alive: the one that started this test.
async function otherWorker(root, start) {
  const file = path.join(root, "workers", String(process.ppid))
  await fs.mkdir(path.dirname(file), { recursive: true })
  // By default a real running process, recorded the way Desk records one.
  await fs.writeFile(file, start ?? await readProcessStart(process.ppid))
  return file
}

test("a worker that finds another one running answers busy without running anything, and leaves its record alone", () => scratch(async (ctx) => {
  const other = await otherWorker(await factoryStateRoot(ctx.env))
  const log = []
  assert.deepEqual(await run(ctx, log, {}), { result: "busy", ran: 0, skipped: 0, failed: 0, steps: {} })
  assert.deepEqual(log, [])
  assert.deepEqual(await fs.readdir(path.dirname(other)), [path.basename(other)])
}))

test("a worker whose process has ended, or whose process id now belongs to another process, stops nobody and its record is removed", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const other = await otherWorker(root)
  assert.deepEqual(await runningWorkers(root, { alive: () => false }), [])
  await assert.rejects(fs.stat(other), { code: "ENOENT" })
  await otherWorker(root, "a start time of an earlier process")
  assert.deepEqual(await runningWorkers(root), [])
  assert.deepEqual(await fs.readdir(path.dirname(other)), [], "neither record is left")
}))

test("a worker that sees another one start with it steps back", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  // This process's own start time is read between the first look and the record.
  const startOf = async (pid) => { if (pid === process.pid) await otherWorker(root); return readProcessStart(pid) }
  assert.equal(await startWorker(root, { startOf }), null)
  assert.deepEqual(await fs.readdir(path.join(root, "workers")), [String(process.ppid)])
}))

test("a worker record that names no start time stops nobody, is said once and then removed", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const other = await otherWorker(root, "")
  assert.deepEqual(await runningWorkers(root), [])
  assert.deepEqual(await fs.readdir(path.dirname(other)), [path.basename(other)], "a caller that says nothing leaves it to one that does")
  const running = path.join(root, "workers", "1000001")
  await fs.writeFile(running, "its start")
  assert.equal(await startWorker(root, { alive: () => true, startOf: async () => "its start", onUnknownOwner: () => {} }), null)
  assert.deepEqual((await fs.readdir(path.dirname(other))).sort(), ["1000001", path.basename(other)].sort(), "so does a worker that steps aside")
  await fs.rm(running)
  assert.equal((await run(ctx, [], {})).result, "completed")
  assert.deepEqual(await fs.readdir(path.dirname(other)), [], "no later read could tell whose it is")
  assert.equal((await readStatus(ctx.env)).loop.worker.owner_unknown, true)
  assert.match(loopWorkerLine({ env: ctx.env }), /^Factory loop: the last run could not tell whether another run was still going/u)
  // What else session start has to say is still said.
  await updateStatus(ctx.env, (current) => ({ ...current, context_evaluation: { given_back: { count: 4, reason: "no_model_turn" } } }))
  assert.match(loopWorkerLine({ env: ctx.env }), /^Factory loop: 4 task-context runs .* never reached the model.*\. Also, the last run could not tell/u)
  await updateStatus(ctx.env, (current) => ({ ...current, context_evaluation: null }))
  await run(ctx, [], {})
  assert.equal(loopWorkerLine({ env: ctx.env }), "", "the next run has nothing to say")
}))

test("a worker whose start time is confirmed counts however old its record is, and one that cannot be read now does not", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const other = await otherWorker(root, "its start")
  await fs.utimes(other, new Date(), new Date(Date.now() - 48 * 3600 * 1000))
  assert.deepEqual(await runningWorkers(root, { startOf: async () => "its start" }), [process.ppid])
  let unknown = 0
  assert.deepEqual(await runningWorkers(root, { startOf: async () => null, onUnknownOwner: () => { unknown += 1 } }), [])
  assert.equal(unknown, 1)
  assert.deepEqual(await fs.readdir(path.dirname(other)), [path.basename(other)], "its record stays, for a read that can tell")
}))

test("a worker that cannot read its own start time leaves no record, and says so itself", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const said = []
  const stop = await startWorker(root, { startOf: async () => null, onUnknownOwner: (file) => said.push(file) })
  assert.deepEqual(said, [undefined])
  await assert.rejects(fs.readdir(path.join(root, "workers")), { code: "ENOENT" }, "nothing for another worker to remove")
  await stop()
}))

test("work taken over from an unidentified process is said at session start however the run ends", () => scratch(async (ctx) => {
  const unknown = /the last run could not tell whether another run was still going/u
  for (const [result, own] of [["completed", /^Factory loop: the last run could/u], ["budget_spent", /whole time budget.*\. Also, /u], ["status_unavailable", /status file was damaged.*\. Also, /u]]) {
    let time = Date.now()
    let broken = false
    const steps = fakes([])
    const { evaluate } = steps
    steps.evaluate = async (env, options) => {
      options.onUnknownOwner()
      if (result === "budget_spent") time += 24 * 3600000
      if (result === "status_unavailable") broken = true
      return evaluate(env, options)
    }
    await updateStatus(ctx.env, (current) => ({ ...current, loop: {} }))
    const outcome = await runLoopWorker(ctx.env, {
      deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: steps, clock: () => time,
      readStatusImpl: async (env) => { if (broken) throw new Error("PRIVATE"); return readStatus(env) },
    })
    assert.equal(outcome.result, result)
    const { worker } = (await readStatus(ctx.env)).loop
    assert.deepEqual([worker.result, worker.owner_unknown], [result, true])
    assert.match(loopWorkerLine({ env: ctx.env }), unknown)
    assert.match(loopWorkerLine({ env: ctx.env }), own)
  }
}))

test("a run that stops early says an empty record too, and removes it", () => scratch(async (ctx) => {
  const other = await otherWorker(await factoryStateRoot(ctx.env), "")
  await run(ctx, [], { readStatusImpl: async () => { throw new Error("PRIVATE") } })
  const { worker } = (await readStatus(ctx.env)).loop
  assert.deepEqual([worker.result, worker.owner_unknown], ["status_unavailable", true])
  assert.deepEqual(await fs.readdir(path.dirname(other)), [])
  await run(ctx, [], {})
  assert.equal((await readStatus(ctx.env)).loop.worker.owner_unknown, undefined, "said once")
}))

test("a worker's record appears in the folder only once it is whole", (t) => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const { writeFile } = fs
  const seen = []
  t.mock.method(fs, "writeFile", async (file, text, options) => {
    // The moment a write has made its file and not yet filled it.
    await writeFile(file, "", options)
    seen.push(await fs.readdir(path.join(root, "workers")))
    await writeFile(file, text, options)
  })
  const stop = await startWorker(root, {})
  t.mock.restoreAll()
  assert.deepEqual(seen, [[]], "nothing half written is there to be read")
  assert.equal(await fs.readFile(path.join(root, "workers", String(process.pid)), "utf8"), await readProcessStart(process.pid))
  await stop()
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.endsWith(".tmp")), [])
}))

test("a worker's record that cannot be read just now is not removed", (t) => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const other = await otherWorker(root)
  t.mock.method(fs, "readFile", () => Promise.reject(Object.assign(new Error("x"), { code: "EBUSY" })))
  let unknown = 0
  assert.deepEqual(await runningWorkers(root, { onUnknownOwner: () => { unknown += 1 } }), [])
  t.mock.restoreAll()
  assert.equal(unknown, 1)
  assert.deepEqual(await fs.readdir(path.dirname(other)), [path.basename(other)])
}))

test("a worker's record that goes while the records are being read says nothing", () => scratch(async (ctx) => {
  const dir = path.join(await factoryStateRoot(ctx.env), "workers")
  await fs.mkdir(dir)
  for (const name of ["1000001", "1000002"]) await fs.writeFile(path.join(dir, name), "its start")
  // Looking at the first record's process, both records go.
  const alive = () => { for (const name of ["1000001", "1000002"]) rmSync(path.join(dir, name), { force: true }); return true }
  assert.deepEqual(await runningWorkers(path.dirname(dir), { alive, startOf: async () => "its start", onUnknownOwner: () => assert.fail("it is done") }), [1000001])
}))

test("an empty record that a worker has filled since is not removed", () => scratch(async (ctx) => {
  const other = await otherWorker(await factoryStateRoot(ctx.env))
  await removeEmptyRecord(other)
  await removeEmptyRecord(`${other}0`)
  assert.deepEqual(await fs.readdir(path.dirname(other)), [path.basename(other)])
}))

test("the liveness probe answers for this process, for a gone one and for one that may not be signalled", (t) => {
  assert.equal(processAlive(process.pid), true)
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0, "only the existence probe is ever sent")
    throw Object.assign(new Error("x"), { code: pid === 1 ? "EPERM" : "ESRCH" })
  })
  assert.equal(processAlive(1), true)
  assert.equal(processAlive(2), false)
})

test("a worker an older Desk started claims nothing while a newer release is on the machine, and records why", () => scratch(async (ctx) => {
  const copy = path.join(ctx.base, ".cache", "ouroboros-skills", "desk", "release-copies")
  await fs.mkdir(path.join(copy, "3.2.400"), { recursive: true })
  await fs.writeFile(path.join(copy, "3.2.400", ".complete.json"), "{}")
  await fs.mkdir(path.join(copy, "3.2.500"), { recursive: true })
  const log = []
  const env = { ...ctx.env, XDG_CACHE_HOME: path.join(ctx.base, ".cache") }
  const old = await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "3.2.353", impls: fakes(log) })
  assert.deepEqual(old, { result: "stale_release", ran: 0, skipped: 0, failed: 0, steps: {}, running: "3.2.353", newest: "3.2.400" })
  assert.deepEqual(log, [])
  assert.equal((await readStatus(ctx.env)).loop.worker.result, "stale_release")
  const root = await factoryStateRoot(ctx.env)
  await assert.rejects(fs.access(path.join(root, "workers")), "it never said it was running")
  // The newest release itself, and one newer than the copies, run as before.
  assert.equal((await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "3.2.400", impls: fakes([]) })).result, "completed")
  assert.equal((await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "3.2.401", impls: fakes([]) })).result, "completed")
}))

test("the newest release is looked up from HOME when no cache folder is set, and a missing folder means no newer release", () => scratch(async (ctx) => {
  const env = { ...ctx.env, XDG_CACHE_HOME: "", HOME: ctx.base }
  assert.equal((await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "1.0.0", impls: fakes([]) })).result, "completed", "no copies folder")
  const copy = path.join(ctx.base, ".cache", "ouroboros-skills", "desk", "release-copies")
  await fs.mkdir(copy, { recursive: true })
  assert.equal((await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "1.0.0", impls: fakes([]) })).result, "completed", "an empty copies folder")
  await fs.mkdir(path.join(copy, "2.0.0"))
  await fs.writeFile(path.join(copy, "2.0.0", ".complete.json"), "{}")
  assert.equal((await runLoopWorker(env, { deskRoot: ctx.desk, pluginVersion: "1.0.0", impls: fakes([]) })).result, "stale_release")
  const bare = { ...ctx.env, XDG_CACHE_HOME: "", HOME: "" }
  assert.ok(["completed", "stale_release"].includes((await runLoopWorker(bare, { deskRoot: ctx.desk, pluginVersion: "99999.0.0", impls: fakes([]) })).result))
}))

test("a worker whose evaluator step labeled a job kicks the next one once it has said it is done; other results and a failing kick start nothing more", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const ran = fakes([], { over: { evaluate: { result: { ok: true, result: "ran" } } } })
  let runningAtKick = null
  let blindReads = 0
  ran.kick = async (env) => {
    assert.equal(env, ctx.env)
    runningAtKick = await runningWorkers(root)
    return { kicked: true, reason: "due" }
  }
  await updateStatus(ctx.env, (current) => ({ ...current, evaluator: { accepted_last_step: 1 } }))
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: ran })
  assert.deepEqual(runningAtKick, [])
  // A step whose runs all labeled nothing (timed out, over budget, failed or rejected) kicks nothing.
  await updateStatus(ctx.env, (current) => ({ ...current, evaluator: { accepted_last_step: 0 } }))
  const unlabeled = fakes([], { over: { evaluate: { result: { ok: true, result: "ran" } } } })
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: unlabeled, clock: () => Date.now() + 3600 * 1000 + 60 * 1000 })
  assert.deepEqual(unlabeled.kicks, [])
  // A status that cannot be read after the run kicks nothing either.
  const blind = fakes([], { over: { evaluate: { result: { ok: true, result: "ran" } } } })
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: blind, clock: () => Date.now() + 9 * 3600 * 1000, readStatusImpl: async () => { blindReads += 1; if (blindReads > 6) throw new Error("PRIVATE"); return {} } })
  assert.deepEqual(blind.kicks, [])
  await updateStatus(ctx.env, (current) => ({ ...current, evaluator: { accepted_last_step: 1 } }))
  const done = fakes([])
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: done, clock: () => Date.now() + 2 * 3600 * 1000 })
  assert.deepEqual(done.kicks, [], "a step that labeled nothing kicks nothing")
  const failing = fakes([], { over: { evaluate: { result: { ok: true, result: "ran" } } } })
  failing.kick = async () => { throw new Error("PRIVATE kick") }
  const outcome = await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: failing, clock: () => Date.now() + 4 * 3600 * 1000 })
  assert.equal(outcome.steps.evaluate, "ran")
}))

test("inside the gap, the evaluator step runs again while the queue drains, and not once it is drained", () => scratch(async (ctx) => {
  const now = Date.now()
  const log = []
  await recordStep(ctx.env, "evaluate", { ok: true, result: "ran", now: new Date(now - 60 * 1000) })
  await updateStatus(ctx.env, (current) => ({ ...current, evaluator: { ready_now: 1, accepted_last_step: 1, headless: { day: new Date(now).toISOString().slice(0, 10), jobs: 1 } } }))
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes(log), clock: () => now })
  assert.equal(names(log).includes("evaluate"), true)
  const drained = []
  await updateStatus(ctx.env, (current) => ({ ...current, evaluator: { ...current.evaluator, ready_now: 0 } }))
  await recordStep(ctx.env, "evaluate", { ok: true, result: "ran", now: new Date(now) })
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes(drained), clock: () => now + 60 * 1000 })
  assert.equal(names(drained).includes("evaluate"), false)
}))

test("the worker stops starting steps once the 20-minute budget is spent, and says so", () => scratch(async (ctx) => {
  const clock = fakeClock()
  const log = []
  const impls = fakes(log)
  const inner = impls.routeIssues
  impls.routeIssues = async (env, options) => { clock.advance(LOOP_BUDGET_MS + MINUTE); return inner(env, options) }
  const outcome = await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", clock: clock.read, impls })
  assert.deepEqual(names(log), ["routeIssues", "routeLocal"], "route's second half was already inside its step; no later step starts")
  assert.equal(outcome.result, "budget_spent")
  assert.deepEqual(outcome.steps, { route: "routed", evaluate: "not_started", mirror: "not_started", reconcile: "not_started", verify: "not_started", measure: "not_started" })
  assert.equal(outcome.ran, 1)
  const budgetOf = (value) => value
  assert.equal(budgetOf(LOOP_BUDGET_MS), 20 * MINUTE)
}))

test("a headless factory session starts nothing and writes nothing", () => scratch(async (ctx) => {
  const log = []
  const before = await fs.readdir(path.join(await factoryStateRoot(ctx.env)))
  for (const value of ["1", "yes", "anything"]) {
    assert.deepEqual(await runLoopWorker({ ...ctx.env, DESK_FACTORY_HEADLESS: value }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes(log) }), { result: "headless_session", ran: 0, skipped: 0, failed: 0, steps: {} })
  }
  assert.deepEqual(log, [])
  assert.deepEqual(await fs.readdir(path.join(await factoryStateRoot(ctx.env))), before, "no lock, no status, nothing new")
  assert.equal((await run({ ...ctx, env: { ...ctx.env, DESK_FACTORY_HEADLESS: "0" } }, [])).result, "completed", "the flag set to 0 is not a headless session")
}))

test("a damaged status file moved aside by the real reader stops the run, runs nothing, is recorded, and the next run that day goes on", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  await fs.writeFile(path.join(root, "status.json"), "{ damaged")
  const log = []
  const outcome = await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes(log) })
  assert.equal(outcome.result, "status_reset")
  assert.deepEqual(log, [])
  assert.ok(Object.values(outcome.steps).every((code) => code === "not_started"))
  assert.equal((await readStatus(ctx.env)).loop.worker.result, "status_reset")
  assert.equal((await run(ctx, log)).result, "completed", "the next run goes on; the worker does not stop twice")
}))

test("every outcome is recorded as loop.worker { at, result, since } and since keeps the start of a repeated result", () => scratch(async (ctx) => {
  const clock = fakeClock()
  await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), clock: clock.read })
  const first = (await readStatus(ctx.env)).loop.worker
  assert.deepEqual(first, { at: new Date(clock.now).toISOString(), result: "disabled", since: new Date(clock.now).toISOString() })
  clock.advance(3 * 60 * MINUTE)
  await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), clock: clock.read })
  const second = (await readStatus(ctx.env)).loop.worker
  assert.equal(second.since, first.since)
  assert.equal(second.at, new Date(clock.now).toISOString())
  const root = await factoryStateRoot(ctx.env)
  const other = await otherWorker(root)
  clock.advance(MINUTE)
  assert.equal((await run(ctx, [], { clock: clock.read })).result, "busy")
  const busy = (await readStatus(ctx.env)).loop.worker
  assert.equal(busy.result, "busy")
  assert.equal(busy.since, new Date(clock.now).toISOString(), "a different result starts a new since")
  clock.advance(2 * 60 * MINUTE)
  assert.equal((await run(ctx, [], { clock: clock.read })).result, "busy")
  assert.equal((await readStatus(ctx.env)).loop.worker.since, busy.since, "a worker busy for hours shows its age")
  await fs.rm(other)
  await run(ctx, [], {})
  assert.equal((await readStatus(ctx.env)).loop.worker.result, "completed")
  const impls = fakes([])
  const inner = impls.evaluate
  impls.evaluate = async (env, options) => { clock.advance(LOOP_BUDGET_MS + MINUTE); return inner(env, options) }
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", clock: clock.read, impls })
  assert.equal((await readStatus(ctx.env)).loop.worker.result, "budget_spent")
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), readStatusImpl: async () => { throw new Error("x") } })
  assert.equal((await readStatus(ctx.env)).loop.worker.result, "status_unavailable")
}))

test("when the status cannot be written the same three fields go to a small file, and readers take the newer of the two", () => scratch(async (ctx) => {
  const root = await factoryStateRoot(ctx.env)
  const broken = async () => { throw new Error("cannot write") }
  await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), updateStatusImpl: broken })
  const file = path.join(root, "locks", WORKER_STATE_FILE)
  const written = JSON.parse(await fs.readFile(file, "utf8"))
  assert.deepEqual(Object.keys(written).sort(), ["at", "result", "since"])
  assert.equal(written.result, "disabled")
  await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), updateStatusImpl: broken })
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).since, written.since)
  assert.equal(readWorker(await readStatus(ctx.env), root).result, "disabled")
  assert.equal(readWorker(null, root).result, "disabled")
  await fs.writeFile(file, "not json")
  assert.equal(readWorker({ loop: { worker: { at: "2026-01-01T00:00:00.000Z", result: "completed", since: "2026-01-01T00:00:00.000Z" } } }, root).result, "completed")
  assert.equal(readWorker({ loop: { worker: { at: "x" } } }, root), null)
  const newer = { at: "2030-01-01T00:00:00.000Z", result: "busy", since: "2030-01-01T00:00:00.000Z" }
  await fs.writeFile(file, JSON.stringify(newer))
  assert.equal(readWorker({ loop: { worker: { at: "2026-01-01T00:00:00.000Z", result: "completed", since: "2026-01-01T00:00:00.000Z" } } }, root).result, "busy")
  assert.equal(readWorker({ loop: { worker: { at: "2031-01-01T00:00:00.000Z", result: "completed", since: "2031-01-01T00:00:00.000Z" } } }, root).result, "completed")
  await removeTree(path.join(root, "locks"))
  await fs.writeFile(path.join(root, "locks"), "a file where a folder should be")
  await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), updateStatusImpl: broken })
}))

test("a headless session records nothing and no state folder records nothing, while a loop that is off records nothing without a state folder", async () => {
  await scratch(async (ctx) => {
    await runLoopWorker({ ...ctx.env, DESK_FACTORY_HEADLESS: "1" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]) })
    assert.equal((await readStatus(ctx.env)).loop, undefined)
  })
  await scratch(async (ctx) => {
    assert.equal((await runLoopWorker({ ...ctx.env, DESK_FACTORY_LOOP: "off" }, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]) })).result, "disabled")
    await assert.rejects(fs.stat(path.join(ctx.base, "state")), "nothing is created")
  }, { consent: false })
})

test("the off switch turns the whole loop off for anything but 1, true, on or yes, and is reported as a result code", () => scratch(async (ctx) => {
  for (const value of ["0", "no", "off", "false", "", "2", "enabled"]) {
    const log = []
    const outcome = await run({ ...ctx, env: { ...ctx.env, DESK_FACTORY_LOOP: value } }, log)
    assert.equal(outcome.result, "disabled", `value ${JSON.stringify(value)}`)
    assert.deepEqual(log, [])
  }
  for (const value of [undefined, "1", "true", "on", "yes", " YES ", "On"]) {
    const env = { ...ctx.env }
    if (value !== undefined) env.DESK_FACTORY_LOOP = value
    assert.equal((await run({ ...ctx, env }, [])).result, "completed", `value ${JSON.stringify(value)}`)
  }
}))

test("no state folder, no consenting store and no desk each launch nothing and say why", async () => {
  await scratch(async (ctx) => {
    const log = []
    assert.equal((await run(ctx, log)).result, "no_factory_state")
    assert.deepEqual(log, [])
    await assert.rejects(fs.stat(path.join(ctx.base, "state")), "nothing was created")
  }, { consent: false })
  await scratch(async (ctx) => {
    await setConsent(ctx.env, { store: STORE, contribute: false })
    const log = []
    assert.equal((await run(ctx, log)).result, "no_consenting_store")
    assert.deepEqual(log, [])
  }, { consent: false })
  await scratch(async (ctx) => {
    const log = []
    assert.equal((await runLoopWorker(ctx.env, { deskRoot: null, pluginVersion: "9.9.9", impls: fakes(log) })).result, "no_desk")
    assert.deepEqual(log, [])
    await assert.rejects(runLoopWorker(ctx.env, { deskRoot: "relative/desk", pluginVersion: "9.9.9", impls: fakes(log) }), TypeError)
    await assert.rejects(runLoopWorker(ctx.env, { deskRoot: ctx.desk, personPrefix: "elsewhere", pluginVersion: "9.9.9", impls: fakes(log) }), TypeError)
  })
})

test("an unreadable status stops the worker before any step runs that would not know its gap", () => scratch(async (ctx) => {
  const log = []
  const outcome = await runLoopWorker(ctx.env, {
    deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes(log),
    readStatusImpl: async () => { throw new Error("/secret/path") },
  })
  assert.equal(outcome.result, "status_unavailable")
  assert.deepEqual(log, [])
  assert.equal(outcome.steps.evaluate, "not_started")
  assert.deepEqual(await runningWorkers(await factoryStateRoot(ctx.env)), [], "it has said it is done")
}))

test("the evaluator's facts scan is left out of its run window: the budget, the later steps' reserve and the ceiling all move by the time it took", () => scratch(async (ctx) => {
  const clock = fakeClock()
  const started = clock.now
  const log = []
  const notes = []
  const impls = fakes(log)
  const inner = impls.evaluate
  let granted
  impls.evaluate = async (env, options) => {
    // The scan took 131 seconds, then a 15-minute run ran to its limit.
    clock.advance(131000)
    granted = await options.extendDeadline(131000)
    clock.advance(15 * MINUTE)
    return inner(env, options)
  }
  impls.routeIssues = async () => { clock.advance(4 * MINUTE); return { ok: true, result: "done" } }
  const exits = []
  const outcome = await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", clock: clock.read, impls, exit: (code) => exits.push(code), notify: (message) => notes.push(message) })
  assert.equal(granted, 131000, "the worker grants the scan's whole time")
  assert.deepEqual(notes, [{ desk_loop_extend_ms: 131000 }], "the launcher is told, so its hard stop moves too")
  const by = Object.fromEntries(log)
  assert.equal(by.evaluate.deadline.getTime(), started + LOOP_BUDGET_MS - LATER_STEPS_RESERVE_MS, "the deadline it was given is unchanged; the grant is added to it")
  assert.equal(outcome.result, "completed", "17m11s plus a 4-minute step is past 20 minutes, but inside the budget moved by the scan")
  assert.ok(Object.values(outcome.steps).every((code) => code !== "not_started"))
}))

test("the worker grants a scan at most MAX_SCAN_ALLOWANCE_MS in all, and nothing for a value that is not a time", () => scratch(async (ctx) => {
  const notes = []
  const grants = []
  const impls = fakes([])
  const inner = impls.evaluate
  impls.evaluate = async (env, options) => {
    for (const ask of [-1, Number.NaN, "x", 1000, MAX_SCAN_ALLOWANCE_MS]) grants.push(await options.extendDeadline(ask))
    return inner(env, options)
  }
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls, exit: () => {}, notify: (message) => notes.push(message) })
  assert.deepEqual(grants, [0, 0, 0, 1000, MAX_SCAN_ALLOWANCE_MS - 1000])
  assert.deepEqual(notes, [{ desk_loop_extend_ms: 1000 }, { desk_loop_extend_ms: MAX_SCAN_ALLOWANCE_MS }])
}))

test("the default notice is sent only on a live channel, with a callback, so a closed channel never raises an error event", () => {
  const sent = []
  const own = { send: Object.getOwnPropertyDescriptor(process, "send"), connected: Object.getOwnPropertyDescriptor(process, "connected") }
  try {
    process.send = (...args) => { sent.push(args); return true }
    process.connected = true
    notifyLauncher({ desk_loop_extend_ms: 5 })
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0][0], { desk_loop_extend_ms: 5 })
    assert.equal(typeof sent[0][1], "function", "errors go to a callback, not to process 'error'")
    assert.doesNotThrow(() => sent[0][1](new Error("ERR_IPC_CHANNEL_CLOSED")))
    process.connected = false
    notifyLauncher({ desk_loop_extend_ms: 6 })
    assert.equal(sent.length, 1, "a channel already closed is not written to")
    delete process.send
    notifyLauncher({ desk_loop_extend_ms: 7 })
    assert.equal(sent.length, 1, "a process without a channel sends nothing")
  } finally {
    for (const [key, descriptor] of Object.entries(own)) {
      if (descriptor === undefined) delete process[key]
      else Object.defineProperty(process, key, descriptor)
    }
  }
})

// The ceiling is armed when the worker starts, on real time. These two tests arm it far away and move the worker's clock
// to 1 s before it when the evaluator asks for time, so the steps before the evaluator, however slow the machine, never
// reach the first ceiling, and the moved ceiling is measured from the grant.
const FAR_CEILING_MS = 60 * 1000
const toOneSecondBeforeCeiling = (clock) => clock.advance(FAR_CEILING_MS - 1000)

test("the ceiling moves with the grant: a step that runs past the old ceiling but inside the moved one is not cut off", () => scratch(async (ctx) => {
  const exits = []
  const clock = fakeClock()
  const impls = fakes([])
  const inner = impls.evaluate
  impls.evaluate = async (env, options) => { toOneSecondBeforeCeiling(clock); await options.extendDeadline(30000); return inner(env, options) }
  impls.mirror = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: "done" }), 1500))
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls, clock: clock.read, ceilingMs: FAR_CEILING_MS, exit: (code) => exits.push(code), notify: () => {} })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(exits, [])
}))

test("the moved ceiling still ends a step that hangs past it", () => scratch(async (ctx) => {
  const late = []
  const grants = []
  const clock = fakeClock()
  const hung = fakes([])
  const inner = hung.evaluate
  hung.evaluate = async (env, options) => { toOneSecondBeforeCeiling(clock); grants.push(await options.extendDeadline(100)); return inner(env, options) }
  hung.mirror = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: "done" }), 1500))
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: hung, clock: clock.read, ceilingMs: FAR_CEILING_MS, exit: (code) => late.push(code), notify: () => {} })
  assert.deepEqual(grants, [100], "the evaluator step ran and was granted its 100 ms")
  assert.deepEqual(late, [0])
}))

test("the worker ends the process itself if a step hangs past the ceiling, and not when it finishes in time", () => scratch(async (ctx) => {
  const exits = []
  const impls = fakes([])
  impls.mirror = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: "done" }), 120))
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls, ceilingMs: 30, exit: (code) => exits.push(code) })
  assert.deepEqual(exits, [0])
  const quick = []
  await runLoopWorker(ctx.env, { deskRoot: ctx.desk, pluginVersion: "9.9.9", impls: fakes([]), ceilingMs: 5000, exit: (code) => quick.push(code) })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(quick, [])
}))

test("the command parses its options, takes the desk and person from the arguments and prints a result holding codes and integers only", () => scratch(async (ctx) => {
  assert.ok(SUPPORTED_COMMANDS.includes("loop"))
  await assert.rejects(runLoopCommand({ desk: "relative" }, { env: ctx.env }), /loop: --desk must be absolute/)
  await assert.rejects(runLoopCommand({ desk: ctx.desk, "person-prefix": "nope" }, { env: ctx.env }), /loop: --desk must be absolute/)
  const log = []
  const outcome = await runLoopCommand({ desk: ctx.desk, "person-prefix": "desks/ari" }, { env: ctx.env, impls: fakes(log), pluginVersion: "9.9.9" })
  assert.equal(outcome.result, "completed")
  assert.equal(Object.fromEntries(log).mirror.deskRoot, ctx.desk)
  assert.equal(Object.fromEntries(log).mirror.personPrefix, "desks/ari")
  assert.equal((await runLoopCommand({}, { env: ctx.env, impls: fakes([]) })).result, "no_desk")
  const solo = []
  await runLoopCommand({ desk: ctx.desk }, { env: ctx.env, impls: fakes(solo), pluginVersion: "9.9.9" })
  assert.equal(Object.fromEntries(solo).measure.personPrefix, "")
  // Everything the command can print is a short code or an integer.
  const walk = (value, where) => {
    if (typeof value === "object" && value !== null) for (const [key, inner] of Object.entries(value)) walk(inner, `${where}.${key}`)
    else assert.ok(Number.isSafeInteger(value) || (typeof value === "string" && /^[a-z0-9_:-]{1,64}$/u.test(value)), `${where} is a code or an integer`)
  }
  walk(outcome, "result")
  assert.doesNotMatch(JSON.stringify(outcome), /desk-for-test|ourostack|someone|\//u)
}))

test("main prints one JSON line for the loop command and exits 1 only when a step failed", () => scratch(async (ctx) => {
  const out = []
  const code = await main({ argv: ["loop", "--desk", ctx.desk], env: { ...ctx.env, DESK_FACTORY_LOOP: "off" }, write: (text) => out.push(text), logError: () => {} })
  assert.equal(code, 0)
  assert.equal(out.length, 1)
  assert.deepEqual(JSON.parse(out[0]), { result: "disabled", ran: 0, skipped: 0, failed: 0, steps: {} })
  assert.ok(out[0].endsWith("\n"))
  assert.doesNotMatch(out[0], /desk-for-test|\//u)
}))

test("an evaluation request newer than the evaluator step's last run makes the step run inside its gap, and the step is given the desk", () => scratch(async (ctx) => {
  const clock = fakeClock()
  await recordStep(ctx.env, "evaluate", { ok: true, result: "no_jobs_waiting", now: new Date(clock.now - 10 * MINUTE) })
  const log = []
  await run(ctx, log, { clock: clock.read })
  assert.equal(names(log).includes("evaluate"), false, "inside its gap with no newer request")
  await requestEvaluation(ctx.env, { job: "ab".repeat(16), deskRoot: ctx.desk })
  const again = []
  await run(ctx, again, { clock: clock.read })
  assert.equal(names(again).includes("evaluate"), true)
  assert.equal(Object.fromEntries(again).evaluate.deskRoot, ctx.desk)
}))

test("requests that cannot be read make nothing due early", () => scratch(async (ctx) => {
  const clock = fakeClock()
  await recordStep(ctx.env, "evaluate", { ok: true, result: "no_jobs_waiting", now: new Date(clock.now - 10 * MINUTE) })
  const root = await factoryStateRoot(ctx.env)
  await fs.writeFile(path.join(root, "evaluate-requests"), "not a folder")
  const log = []
  const outcome = await run(ctx, log, { clock: clock.read })
  assert.equal(outcome.steps.evaluate, "skipped")
}))

test("a desk that has not opted in records nothing for the loop worker", async () => {
  await scratch(async (ctx) => {
    await setConsent(ctx.env, { store: STORE, contribute: false })
    assert.equal((await run(ctx, [])).result, "no_consenting_store")
    const status = await fs.readFile(path.join(ctx.base, "state", "factory", "status.json"), "utf8").catch(() => "")
    assert.ok(!status.includes("no_consenting_store"), "the outcome is not recorded, so no health line or card follows")
  }, { consent: false })
})
