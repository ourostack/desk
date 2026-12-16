import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { readKeeperInputs } from "../../../../../plugins/desk/mcp/src/runtime/keeper-inputs.js"
import { LEASE_MS } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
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
  assert.deepEqual(r1.invariants, {
    operatorReachable: false,
    duplicateOwners: 0,
    repeatedEffects: 0,
    evaluatorIndependent: true,
    coldSuccessorZeroChatHistory: true,
    staleObserverFenced: true,
    returningHostFenced: true,
    unfencedTargetHeldUnknown: true,
    lostObservationsFailedClosed: true,
    authorizedPartialProgress: true,
    heldUnitsNotCountedAsProgress: true,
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

  // Partial shared observation with unknown writer freshness never invents healthy hosts or speculatively takes over, while safe independent authorized work still completes.
  assert.equal(fd.reciprocalObservations.observationCompleteness, "partial")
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

  // Limits clearly separate simulation proofs from production limits.
  assert.ok(r1.limits.provenInSimulation.length >= 4)
  assert.ok(r1.limits.productionLimits.length >= 3)
})

test("drains rehearse --workspace runs twice idempotently, preserves valid Desk cards and turn-end blocked records, supports direct cold resume, and never touches real user state", async () => {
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
      { id: "host-a", failureDomain: "domain-a", capabilities: ["code"], authority: ["repo:synthetic/app"], available: true },
      { id: "host-b", failureDomain: "domain-b", capabilities: ["code"], authority: ["repo:synthetic/app"], available: true },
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
        requiredCapabilities: ["code"],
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
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [{ id: "fx-launch", stage: "launch", idempotencyKey: "rerun:steady:launch", externalState: "absent" }],
        outcomeChecks: [{ check: "steady-ok", version: "1", passed: true }],
      },
    ],
    outage: {
      unavailableHosts: ["host-a"],
      advanceMs: 3 * LEASE_MS,
      itemStates: {
        "rerun/takeover": { push: { state: "none" } },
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

  // Logged blocked question in real outcomes.js turn-end ledger contributes strictly 0 progress.
  const isoEndings = readEndings(endingsDir({ XDG_STATE_HOME: path.join(workspace, "state", "xdg") }))
  assert.ok(isoEndings.some((e) => e.card === "rerun/held-auth" && e.ending.kind === "blocked"))
  assert.equal(progressOf({ card: "rerun/held-auth", endings: isoEndings }).count, 0)

  // Durable Desk cards inside workspace are real Desk task cards readable by readKeeperInputs.
  const scanned = readKeeperInputs({ desks: [path.join(workspace, "desk")], now: NOW })
  assert.equal(scanned.sources[0].state, "ok")
  assert.equal(scanned.cards.length, 3)

  // Run 2 against the EXACT SAME --workspace proves cross-process idempotency (0 duplicate owners, 0 repeated effects).
  const second = await runCliInProcess(["rehearse", "--mission", missionFile, "--workspace", workspace], env, NOW + 5000)
  assert.equal(second.code, 0, second.stderr)
  const r2 = JSON.parse(second.stdout)
  assert.equal(r2.ok, true)
  assert.equal(r2.runNumber, 2)
  assert.equal(r2.reusedWorkspace, true)
  assert.equal(r2.invariants.duplicateOwners, 0)
  assert.equal(r2.invariants.repeatedEffects, 0)
  assert.equal(r2.phases.failureDomains.takenOver[0].alreadyOwned, true)
  assert.ok(r2.phases.failureDomains.takenOver[0].effects.every((e) => e.action === "skipped_idempotent"))

  // Cold successor invoked directly with ONLY { workspaceDir } (zero chat history, zero in-memory mission).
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

test("custom generic missions work without fixed headcounts, handle ownerEnded takeover, unplaceable items, failing checks, win32 paths, and real CLI process invocation", async () => {
  const missionDir = scratch("rehearse-custom-")
  // 2-host custom mission without outage, with same-domain second host, unplaceable item, and failing outcome check -> ok: false.
  const noOutageFile = path.join(missionDir, "no-outage.json")
  writeFileSync(noOutageFile, JSON.stringify(smallMission({
    hosts: [
      { id: "h1", failureDomain: "zone-1", capabilities: ["code"], authority: ["repo:synthetic/small"], available: true },
      { id: "h2", failureDomain: "zone-1", capabilities: ["code"], authority: ["repo:synthetic/small"], available: true },
    ],
    workItems: [
      {
        card: "work/alpha",
        title: "Alpha failing check",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/small"],
        sideEffects: [{ id: "fx-1", idempotencyKey: "no-outage:alpha:1", externalState: "absent" }],
        outcomeChecks: [{ check: "alpha-ok", version: "1.0", passed: false }],
      },
      {
        card: "work/needs-gpu",
        title: "Needs missing capability",
        requiredCapabilities: ["gpu"],
        requiredAuthority: ["repo:synthetic/small"],
        outcomeChecks: [{ check: "gpu-ok", version: "1.0", passed: true }],
      },
      {
        card: "work/needs-prod",
        title: "Needs extra authority on win32",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/small", "env:prod"],
        outcomeChecks: [{ check: "prod-ok", version: "1.0", passed: true }],
      },
    ],
  })))
  const noOutage = await runRehearsal({ missionPath: noOutageFile, now: NOW, platform: "win32" })
  assert.equal(noOutage.ok, false)
  assert.equal(noOutage.workspace.cleaned, true)
  assert.equal(noOutage.phases.failureDomains, undefined)
  assert.deepEqual(noOutage.phases.launch.waiting.map((w) => w.reason), ["capability_unavailable", "insufficient_authority"])
  assert.equal(noOutage.invariants.duplicateOwners, 0)
  assert.equal(noOutage.invariants.repeatedEffects, 0)

  // Custom mission with ownerEnded: true proves verified ownerless takeover + real node CLI invocation.
  const ownerEndedFile = path.join(missionDir, "owner-ended.json")
  writeFileSync(ownerEndedFile, JSON.stringify(smallMission({
    workItems: [
      {
        card: "work/alpha",
        title: "Alpha owner ended",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/small"],
        sideEffects: [
          { id: "fx-handoff", stage: "handoff", idempotencyKey: "ended:alpha:1", externalState: "absent" },
        ],
        outcomeChecks: [{ check: "alpha-ok", version: "1.0", passed: true }],
      },
    ],
    hosts: [
      { id: "node-1", failureDomain: "zone-1", capabilities: ["code", "build"], authority: ["repo:synthetic/small"], available: true },
      { id: "node-2", failureDomain: "zone-2", capabilities: ["code", "build"], authority: ["repo:synthetic/small"], available: true },
    ],
    outage: {
      unavailableHosts: ["node-1"],
      advanceMs: 10 * 60_000,
      itemStates: {
        "work/alpha": { push: { state: "none" }, ownerEnded: true },
      },
    },
  })))
  const cliRun = spawnSync(process.execPath, [drainsScript, "rehearse", "--mission", ownerEndedFile], { encoding: "utf8", timeout: 120_000, windowsHide: true })
  assert.equal(cliRun.status, 0, cliRun.stderr)
  const parsed = JSON.parse(cliRun.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.phases.failureDomains.takenOver[0].card, "work/alpha")
  assert.equal(parsed.phases.failureDomains.takenOver[0].newHost, "node-2")

  // Real CLI invocation with missing mission file exits 1 with coded Ouro AX error on stderr.
  const cliBad = spawnSync(process.execPath, [drainsScript, "rehearse", "--mission", path.join(missionDir, "missing.json")], { encoding: "utf8", timeout: 30_000, windowsHide: true })
  assert.equal(cliBad.status, 1)
  assert.match(cliBad.stderr, /rehearse:.*Fix:/u)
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
  // Valid default unknown push evidence fills defaults cleanly.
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
  writeFileSync(path.join(otherMissionWs, ".desk-rehearsal.json"), JSON.stringify({ schemaVersion: 1, missionSha256: "0".repeat(64), completedRuns: 1, lastClockMs: NOW }))
  await assert.rejects(() => runRehearsal({ mission: smallMission(), workspace: otherMissionWs }), (e) => e?.shape?.code === "rehearse-workspace-unsafe")

  // Git failure paths in runGit (stderr, error.message, fallback exit status) surface as leasesAuthorityUnavailable -> CLI leases-authority-unavailable.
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
