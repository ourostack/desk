// Lease-backed wake.cutover producer on schedules: reads verified exclusive Git CAS lease transfers read-only,
// isolates unrelated schedules on the same predecessor, rejects user-supplied static cutovers, holds fail-closed
// on unverified or transferring leases with Shepherd-compatible decisions, and retains owed wakes across holds.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { initFencedDestination, publishFencedEffect, readDestinationEffects } from "../../../../../plugins/desk/mcp/src/runtime/fenced-destination.js"
import { acceptTransfer, claimCard, initiateTransfer, inspectLeaseTransfer, leasePaths, leaseRef } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { ackSchedule, parseScheduleConfig, pollSchedules, readScheduleStates, schedulePaths, scheduleStatusLines } from "../../../../../plugins/desk/mcp/src/runtime/schedules.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const SESSION_A = "aaaaaaaa-1111-4111-8111-111111111111"
const SESSION_B = "bbbbbbbb-2222-4222-8222-222222222222"
const SESSION_C = "cccccccc-3333-4333-8333-333333333333"
const NOW = Date.parse("2026-11-26T12:00:00Z")
const MIN = 60_000

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true }).toString("utf8").trim()

async function initAuthority() {
  const root = await mkTempRoot("desk-sched-cutover-")
  git(root, "init", "-q", "--bare", "origin.git")
  const clones = {}
  for (const name of ["a", "b", "c"]) {
    git(root, "clone", "-q", "origin.git", name)
    clones[name] = path.join(root, name)
  }
  const xdg = path.join(root, "xdg")
  const env = { ...process.env, XDG_STATE_HOME: xdg }
  const lPaths = leasePaths({ env })
  mkdirSync(path.dirname(lPaths.config), { recursive: true })
  writeFileSync(lPaths.config, JSON.stringify({ host: "host-a", repo: clones.a, peers: [] }))
  const sPaths = schedulePaths({ env })
  return { root, clones, xdg, env, lPaths, sPaths }
}

function writeKeepers(env, content) {
  const file = leasePaths({ env }).config
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
}

function pushRawRef(clone, ref, { content = null, fileName = "claim.json", parents = [] }) {
  let tree
  if (content === null) {
    const emptyBlob = spawnSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: "noop\n", encoding: "utf8", windowsHide: true }).stdout.trim()
    tree = spawnSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${emptyBlob}\t${fileName}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  } else {
    const blob = spawnSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf8", windowsHide: true }).stdout.trim()
    tree = spawnSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${blob}\t${fileName}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  }
  const parentFlags = parents.flatMap((p) => ["-p", p])
  const commit = git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, ...parentFlags, "-m", "raw")
  git(clone, "push", "-q", "--force", "origin", `${commit}:${ref}`)
  return commit
}

function cli(argv, extra = {}) {
  const out = []
  const err = []
  const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
  return runDrainsCli({ argv, script: SCRIPT, io, ...extra }).then((code) => ({ code, out: out.join(""), err: err.join("") }))
}

test("parseScheduleConfig validates optional lease.card and rejects all user-supplied cutover authority fields", () => {
  const valid = parseScheduleConfig(JSON.stringify({
    schedules: [{ name: "alpha", session: SESSION_A, prompt: "Check lanes.", everyMinutes: 45, lease: { card: " work/alpha " } }],
  }), "schedules.json")
  assert.deepEqual(valid[0].lease, { card: "work/alpha" })

  for (const rootField of ["cutover", "cutovers"]) {
    assert.throws(
      () => parseScheduleConfig(JSON.stringify({ [rootField]: [], schedules: [] }), "schedules.json"),
      new RegExp(`sets "${rootField}".*verified exclusive Git lease transfer`, "u"),
    )
  }

  for (const field of ["cutover", "cutovers", "from", "to", "confirmedAt", "transferredFrom", "leaseToken", "transferToken"]) {
    assert.throws(
      () => parseScheduleConfig(JSON.stringify({ schedules: [{ session: SESSION_A, prompt: "p", everyMinutes: 10, [field]: "x" }] }), "schedules.json"),
      new RegExp(`schedules\\[0\\] sets "${field}".*verified exclusive Git lease transfer`, "u"),
    )
  }

  for (const badLease of ["work/a", null, [], 42, true]) {
    assert.throws(
      () => parseScheduleConfig(JSON.stringify({ schedules: [{ session: SESSION_A, prompt: "p", everyMinutes: 10, lease: badLease }] }), "schedules.json"),
      /schedules\[0\]\.lease must be an object/u,
    )
  }

  for (const extra of [{ card: "work/a", repo: "/tmp/rogue" }, { card: "work/a", from: SESSION_A, to: SESSION_B }, { card: "work/a", confirmedAt: "2026-11-26T12:00:00Z" }]) {
    assert.throws(
      () => parseScheduleConfig(JSON.stringify({ schedules: [{ session: SESSION_A, prompt: "p", everyMinutes: 10, lease: extra }] }), "schedules.json"),
      /unsupported field\(s\).*only "card" is allowed/u,
    )
  }

  for (const badCard of [{}, { card: "" }, { card: "   " }, { card: 7 }]) {
    assert.throws(
      () => parseScheduleConfig(JSON.stringify({ schedules: [{ session: SESSION_A, prompt: "p", everyMinutes: 10, lease: badCard }] }), "schedules.json"),
      /schedules\[0\]\.lease\.card is not a lease card id/u,
    )
  }
})

test("verified Git lease transfer emits exact wake.cutover only for the bound schedule, isolating other schedules on the same predecessor", async () => {
  const { clones, env, sPaths } = await initAuthority()
  const takeA = await claimCard({ authority: clones.a, host: "host-a", card: "work/alpha", owner: SESSION_A, now: NOW, env, push: () => null })
  assert.equal(takeA.taken, true)
  const takeBeta = await claimCard({ authority: clones.a, host: "host-a", card: "work/beta", owner: SESSION_A, now: NOW, env, push: () => null })
  assert.equal(takeBeta.taken, true)

  const schedules = [
    { name: "alpha safety net", session: SESSION_A, prompt: "Alpha safety net.", everyMinutes: 45, lease: { card: "work/alpha" } },
    { name: "unrelated on same session", session: SESSION_A, prompt: "Unrelated check.", everyMinutes: 45 },
    { name: "beta safety net", session: SESSION_A, prompt: "Beta safety net.", everyMinutes: 45, lease: { card: "work/beta" } },
  ]
  writeFileSync(sPaths.config, JSON.stringify({ schedules }))

  // First poll seeds schedules; status shows lease binding before first due run.
  const seeded = await pollSchedules({ paths: sPaths, now: NOW, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(seeded.wakes, [])
  assert.deepEqual(seeded.decisions, [])
  assert.match(seeded.status[0], /schedule alpha safety net -> aaaaaaaa: every 45m, lease work\/alpha, never sent/u)

  // While predecessor SESSION_A still owns work/alpha, emit normal wake with NO cutover.
  const due1 = NOW + 45 * MIN
  const activePoll = await pollSchedules({ paths: sPaths, now: due1, ackCommand: ["node", "drains.js"], env })
  assert.equal(activePoll.wakes.length, 3)
  assert.deepEqual(activePoll.decisions, [])
  for (const wake of activePoll.wakes) {
    assert.equal("cutover" in wake, false)
    assert.equal(wake.session, SESSION_A)
    assert.equal(wake.seenAt, new Date(due1).toISOString())
    assert.equal(ackSchedule({ paths: sPaths, name: wake.name, wake: wake.id, now: due1 }).changed, true)
  }

  // Complete verified #2790/#2802 handoff ONLY on work/alpha: SESSION_A@host-a -> SESSION_B@host-b using real opt-in fenced destination.
  const alphaDest = initFencedDestination({ destination: path.join(path.dirname(clones.a), "alpha-dest.git"), authority: clones.a, card: "work/alpha", now: NOW, env }).destination
  const alphaWork = path.join(path.dirname(clones.a), "alpha-work")
  git(path.dirname(clones.a), "clone", "-q", alphaDest, "alpha-work")
  git(alphaWork, "config", "user.name", "sa")
  git(alphaWork, "config", "user.email", "sa@example.test")
  writeFileSync(path.join(alphaWork, "pr1.txt"), "pr:1\n")
  git(alphaWork, "add", "pr1.txt")
  git(alphaWork, "commit", "-q", "-m", "pr:1")
  assert.equal(publishFencedEffect({
    destination: alphaDest,
    clone: alphaWork,
    card: "work/alpha",
    owner: SESSION_A,
    host: "host-a",
    leaseToken: takeA.leaseToken,
    operationId: "pr:1",
    targetRef: "refs/heads/main",
    now: due1 + 5 * MIN,
    env,
  }).published, true)
  const handoffOpen = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/alpha",
    owner: SESSION_A,
    leaseToken: takeA.leaseToken,
    toOwner: SESSION_B,
    toHost: "host-b",
    now: due1 + 9 * MIN,
    env,
  })
  assert.equal(handoffOpen.initiated, true)
  const fxOld = (await readDestinationEffects({ destination: alphaDest, card: "work/alpha", operations: ["pr:1"], targetRef: "refs/heads/main", authority: clones.a, now: due1 + 9.5 * MIN, env })).effects
  const handoff = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/alpha",
    owner: SESSION_A,
    leaseToken: handoffOpen.transferToken,
    hostRelease: "released",
    oldEffects: fxOld,
    now: due1 + 10 * MIN,
    env,
  })
  assert.equal(handoff.initiated, true)
  assert.equal(handoff.state, "transferring")
  const fxNew = (await readDestinationEffects({ destination: alphaDest, card: "work/alpha", operations: ["pr:1"], targetRef: "refs/heads/main", authority: clones.b, now: due1 + 11 * MIN, env })).effects
  const accepted = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/alpha",
    owner: SESSION_B,
    transferToken: handoff.transferToken,
    newEffects: fxNew,
    now: due1 + 12 * MIN,
    env,
  })
  assert.equal(accepted.transferred, true)

  const due2 = due1 + 45 * MIN
  const cutoverPoll = await pollSchedules({ paths: sPaths, now: due2, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(cutoverPoll.decisions, [])
  assert.equal(cutoverPoll.wakes.length, 3)
  const byName = new Map(cutoverPoll.wakes.map((w) => [w.name, w]))

  const alphaWake = byName.get("alpha safety net")
  assert.equal(alphaWake.session, SESSION_A)
  assert.equal(alphaWake.replaces, "Alpha safety net.")
  assert.equal(alphaWake.seenAt, new Date(due2).toISOString())
  assert.deepEqual(alphaWake.cutover, {
    from: SESSION_A,
    to: SESSION_B,
    confirmedAt: accepted.transferredFrom.acceptedAt,
    schedule: "alpha safety net",
  })
  assert.match(cutoverPoll.status[0], /lease work\/alpha, .*cutover -> bbbbbbbb \(confirmed 2026-11-26T12:57:00\.000Z\)/u)

  // Both unrelated schedules targeting the SAME predecessor SESSION_A must have NO cutover.
  assert.equal("cutover" in byName.get("unrelated on same session"), false)
  assert.equal("cutover" in byName.get("beta safety net"), false)

  // Transferring work/alpha back to SESSION_A clears cutover and returns to normal wake.
  const backOpen = await initiateTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/alpha",
    owner: SESSION_B,
    leaseToken: accepted.leaseToken,
    toOwner: SESSION_A,
    toHost: "host-a",
    hostRelease: "released",
    oldEffects: [],
    now: due2 + MIN,
    env,
  })
  const backAcc = await acceptTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/alpha",
    owner: SESSION_A,
    transferToken: backOpen.transferToken,
    newEffects: [],
    now: due2 + 2 * MIN,
    env,
  })
  assert.equal(backAcc.transferred, true)
  const backPoll = await pollSchedules({ paths: sPaths, now: due2 + 3 * MIN, ackCommand: ["node", "drains.js"], env })
  const alphaBack = backPoll.wakes.find((w) => w.name === "alpha safety net")
  assert.equal("cutover" in alphaBack, false)
  assert.doesNotMatch(backPoll.status[0], /cutover ->/u)

  // Removing lease from config clears recorded lease metadata cleanly.
  writeFileSync(sPaths.config, JSON.stringify({ schedules: [{ name: "alpha safety net", session: SESSION_A, prompt: "Alpha safety net.", everyMinutes: 45 }] }))
  const unbound = await pollSchedules({ paths: sPaths, now: due2 + 4 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.doesNotMatch(unbound.status[0], /lease /u)
})

test("owed wakes retain seenAt and when output across transfer_held and transferring holds, deliver once after acceptance, and do not duplicate after ack", async () => {
  const { clones, env, sPaths } = await initAuthority()
  const take = await claimCard({ authority: clones.a, host: "host-a", card: "work/owed", owner: SESSION_A, now: NOW, env, push: () => null })

  // Phase 1a: incomplete handoff -> transfer_held.
  const opened = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/owed",
    owner: SESSION_A,
    leaseToken: take.leaseToken,
    toOwner: SESSION_B,
    toHost: "host-b",
    now: NOW + 10 * MIN,
    env,
  })
  assert.equal(opened.state, "transfer_held")

  let gateCalls = 0
  let gateExit = 1
  const fakeGate = async () => {
    gateCalls += 1
    return gateExit === 0 ? { exit: 0, stdout: "PR #99 needs merge\n", stderr: "" } : { exit: 1, stdout: "", stderr: "" }
  }

  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [{
      name: "owed safety net",
      session: SESSION_A,
      prompt: "Check owed work.",
      everyMinutes: 60,
      when: ["check"],
      whenEveryMinutes: 10,
      lease: { card: "work/owed" },
    }],
  }))

  await pollSchedules({ paths: sPaths, now: NOW, ackCommand: ["node", "drains.js"], env, gate: fakeGate })

  // At +10m: when gate skips quietly (exit 1) -> nothing owed, so NO wake and NO false held decision!
  const skipped = await pollSchedules({ paths: sPaths, now: NOW + 10 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.equal(gateCalls, 1)
  assert.deepEqual(skipped.wakes, [])
  assert.deepEqual(skipped.decisions, [])

  // At +20m: when gate triggers (exit 0) while card is transfer_held -> owed event captured and held!
  gateExit = 0
  const owedTime = NOW + 20 * MIN
  const held1 = await pollSchedules({ paths: sPaths, now: owedTime, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.equal(gateCalls, 2)
  assert.deepEqual(held1.wakes, [])
  assert.equal(held1.decisions.length, 1)
  assert.equal(held1.decisions[0].decision, "held")
  assert.equal(held1.decisions[0].session, SESSION_A)
  assert.equal(held1.decisions[0].seenAt, new Date(owedTime).toISOString())
  assert.equal(held1.decisions[0].code, "transfer_held")
  assert.ok(held1.decisions[0].reason.length <= 300, `transfer_held reason must fit Shepherd 300-char limit, got ${held1.decisions[0].reason.length}`)
  assert.match(held1.decisions[0].reason, new RegExp(`drains leases handoff --card work/owed --owner ${SESSION_A} --token ${opened.transferToken}`, "u"))
  assert.match(held1.status[0], /held \(transfer_held\):/u)

  // Even with multiple unfenced/unknown effects, deduplicated hold codes keep the full 40-hex token well within 300 chars.
  const multiHold = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/owed",
    owner: SESSION_A,
    leaseToken: opened.transferToken,
    oldEffects: [
      { key: "e1", destination: "sink:1", fencing: "unfenced", state: "unknown" },
      { key: "e2", destination: "sink:2", fencing: "unfenced", state: "unknown" },
    ],
    now: NOW + 21 * MIN,
    env,
  })
  assert.equal(multiHold.state, "transfer_held")
  const heldMulti = await pollSchedules({ paths: sPaths, now: NOW + 21 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.ok(heldMulti.decisions[0].reason.slice(0, 300).includes(`--token ${multiHold.transferToken}`))

  // Phase 1b: update to transferring (ready for acceptance) -> still held, when gate NOT re-run, seenAt preserved!
  const ready = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/owed",
    owner: SESSION_A,
    leaseToken: multiHold.transferToken,
    hostRelease: "released",
    oldEffects: [],
    now: NOW + 22 * MIN,
    env,
  })
  assert.equal(ready.state, "transferring")

  const held2 = await pollSchedules({ paths: sPaths, now: NOW + 25 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.equal(gateCalls, 2, "when gate must not rerun while owed wake is held")
  assert.deepEqual(held2.wakes, [])
  assert.equal(held2.decisions.length, 1)
  assert.equal(held2.decisions[0].code, "transferring")
  assert.equal(held2.decisions[0].seenAt, new Date(owedTime).toISOString())
  assert.ok(held2.decisions[0].reason.length <= 300, `transferring reason must fit Shepherd 300-char limit, got ${held2.decisions[0].reason.length}`)
  assert.match(held2.decisions[0].reason, new RegExp(`drains leases accept --card work/owed --owner ${SESSION_B} --token ${ready.transferToken}`, "u"))

  // Phase 2: successor accepts transfer -> very next poll delivers the ONE owed wake with original seenAt & Why now!
  const accepted = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/owed",
    owner: SESSION_B,
    transferToken: ready.transferToken,
    newEffects: [],
    now: NOW + 27 * MIN,
    env,
  })
  assert.equal(accepted.transferred, true)

  const delivered = await pollSchedules({ paths: sPaths, now: NOW + 30 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.equal(gateCalls, 2, "when gate must still not rerun when owed wake transitions from held to cutover")
  assert.deepEqual(delivered.decisions, [])
  assert.equal(delivered.wakes.length, 1)
  const [wake] = delivered.wakes
  assert.equal(wake.session, SESSION_A)
  assert.equal(wake.seenAt, new Date(owedTime).toISOString())
  assert.equal(wake.message, "Check owed work.\n\nWhy now: PR #99 needs merge")
  assert.equal(wake.replaces, "Check owed work.")
  assert.deepEqual(wake.cutover, {
    from: SESSION_A,
    to: SESSION_B,
    confirmedAt: accepted.transferredFrom.acceptedAt,
    schedule: "owed safety net",
  })

  // Failed delivery (--error) keeps owed wake and identical id + seenAt on retry.
  assert.equal(ackSchedule({ paths: sPaths, name: "owed safety net", wake: wake.id, error: "target busy", now: NOW + 31 * MIN }).changed, true)
  const retried = await pollSchedules({ paths: sPaths, now: NOW + 32 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.equal(retried.wakes.length, 1)
  assert.equal(retried.wakes[0].id, wake.id)
  assert.equal(retried.wakes[0].seenAt, new Date(owedTime).toISOString())

  // Stale wake id is ignored without dropping the current cutover wake.
  assert.equal(ackSchedule({ paths: sPaths, name: "owed safety net", wake: "0000000000000000", now: NOW + 33 * MIN }).changed, false)

  // Successful ack clears owed state and prevents duplicate delivery across repeated polls.
  assert.equal(ackSchedule({ paths: sPaths, name: "owed safety net", wake: wake.id, now: NOW + 33 * MIN }).changed, true)
  assert.equal(ackSchedule({ paths: sPaths, name: "owed safety net", wake: wake.id, now: NOW + 33 * MIN }).changed, false)
  const afterAck1 = await pollSchedules({ paths: sPaths, now: NOW + 35 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  const afterAck2 = await pollSchedules({ paths: sPaths, now: NOW + 80 * MIN, ackCommand: ["node", "drains.js"], env, gate: fakeGate })
  assert.deepEqual(afterAck1.wakes, [])
  assert.deepEqual(afterAck1.decisions, [])
  assert.deepEqual(afterAck2.wakes, [])
  assert.deepEqual(afterAck2.decisions, [])
})

test("inspectLeaseTransfer fails closed on missing, corrupt, unreachable, unconfigured, stale, multi-hop, and forged lease refs", async () => {
  const { clones, env } = await initAuthority()

  // 0. Blank card or expectedPredecessor fails closed as lease_input_invalid (never throws TypeError)
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "   ", expectedPredecessor: SESSION_A, now: NOW, env }).code, "lease_input_invalid")
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/x", expectedPredecessor: "   ", now: NOW, env }).code, "lease_input_invalid")

  // 1. Invalid keepers.json
  const badKeepersRoot = await mkTempRoot("desk-sched-bad-k-")
  const badKeepersEnv = { ...process.env, XDG_STATE_HOME: badKeepersRoot }
  writeKeepers(badKeepersEnv, "{broken")
  assert.equal(inspectLeaseTransfer({ card: "work/x", expectedPredecessor: SESSION_A, now: NOW, env: badKeepersEnv }).code, "keepers_config_invalid")

  // 2. Local mode (no keepers.json / no shared repo) and unconfigured multi-host (peers without repo)
  const localRoot = await mkTempRoot("desk-sched-local-")
  const localEnv = { ...process.env, XDG_STATE_HOME: localRoot }
  assert.equal(inspectLeaseTransfer({ card: "work/x", expectedPredecessor: SESSION_A, now: NOW, env: localEnv }).code, "lease_authority_required")
  writeKeepers(localEnv, { host: "host-a", peers: [{ host: "host-b", publicKey: "k" }] })
  assert.equal(inspectLeaseTransfer({ card: "work/x", expectedPredecessor: SESSION_A, now: NOW, env: localEnv }).code, "lease_authority_required")

  // 3. Unreachable Git authority
  const badRepoEnv = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-sched-unreach-") }
  writeKeepers(badRepoEnv, { host: "host-a", repo: path.join(clones.a, "does-not-exist"), peers: [] })
  assert.equal(inspectLeaseTransfer({ card: "work/x", expectedPredecessor: SESSION_A, now: NOW, env: badRepoEnv }).code, "lease_authority_unavailable")

  // 4. Missing ref on reachable shared Git authority (and default now parameter)
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/missing", expectedPredecessor: SESSION_A, env }).code, "lease_missing")

  // 5. Corrupt claim.json on ref (readGitCardClaim throws leasesAuthorityInvalid)
  pushRawRef(clones.a, leaseRef("work/corrupt-json"), { content: "not-json" })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/corrupt-json", expectedPredecessor: SESSION_A, now: NOW, env }).code, "lease_authority_invalid")

  // 6. Missing host or invalid/future claimedAt on claim
  pushRawRef(clones.a, leaseRef("work/bad-meta"), { content: JSON.stringify({ card: "work/bad-meta", owner: SESSION_A, claimedAt: new Date(NOW).toISOString() }) })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/bad-meta", expectedPredecessor: SESSION_A, now: NOW, env }).code, "lease_authority_invalid")
  pushRawRef(clones.a, leaseRef("work/future-claim"), { content: JSON.stringify({ card: "work/future-claim", owner: SESSION_A, host: "host-a", claimedAt: new Date(NOW + 5 * MIN).toISOString() }) })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/future-claim", expectedPredecessor: SESSION_A, now: NOW, env }).code, "lease_authority_invalid")
  pushRawRef(clones.a, leaseRef("work/no-claim-time"), { content: JSON.stringify({ card: "work/no-claim-time", owner: SESSION_A, host: "host-a" }) })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/no-claim-time", expectedPredecessor: SESSION_A, now: NOW, env }).code, "lease_authority_invalid")

  // 7. Corrupt transferredFrom when owner === expectedPredecessor (non-object or self-transfer)
  pushRawRef(clones.a, leaseRef("work/self-tf"), {
    content: JSON.stringify({ card: "work/self-tf", owner: SESSION_A, host: "host-a", claimedAt: new Date(NOW).toISOString(), transferredFrom: { fromOwner: SESSION_A } }),
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/self-tf", expectedPredecessor: SESSION_A, now: NOW, env }).code, "invalid_transfer_record")
  pushRawRef(clones.a, leaseRef("work/bad-tf-self"), {
    content: JSON.stringify({ card: "work/bad-tf-self", owner: SESSION_A, host: "host-a", claimedAt: new Date(NOW).toISOString(), transferredFrom: "nope" }),
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/bad-tf-self", expectedPredecessor: SESSION_A, now: NOW, env }).code, "invalid_transfer_record")

  // 8. Owner mismatch: owned by SESSION_B with no transferredFrom, OR case-variant of SESSION_A
  await claimCard({ authority: clones.b, host: "host-b", card: "work/taken", owner: SESSION_B, now: NOW, env, push: () => null })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/taken", expectedPredecessor: SESSION_A, now: NOW, env }).code, "owner_mismatch")
  const upperA = SESSION_A.toUpperCase()
  pushRawRef(clones.a, leaseRef("work/case-mismatch"), {
    content: JSON.stringify({ card: "work/case-mismatch", owner: upperA, host: "host-a", claimedAt: new Date(NOW).toISOString(), transferredFrom: { fromOwner: SESSION_A } }),
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: "work/case-mismatch", expectedPredecessor: SESSION_A, now: NOW, env }).code, "owner_mismatch")

  // 9. Multi-hop transfer (SESSION_A -> SESSION_B -> SESSION_C) holds as predecessor_mismatch for schedule on SESSION_A
  const t0 = (await claimCard({ authority: clones.a, host: "host-a", card: "work/multi", owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const t1 = (await initiateTransfer({ authority: clones.a, host: "host-a", card: "work/multi", owner: SESSION_A, leaseToken: t0, toOwner: SESSION_B, toHost: "host-b", hostRelease: "released", oldEffects: [], now: NOW + MIN, env })).transferToken
  const t2 = (await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/multi", owner: SESSION_B, transferToken: t1, newEffects: [], now: NOW + 2 * MIN, env })).leaseToken
  const t3 = (await initiateTransfer({ authority: clones.b, host: "host-b", card: "work/multi", owner: SESSION_B, leaseToken: t2, toOwner: SESSION_C, toHost: "host-c", hostRelease: "released", oldEffects: [], now: NOW + 3 * MIN, env })).transferToken
  await acceptTransfer({ authority: clones.c, host: "host-c", card: "work/multi", owner: SESSION_C, transferToken: t3, newEffects: [], now: NOW + 4 * MIN, env })
  const multiForA = inspectLeaseTransfer({ authority: clones.a, card: "work/multi", expectedPredecessor: SESSION_A, now: NOW + 5 * MIN, env })
  assert.equal(multiForA.state, "held")
  assert.equal(multiForA.code, "predecessor_mismatch")
  // Same card DOES verify single-hop for a schedule expecting SESSION_B -> SESSION_C!
  const multiForB = inspectLeaseTransfer({ authority: clones.a, card: "work/multi", expectedPredecessor: SESSION_B, now: NOW + 5 * MIN, env })
  assert.equal(multiForB.state, "cutover")
  assert.equal(multiForB.cutover.from, SESSION_B)
  assert.equal(multiForB.cutover.to, SESSION_C)

  // 10. Build a real valid transfer baseline (with real opt-in fenced destination) to mutate one field at a time for adversarial verification.
  const baseCard = "work/forge"
  const ref = leaseRef(baseCard)
  const validT0 = (await claimCard({ authority: clones.a, host: "host-a", card: baseCard, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const forgeDest = initFencedDestination({ destination: path.join(path.dirname(clones.a), "forge-dest.git"), authority: clones.a, card: baseCard, now: NOW, env }).destination
  const validOpen = (await initiateTransfer({ authority: clones.a, host: "host-a", card: baseCard, owner: SESSION_A, leaseToken: validT0, toOwner: SESSION_B, toHost: "host-b", now: NOW + 30_000, env })).transferToken
  const validFx = (await readDestinationEffects({ destination: forgeDest, card: baseCard, operations: ["k1"], authority: clones.a, now: NOW + 45_000, env })).effects
  const validT1 = (await initiateTransfer({ authority: clones.a, host: "host-a", card: baseCard, owner: SESSION_A, leaseToken: validOpen, hostRelease: "released", oldEffects: validFx, now: NOW + MIN, env })).transferToken
  const validNewFx = (await readDestinationEffects({ destination: forgeDest, card: baseCard, operations: ["k1"], authority: clones.b, now: NOW + MIN + 30_000, env })).effects
  const validAcc = await acceptTransfer({ authority: clones.b, host: "host-b", card: baseCard, owner: SESSION_B, transferToken: validT1, newEffects: validNewFx, now: NOW + 2 * MIN, env })
  assert.equal(validAcc.transferred, true)
  const validTf = validAcc.transferredFrom
  const baseClaim = { card: baseCard, owner: SESSION_B, host: "host-b", claimedAt: validTf.acceptedAt, transferredFrom: validTf }
  const checkForged = (claimObj, parents = [validT1], at = NOW + 5 * MIN) => {
    pushRawRef(clones.a, ref, { content: JSON.stringify(claimObj), parents })
    return inspectLeaseTransfer({ authority: clones.a, card: baseCard, expectedPredecessor: SESSION_A, now: at, env })
  }

  // Malformed transferredFrom (non-object, nested transferredFrom, missing fields, non-released hostRelease)
  assert.equal(checkForged({ ...baseClaim, transferredFrom: "bad" }).code, "invalid_transfer_record")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferredFrom: {} } }).code, "invalid_transfer_record")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, hostRelease: "incomplete" } }).code, "invalid_transfer_record")

  // Invalid/future/out-of-order timestamps & claimedAt mismatch
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, initiatedAt: 123 } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, acceptedAt: 123 } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, initiatedAt: "not-a-date" } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, acceptedAt: new Date(NOW + 20 * MIN).toISOString() } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, initiatedAt: new Date(NOW + 10 * MIN).toISOString() } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, initiatedAt: new Date(NOW + 3 * MIN).toISOString() } }).code, "invalid_transfer_timestamp")
  assert.equal(checkForged({ ...baseClaim, claimedAt: new Date(NOW + MIN).toISOString() }).code, "invalid_transfer_timestamp")

  // Malformed / unverified effects (including bare caller-supplied "fenced" without proof) and tampered fencingCoverage/reconciledEffects
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, oldEffects: "not-an-array" } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, oldEffects: [{ ...validFx[0], key: " k1 " }] } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, newEffects: [{ ...validNewFx[0], key: " k1 " }] } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, newEffects: [{ key: "k1", destination: forgeDest, fencing: "fenced", state: "absent" }] } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, newEffects: [{ key: "k1", destination: forgeDest, fencing: "unfenced", state: "absent" }] } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, reconciledEffects: [] } }).code, "unverified_transfer_effects")
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fencingCoverage: { ...validTf.fencingCoverage, allReportedDestinationsFenced: false } } }).code, "unverified_transfer_effects")

  // Git lineage forgery: root commit (0 parents), merge commit (2 parents), wrong parent oid
  assert.equal(checkForged(baseClaim, []).code, "unverified_transfer_lineage")
  assert.equal(checkForged(baseClaim, [validT1, validT0]).code, "unverified_transfer_lineage")
  assert.equal(checkForged(baseClaim, [validT0]).code, "unverified_transfer_lineage")

  // Parent commit missing claim.json, corrupt claim.json, non-transfer commit, transfer_held parent, scope mismatch
  const noClaimParent = pushRawRef(clones.a, ref, { content: null, fileName: "other.txt", parents: [validT0] })
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferToken: noClaimParent } }, [noClaimParent]).code, "unverified_transfer_lineage")

  const badJsonParent = pushRawRef(clones.a, ref, { content: "{bad", parents: [validT0] })
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferToken: badJsonParent } }, [badJsonParent]).code, "unverified_transfer_lineage")

  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferToken: validT0 } }, [validT0]).code, "unverified_transfer_lineage")

  const heldParent = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card: baseCard,
      owner: SESSION_A,
      host: "host-a",
      claimedAt: new Date(NOW).toISOString(),
      transfer: {
        fromOwner: SESSION_A,
        fromHost: "host-a",
        fromToken: validT0,
        toOwners: [SESSION_B],
        toHosts: ["host-b"],
        initiatedAt: validTf.initiatedAt,
        updatedAt: validTf.initiatedAt,
        hostRelease: "incomplete",
        oldEffects: validFx,
      },
    }),
    parents: [validT0],
  })
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferToken: heldParent } }, [heldParent]).code, "unverified_transfer_lineage")

  const wrongScopeParent = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card: baseCard,
      owner: SESSION_A,
      host: "host-a",
      claimedAt: new Date(NOW).toISOString(),
      transfer: {
        fromOwner: SESSION_A,
        fromHost: "host-a",
        fromToken: validT0,
        toOwners: [SESSION_C],
        toHosts: ["host-b"],
        initiatedAt: validTf.initiatedAt,
        updatedAt: validTf.initiatedAt,
        hostRelease: "released",
        oldEffects: validFx,
      },
    }),
    parents: [validT0],
  })
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, transferToken: wrongScopeParent } }, [wrongScopeParent]).code, "unverified_transfer_lineage")

  // fromToken lineage failures: invalid oid, non-ancestor, missing claim.json, corrupt claim.json, wrong owner/transferring fromClaim
  const unrelatedCommit = pushRawRef(clones.a, "refs/heads/unrelated", { content: JSON.stringify({ card: baseCard, owner: SESSION_A, host: "host-a" }), parents: [] })
  const makeParentForFrom = (fromTok, parents) => pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card: baseCard,
      owner: SESSION_A,
      host: "host-a",
      claimedAt: new Date(NOW).toISOString(),
      transfer: {
        fromOwner: SESSION_A,
        fromHost: "host-a",
        fromToken: fromTok,
        toOwners: [SESSION_B],
        toHosts: ["host-b"],
        initiatedAt: validTf.initiatedAt,
        updatedAt: validTf.initiatedAt,
        hostRelease: "released",
        oldEffects: validFx,
      },
    }),
    parents,
  })

  const pBadOid = makeParentForFrom("not-a-sha", [validT0])
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fromToken: "not-a-sha", transferToken: pBadOid } }, [pBadOid]).code, "unverified_transfer_lineage")

  const pNonAnc = makeParentForFrom(unrelatedCommit, [validT0])
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fromToken: unrelatedCommit, transferToken: pNonAnc } }, [pNonAnc]).code, "unverified_transfer_lineage")

  const fromNoClaim = pushRawRef(clones.a, ref, { content: null, fileName: "other.txt", parents: [] })
  const pFromNoClaim = makeParentForFrom(fromNoClaim, [fromNoClaim])
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fromToken: fromNoClaim, transferToken: pFromNoClaim } }, [pFromNoClaim]).code, "unverified_transfer_lineage")

  const fromBadJson = pushRawRef(clones.a, ref, { content: "{bad", parents: [] })
  const pFromBadJson = makeParentForFrom(fromBadJson, [fromBadJson])
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fromToken: fromBadJson, transferToken: pFromBadJson } }, [pFromBadJson]).code, "unverified_transfer_lineage")

  const fromWrongOwner = pushRawRef(clones.a, ref, { content: JSON.stringify({ card: baseCard, owner: SESSION_C, host: "host-a" }), parents: [] })
  const pFromWrongOwner = makeParentForFrom(fromWrongOwner, [fromWrongOwner])
  assert.equal(checkForged({ ...baseClaim, transferredFrom: { ...validTf, fromToken: fromWrongOwner, transferToken: pFromWrongOwner } }, [pFromWrongOwner]).code, "unverified_transfer_lineage")

  // Simulated rev-list failure via spawn seam
  pushRawRef(clones.a, ref, { content: JSON.stringify(baseClaim), parents: [validT1] })
  const revListFail = inspectLeaseTransfer({
    authority: clones.a,
    card: baseCard,
    expectedPredecessor: SESSION_A,
    now: NOW + 5 * MIN,
    env,
    spawn: (cmd, args, opts) => (args.includes("rev-list") ? { status: 1, stdout: "", stderr: "rev-list failed" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(revListFail.code, "unverified_transfer_lineage")
})

test("drains schedule poll, status, and ack work end to end through runDrainsCli with real Git leases handoff and accept", async () => {
  const { root, clones, env, sPaths } = await initAuthority()
  const fxFile = path.join(root, "effects.json")
  writeFileSync(fxFile, JSON.stringify([]))

  const keepersB = path.join(root, "keepers-b.json")
  writeFileSync(keepersB, JSON.stringify({ host: "host-b", repo: clones.b, peers: [] }))

  const taken = await cli(["leases", "take", "--card", "work/e2e", "--owner", SESSION_A], { now: () => NOW, env })
  assert.equal(taken.code, 0)
  const takeOut = JSON.parse(taken.out)

  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [
      { name: "e2e safety net", session: SESSION_A, prompt: "E2E safety net.", everyMinutes: 30, lease: { card: "work/e2e" } },
      { name: "e2e plain", session: SESSION_A, prompt: "Plain check.", everyMinutes: 30 },
    ],
  }))

  // Seed schedules
  assert.equal((await cli(["schedule", "poll"], { now: () => NOW, env })).code, 0)

  // Open handoff (transfer_held) -> schedule poll holds e2e safety net and still emits e2e plain!
  const opened = await cli([
    "leases", "handoff", "--card", "work/e2e", "--owner", SESSION_A, "--token", takeOut.leaseToken,
    "--to-owner", SESSION_B, "--to-host", "host-b",
  ], { now: () => NOW + 10 * MIN, env })
  assert.equal(opened.code, 0)
  const openOut = JSON.parse(opened.out)

  const heldPoll = await cli(["schedule", "poll"], { now: () => NOW + 30 * MIN, env })
  assert.equal(heldPoll.code, 0)
  const heldJson = JSON.parse(heldPoll.out)
  assert.equal(heldJson.wakes.length, 1)
  assert.equal(heldJson.wakes[0].name, "e2e plain")
  assert.equal("cutover" in heldJson.wakes[0], false)
  assert.equal(heldJson.decisions.length, 1)
  assert.equal(heldJson.decisions[0].decision, "held")
  assert.equal(heldJson.decisions[0].schedule, "e2e safety net")

  const statusHeld = await cli(["schedule", "status"], { now: () => NOW + 31 * MIN, env })
  assert.equal(statusHeld.code, 0)
  assert.match(JSON.parse(statusHeld.out).status.join("\n"), /held \(transfer_held\):/u)

  // Complete handoff -> accept on host-b -> schedule poll emits verified wake.cutover -> ack clears!
  const ready = await cli([
    "leases", "handoff", "--card", "work/e2e", "--owner", SESSION_A, "--token", openOut.transferToken,
    "--host-release", "released", "--effects", fxFile,
  ], { now: () => NOW + 32 * MIN, env })
  assert.equal(ready.code, 0)
  const readyOut = JSON.parse(ready.out)

  const accepted = await cli([
    "leases", "accept", "--card", "work/e2e", "--owner", SESSION_B, "--token", readyOut.transferToken,
    "--effects", fxFile, "--config", keepersB,
  ], { now: () => NOW + 33 * MIN, env })
  assert.equal(accepted.code, 0)
  const accOut = JSON.parse(accepted.out)

  const cutPoll = await cli(["schedule", "poll"], { now: () => NOW + 35 * MIN, env })
  assert.equal(cutPoll.code, 0)
  const cutJson = JSON.parse(cutPoll.out)
  const cutWake = cutJson.wakes.find((w) => w.name === "e2e safety net")
  assert.ok(cutWake)
  assert.equal(cutWake.session, SESSION_A)
  assert.equal(cutWake.seenAt, new Date(NOW + 30 * MIN).toISOString())
  assert.deepEqual(cutWake.cutover, {
    from: SESSION_A,
    to: SESSION_B,
    confirmedAt: accOut.transferredFrom.acceptedAt,
    schedule: "e2e safety net",
  })

  const statusCut = await cli(["schedule", "status"], { now: () => NOW + 36 * MIN, env })
  assert.equal(statusCut.code, 0)
  assert.match(JSON.parse(statusCut.out).status.join("\n"), /cutover -> bbbbbbbb/u)

  // Ack cutover wake and verify no duplicate on next poll.
  const acked = await cli(["schedule", "ack", "--name", "e2e safety net", "--wake", cutWake.id], { now: () => NOW + 36 * MIN, env })
  assert.equal(acked.code, 0)
  assert.equal(JSON.parse(acked.out).changed, true)
  const afterAck = await cli(["schedule", "poll"], { now: () => NOW + 40 * MIN, env })
  assert.equal(JSON.parse(afterAck.out).wakes.some((w) => w.name === "e2e safety net"), false)

  // Editing session, lease.card, or removing lease immediately hides stale lastCutover in status and poll.
  const statesAfterCut = readScheduleStates(sPaths.state)
  assert.doesNotMatch(
    scheduleStatusLines([{ name: "e2e safety net", session: SESSION_B, prompt: "E2E safety net.", everyMinutes: 30, lease: { card: "work/e2e" } }], statesAfterCut, NOW + 41 * MIN)[0],
    /cutover ->/u,
  )
  assert.doesNotMatch(
    scheduleStatusLines([{ name: "e2e safety net", session: SESSION_A, prompt: "E2E safety net.", everyMinutes: 30, lease: { card: "work/other" } }], statesAfterCut, NOW + 41 * MIN)[0],
    /cutover ->/u,
  )
  assert.doesNotMatch(
    scheduleStatusLines([{ name: "e2e safety net", session: SESSION_A, prompt: "E2E safety net.", everyMinutes: 30 }], statesAfterCut, NOW + 41 * MIN)[0],
    /cutover ->/u,
  )
  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [{ name: "e2e safety net", session: SESSION_B, prompt: "E2E safety net.", everyMinutes: 30, lease: { card: "work/e2e" } }],
  }))
  const migratedPoll = await pollSchedules({ paths: sPaths, now: NOW + 42 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.doesNotMatch(migratedPoll.status[0], /cutover ->/u)
})

test("a lease hold clears stale state.offered so delayed pre-handoff acks cannot drop the owed wake, and edits clear stale lastHold", async () => {
  const { clones, env, sPaths } = await initAuthority()
  const taken = await claimCard({ authority: clones.a, host: "host-a", card: "work/race", owner: SESSION_A, now: NOW, env, push: () => null })

  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [{ name: "race net", session: SESSION_A, prompt: "Race v1.", everyMinutes: 30, lease: { card: "work/race" } }],
  }))
  await pollSchedules({ paths: sPaths, now: NOW, ackCommand: ["node", "drains.js"], env })

  // 1. Pre-handoff poll offers wake1; delivery fails with --error so wake remains due.
  const pre = await pollSchedules({ paths: sPaths, now: NOW + 30 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.equal(pre.wakes.length, 1)
  const oldWakeId = pre.wakes[0].id
  assert.equal(ackSchedule({ paths: sPaths, name: "race net", wake: oldWakeId, error: "busy", now: NOW + 31 * MIN }).changed, true)

  // 2. Handoff opens (transfer_held) -> poll holds and clears stale state.offered.
  const opened = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/race",
    owner: SESSION_A,
    leaseToken: taken.leaseToken,
    toOwner: SESSION_B,
    toHost: "host-b",
    now: NOW + 32 * MIN,
    env,
  })
  const held = await pollSchedules({ paths: sPaths, now: NOW + 33 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(held.wakes, [])
  assert.equal(held.decisions[0].decision, "held")

  // 3. Stale ack for oldWakeId MUST be rejected (changed: false) so owed wake is NEVER dropped!
  assert.equal(ackSchedule({ paths: sPaths, name: "race net", wake: oldWakeId, now: NOW + 34 * MIN }).changed, false)

  // 4. Editing session or lease.card clears stale lastHold in scheduleStatusLines and pollSchedules (when not due or re-bound).
  const statesWhileHeld = readScheduleStates(sPaths.state)
  assert.doesNotMatch(
    scheduleStatusLines([{ name: "race net", session: SESSION_B, prompt: "Race v1.", everyMinutes: 30, lease: { card: "work/race" } }], statesWhileHeld, NOW + 34 * MIN)[0],
    /held \(/u,
  )
  assert.doesNotMatch(
    scheduleStatusLines([{ name: "race net", session: SESSION_A, prompt: "Race v1.", everyMinutes: 30, lease: { card: "work/other" } }], statesWhileHeld, NOW + 34 * MIN)[0],
    /held \(/u,
  )

  // 5. Complete handoff -> owed wake delivers ONCE with verified cutover and preserved original seenAt!
  const ready = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/race",
    owner: SESSION_A,
    leaseToken: opened.transferToken,
    hostRelease: "released",
    oldEffects: [],
    now: NOW + 35 * MIN,
    env,
  })
  await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/race",
    owner: SESSION_B,
    transferToken: ready.transferToken,
    newEffects: [],
    now: NOW + 36 * MIN,
    env,
  })
  const delivered = await pollSchedules({ paths: sPaths, now: NOW + 37 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.equal(delivered.wakes.length, 1)
  assert.equal(delivered.wakes[0].seenAt, new Date(NOW + 30 * MIN).toISOString())
  assert.equal(delivered.wakes[0].cutover.to, SESSION_B)
  assert.notEqual(delivered.wakes[0].id, oldWakeId)

  // Also test stale lastHold cleanup in pollSchedules when schedule.lease.card changes before next poll.
  const holdAgain = await initiateTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/race",
    owner: SESSION_B,
    leaseToken: (await inspectLeaseTransfer({ authority: clones.b, card: "work/race", expectedPredecessor: SESSION_B, now: NOW + 38 * MIN, env })).leaseToken,
    toOwner: SESSION_C,
    toHost: "host-c",
    now: NOW + 38 * MIN,
    env,
  })
  assert.equal(holdAgain.state, "transfer_held")
  await pollSchedules({ paths: sPaths, now: NOW + 39 * MIN, ackCommand: ["node", "drains.js"], env })
  // Now shift nextAt into the future via a separate unbound card and switch lease.card -> pollSchedules clears stale lastHold!
  const rawState = readScheduleStates(sPaths.state)
  rawState["race net"].nextAt = new Date(NOW + 120 * MIN).toISOString()
  writeFileSync(sPaths.state, JSON.stringify(rawState, null, 2))
  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [{ name: "race net", session: SESSION_A, prompt: "Race v1.", everyMinutes: 30, lease: { card: "work/other-card" } }],
  }))
  const clearedHold = await pollSchedules({ paths: sPaths, now: NOW + 40 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.doesNotMatch(clearedHold.status[0], /held \(/u)
})
