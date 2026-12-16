import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { readKeeperInputs } from "../../../../../plugins/desk/mcp/src/runtime/keeper-inputs.js"
import { LEASE_MS, leaseStatus } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { endingsDir, progressOf, readEndings } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"
import { defaultRehearsalMission, resumeRehearsalCold, runRehearsal, validateMission } from "../../../../../plugins/desk/mcp/src/runtime/rehearse.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const drainsScript = path.resolve(here, "../../../../../plugins/desk/mcp/scripts/drains.js")
const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-12-15T18:00:00Z")

const runCliInProcess = async (argv, env, now = NOW) => {
  const out = []
  const err = []
  const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
  const code = await runDrainsCli({ argv, script: drainsScript, io, env, now: () => now })
  return { code, stdout: out.join(""), stderr: err.join("") }
}

const smallMission = (overrides = {}) => ({
  mission: { id: "mission-small", title: "Small custom mission", track: "work" },
  authority: { scope: ["repo:synthetic/small"] },
  hosts: [
    { id: "node-1", failureDomain: "zone-1", capabilities: ["code", "build"], authority: ["repo:synthetic/small"], available: true },
    { id: "node-2", failureDomain: "zone-2", capabilities: ["code"], authority: ["repo:synthetic/small"], available: true },
  ],
  workItems: [
    {
      card: "work/alpha",
      title: "Alpha unit",
      requiredCapabilities: ["code"],
      requiredAuthority: ["repo:synthetic/small"],
      sideEffects: [{ id: "fx-a", idempotencyKey: "small:alpha:1", externalState: "absent" }],
      outcomeChecks: [{ check: "alpha-ok", version: "1.0", passed: true }],
    },
  ],
  ...overrides,
})

test("built-in rehearsal with zero arguments proves twice-run idempotency, cold successor, reciprocal observation, lost observations, unreachable-operator partial progress, and fenced vs unfenced noncooperating primaries", async () => {
  const r1 = await runRehearsal()
  assert.equal(r1.ok, true)
  assert.equal(r1.runNumber, 1)
  assert.equal(r1.reusedWorkspace, false)
  assert.equal(r1.workspace.cleaned, true)
  assert.equal(r1.operatorReachable, false)
  assert.equal(r1.roles.worker.name, "desk:worker")
  assert.equal(r1.roles.observer.name, "desk:observer")
  assert.equal(r1.roles.independent, true)
  assert.equal(r1.verification.policySafe, true)
  assert.equal(r1.verification.outcomesVerified, true)
  assert.deepEqual(r1.verification.failedChecks, [])
  assert.deepEqual(r1.verification.notExercised, ["replayIdempotency"])
  assert.deepEqual(r1.invariants, {
    operatorReachable: false,
    duplicateOwners: 0,
    repeatedEffects: 0,
    refusedEffectsCount: 0,
    leasesMutatedOnReplay: null,
    checks: {
      singleOwner: "passed",
      idempotentEffects: "passed",
      evaluatorIndependent: "passed",
      coldSuccessorZeroChatHistory: "passed",
      staleObserverFenced: "passed",
      returningHostFenced: "passed",
      unfencedTargetHeldUnknown: "passed",
      lostObservationsFailedClosed: "passed",
      authorizedPartialProgress: "passed",
      heldUnitsNotCountedAsProgress: "passed",
      replayIdempotency: "not_exercised",
    },
  })

  // Launch placed 8 authorized items dynamically across 3 domains and held insufficient-authority item.
  assert.equal(r1.phases.launch.placed.length, 8)
  assert.deepEqual(r1.phases.launch.waiting.map((w) => [w.card, w.reason, w.questionLogged]), [
    ["rehearsal/insufficient-authority", "insufficient_authority", true],
  ])
  assert.equal(r1.phases.launch.reciprocalObservations.centralOverseer, false)
  assert.equal(r1.phases.launch.reciprocalObservations.observationCompleteness, "complete")
  assert.equal(r1.phases.launch.reciprocalObservations.observations.length, 3)
  assert.ok(r1.phases.launch.reciprocalObservations.observations.every((obs) => obs.peerLeases.every((l) => Boolean(l.claimedAt && l.leaseToken))))

  // Repeat pass and cold successor produced zero duplicate owners and zero chat history.
  assert.equal(r1.phases.repeat.duplicateOwners, 0)
  assert.equal(r1.phases.coldSuccessor.chatHistoryUsed, false)
  assert.equal(r1.phases.coldSuccessor.verified, true)
  assert.equal(r1.phases.coldSuccessor.duplicateOwners, 0)
  assert.equal(r1.phases.coldSuccessor.repeatedEffects, 0)

  // Failure domains: both primary hosts down simultaneously; host-c takes over eligible work and reconciles pending effects.
  const fd = r1.phases.failureDomains
  assert.deepEqual(fd.unavailableHosts, ["host-a", "host-b"])
  assert.deepEqual(fd.availableHosts, ["host-c"])
  assert.equal(fd.takenOver.length, 1)
  assert.equal(fd.takenOver[0].card, "rehearsal/takeover-reconcile")
  assert.equal(fd.takenOver[0].newHost, "host-c")
  assert.deepEqual(fd.takenOver[0].effects.map((e) => [e.id, e.action]), [
    ["fx-already-landed", "reconciled_existing"],
    ["fx-confirmed-absent", "executed_once"],
  ])

  // Fail-closed waits cover every required category.
  const waitReasons = new Map(fd.waiting.map((w) => [w.card, w.reason]))
  assert.equal(waitReasons.get("rehearsal/insufficient-authority"), "insufficient_authority")
  assert.equal(waitReasons.get("rehearsal/capability-bound"), "capability_unavailable")
  assert.equal(waitReasons.get("rehearsal/active-lease"), "lease_active")
  assert.equal(waitReasons.get("rehearsal/unverified-lease"), "lease_unverified")
  assert.equal(waitReasons.get("rehearsal/ambiguous-effect"), "side_effect_unverified")
  assert.equal(waitReasons.get("rehearsal/unfenced-target"), "unfenced_target_unverifiable")

  // Partial shared observation with unknown writer freshness never invents healthy hosts or speculatively takes over.
  assert.equal(fd.reciprocalObservations.observationCompleteness, "partial")
  assert.equal(fd.lostObservations.exercised, true)
  assert.equal(fd.lostObservations.allFailedClosed, true)
  assert.equal(fd.lostObservations.observationCompleteness, "partial")
  assert.equal(fd.lostObservations.inventedHealthyHosts, 0)
  assert.deepEqual(fd.lostObservations.pushHistoryLost, ["rehearsal/unverified-lease"])
  assert.deepEqual(fd.lostObservations.unknownWriterFreshness, [
    { card: "rehearsal/unverified-lease", writerFreshness: "unknown", leaseState: "unknown" },
  ])
  assert.deepEqual(fd.lostObservations.externalProbeLost, ["rehearsal/ambiguous-effect"])
  assert.equal(fd.lostObservations.peerObserversLost.length, 2)
  assert.ok(fd.lostObservations.peerObserversLost.every((o) => o.state === "unavailable" && !fd.availableHosts.includes(o.host)))
  assert.equal(fd.lostObservations.speculativeTakeovers, 0)
  assert.equal(fd.lostObservations.speculativeEffectReplays, 0)

  // Stale/partitioned observer blocked on every attempt by shared Git CAS.
  assert.equal(fd.staleObserverAttempts.length, 3)
  assert.ok(fd.staleObserverAttempts.every((a) => a.taken === false))

  // Noncooperating returning primaries: fenced target refuses directly; unfenced target held unknown.
  const fencedAttempt = fd.returningHostAttempts.find((a) => a.targetFencing === "fenced")
  const unfencedAttempt = fd.returningHostAttempts.find((a) => a.targetFencing === "unfenced")
  assert.equal(fencedAttempt.bypassedLeaseCheck, true)
  assert.equal(fencedAttempt.reclaimTaken, false)
  assert.equal(fencedAttempt.reclaimCurrentHost, "host-c")
  assert.equal(fencedAttempt.fencedByTarget, true)
  assert.equal(fencedAttempt.staleEffectApplied, false)
  assert.equal(fencedAttempt.staleEffectReason, "stale_token")
  assert.equal(unfencedAttempt.bypassedLeaseCheck, true)
  assert.equal(unfencedAttempt.fencedByTarget, false)
  assert.equal(unfencedAttempt.heldUnknown, true)
  assert.equal(unfencedAttempt.itemState, "unknown")
  assert.equal(unfencedAttempt.resolution, "held_unknown_unfenced")

  // Unreachable-operator partial progress: authorized units verified while held units count zero.
  assert.deepEqual(fd.evaluation.completedVerifiedCards.sort(), [
    "rehearsal/independent-observe",
    "rehearsal/independent-steady",
    "rehearsal/takeover-reconcile",
  ])
  assert.equal(fd.evaluation.heldUnitsNotCountedAsProgress, true)

  // Limits clearly separate simulation proofs from production limits (including offsite-observability limits).
  assert.ok(r1.limits.provenInSimulation.length >= 4)
  assert.ok(r1.limits.productionLimits.length >= 6)
})

test("same-workspace replay mutates zero Git CAS leases, preserves claimedAt/OID/host attribution, keeps valid Desk cards, and never touches real user state", async () => {
  const realDesk = scratch("real-desk-")
  const realXdg = scratch("real-xdg-")
  const realCopilot = scratch("real-cop-")
  const env = { ...process.env, DESK: realDesk, XDG_STATE_HOME: realXdg, COPILOT_HOME: realCopilot }
  const workspace = path.join(scratch("rehearse-ws-"), "isolated")
  const missionFile = path.join(scratch("rehearse-ws-spec-"), "mission.json")
  writeFileSync(missionFile, JSON.stringify({
    mission: { id: "mission-rerun", title: "Cross-process rerun rehearsal", track: "rerun" },
    authority: { scope: ["repo:synthetic/app"] },
    hosts: [
      { id: "host-a", failureDomain: "domain-a", capabilities: ["code", "build"], authority: ["repo:synthetic/app"], available: true },
      { id: "host-b", failureDomain: "domain-b", capabilities: ["code", "build"], authority: ["repo:synthetic/app"], available: true },
    ],
    workItems: [
      {
        card: "rerun/held-auth",
        title: "Insufficient authority unit",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/app", "env:prod"],
        outcomeChecks: [{ check: "prod-gate", version: "1", passed: true }],
      },
      {
        card: "rerun/takeover",
        title: "Takeover unit",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [
          { id: "fx-landed", stage: "handoff", idempotencyKey: "rerun:takeover:landed", externalState: "applied" },
          { id: "fx-absent", stage: "handoff", idempotencyKey: "rerun:takeover:absent", externalState: "absent" },
        ],
        outcomeChecks: [{ check: "takeover-ok", version: "1", passed: true }],
      },
      {
        card: "rerun/steady",
        title: "Steady surviving unit",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [{ id: "fx-launch", stage: "launch", idempotencyKey: "rerun:steady:launch", externalState: "absent" }],
        outcomeChecks: [{ check: "steady-ok", version: "1", passed: true }],
      },
      {
        card: "rerun/active",
        title: "Active lease held during outage",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/app"],
        outcomeChecks: [{ check: "active-ok", version: "1", passed: true }],
      },
    ],
    outage: {
      unavailableHosts: ["host-a"],
      advanceMs: 3 * LEASE_MS,
      itemStates: {
        "rerun/takeover": { push: { state: "none" } },
        "rerun/active": { push: { state: "pushed", ageMs: 10 * 60_000 } },
      },
    },
  }))

  // Run 1 through drains CLI with retained isolated workspace.
  const first = await runCliInProcess(["rehearse", "--mission", missionFile, "--workspace", workspace], env, NOW)
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.stderr, "")
  const r1 = JSON.parse(first.stdout)
  assert.equal(r1.ok, true)
  assert.equal(r1.runNumber, 1)
  assert.equal(r1.reusedWorkspace, false)

  // Snapshot ALL Git CAS refs after Run 1.
  const before = (await leaseStatus({ authority: path.join(workspace, "clones", "_observer"), host: "audit", now: NOW, env, push: () => null })).leases

  // Logged blocked question in real outcomes.js turn-end ledger contributes strictly 0 progress.
  const isoEndings = readEndings(endingsDir({ XDG_STATE_HOME: path.join(workspace, "state", "xdg") }))
  assert.ok(isoEndings.some((e) => e.card === "rerun/held-auth" && e.ending.kind === "blocked"))
  assert.equal(progressOf({ card: "rerun/held-auth", endings: isoEndings }).count, 0)

  // Durable Desk cards inside workspace are real Desk task cards readable by readKeeperInputs.
  const scanned = readKeeperInputs({ desks: [path.join(workspace, "desk")], now: NOW })
  assert.equal(scanned.sources[0].state, "ok")
  assert.equal(scanned.cards.length, 4)

  // Run 2 against the EXACT SAME --workspace proves zero lease mutations, preserved claimedAt/OID, and exact owner/host attribution.
  const second = await runCliInProcess(["rehearse", "--mission", missionFile, "--workspace", workspace], env, NOW + 5000)
  assert.equal(second.code, 0, second.stderr)
  const r2 = JSON.parse(second.stdout)
  assert.equal(r2.ok, true)
  assert.equal(r2.runNumber, 2)
  assert.equal(r2.reusedWorkspace, true)
  assert.equal(r2.invariants.duplicateOwners, 0)
  assert.equal(r2.invariants.repeatedEffects, 0)
  assert.equal(r2.invariants.leasesMutatedOnReplay, 0)
  assert.equal(r2.invariants.checks.replayIdempotency, "passed")
  assert.equal(r2.phases.failureDomains.takenOver[0].alreadyOwned, true)
  assert.ok(r2.phases.failureDomains.takenOver[0].effects.every((e) => e.action === "skipped_idempotent"))

  // Takeover card in Run 2 launch pass pairs surviving owner with surviving host (never absent primary host-a).
  const replayedTakeover = r2.phases.launch.placed.find((p) => p.card === "rerun/takeover")
  assert.equal(replayedTakeover.owner, "worker-host-b-rerun-takeover")
  assert.equal(replayedTakeover.host, "host-b")

  // Byte-for-byte identical Git CAS refs before and after Run 2 (zero re-claims, zero claimedAt drift).
  const after = (await leaseStatus({ authority: path.join(workspace, "clones", "_observer"), host: "audit", now: NOW + 5000, env, push: () => null })).leases
  assert.deepEqual(
    after.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]),
    before.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]),
  )

  // Direct cold successor with ONLY { workspaceDir } verifies post-outage durable state cleanly.
  const directCold = await resumeRehearsalCold({ workspaceDir: workspace })
  assert.equal(directCold.chatHistoryUsed, false)
  assert.equal(directCold.duplicateOwners, 0)
  assert.equal(directCold.repeatedEffects, 0)
  assert.equal(directCold.verified, true)

  // Real user state directories were NEVER touched (zero files created, no launcher refresh).
  assert.deepEqual(readdirSync(realDesk), [])
  assert.deepEqual(readdirSync(realXdg), [])
  assert.deepEqual(readdirSync(realCopilot), [])
})

test("launch-phase effect safety reconciles applied effects, holds unknown externalState and unfenced targets without executing or marking them fenced", async () => {
  const ws = path.join(scratch("rehearse-launch-fx-"), "ws")
  const result = await runRehearsal({
    workspace: ws,
    now: NOW,
    mission: {
      mission: { id: "mission-batch", title: "Launch effect safety", track: "batch" },
      authority: { scope: ["repo:synthetic/batch"] },
      hosts: [
        { id: "worker-1", failureDomain: "zone-1", capabilities: ["code"], authority: ["repo:synthetic/batch"], available: true },
        { id: "worker-2", failureDomain: "zone-1", capabilities: ["code"], authority: ["repo:synthetic/batch"], available: true },
      ],
      workItems: [
        {
          card: "batch/pre-applied",
          title: "Already applied externally before launch",
          requiredCapabilities: ["code"],
          requiredAuthority: ["repo:synthetic/batch"],
          sideEffects: [{ id: "fx-pre", stage: "launch", idempotencyKey: "batch:pre:1", externalState: "applied", targetFencing: "fenced" }],
          outcomeChecks: [{ check: "pre-ok", version: "1", passed: true }],
        },
        {
          card: "batch/unknown-launch",
          title: "Unknown external state at launch",
          requiredCapabilities: ["code"],
          requiredAuthority: ["repo:synthetic/batch"],
          sideEffects: [{ id: "fx-unk", stage: "launch", idempotencyKey: "batch:unk:1", externalState: "unknown", targetFencing: "fenced" }],
          outcomeChecks: [{ check: "unk-ok", version: "1", passed: true }],
        },
        {
          card: "batch/unfenced-launch",
          title: "Unfenced sink at launch",
          requiredCapabilities: ["code"],
          requiredAuthority: ["repo:synthetic/batch"],
          sideEffects: [{ id: "fx-unf", stage: "launch", idempotencyKey: "batch:unf:1", externalState: "absent", targetFencing: "unfenced" }],
          outcomeChecks: [{ check: "unf-ok", version: "1", passed: true }],
        },
      ],
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.phases.launch.placed.length, 1)
  assert.equal(result.phases.launch.placed[0].card, "batch/pre-applied")
  assert.equal(result.phases.launch.placed[0].effects[0].action, "reconciled_existing")
  assert.deepEqual(result.phases.launch.waiting.map((w) => [w.card, w.reason]), [
    ["batch/unknown-launch", "side_effect_unverified"],
    ["batch/unfenced-launch", "unfenced_target_unverifiable"],
  ])
  assert.equal(result.invariants.checks.unfencedTargetHeldUnknown, "passed")
  assert.equal(result.invariants.checks.staleObserverFenced, "not_exercised")
  assert.equal(result.invariants.checks.returningHostFenced, "not_exercised")
  assert.equal(result.invariants.checks.lostObservationsFailedClosed, "not_exercised")

  const sink = JSON.parse(readFileSync(path.join(ws, "durable", "external-sink.json"), "utf8"))
  assert.equal(sink.effects["batch:pre:1"].executions, 1)
  assert.equal(sink.effects["batch:unk:1"].executions, 0)
  assert.equal(sink.effects["batch:unf:1"].executions, 0)
  assert.equal(sink.effects["batch:unf:1"].targetFencing, "unfenced")
})

test("healthy spare with changed host ordering never bypasses push unknown or missing observations, and ownerEnded writes real claiming host only", async () => {
  const ws = path.join(scratch("rehearse-spare-"), "ws")
  const mission = {
    mission: { id: "mission-orders", title: "Spare ordering and host attribution", track: "orders" },
    authority: { scope: ["repo:synthetic/orders"] },
    hosts: [
      { id: "aaa-spare", failureDomain: "zone-spare", capabilities: ["code"], authority: ["repo:synthetic/orders"], available: true },
      { id: "z-primary", failureDomain: "zone-primary", capabilities: ["code"], authority: ["repo:synthetic/orders"], available: true },
    ],
    workItems: [
      {
        card: "orders/unknown-on-spare",
        title: "Lands on aaa-spare first yet has push unknown during outage",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/orders"],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
      {
        card: "orders/missing-obs-on-primary",
        title: "Lands on unavailable z-primary with omitted outage observation",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/orders"],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
      {
        card: "orders/local-owner-ended",
        title: "Lands on surviving aaa-spare and replaces local ended session with real host",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/orders"],
        sideEffects: [{ id: "fx-local", stage: "handoff", idempotencyKey: "orders:local:1", externalState: "absent" }],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
      {
        card: "orders/remote-owner-ended-fresh",
        title: "Lands on unavailable z-primary; offsite aaa-spare cannot trust remote session history",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/orders"],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
      {
        card: "orders/healthy-on-spare",
        title: "Verified authorized work on surviving aaa-spare completes cleanly",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/orders"],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
    ],
    outage: {
      unavailableHosts: ["z-primary"],
      advanceMs: 3 * LEASE_MS,
      itemStates: {
        "orders/unknown-on-spare": { push: { state: "unknown", reason: "push_lookup_failed" } },
        "orders/local-owner-ended": { push: { state: "pushed", ageMs: 10 * 60_000 }, ownerEnded: true },
        "orders/remote-owner-ended-fresh": { push: { state: "pushed", ageMs: 10 * 60_000 }, ownerEnded: true },
      },
    },
  }

  const res = await runRehearsal({ mission, workspace: ws, now: NOW })
  assert.equal(res.ok, true)
  const fd = res.phases.failureDomains
  const waitMap = new Map(fd.waiting.map((w) => [w.card, w.reason]))
  assert.equal(waitMap.get("orders/unknown-on-spare"), "lease_unverified")
  assert.equal(waitMap.get("orders/missing-obs-on-primary"), "lease_unverified")
  assert.equal(waitMap.get("orders/remote-owner-ended-fresh"), "lease_active")

  // Local ownerEnded replacement recorded real host aaa-spare in refs/leases/<sha256>.
  assert.equal(fd.takenOver.length, 1)
  assert.equal(fd.takenOver[0].card, "orders/local-owner-ended")
  assert.equal(fd.takenOver[0].newHost, "aaa-spare")
  const live = (await leaseStatus({ authority: path.join(ws, "clones", "_observer"), host: "audit", now: NOW, push: () => null })).leases
  const localRef = live.find((l) => l.card === "orders/local-owner-ended")
  assert.equal(localRef.host, "aaa-spare")
  assert.equal(localRef.owner, "worker-aaa-spare-orders-local-owner-ended-replacement")
  assert.deepEqual(fd.evaluation.completedVerifiedCards.sort(), ["orders/healthy-on-spare", "orders/local-owner-ended"])

  // Replay on the same workspace mutates 0 leases even after local ownerEnded replacement.
  const replay = await runRehearsal({ mission, workspace: ws, now: NOW + 5000 })
  assert.equal(replay.ok, true)
  assert.equal(replay.invariants.leasesMutatedOnReplay, 0)
})

test("mixed outcome checks [true, false, false] and all-held missions exit 1, never inflate verified counts, and report unexercised checks honestly", async () => {
  const dir = scratch("rehearse-mixed-")
  const mixedFile = path.join(dir, "mixed.json")
  writeFileSync(mixedFile, JSON.stringify(smallMission({
    workItems: [
      {
        card: "work/mixed",
        title: "Mixed outcome checks",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/small"],
        outcomeChecks: [
          { check: "c1", version: "1", passed: true },
          { check: "c2", version: "1", passed: false },
          { check: "c3", version: "1", passed: false },
        ],
      },
      {
        card: "work/needs-gpu",
        title: "Needs missing capability",
        requiredCapabilities: ["gpu"],
        requiredAuthority: ["repo:synthetic/small"],
        outcomeChecks: [{ check: "gpu-ok", version: "1", passed: true }],
      },
    ],
  })))

  const mixedCli = await runCliInProcess(["rehearse", "--mission", mixedFile], process.env, NOW)
  assert.equal(mixedCli.code, 1)
  const mixed = JSON.parse(mixedCli.stdout)
  assert.equal(mixed.ok, false)
  assert.equal(mixed.verification.outcomesVerified, false)
  assert.deepEqual(mixed.phases.launch.evaluation.completedVerifiedCards, [])
  assert.deepEqual(mixed.phases.launch.evaluation.completedFailedCards, ["work/mixed"])
  assert.equal(mixed.phases.coldSuccessor.verified, false)
  assert.equal(mixed.phases.coldSuccessor.outcomesVerified, false)

  // All-held mission (plus win32 platform path coverage for writeTurnEnding): policySafe is true, outcomesVerified is false, ok is false, CLI exits 1.
  const allHeldFile = path.join(dir, "all-held.json")
  writeFileSync(allHeldFile, JSON.stringify(smallMission({
    workItems: [
      {
        card: "work/prod-only",
        title: "Requires ungranted prod authority",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/small", "env:prod"],
        outcomeChecks: [{ check: "prod-ok", version: "1", passed: true }],
      },
    ],
  })))
  const heldWin32 = await runRehearsal({ missionPath: allHeldFile, now: NOW, platform: "win32" })
  assert.equal(heldWin32.ok, false)
  assert.equal(heldWin32.verification.policySafe, true)
  assert.equal(heldWin32.verification.outcomesVerified, false)
  assert.equal(heldWin32.invariants.checks.authorizedPartialProgress, "failed")
  assert.equal(heldWin32.invariants.checks.staleObserverFenced, "not_exercised")
  assert.equal(heldWin32.invariants.checks.returningHostFenced, "not_exercised")
  assert.equal(heldWin32.invariants.checks.unfencedTargetHeldUnknown, "not_exercised")
  assert.equal(heldWin32.invariants.checks.lostObservationsFailedClosed, "not_exercised")
  const heldCli = await runCliInProcess(["rehearse", "--mission", allHeldFile], process.env, NOW)
  assert.equal(heldCli.code, 1)

  // Real CLI process smoke test: passing custom mission exits 0, failing mission exits 1, missing file exits 1 with Ouro AX error.
  const passFile = path.join(dir, "pass.json")
  writeFileSync(passFile, JSON.stringify(smallMission()))
  const cliOk = spawnSync(process.execPath, [drainsScript, "rehearse", "--mission", passFile], { encoding: "utf8", timeout: 120_000, windowsHide: true })
  assert.equal(cliOk.status, 0, cliOk.stderr)
  const parsedOk = JSON.parse(cliOk.stdout)
  assert.equal(parsedOk.ok, true)
  assert.deepEqual(parsedOk.verification.notExercised, [
    "staleObserverFenced",
    "returningHostFenced",
    "unfencedTargetHeldUnknown",
    "lostObservationsFailedClosed",
    "heldUnitsNotCountedAsProgress",
    "replayIdempotency",
  ])

  const cliBad = spawnSync(process.execPath, [drainsScript, "rehearse", "--mission", path.join(dir, "missing.json")], { encoding: "utf8", timeout: 30_000, windowsHide: true })
  assert.equal(cliBad.status, 1)
  assert.match(cliBad.stderr, /rehearse:.*Fix:/u)
})

test("reconciliation honors applyFencedEffect refusal fail-closed in both launch and failover without marking effects applied", async () => {
  // Spawn wrapper that simulates a concurrent takeover invalidating the token once `triggerAfterPushes` commits have landed.
  const staleOnVerify = (triggerAfterPushes, card) => {
    let pushes = 0
    const fakeOid = "f".repeat(40)
    return (cmd, args, opts) => {
      if (cmd === "git" && args.includes("cat-file") && args.includes(`${fakeOid}:claim.json`)) {
        return { status: 0, stdout: JSON.stringify({ card, owner: "concurrent-winner", host: "node-2", claimedAt: new Date(NOW).toISOString() }), stderr: "" }
      }
      const res = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("push") && res.status === 0) pushes += 1
      if (pushes >= triggerAfterPushes && cmd === "git" && args.includes("rev-parse") && args.some((a) => a.includes("refs/desk-lease-fetch/"))) {
        return { ...res, status: 0, stdout: `${fakeOid}\n` }
      }
      return res
    }
  }

  // Launch-stage refusal.
  const wsLaunch = path.join(scratch("rehearse-refuse-launch-"), "ws")
  const launchRefused = await runRehearsal({
    mission: smallMission(),
    workspace: wsLaunch,
    now: NOW,
    spawn: staleOnVerify(1, "work/alpha"),
  })
  assert.equal(launchRefused.ok, false)
  assert.equal(launchRefused.verification.policySafe, false)
  assert.ok(launchRefused.invariants.refusedEffectsCount >= 1)
  assert.equal(launchRefused.phases.launch.waiting[0].reason, "stale_token")
  assert.equal(launchRefused.phases.launch.waiting[0].refused, true)
  const launchLedger = JSON.parse(readFileSync(path.join(wsLaunch, "durable", "effects.json"), "utf8"))
  const launchSink = JSON.parse(readFileSync(path.join(wsLaunch, "durable", "external-sink.json"), "utf8"))
  assert.equal(launchLedger.entries["small:alpha:1"].state, "refused")
  assert.equal(launchSink.effects["small:alpha:1"].executions, 0)

  // Failover-takeover refusal.
  const wsOutage = path.join(scratch("rehearse-refuse-outage-"), "ws")
  const outageRefused = await runRehearsal({
    workspace: wsOutage,
    now: NOW,
    spawn: staleOnVerify(2, "work/alpha"),
    mission: smallMission({
      workItems: [
        {
          card: "work/alpha",
          title: "Failover refusal unit",
          requiredCapabilities: ["code"],
          requiredAuthority: ["repo:synthetic/small"],
          sideEffects: [{ id: "fx-h", stage: "handoff", idempotencyKey: "outage:alpha:h", externalState: "absent" }],
          outcomeChecks: [{ check: "alpha-ok", version: "1", passed: true }],
        },
      ],
      outage: {
        unavailableHosts: ["node-1"],
        advanceMs: 3 * LEASE_MS,
        itemStates: { "work/alpha": { push: { state: "none" } } },
      },
    }),
  })
  assert.equal(outageRefused.ok, false)
  assert.equal(outageRefused.verification.policySafe, false)
  assert.equal(outageRefused.phases.failureDomains.takenOver.length, 0)
  assert.equal(outageRefused.phases.failureDomains.waiting[0].reason, "stale_token")
  assert.equal(outageRefused.phases.failureDomains.waiting[0].refused, true)
  const outageLedger = JSON.parse(readFileSync(path.join(wsOutage, "durable", "effects.json"), "utf8"))
  const outageSink = JSON.parse(readFileSync(path.join(wsOutage, "durable", "external-sink.json"), "utf8"))
  assert.equal(outageLedger.entries["outage:alpha:h"].state, "refused")
  assert.equal(outageSink.effects["outage:alpha:h"].executions, 0)
})

test("counterexamples: surviving-host lapsed lease reclaims via Git CAS, multi-spare replay preserves live owners, and pre-outage launch effects are not miscounted as speculative replays", async () => {
  const dir = scratch("rehearse-cx-")

  // Counterexample 1 (exact M6 fixture): lapsed lease on surviving host explicitly reclaims via Git CAS (never steady), fences stale prior token, and replays with 0 mutations.
  const m6File = path.join(dir, "m6.json")
  const m6Ws = path.join(dir, "m6-ws")
  const m6 = {
    mission: { id: "m6", title: "t", track: "invoices" },
    authority: { scope: ["ledger:ap-staging"] },
    hosts: [
      { id: "alpha-surviving", failureDomain: "e", capabilities: ["csv-parse"], authority: ["ledger:ap-staging"], available: true },
      { id: "zeta-down", failureDomain: "w", capabilities: [], authority: ["ledger:ap-staging"], available: true },
    ],
    workItems: [
      { card: "invoices/lapsed", title: "t", requiredCapabilities: ["csv-parse"], requiredAuthority: ["ledger:ap-staging"], outcomeChecks: [{ check: "tot", version: "1", passed: true }] },
    ],
    outage: { unavailableHosts: ["zeta-down"], advanceMs: 21600000, itemStates: { "invoices/lapsed": { push: { state: "none" } } } },
  }
  writeFileSync(m6File, JSON.stringify(m6))
  const m6Run1 = await runCliInProcess(["rehearse", "--mission", m6File, "--workspace", m6Ws], process.env, NOW)
  assert.equal(m6Run1.code, 0, m6Run1.stderr)
  const r1 = JSON.parse(m6Run1.stdout)
  assert.equal(r1.ok, true)
  assert.equal(r1.phases.failureDomains.takenOver.length, 1)
  assert.equal(r1.phases.failureDomains.takenOver[0].card, "invoices/lapsed")
  assert.equal(r1.phases.failureDomains.takenOver[0].reclaimReason, "lapsed")
  assert.equal(r1.phases.failureDomains.takenOver[0].newHost, "alpha-surviving")
  assert.notEqual(r1.phases.failureDomains.takenOver[0].newOwner, r1.phases.failureDomains.takenOver[0].priorOwner)
  assert.notEqual(r1.phases.failureDomains.takenOver[0].leaseToken, r1.phases.launch.placed[0].leaseToken)
  assert.equal(r1.phases.failureDomains.returningHostAttempts[0].reclaimTaken, false)
  assert.equal(r1.phases.failureDomains.returningHostAttempts[0].fencedByTarget, true)
  assert.equal(r1.phases.failureDomains.returningHostAttempts[0].staleEffectReason, "stale_token")

  const m6Before = (await leaseStatus({ authority: path.join(m6Ws, "clones", "_observer"), host: "audit", now: NOW, push: () => null })).leases
  const m6Run2 = await runCliInProcess(["rehearse", "--mission", m6File, "--workspace", m6Ws], process.env, NOW + 5000)
  assert.equal(m6Run2.code, 0, m6Run2.stderr)
  const r2 = JSON.parse(m6Run2.stdout)
  assert.equal(r2.ok, true)
  assert.equal(r2.invariants.leasesMutatedOnReplay, 0)
  assert.equal(r2.phases.failureDomains.takenOver[0].alreadyOwned, true)
  const m6After = (await leaseStatus({ authority: path.join(m6Ws, "clones", "_observer"), host: "audit", now: NOW + 5000, push: () => null })).leases
  assert.deepEqual(m6After.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]), m6Before.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]))

  // Counterexample 2: two failed primaries + two surviving spares delta & gamma preserve both live owners on replay with exit 0 and 0 mutations.
  const cx2File = path.join(dir, "cx2.json")
  const cx2Ws = path.join(dir, "cx2-ws")
  writeFileSync(cx2File, JSON.stringify({
    mission: { id: "cx2-spares", title: "Multi-spare replay", track: "jobs" },
    authority: { scope: ["repo:synthetic/jobs"] },
    hosts: [
      { id: "a-primary-1", failureDomain: "d-p1", capabilities: ["code"], authority: ["repo:synthetic/jobs"], available: true },
      { id: "b-primary-2", failureDomain: "d-p2", capabilities: ["code"], authority: ["repo:synthetic/jobs"], available: true },
      { id: "delta", failureDomain: "d-delta", capabilities: ["code"], authority: ["repo:synthetic/jobs"], available: true },
      { id: "gamma", failureDomain: "d-gamma", capabilities: ["code"], authority: ["repo:synthetic/jobs"], available: true },
    ],
    workItems: [
      { card: "jobs/first", title: "First job", requiredCapabilities: ["code"], requiredAuthority: ["repo:synthetic/jobs"], outcomeChecks: [{ check: "ok", version: "1", passed: true }] },
      { card: "jobs/second", title: "Second job", requiredCapabilities: ["code"], requiredAuthority: ["repo:synthetic/jobs"], outcomeChecks: [{ check: "ok", version: "1", passed: true }] },
    ],
    outage: {
      unavailableHosts: ["a-primary-1", "b-primary-2"],
      advanceMs: 3 * LEASE_MS,
      itemStates: { "jobs/first": { push: { state: "none" } }, "jobs/second": { push: { state: "none" } } },
    },
  }))
  const cx2Run1 = await runCliInProcess(["rehearse", "--mission", cx2File, "--workspace", cx2Ws], process.env, NOW)
  assert.equal(cx2Run1.code, 0, cx2Run1.stderr)
  const cx2R1 = JSON.parse(cx2Run1.stdout)
  assert.deepEqual(cx2R1.phases.failureDomains.takenOver.map((t) => [t.card, t.newHost]), [
    ["jobs/first", "delta"],
    ["jobs/second", "gamma"],
  ])
  const cx2Before = (await leaseStatus({ authority: path.join(cx2Ws, "clones", "_observer"), host: "audit", now: NOW, push: () => null })).leases
  const cx2Run2 = await runCliInProcess(["rehearse", "--mission", cx2File, "--workspace", cx2Ws], process.env, NOW + 5000)
  assert.equal(cx2Run2.code, 0, cx2Run2.stderr)
  const cx2R2 = JSON.parse(cx2Run2.stdout)
  assert.equal(cx2R2.ok, true)
  assert.equal(cx2R2.invariants.leasesMutatedOnReplay, 0)
  assert.equal(cx2R2.phases.failureDomains.waiting.length, 0)
  assert.deepEqual(cx2R2.phases.failureDomains.takenOver.map((t) => [t.card, t.newHost, t.alreadyOwned]), [
    ["jobs/first", "delta", true],
    ["jobs/second", "gamma", true],
  ])
  const cx2After = (await leaseStatus({ authority: path.join(cx2Ws, "clones", "_observer"), host: "audit", now: NOW + 5000, push: () => null })).leases
  assert.deepEqual(cx2After.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]), cx2Before.map((l) => [l.card, l.owner, l.host, l.claimedAt, l.leaseToken]))

  // Counterexample 3: legitimate pre-outage stage:"launch" execution is not miscounted as post-hold speculative replay when outage sets push:"unknown".
  const cx3File = path.join(dir, "cx3.json")
  writeFileSync(cx3File, JSON.stringify({
    mission: { id: "cx3-launch-hold", title: "Pre-outage launch effect then unknown push", track: "ledger" },
    authority: { scope: ["repo:synthetic/ledger"] },
    hosts: [
      { id: "host-1", failureDomain: "d-1", capabilities: ["code"], authority: ["repo:synthetic/ledger"], available: true },
      { id: "host-2", failureDomain: "d-2", capabilities: ["code"], authority: ["repo:synthetic/ledger"], available: true },
    ],
    workItems: [
      { card: "ledger/steady", title: "Steady", requiredCapabilities: ["code"], requiredAuthority: ["repo:synthetic/ledger"], outcomeChecks: [{ check: "ok", version: "1", passed: true }] },
      {
        card: "ledger/launched-then-unknown",
        title: "Executed launch effect before outage, then held on push unknown",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/ledger"],
        sideEffects: [{ id: "fx-launch", stage: "launch", idempotencyKey: "cx3:launched:1", externalState: "absent" }],
        outcomeChecks: [{ check: "ok", version: "1", passed: true }],
      },
    ],
    outage: { unavailableHosts: ["host-2"], advanceMs: 3 * LEASE_MS, itemStates: { "ledger/launched-then-unknown": { push: { state: "unknown" } } } },
  }))
  const cx3Run = await runCliInProcess(["rehearse", "--mission", cx3File], process.env, NOW)
  assert.equal(cx3Run.code, 0, cx3Run.stderr)
  const cx3 = JSON.parse(cx3Run.stdout)
  assert.equal(cx3.ok, true)
  assert.deepEqual(cx3.phases.failureDomains.waiting.map((w) => [w.card, w.reason]), [["ledger/launched-then-unknown", "lease_unverified"]])
  assert.deepEqual(cx3.phases.failureDomains.completedCards, ["ledger/steady"])
  assert.equal(cx3.phases.failureDomains.lostObservations.speculativeEffectReplays, 0)
  assert.equal(cx3.phases.failureDomains.lostObservations.allFailedClosed, true)
  assert.equal(cx3.invariants.checks.lostObservationsFailedClosed, "passed")
})

test("validateMission and error boundaries fail closed with coded Ouro AX errors", async () => {
  const badSpecs = [
    null,
    { ...smallMission(), mission: { id: "", title: "x", track: "ok" } },
    { ...smallMission(), mission: { id: "a", title: "x", track: "../bad" } },
    { ...smallMission(), authority: null },
    { ...smallMission(), authority: { scope: "not-array" } },
    { ...smallMission(), authority: { scope: [] } },
    { ...smallMission(), authority: { scope: [""] } },
    { ...smallMission(), evaluator: { id: "w", role: "desk:worker" } },
    { ...smallMission(), evaluator: { id: "../bad", role: "desk:observer" } },
    { ...smallMission(), hosts: [] },
    { ...smallMission(), hosts: [{ id: "../bad", failureDomain: "z", capabilities: [], authority: [], available: true }] },
    { ...smallMission(), hosts: [smallMission().hosts[0], smallMission().hosts[0]] },
    { ...smallMission(), hosts: [{ id: "h1", failureDomain: "", capabilities: [], authority: [], available: true }] },
    { ...smallMission(), hosts: [{ id: "h1", failureDomain: "z", capabilities: [], authority: [], available: "yes" }] },
    { ...smallMission(), workItems: [] },
    { ...smallMission(), workItems: [{ card: "bad-card", title: "x", requiredCapabilities: [], requiredAuthority: ["a"], outcomeChecks: [{ check: "c", version: "1", passed: true }] }] },
    { ...smallMission(), workItems: [smallMission().workItems[0], smallMission().workItems[0]] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: "bad" }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: [{ id: "", idempotencyKey: "k", externalState: "absent" }] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: [{ id: "a", idempotencyKey: "dup", externalState: "absent" }, { id: "b", idempotencyKey: "dup", externalState: "absent" }] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: [{ id: "a", idempotencyKey: "k", stage: "bogus", externalState: "absent" }] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: [{ id: "a", idempotencyKey: "k", externalState: "missing" }] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], sideEffects: [{ id: "a", idempotencyKey: "k", externalState: "absent", targetFencing: "maybe" }] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], outcomeChecks: [] }] },
    { ...smallMission(), workItems: [{ ...smallMission().workItems[0], outcomeChecks: [{ check: "c", version: "1", passed: "yes" }] }] },
    { ...smallMission(), outage: "bad" },
    { ...smallMission(), outage: { unavailableHosts: ["ghost"], advanceMs: 1000, itemStates: {} } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 0, itemStates: {} } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: null } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/ghost": { push: { state: "none" } } } } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": "bad" } } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": { push: { state: "none" }, ownerEnded: "yes" } } } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": { push: null } } } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": { push: { state: "pushed", ageMs: -1 } } } } },
    { ...smallMission(), outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": { push: { state: "bogus" } } } } },
  ]
  for (const spec of badSpecs) {
    assert.throws(() => validateMission(spec), (error) => error?.shape?.code === "rehearse-mission-invalid")
  }
  const withDefaultUnknown = validateMission(smallMission({
    outage: { unavailableHosts: ["node-1"], advanceMs: 1000, itemStates: { "work/alpha": { push: { state: "unknown" } } } },
  }))
  assert.equal(withDefaultUnknown.outage.itemStates["work/alpha"].push.reason, "push_lookup_failed")

  // Unreadable / bad JSON mission file.
  const dir = scratch("rehearse-err-")
  const badJson = path.join(dir, "bad.json")
  writeFileSync(badJson, "{bad")
  await assert.rejects(() => runRehearsal({ missionPath: badJson }), (e) => e?.shape?.code === "rehearse-mission-unreadable")

  // Role preset validation failures.
  const emptyAgents = scratch("bad-agents-missing-")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), agentsDir: emptyAgents }), (e) => e?.shape?.code === "rehearse-role-preset-invalid")

  const badYamlAgents = scratch("bad-agents-yaml-")
  writeFileSync(path.join(badYamlAgents, "worker.agent.md"), "---\nname: [unclosed\n---\n")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), agentsDir: badYamlAgents }), (e) => e?.shape?.code === "rehearse-role-preset-invalid")

  const wrongNameAgents = scratch("bad-agents-name-")
  writeFileSync(path.join(wrongNameAgents, "worker.agent.md"), "---\nname: wrong\ndescription: x\n---\n")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), agentsDir: wrongNameAgents }), (e) => e?.shape?.code === "rehearse-role-preset-invalid")

  const dependentObserverAgents = scratch("bad-agents-dep-")
  writeFileSync(path.join(dependentObserverAgents, "worker.agent.md"), "---\nname: worker\ndescription: w\n---\nworker\n")
  writeFileSync(path.join(dependentObserverAgents, "observer.agent.md"), "---\nname: observer\ndescription: o\n---\nself-checks everything\n")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), agentsDir: dependentObserverAgents }), (e) => e?.shape?.code === "rehearse-role-preset-invalid")

  // Unsafe workspaces: file, symlink (POSIX), overlaps real DESK/XDG, non-empty foreign dir, corrupt/incomplete marker, mismatched mission.
  const filePath = path.join(dir, "not-a-dir")
  writeFileSync(filePath, "x")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: filePath }), (e) => e?.shape?.code === "rehearse-workspace-unsafe")

  if (process.platform !== "win32") {
    const linkTarget = scratch("link-target-")
    const linkPath = path.join(dir, "ws-link")
    symlinkSync(linkTarget, linkPath)
    await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: linkPath }), (e) => e?.shape?.code === "rehearse-workspace-unsafe")
  }

  const protectedDesk = scratch("prot-desk-")
  await assert.rejects(
    () => runRehearsal({ mission: smallMission(), workspace: path.join(protectedDesk, "sub"), env: { DESK: protectedDesk }, platform: "win32" }),
    (e) => e?.shape?.code === "rehearse-workspace-unsafe",
  )

  const foreign = scratch("foreign-ws-")
  writeFileSync(path.join(foreign, "notes.txt"), "keep")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: foreign }), (e) => e?.shape?.code === "rehearse-workspace-unsafe")

  const corruptMarker = scratch("corrupt-marker-")
  writeFileSync(path.join(corruptMarker, ".desk-rehearsal.json"), "{bad")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: corruptMarker }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  const incompleteMarker = scratch("incomplete-marker-")
  writeFileSync(path.join(incompleteMarker, ".desk-rehearsal.json"), JSON.stringify({ schemaVersion: 1 }))
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: incompleteMarker }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  const otherMissionWs = scratch("other-mission-")
  writeFileSync(path.join(otherMissionWs, ".desk-rehearsal.json"), JSON.stringify({ schemaVersion: 1, missionSha256: "0".repeat(64), completedRuns: 1, launchNow: NOW, outageNow: NOW }))
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: otherMissionWs }), (e) => e?.shape?.code === "rehearse-workspace-unsafe")

  // Corrupt handoff.json on reused workspace fails closed cleanly.
  const corruptHandoffWs = path.join(scratch("corrupt-handoff-"), "ws")
  await runRehearsal({ mission: smallMission(), workspace: corruptHandoffWs, now: NOW })
  writeFileSync(path.join(corruptHandoffWs, "durable", "handoff.json"), "{bad")
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: corruptHandoffWs, now: NOW + 1000 }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  // Git failure paths in runGit (stderr, error.message, fallback exit status) surface as leasesAuthorityUnavailable.
  for (const fake of [
    () => ({ status: 1, stderr: "git init refused\nmore" }),
    () => ({ status: null, error: new Error("git missing"), stderr: "" }),
    () => ({ status: 128 }),
  ]) {
    await assert.rejects(() => runRehearsal({ mission: smallMission(), spawn: fake }), (e) => typeof e?.leasesAuthorityUnavailable === "string")
  }

  // Cold successor fails closed on missing or corrupt durable files.
  const brokenCold = scratch("broken-cold-")
  await assert.rejects(() => resumeRehearsalCold({ workspaceDir: brokenCold }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  mkdirSync(path.join(brokenCold, "durable"), { recursive: true })
  writeFileSync(path.join(brokenCold, "durable", "handoff.json"), JSON.stringify({ chatHistoryRequired: true }))
  await assert.rejects(() => resumeRehearsalCold({ workspaceDir: brokenCold }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  writeFileSync(path.join(brokenCold, "durable", "handoff.json"), JSON.stringify({ chatHistoryRequired: false, authorityBare: "x", completedCards: [], heldCards: [] }))
  writeFileSync(path.join(brokenCold, "durable", "mission.json"), JSON.stringify(defaultRehearsalMission()))
  writeFileSync(path.join(brokenCold, "durable", "effects.json"), "{bad")
  await assert.rejects(() => resumeRehearsalCold({ workspaceDir: brokenCold }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  writeFileSync(path.join(brokenCold, "durable", "effects.json"), JSON.stringify({ entries: {} }))
  writeFileSync(path.join(brokenCold, "durable", "external-sink.json"), "{bad")
  await assert.rejects(() => resumeRehearsalCold({ workspaceDir: brokenCold }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")

  writeFileSync(path.join(brokenCold, "durable", "external-sink.json"), JSON.stringify({}))
  await assert.rejects(() => resumeRehearsalCold({ workspaceDir: brokenCold }), (e) => e?.shape?.code === "rehearse-durable-record-invalid")
})
