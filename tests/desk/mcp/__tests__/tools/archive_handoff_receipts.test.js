// IPC controls are separate from suites imported by real Windows qualification.
import "../_isolated_env.mjs"
import { test, after, mock } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { promises as io } from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"
import { exists, fixture, spawnActor, actorMessage, send, finishActor, drainActors,
  persistNativeObservations, drainWithNativeObservations, newActorTiming, observeActorMessage, actorTimingReceipt,
  readActorStart, sanitizeTeardownObservation, fixtureGitFailure, gitTimeout } from "./archive_handoff_qualification_child.mjs"

const persistedActorChecks = []
// Kept apart from the qualification observations; the Windows suite uploads this file, so a failing run keeps these receipts.
const target = fileURLToPath(new URL("../../../../../windows-archive-receipt-control-observations.json", import.meta.url))
after(async () => {
  await drainWithNativeObservations(drainActors, () => persistNativeObservations(target))
  const artifact = JSON.parse(await io.readFile(target, "utf8"))
  assert.deepEqual(artifact.variants, [{ ownedControl: true }])
  assert.equal(artifact.actorReceipts.length, persistedActorChecks.length)
  for (const check of persistedActorChecks) check(artifact)
})
fs.writeFileSync(target, JSON.stringify({ variants: [{ ownedControl: true }] }) + "\n")

function spawnWithPreload(f, preloadFile) {
  const preload = new URL(preloadFile, import.meta.url).href
  const previous = process.execArgv.length
  try {
    process.execArgv.push("--import", preload)
    return spawnActor("archive", f)
  } finally { process.execArgv.length = previous }
}

test("actor receipts retain early capture refusal through actual IPC and parent persistence", { timeout: 35000 }, async () => {
  const f = await fixture("receipt-early-capture", { status: "done", factory: false })
  const original = await io.readFile(f.card)
  const actor = spawnWithPreload(f, "./archive_handoff_receipt_capture.mjs")
  try {
    await actor.ready
    send(actor, { cmd: "start" })
    const outcome = await actorMessage(actor, "result")
    assert.equal(outcome.result, null)
    assert.equal(outcome.error.code, "ARCHIVE_NATIVE_MOVE")
    assert.match(outcome.error.message, /^Owned synthetic capture refusal/u)
    assert.equal(outcome.renameReturned, false)
    assert.equal(outcome.moveObservation, null)
    assert.equal((await io.readFile(f.card)).equals(original), true)
    assert.equal(exists(f.archived), false)
    persistedActorChecks.push(artifact => {
      const retained = artifact.actorReceipts.find(row => row.actorPid === actor.pid)
      assert.equal(retained.receiptReceived, true, "Early capture receipt was lost before parent persistence")
      assert.equal(retained.productionAttempts.length, 1)
      const observation = retained.productionAttempts[0]
      assert.equal(observation.sourceCapture, "capture_failed")
      assert.deepEqual(observation.native, {
        scope: "synthetic_capture_refusal", capturedValidated: false, admissionValidated: false,
        cleanupConfirmed: true, cleanupFailure: false,
        events: [{ type: "capture_requested", sequence: 1 }, { type: "session_settled", sequence: 2 }],
        archiveMove: { released: false, closed: true, forced: false,
          movement: "not_released", retirement: "confirmed" },
      })
      assert.deepEqual(retained.receipt, observation)
      assert.ok(retained.missingNativeStages.includes("native_spawn"))
      assert.deepEqual(outcome.productionAttempts, retained.productionAttempts)
    })
  } finally { await finishActor(actor) }
  assert.equal(actor.exit.code, 0)
})

test("actor receipts preserve successful production attempts without replacing the move observation", { timeout: 35000 }, async () => {
  // Control IPC receipt retention without spawning Windows PowerShell (native move or outbox ACL) inside the 6 s wait (#1973).
  const f = await fixture("receipt-success", { status: "done", factory: false })
  const original = await io.readFile(f.card)
  const actor = spawnWithPreload(f, "./archive_handoff_receipt_success.mjs")
  try {
    await actor.ready
    send(actor, { cmd: "start" })
    const outcome = await actorMessage(actor, "result")
    assert.equal(outcome.error, null)
    assert.equal(outcome.result.status, "archived")
    assert.equal(outcome.renameReturned, true)
    assert.equal(exists(f.src), false)
    assert.equal((await io.readFile(f.archived)).equals(original), true)
    assert.equal(f.factory, null)
    assert.equal(exists(path.join(f.base, "state")), false)
    persistedActorChecks.push(artifact => {
      const retained = artifact.actorReceipts.find(row => row.actorPid === actor.pid)
      assert.equal(retained.receiptReceived, true)
      assert.deepEqual(retained.receipt, outcome.moveObservation)
      assert.equal(retained.productionAttempts.length, 1)
      assert.equal(retained.productionAttempts[0].sourceCapture, "captured_before_corresponding_preparation")
      assert.equal(retained.productionAttempts[0].native.scope, "synthetic_capture_success")
      assert.ok(retained.missingNativeStages.includes("native_spawn"))
      assert.deepEqual(retained.productionAttempts, outcome.productionAttempts)
      const timing = retained.phaseTimings
      for (const key of ["spawnToHelloMs", "startToResultMs", "actorImportMs"]) assert.equal(Number.isFinite(timing[key]), true, key)
      assert.deepEqual(timing.actorPhases.map(phase => phase.name), ["move-entered", "move-finished", "archive-returned"])
      assert.equal(timing.waits.length, 0)
      assert.deepEqual(retained.exit, { code: 0, signal: null })
      assert.equal(retained.teardownError, null)
    })
  } finally { await finishActor(actor) }
  assert.equal(actor.exit.code, 0)
})

test("actor receipts keep absent observations unknown after abort before action", { timeout: 35000 }, async () => {
  const f = await fixture("receipt-absent", { status: "done", factory: false })
  const actor = spawnActor("archive", f)
  try { await actor.ready } finally { await finishActor(actor) }
  const outcome = actor.messages.find(message => message.type === "result")
  assert.equal(outcome.result, null)
  assert.equal(outcome.error.message, "Owned qualification aborted before action")
  assert.equal(outcome.moveObservation, null)
  persistedActorChecks.push(artifact => {
    const retained = artifact.actorReceipts.find(row => row.actorPid === actor.pid)
    assert.equal(retained.receiptReceived, false)
    assert.equal(retained.receipt, null)
    assert.notEqual(retained.missingNativeStages.length, 0)
    assert.deepEqual(retained.productionAttempts, [])
    assert.deepEqual(outcome.productionAttempts, [])
    const timing = retained.phaseTimings
    assert.equal(Number.isFinite(timing.spawnToHelloMs), true)
    assert.equal(Number.isFinite(timing.exitAfterSpawnMs), true)
    assert.equal(timing.startToResultMs, null)
  })
  assert.equal(actor.exit.code, 0)
})

test("partial phase timings from a result wait that times out reach the persisted receipt", async () => {
  const f = await fixture("receipt-timeout", { status: "done", factory: false })
  const actor = spawnActor("archive", f)
  try {
    await actor.ready
    mock.timers.enable({ apis: ["setTimeout"] })
    let pending
    try {
      pending = actorMessage(actor, "result")
      mock.timers.tick(6000)
      await assert.rejects(pending, /^Error: archive:result exceeded 6000ms$/u)
    } finally { mock.timers.reset() }
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "receipt-timeout-")), "observations.json")
    try {
      persistNativeObservations(copy)
      const retained = JSON.parse(fs.readFileSync(copy, "utf8")).actorReceipts.find(row => row.actorPid === actor.pid)
      assert.deepEqual(retained.phaseTimings.waits.map(wait => [wait.type, wait.outcome]), [["result", "wait_timeout"]])
      assert.equal(retained.phaseTimings.startToResultMs, null)
      assert.equal(Number.isFinite(retained.phaseTimings.spawnToHelloMs), true)
    } finally { removeTreeSync(path.dirname(copy)) }
  } finally { await finishActor(actor) }
  assert.equal(actor.exit.code, 0)
  persistedActorChecks.push(() => {})
})

function fakeActor(clock) {
  return { role: "archive", pid: 7, caseId: "case", messages: [], waiters: new Set(), exit: null, timing: newActorTiming(() => clock.now) }
}
function deliver(actor, message) {
  actor.messages.push(message)
  observeActorMessage(actor, message)
  for (const wake of actor.waiters) wake()
}

test("phase timings survive a result that never arrives, with the same timeout failure", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const clock = { now: 1000 }
    const actor = fakeActor(clock)
    clock.now += 120; deliver(actor, { type: "hello", pid: 7, uptimeMs: 80 })
    clock.now += 5; actor.timing.startSent()
    clock.now += 40; deliver(actor, { type: "phase", name: "move-entered", sinceStartMs: 38 })
    const pending = actorMessage(actor, "result")
    clock.now += 6000; mock.timers.tick(6000)
    await assert.rejects(pending, /^Error: archive:result exceeded 6000ms$/u)
    assert.deepEqual(actorTimingReceipt(actor), {
      spawnToHelloMs: 120, helloToStartSentMs: 5, startToResultMs: null, exitAfterSpawnMs: null, actorImportMs: 80,
      actorPhases: [{ name: "move-entered", sinceStartMs: 38 }],
      waits: [{ type: "result", outcome: "wait_timeout", waitedMs: 6000 }] })
  } finally { mock.timers.reset() }
})

test("phase timings survive an early actor exit without changing the failure", async () => {
  const clock = { now: 0 }
  const actor = fakeActor(clock)
  clock.now += 90; deliver(actor, { type: "hello", pid: 7, uptimeMs: 60 })
  clock.now += 3; actor.timing.startSent()
  clock.now += 20; deliver(actor, { type: "phase", name: "move-entered", sinceStartMs: 19 })
  clock.now += 15; actor.exit = { code: 124, signal: null }; actor.timing.exited()
  await assert.rejects(actorMessage(actor, "result"), /^Error: Actor 7 exited before result$/u)
  const receipt = actorTimingReceipt(actor)
  assert.equal(receipt.exitAfterSpawnMs, 128)
  assert.deepEqual(receipt.actorPhases, [{ name: "move-entered", sinceStartMs: 19 }])
  assert.deepEqual(receipt.waits, [{ type: "result", outcome: "actor_exited", waitedMs: 0 }])
})

test("phase timings record an actor that exits while a wait is pending", async () => {
  const clock = { now: 0 }
  const actor = fakeActor(clock)
  deliver(actor, { type: "hello", pid: 7, uptimeMs: 10 })
  const pending = actorMessage(actor, "result")
  clock.now += 250
  actor.exit = { code: 1, signal: null }
  actor.timing.exited()
  for (const wake of actor.waiters) wake()
  await assert.rejects(pending, /^Error: Actor 7 exited before result$/u)
  assert.deepEqual(actorTimingReceipt(actor).waits, [{ type: "result", outcome: "actor_exited", waitedMs: 250 }])
})

test("readActorStart retries a transient null read while alive and stops when the actor has exited", async () => {
  let calls = 0
  const recovered = await readActorStart(42, {
    read: async () => (++calls < 3 ? null : "win32:2026-12-12T19:30:00.000Z"),
    attempts: 3,
    pauseMs: 1,
  })
  assert.equal(recovered, "win32:2026-12-12T19:30:00.000Z")
  assert.equal(calls, 3)

  let exitedCalls = 0
  const dead = await readActorStart(42, {
    read: async () => { exitedCalls += 1; return null },
    isAlive: () => exitedCalls === 0,
    attempts: 3,
    pauseMs: 1,
  })
  assert.equal(dead, null)
  assert.equal(exitedCalls, 1)

  let exhaustedCalls = 0
  const exhausted = await readActorStart(42, {
    read: async () => { exhaustedCalls += 1; return null },
    attempts: 2,
    pauseMs: 1,
  })
  assert.equal(exhausted, null)
  assert.equal(exhaustedCalls, 2)
})

test("sanitizeTeardownObservation redacts fixture roots and keeps bounded worker timings", () => {
  const root = "D:\\deskstd-tmp\\case\\desk"
  const sanitized = sanitizeTeardownObservation({
    error: { name: "AggregateError", code: null, phase: null, message: `Owned actor teardown failed in ${root}`, path: root },
    reasons: [{ name: "Error", code: "ETIMEDOUT", phase: "push", message: `push:result exceeded 6000ms at ${root}` }],
    workers: [{
      role: "push",
      pid: 99,
      exit: { code: 0, signal: null, stderr: "private" },
      phaseTimings: { spawnToHelloMs: 900, waits: [{ type: "result", outcome: "wait_timeout", waitedMs: 6000 }] },
    }],
  }, root)
  assert.deepEqual(sanitized, {
    error: { name: "AggregateError", code: null, phase: null, message: "Owned actor teardown failed in <owned-root>" },
    reasons: [{ name: "Error", code: "ETIMEDOUT", phase: "push", message: "push:result exceeded 6000ms at <owned-root>" }],
    workers: [{
      role: "push",
      pid: 99,
      exit: { code: 0, signal: null },
      phaseTimings: { spawnToHelloMs: 900, waits: [{ type: "result", outcome: "wait_timeout", waitedMs: 6000 }] },
    }],
  })
  assert.equal(JSON.stringify(sanitized).includes(root), false)
  assert.equal(sanitizeTeardownObservation(null, root), null)
})

test("a fixture git killed or unspawned names its status, signal, error and time", () => {
  const killed = fixtureGitFailure(["add", "--", "t"], { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stderr: "" }, 5012)
  assert.equal(killed, 'fixture git add failed: status=null signal=SIGTERM error=ETIMEDOUT elapsed=5012ms stderr=""')
  const refused = fixtureGitFailure(["commit"], { status: 128, signal: null, stderr: "fatal: unable to write\n" }, 40)
  assert.equal(refused, 'fixture git commit failed: status=128 signal=none error=none elapsed=40ms stderr="fatal: unable to write"')
})

test("fixture Git gives Desk's own calls the time Desk gave them", () => {
  assert.equal(gitTimeout({ timeout: 10_000 }), 10_000)
  assert.equal(gitTimeout({ timeout: 60_000 }), 60_000)
  assert.equal(gitTimeout({}), 30_000)
})
