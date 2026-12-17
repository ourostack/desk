// Verifiable abrupt-loss lease recovery (`drains leases recover`), Ed25519 Shepherd host-release receipt verification
// (`shepherd-ed25519-v1`), frozen `#2802` fenced-destination reconciliation, competing-successor OS-process races,
// crash-resumable `recovery_held` freezes, and lawful `A -> B -> C` schedule wake lineage preserving stale-hop refusal (#2803).
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, sign as signData } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import {
  SHEPHERD_PROVENANCE_SCHEME,
  SHEPHERD_RECEIPT_SCHEMA_VERSION,
  canonicalJson,
  loadTrustedPublicKey,
  loadTrustedPublicKeySet,
  readReceiptInput,
  verifyReceiptIntegrity,
  verifyShepherdAbruptReceipt,
} from "../../../../../plugins/desk/mcp/src/runtime/abrupt-recovery.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { initFencedDestination, publishFencedEffect, readDestinationEffects } from "../../../../../plugins/desk/mcp/src/runtime/fenced-destination.js"
import { readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import {
  acceptTransfer,
  assessLease,
  claimCard,
  initiateTransfer,
  inspectLeaseTransfer,
  leasePaths,
  leaseRef,
  leaseStatus,
  recoverAbruptLoss,
  verifyLease,
} from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { ackSchedule, pollSchedules, schedulePaths } from "../../../../../plugins/desk/mcp/src/runtime/schedules.js"

const LEASES_MODULE_URL = new URL("../../../../../plugins/desk/mcp/src/runtime/leases.js", import.meta.url).href
const DRAINS_SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const SESSION_A = "aaaaaaaa-1111-4111-8111-111111111111"
const SESSION_B = "bbbbbbbb-2222-4222-8222-222222222222"
const SESSION_C = "cccccccc-3333-4333-8333-333333333333"
const SESSION_C2 = "dddddddd-4444-4444-8444-444444444444"
const NOW = Date.parse("2026-12-16T12:00:00Z")
const MIN = 60_000

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex")
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true }).toString("utf8").trim()

function makeShepherdIdentity(dir) {
  const idDir = path.join(dir, "recovery-identity")
  mkdirSync(idDir, { recursive: true })
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })
  const privateKeyPath = path.join(idDir, "private.pem")
  const publicKeyPath = path.join(idDir, "public.pem")
  writeFileSync(privateKeyPath, pair.privateKey, { mode: 0o600 })
  writeFileSync(publicKeyPath, pair.publicKey, { mode: 0o644 })
  return {
    dir: idDir,
    privateKeyPath,
    publicKeyPath,
    privateKeyPem: pair.privateKey,
    publicKeyPem: pair.publicKey,
    keyId: sha256Hex(pair.publicKey),
  }
}

function signReceipt(payload, identity) {
  const canonical = canonicalJson(payload)
  const digest = sha256Hex(canonical)
  const signature = signData(null, Buffer.from(canonical, "utf8"), identity.privateKeyPem).toString("base64url")
  return {
    ...payload,
    provenance: {
      scheme: SHEPHERD_PROVENANCE_SCHEME,
      keyId: identity.keyId,
      digest,
      signature,
    },
  }
}

function buildAbruptPayload({
  card,
  leaseToken,
  sessionId = SESSION_B,
  host = "host-b",
  observedAt = new Date(NOW + 15 * MIN).toISOString(),
  processStartedAt = new Date(NOW + 5 * MIN).toISOString(),
  schedule,
  overrides = {},
}) {
  return {
    schemaVersion: SHEPHERD_RECEIPT_SCHEMA_VERSION,
    kind: "abrupt",
    sessionId,
    host,
    pid: 42424,
    processGroup: 42424,
    processStartedAt,
    processStartRaw: "Wed Dec 16 12:05:00 2026",
    descendantsChecked: true,
    descendantsGone: true,
    livePids: [],
    hostRelease: "released",
    loss: "verified",
    observedAt,
    reasonCode: "host-released",
    reason: "writer generation 42424 and all descendants exited after verified abrupt loss",
    card,
    leaseToken,
    ...(schedule !== undefined ? { schedule } : {}),
    ...overrides,
  }
}

async function initFixture(card, { targetRefs } = {}) {
  const root = await mkTempRoot("desk-abrupt-rec-")
  git(root, "init", "-q", "--bare", "authority.git")
  const authBare = path.join(root, "authority.git")
  const clones = {}
  for (const name of ["a", "b", "c", "c2"]) {
    git(root, "clone", "-q", authBare, name)
    clones[name] = path.join(root, name)
  }
  const destInfo = initFencedDestination({ destination: path.join(root, "dest.git"), authority: authBare, card, targetRefs, now: NOW })
  const work = {}
  for (const name of ["wa", "wb", "wc", "wc2"]) {
    git(root, "clone", "-q", destInfo.destination, name)
    const dir = path.join(root, name)
    git(dir, "config", "user.name", name)
    git(dir, "config", "user.email", `${name}@example.test`)
    work[name] = dir
  }
  const env = { ...process.env, COPILOT_HOME: path.join(root, "cop"), XDG_STATE_HOME: path.join(root, "xdg") }
  const lPaths = leasePaths({ env })
  const identity = makeShepherdIdentity(path.join(root, "shepherd-state"))
  mkdirSync(path.dirname(lPaths.config), { recursive: true })
  writeFileSync(lPaths.config, JSON.stringify({ host: "host-a", repo: clones.a, peers: [], recoveryPublicKeys: [identity.publicKeyPath] }))
  const sPaths = schedulePaths({ env })
  return { root, authBare, clones, dest: destInfo.destination, work, env, lPaths, sPaths, identity }
}

function makeCommit(cloneDir, file, body) {
  writeFileSync(path.join(cloneDir, file), body)
  git(cloneDir, "add", file)
  git(cloneDir, "commit", "-q", "-m", file)
  return git(cloneDir, "rev-parse", "HEAD")
}

function writeSession(copilotHome, id, event) {
  const dir = path.join(copilotHome, "session-state", id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`)
}

function pushRawRef(clone, ref, { content = null, fileName = "claim.json", parents = [] }) {
  if (parents.length > 0) {
    spawnSync("git", ["-C", clone, "fetch", "-q", "origin", `+${ref}:refs/test-tmp/parent-fetch`], { stdio: "pipe", windowsHide: true })
  }
  const data = content === null ? "noop\n" : content
  const blob = spawnSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: data, encoding: "utf8", windowsHide: true }).stdout.trim()
  const tree = spawnSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${blob}\t${fileName}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const parentFlags = parents.flatMap((p) => ["-p", p])
  const commit = git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, ...parentFlags, "-m", "raw")
  git(clone, "push", "-q", "--force", "origin", `${commit}:${ref}`)
  return commit
}

function cli(argv, extra = {}) {
  const out = []
  const err = []
  const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
  return runDrainsCli({ argv, script: DRAINS_SCRIPT, io, ...extra }).then((code) => ({ code, out: out.join(""), err: err.join("") }))
}

async function setupPlannedAB({ clones, authBare, dest, work, card, env, withOp = false }) {
  writeSession(env.COPILOT_HOME, SESSION_A, { type: "user.message", timestamp: new Date(NOW).toISOString() })
  writeSession(env.COPILOT_HOME, SESSION_B, { type: "user.message", timestamp: new Date(NOW + 2 * MIN).toISOString() })
  const takeA = await claimCard({ authority: clones.a, host: "host-a", card, owner: SESSION_A, repo: "o/r", branch: "work", now: NOW, env, push: () => null })
  assert.equal(takeA.taken, true)
  if (withOp) {
    makeCommit(work.wa, "op0.txt", "op0 by A\n")
    const pubA = publishFencedEffect({
      destination: dest,
      clone: work.wa,
      card,
      owner: SESSION_A,
      host: "host-a",
      leaseToken: takeA.leaseToken,
      operationId: "op-0",
      targetRef: "refs/heads/work",
      now: NOW + MIN,
      env,
    })
    assert.equal(pubA.published, true)
  }
  const openAB = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card,
    owner: SESSION_A,
    leaseToken: takeA.leaseToken,
    toOwner: SESSION_B,
    toHost: "host-b",
    now: NOW + 2 * MIN,
    env,
  })
  assert.equal(openAB.initiated, true)
  const ops = withOp ? ["op-0", "op-1"] : ["op-1"]
  const oldRb = await readDestinationEffects({ destination: dest, card, operations: ops, targetRef: "refs/heads/work", authority: authBare, now: NOW + 3 * MIN, env })
  assert.equal(oldRb.fenced, true)
  const readyAB = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card,
    owner: SESSION_A,
    leaseToken: openAB.transferToken,
    hostRelease: "released",
    oldEffects: oldRb.effects,
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(readyAB.state, "transferring")
  const newRb = await readDestinationEffects({ destination: dest, card, operations: ops, targetRef: "refs/heads/work", authority: authBare, now: NOW + 5 * MIN, env })
  const accAB = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card,
    owner: SESSION_B,
    transferToken: readyAB.transferToken,
    newEffects: newRb.effects,
    now: NOW + 6 * MIN,
    env,
  })
  assert.equal(accAB.transferred, true)
  return { takeA, openAB, readyAB, accAB }
}

test("scenario 1: planned A -> B, partial work op-1, abrupt loss of B, verified recovery by cold C, continuation op-2, stale-writer exclusion, idempotent retry, and single owed wake delivery", async () => {
  const card = "work/abrupt-e2e"
  const { root, authBare, clones, dest, work, env, sPaths, identity } = await initFixture(card)
  const { takeA, readyAB, accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env, withOp: true })
  const tokenB = accAB.leaseToken

  // Seed bound schedule on A, plus an unrelated schedule on A and a second schedule on a different card.
  await claimCard({ authority: clones.a, host: "host-a", card: "work/other", owner: SESSION_A, now: NOW, env, push: () => null })
  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [
      { name: "job safety net", session: SESSION_A, prompt: "Continue job work.", everyMinutes: 30, lease: { card } },
      { name: "unrelated on A", session: SESSION_A, prompt: "Unrelated check.", everyMinutes: 30 },
      { name: "other card on A", session: SESSION_A, prompt: "Other card check.", everyMinutes: 30, lease: { card: "work/other" } },
    ],
  }))
  await pollSchedules({ paths: sPaths, now: NOW, ackCommand: ["node", "drains.js"], env })

  // B pulls work from A, commits partial work op-1 (then loses reply / crashes abruptly with no session.shutdown).
  git(work.wb, "fetch", "-q", "origin", "refs/heads/work:refs/heads/work")
  git(work.wb, "checkout", "-q", "work")
  const op1Oid = makeCommit(work.wb, "op1.txt", "partial work op-1 by B\n")
  const pub1 = publishFencedEffect({
    destination: dest,
    clone: work.wb,
    card,
    owner: SESSION_B,
    host: "host-b",
    leaseToken: tokenB,
    operationId: "op-1",
    targetRef: "refs/heads/work",
    now: NOW + 10 * MIN,
    env,
  })
  assert.equal(pub1.published, true)

  // Plain drains leases take by C refuses because B is still held/unknown with no shutdown.
  const blockedTake = await claimCard({ authority: clones.c, host: "host-c", card, owner: SESSION_C, now: NOW + 14 * MIN, env, push: () => null })
  assert.equal(blockedTake.taken, false)

  // Owed wake becomes due at +30m while B is dead; Shepherd holds it / reports delivery failure so owedAt stays +30m.
  const owedAt = NOW + 30 * MIN
  const dueBeforeRecovery = await pollSchedules({ paths: sPaths, now: owedAt, ackCommand: ["node", "drains.js"], env })
  const wakeToDeadB = dueBeforeRecovery.wakes.find((w) => w.name === "job safety net")
  assert.equal(wakeToDeadB.cutover.to, SESSION_B)
  assert.equal(ackSchedule({ paths: sPaths, name: "job safety net", wake: wakeToDeadB.id, error: "cutover target B is stopped (killed)", now: owedAt + MIN }).changed, true)
  // Ack the two unrelated schedules so we watch only the owed job wake.
  for (const w of dueBeforeRecovery.wakes.filter((w) => w.name !== "job safety net")) {
    assert.equal(ackSchedule({ paths: sPaths, name: w.name, wake: w.id, now: owedAt + MIN }).changed, true)
  }

  // Shepherd emits an Ed25519-signed abrupt host-release receipt for B.
  const receipt = signReceipt(buildAbruptPayload({
    card,
    leaseToken: tokenB,
    sessionId: SESSION_B,
    host: "host-b",
    schedule: "job safety net",
    observedAt: new Date(NOW + 32 * MIN).toISOString(),
  }), identity)
  const receiptPath = path.join(root, "receipt-b.json")
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))

  // Cold successor C completes verifiable abrupt-loss recovery!
  const recovered = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-0", "op-1", "op-2"],
    targetRef: "refs/heads/work",
    schedule: "job safety net",
    now: NOW + 35 * MIN,
    env,
  })
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.owner, SESSION_C)
  assert.equal(recovered.host, "host-c")
  assert.equal(recovered.previousOwner, SESSION_B)
  assert.equal(recovered.previousHost, "host-b")
  assert.equal(recovered.previousToken, tokenB)
  assert.notEqual(recovered.leaseToken, tokenB)
  assert.notEqual(recovered.leaseToken, recovered.recoveryToken)
  assert.equal(recovered.fencingCoverage.allReportedDestinationsFenced, true)
  assert.deepEqual(recovered.lineage, {
    mode: "planned_handoff_then_abrupt_recovery",
    originOwner: SESSION_A,
    fromOwner: SESSION_B,
    toOwner: SESSION_C,
    hops: [SESSION_A, SESSION_B, SESSION_C],
    originToken: takeA.leaseToken,
    predecessorToken: tokenB,
    recoveryToken: recovered.recoveryToken,
    leaseToken: recovered.leaseToken,
  })
  const byOp = new Map(recovered.reconciledEffects.map((e) => [e.key, e]))
  assert.equal(byOp.get("op-0").disposition, "already_applied_do_not_replay")
  assert.equal(byOp.get("op-1").disposition, "already_applied_do_not_replay")
  assert.equal(byOp.get("op-1").ref, op1Oid)
  assert.equal(byOp.get("op-2").disposition, "confirmed_absent_safe_to_apply")

  // Idempotent lost-reply retry by C with exact same receipt succeeds cleanly without rotating token.
  const retryC = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-0", "op-1", "op-2"],
    targetRef: "refs/heads/work",
    schedule: "job safety net",
    now: NOW + 36 * MIN,
    env,
  })
  assert.equal(retryC.recovered, true)
  assert.equal(retryC.alreadyRecoveredByCaller, true)
  assert.equal(retryC.leaseToken, recovered.leaseToken)

  // Every prior token (A, AB, B, freeze) is rejected by verifyLease; only C's new token is valid.
  for (const stale of [takeA.leaseToken, readyAB.transferToken, tokenB, recovered.recoveryToken]) {
    const check = await verifyLease({ authority: clones.c, host: "host-c", card, owner: SESSION_C, leaseToken: stale, env })
    assert.equal(check.valid, false)
    assert.equal(check.reason, "stale_token")
  }
  const validC = await verifyLease({ authority: clones.c, host: "host-c", card, owner: SESSION_C, leaseToken: recovered.leaseToken, env })
  assert.equal(validC.valid, true)

  // Cold successor C adopts op-1 without replaying it and commits continuation op-2 under C's new leaseToken.
  git(work.wc, "fetch", "-q", "origin", "refs/heads/work:refs/heads/work")
  git(work.wc, "checkout", "-q", "work")
  assert.equal(git(work.wc, "rev-parse", "HEAD"), op1Oid)
  const op2Oid = makeCommit(work.wc, "op2.txt", "continuation op-2 by C\n")
  const pub2 = publishFencedEffect({
    destination: dest,
    clone: work.wc,
    card,
    owner: SESSION_C,
    host: "host-c",
    leaseToken: recovered.leaseToken,
    operationId: "op-2",
    targetRef: "refs/heads/work",
    now: NOW + 37 * MIN,
    env,
  })
  assert.equal(pub2.published, true)
  assert.equal(pub2.newTargetOid, op2Oid)

  // Stale writer B (even after git fetch with a brand-new op id!) is rejected atomically by dest.git with zero mutation.
  git(work.wb, "fetch", "-q", "origin", "refs/heads/work:refs/remotes/origin/work")
  git(work.wb, "reset", "--hard", "-q", "origin/work")
  makeCommit(work.wb, "stale.txt", "rogue stale write\n")
  const stalePush = publishFencedEffect({
    destination: dest,
    clone: work.wb,
    card,
    owner: SESSION_B,
    host: "host-b",
    leaseToken: tokenB,
    operationId: "op-stale-after-recovery",
    targetRef: "refs/heads/work",
    now: NOW + 38 * MIN,
    env,
  })
  assert.equal(stalePush.published, false)
  assert.equal(stalePush.reason, "stale_generation")
  assert.equal(git(dest, "rev-parse", "refs/heads/work"), op2Oid)

  // Next schedule poll emits the ONE owed wake with original seenAt and verified cutover A -> C (unrelated schedules isolated!).
  const afterRecoveryPoll = await pollSchedules({ paths: sPaths, now: NOW + 39 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(afterRecoveryPoll.decisions, [])
  assert.equal(afterRecoveryPoll.wakes.length, 1)
  const [cutWake] = afterRecoveryPoll.wakes
  assert.equal(cutWake.name, "job safety net")
  assert.equal(cutWake.session, SESSION_A)
  assert.equal(cutWake.seenAt, new Date(owedAt).toISOString())
  assert.notEqual(cutWake.id, wakeToDeadB.id)
  assert.deepEqual(cutWake.cutover, {
    from: SESSION_A,
    to: SESSION_C,
    confirmedAt: recovered.recoveredFrom.recoveredAt,
    schedule: "job safety net",
  })

  // Acking clears the owed wake and produces 0 duplicates on repeat polls.
  assert.equal(ackSchedule({ paths: sPaths, name: "job safety net", wake: cutWake.id, now: NOW + 40 * MIN }).changed, true)
  const repeatPoll = await pollSchedules({ paths: sPaths, now: NOW + 41 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(repeatPoll.wakes, [])
  assert.deepEqual(repeatPoll.decisions, [])

  // Unrelated schedules on A still emit with NO cutover when their next interval arrives.
  const nextCycle = await pollSchedules({ paths: sPaths, now: NOW + 75 * MIN, ackCommand: ["node", "drains.js"], env })
  const byName = new Map(nextCycle.wakes.map((w) => [w.name, w]))
  assert.equal(byName.get("job safety net").cutover.to, SESSION_C)
  assert.equal("cutover" in byName.get("unrelated on A"), false)
  assert.equal("cutover" in byName.get("other card on A"), false)

  // Inspecting the same card for a schedule already targeting B cuts over B -> C (with matching schedule + pinned key), and targeting C is active.
  const fromB = inspectLeaseTransfer({ authority: { repo: clones.a, recoveryPublicKeys: [identity.publicKeyPath] }, card, expectedPredecessor: SESSION_B, expectedSchedule: "job safety net", now: NOW + 40 * MIN, env })
  assert.equal(fromB.state, "cutover")
  assert.deepEqual(fromB.cutover, { from: SESSION_B, to: SESSION_C, confirmedAt: recovered.recoveredFrom.recoveredAt })
  const fromC = inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_C, now: NOW + 40 * MIN, env })
  assert.equal(fromC.state, "active")

  // leaseStatus surfaces recoveredFrom on C's claim.
  writeSession(env.COPILOT_HOME, SESSION_C, { type: "user.message", timestamp: new Date(NOW + 35 * MIN).toISOString() })
  const status = await leaseStatus({ authority: clones.c, host: "host-c", now: NOW + 40 * MIN, env, push: () => null })
  const entry = status.leases.find((l) => l.card === card)
  assert.equal(entry.state, "held")
  assert.equal(entry.owner, SESSION_C)
  assert.equal(entry.recoveredFrom.fromOwner, SESSION_B)
})

test("scenario 2: mandatory negative controls fail closed with zero ref mutation (including valid signature with hostRelease=released + loss=unknown)", async () => {
  const card = "work/neg-controls"
  const { root, authBare, clones, dest, work, env, identity } = await initFixture(card)
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const tokenB = accAB.leaseToken
  const refBefore = git(authBare, "rev-parse", leaseRef(card))

  const attempt = async (receiptObj, extra = {}) => {
    const res = await recoverAbruptLoss({
      authority: clones.c,
      host: "host-c",
      card,
      owner: SESSION_C,
      receipt: receiptObj,
      publicKeyPath: identity.publicKeyPath,
      destination: dest,
      operations: ["op-1"],
      now: NOW + 20 * MIN,
      env,
      ...extra,
    })
    assert.equal(res.recovered, false)
    assert.equal(git(authBare, "rev-parse", leaseRef(card)), refBefore, "failed recovery must never mutate refs/leases")
    return res
  }

  // 1. MANDATORY NEGATIVE CONTROL: Validly Ed25519-signed receipt with hostRelease="released" AND loss="unknown" (and every non-"verified" loss)!
  for (const badLoss of ["unknown", "stopped", "explicit-stop", "missing-heartbeat", "alive"]) {
    const signedBadLoss = signReceipt(buildAbruptPayload({
      card,
      leaseToken: tokenB,
      overrides: { hostRelease: "released", loss: badLoss, reasonCode: `test-${badLoss}` },
    }), identity)
    const r = await attempt(signedBadLoss)
    assert.equal(r.reason, "abrupt_loss_unverified", `loss=${badLoss} must fail closed even when validly signed with hostRelease=released`)
  }

  // 2. Validly signed receipt with non-"released" hostRelease ("incomplete", "unknown").
  for (const badRelease of ["incomplete", "unknown"]) {
    const r = await attempt(signReceipt(buildAbruptPayload({
      card,
      leaseToken: tokenB,
      overrides: { hostRelease: badRelease, loss: "alive", livePids: [42424], descendantsGone: false },
    }), identity))
    assert.equal(r.reason, "host_release_unverified")
  }

  // 3. Validly signed receipt with kind="planned".
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { kind: "planned", loss: "stopped" } }), identity))).reason, "receipt_kind_mismatch")

  // 4. Validly signed receipt with descendantsChecked=false, descendantsGone=false, or non-empty livePids.
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { descendantsChecked: false } }), identity))).reason, "descendants_not_released")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { descendantsGone: false } }), identity))).reason, "descendants_not_released")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { livePids: [999] } }), identity))).reason, "descendants_not_released")

  // 5. Validly signed receipt with missing pid or processStartedAt fails; processGroup: null (matching Shepherd CLI --pid without --pgid) is accepted structurally!
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { pid: null } }), identity))).reason, "writer_identity_unverified")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { processStartedAt: null } }), identity))).reason, "writer_identity_unverified")
  const nullPgidOk = verifyShepherdAbruptReceipt({
    receipt: signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { processGroup: null } }), identity),
    publicKeyPath: identity.publicKeyPath,
    expectedCard: card,
    expectedLeaseToken: tokenB,
    expectedSessionId: SESSION_B,
    expectedHost: "host-b",
    claimedAt: accAB.transferredFrom.acceptedAt,
    now: NOW + 20 * MIN,
  })
  assert.equal(nullPgidOk.ok, true)

  // 6. Validly signed receipt with future observedAt or pre-claim observedAt.
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 25 * MIN).toISOString() }), identity))).reason, "receipt_future_timestamp")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 1 * MIN).toISOString() }), identity))).reason, "receipt_pre_claim_timestamp")

  // 7. Scope / generation mismatches (wrong card, wrong leaseToken, wrong sessionId, wrong host, wrong schedule).
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card: "work/other", leaseToken: tokenB }), identity))).reason, "receipt_scope_mismatch")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: "a".repeat(40) }), identity))).reason, "receipt_scope_mismatch")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, sessionId: SESSION_A }), identity))).reason, "receipt_scope_mismatch")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, host: "host-a" }), identity))).reason, "receipt_scope_mismatch")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, schedule: "sched-a" }), identity), { schedule: "sched-b" })).reason, "receipt_scope_mismatch")
  // Schedule-pinned receipt CANNOT be bypassed by omitting --schedule!
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, schedule: "sched-a" }), identity), { schedule: undefined })).reason, "receipt_scope_mismatch")
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB }), identity), { schedule: "sched-b" })).reason, "receipt_scope_mismatch")

  // 8. Unsigned, caller-typed, tampered digest, tampered signature, wrong key, non-Ed25519 key, missing key.
  const validSigned = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB }), identity)
  const { provenance: _p, ...unsigned } = validSigned
  assert.equal((await attempt(unsigned)).reason, "receipt_untrusted")
  assert.equal((await attempt({ ...validSigned, provenance: { ...validSigned.provenance, extra: 1 } })).reason, "receipt_untrusted")
  assert.equal((await attempt({ ...validSigned, reason: "tampered after signing" })).reason, "receipt_tampered")
  assert.equal((await attempt({ ...validSigned, provenance: { ...validSigned.provenance, signature: "AAAA" } })).reason, "receipt_tampered")
  const flippedSig = Buffer.from(validSigned.provenance.signature, "base64url")
  flippedSig[0] ^= 0xff
  assert.equal((await attempt({ ...validSigned, provenance: { ...validSigned.provenance, signature: flippedSig.toString("base64url") } })).reason, "receipt_tampered")
  const rogueIdentity = makeShepherdIdentity(path.join(root, "rogue-state"))
  assert.equal((await attempt(signReceipt(buildAbruptPayload({ card, leaseToken: tokenB }), rogueIdentity))).reason, "receipt_untrusted")
  assert.equal((await attempt(validSigned, { publicKeyPath: undefined, publicKeyPem: undefined })).reason, "receipt_untrusted")
  assert.equal((await attempt(validSigned, { publicKeyPath: undefined, publicKeyPem: identity.publicKeyPem, owner: SESSION_B })).reason, "self_recovery_forbidden")

  // 9. Destination / effect readback failures BEFORE any freeze mutation.
  assert.equal((await attempt(validSigned, { destination: undefined, operations: undefined, effects: undefined })).reason, "missing_effect_readback")
  assert.equal((await attempt(validSigned, { destination: undefined, operations: undefined, effects: [{ key: "op-1", destination: dest, fencing: "fenced", state: "absent" }] })).reason, "unverified_destination_fencing")
  assert.equal((await attempt(validSigned, { destination: undefined, operations: undefined, effects: [{ key: "op-1", destination: dest, fencing: "unfenced", state: "absent" }] })).reason, "unfenced_destination")
  assert.equal((await attempt(validSigned, { destination: undefined, operations: undefined, effects: [{ key: "op-1", destination: dest, fencing: "unknown", state: "unknown" }] })).reason, "unknown_destination_fencing")
  // Plain bare Git destination (unfenced!)
  const plainBare = path.join(root, "plain.git")
  git(root, "init", "-q", "--bare", "plain.git")
  assert.equal((await attempt(validSigned, { destination: plainBare })).reason, "unfenced_destination")
  // Missing destination (unverified)
  assert.equal((await attempt(validSigned, { destination: path.join(root, "missing.git") })).reason, "unverified_destination_fencing")
  // Target ref outside destination's targetRefs
  const scopedDest = initFencedDestination({ destination: path.join(root, "scoped.git"), authority: authBare, card, targetRefs: ["refs/heads/only-this"], now: NOW }).destination
  assert.equal((await attempt(validSigned, { destination: scopedDest, targetRef: "refs/heads/other" })).reason, "unfenced_destination")

  // 10. Non-local authority remote (or no local bare authority) fails closed before freeze.
  const remoteClone = path.join(root, "remote-clone")
  git(root, "clone", "-q", authBare, "remote-clone")
  const fakeAuthRes = await attempt(validSigned, {
    authority: remoteClone,
    spawn: (cmd, args, opts) => {
      if (args.includes("remote") && args.includes("get-url")) return { status: 0, stdout: "https://github.com/example/repo.git\n", stderr: "" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(fakeAuthRes.reason, "unverified_destination_fencing")

  // 11. Timeout steal (+3h / +24h) and create-only allowTakeover:false stay strictly intact.
  const fakeTime = NOW + 24 * 60 * MIN
  // With active local session and no shutdown, even +3h cannot silently bypass when push lookup fails (unknown).
  const unknownPushTake = await claimCard({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    now: fakeTime,
    env,
    push: () => ({ state: "unknown", reason: "push_lookup_failed", detail: "offline" }),
  })
  assert.equal(unknownPushTake.taken, false)
  assert.equal(unknownPushTake.state, "unknown")
  // Create-only allowTakeover:false (used by drains launch) refuses even if lapsed/ownerless.
  const createOnlyTake = await claimCard({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    now: fakeTime,
    env,
    push: () => null,
    allowTakeover: false,
  })
  assert.equal(createOnlyTake.taken, false)
  assert.equal(git(authBare, "rev-parse", leaseRef(card)), refBefore)

  // 12. Even if a plain `take` occurs later (e.g. after a fake shutdown), it drops lineage so inspectLeaseTransfer holds as owner_mismatch!
  writeSession(env.COPILOT_HOME, SESSION_B, { type: "session.shutdown", timestamp: new Date(NOW + 21 * MIN).toISOString() })
  const plainTake = await claimCard({ authority: clones.b, host: "host-b", card, owner: SESSION_C, now: NOW + 22 * MIN, env, push: () => null })
  assert.equal(plainTake.taken, true)
  const lostLineage = inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, now: NOW + 23 * MIN, env })
  assert.equal(lostLineage.state, "held")
  assert.equal(lostLineage.code, "owner_mismatch")
})

test("scenario 3: competing cold successors C1 vs C2 OS-process race elects strictly one winner with zero split-brain", async () => {
  const card = "work/race-abrupt"
  const { root, authBare, clones, dest, work, env, identity } = await initFixture(card)
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const tokenB = accAB.leaseToken

  const receipt = signReceipt(buildAbruptPayload({
    card,
    leaseToken: tokenB,
    observedAt: new Date(NOW + 12 * MIN).toISOString(),
  }), identity)
  const receiptPath = path.join(root, "race-receipt.json")
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))

  const runWorker = (workerArgs) => new Promise((resolve, reject) => {
    const script = `
      import { recoverAbruptLoss } from ${JSON.stringify(LEASES_MODULE_URL)};
      const input = JSON.parse(process.env.ABRUPT_RACE_PAYLOAD);
      const res = await recoverAbruptLoss({ ...input, env: process.env });
      process.stdout.write(JSON.stringify(res));
    `
    execFile(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...env, ABRUPT_RACE_PAYLOAD: JSON.stringify(workerArgs) },
      timeout: 60_000,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`${error.message}\n${stderr}`))
      resolve(JSON.parse(stdout))
    })
  })

  const [r1, r2] = await Promise.all([
    runWorker({ authority: clones.c, host: "host-c", card, owner: SESSION_C, receipt: receiptPath, publicKeyPath: identity.publicKeyPath, destination: dest, operations: ["op-1"], now: NOW + 15 * MIN }),
    runWorker({ authority: clones.c2, host: "host-c2", card, owner: SESSION_C2, receipt: receiptPath, publicKeyPath: identity.publicKeyPath, destination: dest, operations: ["op-1"], now: NOW + 15 * MIN }),
  ])

  const winners = [r1, r2].filter((r) => r.recovered === true)
  const losers = [r1, r2].filter((r) => r.recovered === false)
  assert.equal(winners.length, 1, `expected strictly 1 winner, got ${JSON.stringify([r1, r2])}`)
  assert.equal(losers.length, 1)
  assert.ok(["recovery_conflict", "receipt_scope_mismatch"].includes(losers[0].reason), `unexpected loser reason: ${losers[0].reason}`)

  // Winner's token matches authoritative ref and allows publishing; loser has no valid lease.
  const winner = winners[0]
  assert.equal(git(authBare, "rev-parse", leaseRef(card)), winner.leaseToken)
  const winVerify = await verifyLease({ authority: clones.a, host: winner.host, card, owner: winner.owner, leaseToken: winner.leaseToken, env })
  assert.equal(winVerify.valid, true)
})

test("scenario 4: crash mid-recovery (durable recovery_held freeze) blocks takes/handoffs/writes/rivals and resumes cleanly for the winning successor", async () => {
  const card = "work/mid-freeze"
  const { root, authBare, clones, dest, work, env, identity } = await initFixture(card)
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const tokenB = accAB.leaseToken

  const receipt = signReceipt(buildAbruptPayload({
    card,
    leaseToken: tokenB,
    observedAt: new Date(NOW + 10 * MIN).toISOString(),
  }), identity)
  const receiptPath = path.join(root, "freeze-receipt.json")
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))

  // Simulate a crash right after Step 1 froze refs/leases (pushing the freeze commit directly via Step 1 failure on Step 2 readback, or creating the exact freeze commit).
  const freezeCommit = pushRawRef(clones.c, leaseRef(card), {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      repo: "o/r",
      branch: "work",
      recovery: {
        kind: "abrupt",
        fromOwner: SESSION_B,
        fromHost: "host-b",
        fromToken: tokenB,
        targetOwner: SESSION_C,
        targetHost: "host-c",
        initiatedAt: new Date(NOW + 12 * MIN).toISOString(),
        receipt,
      },
    }),
    parents: [tokenB],
  })

  // leaseStatus shows recovery_held even +24h later (never lapses or becomes ownerless).
  const status = await leaseStatus({ authority: clones.a, host: "host-a", now: NOW + 24 * 60 * MIN, env, push: () => null })
  const entry = status.leases.find((l) => l.card === card)
  assert.equal(entry.state, "recovery_held")
  assert.equal(entry.recovery.targetOwner, SESSION_C)
  assert.equal(entry.recovery.recoveryToken, freezeCommit)

  // plain take, handoff (both stale tokenB and freezeCommit), accept, verifyLease, and fenced publish are ALL rejected!
  const blockedTake = await claimCard({ authority: clones.c2, host: "host-c2", card, owner: SESSION_C2, now: NOW + 24 * 60 * MIN, env, push: () => null })
  assert.equal(blockedTake.taken, false)
  assert.equal(blockedTake.state, "recovery_held")
  assert.match(blockedTake.status[0], /drains leases recover/u)

  const staleHandoff = await initiateTransfer({ authority: clones.b, host: "host-b", card, owner: SESSION_B, leaseToken: tokenB, toOwner: SESSION_C, toHost: "host-c", now: NOW + 13 * MIN, env })
  assert.equal(staleHandoff.initiated, false)
  assert.equal(staleHandoff.reason, "stale_token")
  assert.equal(staleHandoff.state, "recovery_held")

  const freezeHandoff = await initiateTransfer({ authority: clones.b, host: "host-b", card, owner: SESSION_B, leaseToken: freezeCommit, toOwner: SESSION_C, toHost: "host-c", now: NOW + 13 * MIN, env })
  assert.equal(freezeHandoff.initiated, false)
  assert.equal(freezeHandoff.reason, "recovery_in_progress")

  const blockedAccept = await acceptTransfer({ authority: clones.c, host: "host-c", card, owner: SESSION_C, transferToken: freezeCommit, newEffects: [], now: NOW + 13 * MIN, env })
  assert.equal(blockedAccept.transferred, false)
  assert.equal(blockedAccept.reason, "no_active_transfer")

  assert.equal((await verifyLease({ authority: clones.b, host: "host-b", card, owner: SESSION_B, leaseToken: tokenB, env })).reason, "stale_token")
  assert.equal((await verifyLease({ authority: clones.b, host: "host-b", card, owner: SESSION_B, leaseToken: freezeCommit, env })).reason, "recovery_in_progress")

  // Destination hook rejects pushes under BOTH tokenB and freezeCommit!
  makeCommit(work.wb, "during-freeze.txt", "blocked\n")
  const pubStale = publishFencedEffect({ destination: dest, clone: work.wb, card, owner: SESSION_B, host: "host-b", leaseToken: tokenB, operationId: "op-f1", targetRef: "refs/heads/work", now: NOW + 13 * MIN, env })
  assert.equal(pubStale.published, false)
  assert.equal(pubStale.reason, "recovery_in_progress")
  const pubFreeze = publishFencedEffect({ destination: dest, clone: work.wb, card, owner: SESSION_B, host: "host-b", leaseToken: freezeCommit, operationId: "op-f2", targetRef: "refs/heads/work", now: NOW + 13 * MIN, env })
  assert.equal(pubFreeze.published, false)
  assert.equal(pubFreeze.reason, "recovery_in_progress")

  // inspectLeaseTransfer holds cleanly with reason <= 300 chars.
  const heldSchedule = inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, now: NOW + 13 * MIN, env })
  assert.equal(heldSchedule.state, "held")
  assert.equal(heldSchedule.code, "recovery_held")
  assert.ok(heldSchedule.reason.length <= 250)

  // Rival C2 cannot steal C's in-progress freeze!
  const rivalResume = await recoverAbruptLoss({
    authority: clones.c2,
    host: "host-c2",
    card,
    owner: SESSION_C2,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(rivalResume.recovered, false)
  assert.equal(rivalResume.reason, "recovery_conflict")
  assert.equal(rivalResume.targetOwner, SESSION_C)

  // C resuming with bad receipt or different receipt digest holds cleanly!
  const badRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: { ...receipt, reason: "tampered" },
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(badRes.recovered, false)
  assert.equal(badRes.reason, "receipt_tampered")

  const otherReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 11 * MIN).toISOString() }), identity)
  const diffDigestRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: otherReceipt,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(diffDigestRes.recovered, false)
  assert.equal(diffDigestRes.reason, "receipt_scope_mismatch")

  // C resuming with missing effects, unfenced destination, or bad effects holds cleanly without finalizing!
  const missingFxRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(missingFxRes.recovered, false)
  assert.equal(missingFxRes.reason, "missing_effect_readback")

  const plainBare = path.join(root, "plain-resume.git")
  git(root, "init", "-q", "--bare", "plain-resume.git")
  const unfencedRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    destination: plainBare,
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(unfencedRes.recovered, false)
  assert.equal(unfencedRes.reason, "unfenced_destination")

  const missingDestRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    destination: path.join(root, "gone.git"),
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(missingDestRes.recovered, false)
  assert.equal(missingDestRes.reason, "unverified_destination_fencing")

  const badFxRes = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    effects: [{ key: "op-1", destination: dest, fencing: "fenced", state: "absent" }],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(badFxRes.recovered, false)
  assert.equal(badFxRes.reason, "unverified_destination_fencing")

  // Pre-computed frozen readback taken while frozen at freezeCommit can finalize via --effects when resuming!
  const rbAtFreeze = await readDestinationEffects({ destination: dest, card, operations: ["op-1"], targetRef: "refs/heads/work", authority: authBare, now: NOW + 13 * MIN, env })
  assert.equal(rbAtFreeze.fenced, true)
  assert.equal(rbAtFreeze.fenceStatus, "frozen")

  // Corrupt receipt.json blob inside an otherwise-intact fenced destination produces fencing="unknown" -> holds fail-closed after freeze!
  const corruptBlobCard = "work/corrupt-blob-resume"
  const corruptDest = initFencedDestination({ destination: path.join(root, "corrupt-dest.git"), authority: authBare, card: corruptBlobCard, now: NOW }).destination
  const corruptWork = path.join(root, "corrupt-work")
  git(root, "clone", "-q", corruptDest, "corrupt-work")
  git(corruptWork, "config", "user.name", "w")
  git(corruptWork, "config", "user.email", "w@example.test")
  const cbTok = (await claimCard({ authority: clones.b, host: "host-b", card: corruptBlobCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  makeCommit(corruptWork, "f.txt", "hello\n")
  assert.equal(publishFencedEffect({ destination: corruptDest, clone: corruptWork, card: corruptBlobCard, owner: SESSION_B, host: "host-b", leaseToken: cbTok, operationId: "op-bad-ref", targetRef: "refs/heads/other", now: NOW + MIN, env }).published, true)
  const cbReceipt = signReceipt(buildAbruptPayload({ card: corruptBlobCard, leaseToken: cbTok, observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  // Asking readback for targetRef "refs/heads/work" when op-bad-ref was committed to "refs/heads/other" marks receiptValid=false -> fencing="unknown", state="unknown" -> holds after freeze!
  const cbHold = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card: corruptBlobCard,
    owner: SESSION_C,
    receipt: cbReceipt,
    publicKeyPath: identity.publicKeyPath,
    destination: corruptDest,
    operations: "op-bad-ref",
    targetRef: "refs/heads/work",
    now: NOW + 3 * MIN,
    env,
  })
  assert.equal(cbHold.recovered, false)
  assert.equal(cbHold.reason, "unknown_destination_fencing")

  // Finalize freezeCommit via pre-computed frozen effects (tests resume with --effects and missing revision on freeze)!
  const resumedByFx = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptPath,
    publicKeyPath: identity.publicKeyPath,
    effects: rbAtFreeze.effects,
    now: NOW + 14 * MIN,
    env,
  })
  assert.equal(resumedByFx.recovered, true)
  assert.equal(resumedByFx.recoveryToken, freezeCommit)
  assert.equal(resumedByFx.owner, SESSION_C)

  // Retry on already-recovered claim with invalid receipt, wrong receipt for fromToken, and orphan fromToken fall through cleanly!
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card, owner: SESSION_C, receipt: null, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 15 * MIN, env })).reason, "self_recovery_forbidden")
  const badIdemReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 11 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card, owner: SESSION_C, receipt: badIdemReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 15 * MIN, env })).reason, "self_recovery_forbidden")
  const missingFromCard = "work/idem-orphan"
  const fakePrev = "c".repeat(40)
  const fakePrevReceipt = signReceipt(buildAbruptPayload({ card: missingFromCard, leaseToken: fakePrev, observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  pushRawRef(clones.c, leaseRef(missingFromCard), {
    content: JSON.stringify({
      card: missingFromCard,
      owner: SESSION_C,
      host: "host-c",
      claimedAt: new Date(NOW + 3 * MIN).toISOString(),
      recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: fakePrev, recoveryToken: "d".repeat(40), receipt: fakePrevReceipt },
    }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: missingFromCard, owner: SESSION_C, receipt: fakePrevReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 4 * MIN, env })).reason, "self_recovery_forbidden")
})

test("scenario 5: lineage boundaries, stale second-hop refusal, and adversarial recoveredFrom / recovery ref forgery", async () => {
  const card = "work/lineage-forge"
  const { root, authBare, clones, dest, work, env, identity } = await initFixture(card)

  // 1. Deliberate stale second planned hop A -> B (planned) -> C (planned) stays held as predecessor_mismatch!
  const cardMulti = "work/stale-hop2"
  const t0 = (await claimCard({ authority: clones.a, host: "host-a", card: cardMulti, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const t1 = (await initiateTransfer({ authority: clones.a, host: "host-a", card: cardMulti, owner: SESSION_A, leaseToken: t0, toOwner: SESSION_B, toHost: "host-b", hostRelease: "released", oldEffects: [], now: NOW + MIN, env })).transferToken
  const t2 = (await acceptTransfer({ authority: clones.b, host: "host-b", card: cardMulti, owner: SESSION_B, transferToken: t1, newEffects: [], now: NOW + 2 * MIN, env })).leaseToken
  const t3 = (await initiateTransfer({ authority: clones.b, host: "host-b", card: cardMulti, owner: SESSION_B, leaseToken: t2, toOwner: SESSION_C, toHost: "host-c", hostRelease: "released", oldEffects: [], now: NOW + 3 * MIN, env })).transferToken
  await acceptTransfer({ authority: clones.c, host: "host-c", card: cardMulti, owner: SESSION_C, transferToken: t3, newEffects: [], now: NOW + 4 * MIN, env })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: cardMulti, expectedPredecessor: SESSION_A, now: NOW + 5 * MIN, env }).code, "predecessor_mismatch")

  // 2. Two consecutive abrupt recoveries A -> B (abrupt) -> C (abrupt): schedule on B cuts over to C, schedule on A holds predecessor_mismatch!
  const card2Abrupt = "work/two-abrupt"
  const a0 = (await claimCard({ authority: clones.a, host: "host-a", card: card2Abrupt, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const rAB = signReceipt(buildAbruptPayload({ card: card2Abrupt, leaseToken: a0, sessionId: SESSION_A, host: "host-a", observedAt: new Date(NOW + MIN).toISOString() }), identity)
  const recB = await recoverAbruptLoss({ authority: clones.b, host: "host-b", card: card2Abrupt, owner: SESSION_B, receipt: rAB, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })
  assert.equal(recB.recovered, true)
  assert.equal(recB.lineage.mode, "abrupt_recovery")
  const rBC = signReceipt(buildAbruptPayload({ card: card2Abrupt, leaseToken: recB.leaseToken, sessionId: SESSION_B, host: "host-b", observedAt: new Date(NOW + 3 * MIN).toISOString() }), identity)
  const recC = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: card2Abrupt, owner: SESSION_C, receipt: rBC, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 4 * MIN, env })
  assert.equal(recC.recovered, true)
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: card2Abrupt, expectedPredecessor: SESSION_B, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 5 * MIN, env }).state, "cutover")
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: card2Abrupt, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 5 * MIN, env }).code, "predecessor_mismatch")

  // 3. Abrupt then planned (A -> B abrupt -> C planned): schedule on A holds predecessor_mismatch!
  const cardAbruptPlanned = "work/abrupt-then-planned"
  const ap0 = (await claimCard({ authority: clones.a, host: "host-a", card: cardAbruptPlanned, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const rAP = signReceipt(buildAbruptPayload({ card: cardAbruptPlanned, leaseToken: ap0, sessionId: SESSION_A, host: "host-a", observedAt: new Date(NOW + MIN).toISOString() }), identity)
  const recAP = await recoverAbruptLoss({ authority: clones.b, host: "host-b", card: cardAbruptPlanned, owner: SESSION_B, receipt: rAP, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })
  const handAP = await initiateTransfer({ authority: clones.b, host: "host-b", card: cardAbruptPlanned, owner: SESSION_B, leaseToken: recAP.leaseToken, toOwner: SESSION_C, toHost: "host-c", hostRelease: "released", oldEffects: [], now: NOW + 3 * MIN, env })
  await acceptTransfer({ authority: clones.c, host: "host-c", card: cardAbruptPlanned, owner: SESSION_C, transferToken: handAP.transferToken, newEffects: [], now: NOW + 4 * MIN, env })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: cardAbruptPlanned, expectedPredecessor: SESSION_A, now: NOW + 5 * MIN, env }).code, "predecessor_mismatch")

  // 4. Build valid A -> B (planned) -> C (abrupt) baseline and mutate one field at a time for adversarial forgery tests!
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const tokenB = accAB.leaseToken
  const validReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 10 * MIN).toISOString() }), identity)
  const validRec = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: validReceipt,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-1"],
    now: NOW + 12 * MIN,
    env,
  })
  assert.equal(validRec.recovered, true)
  const validRf = validRec.recoveredFrom
  const validFreeze = validRec.recoveryToken
  // Pin validRec's commit ancestry in clones.a before adversarial overwrites of refs/leases/<sha>.
  git(clones.a, "fetch", "-q", "origin", `+${leaseRef(card)}:refs/test-tmp/baseline`)
  const baseClaim = { card, owner: SESSION_C, host: "host-c", claimedAt: validRf.recoveredAt, recoveredFrom: validRf }
  const ref = leaseRef(card)
  const checkForged = (claimObj, parents = [validFreeze], expected = SESSION_A, at = NOW + 15 * MIN) => {
    pushRawRef(clones.a, ref, { content: JSON.stringify(claimObj), parents })
    return inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: expected, recoveryPublicKeys: [identity.publicKeyPath], now: at, env })
  }

  // Both transfer + recovery on claim -> lease_authority_invalid
  pushRawRef(clones.a, ref, {
    content: JSON.stringify({ card, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), transfer: {}, recovery: {} }),
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, now: NOW + 15 * MIN, env }).code, "lease_authority_invalid")

  // Both transferredFrom + recoveredFrom on claim -> invalid_recovery_record
  assert.equal(checkForged({ ...baseClaim, transferredFrom: {} }).code, "invalid_recovery_record")

  // Owner === expected with corrupt or self recoveredFrom
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: "bad" }, [validFreeze], SESSION_C).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fromOwner: SESSION_C } }, [validFreeze], SESSION_C).code, "invalid_recovery_record")

  // Malformed recoveredFrom fields
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: "bad" }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, kind: "planned" } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveredFrom: {} } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, transferredFrom: {} } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, loss: "unknown" } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, hostRelease: "incomplete" } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fromToken: undefined } }).code, "invalid_recovery_record")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: undefined } }).code, "invalid_recovery_record")

  // Invalid/future/out-of-order timestamps & claimedAt mismatch
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, initiatedAt: 123 } }).code, "invalid_recovery_timestamp")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveredAt: 123 } }).code, "invalid_recovery_timestamp")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveredAt: new Date(NOW + 20 * MIN).toISOString() } }).code, "invalid_recovery_timestamp")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, initiatedAt: new Date(NOW + 13 * MIN).toISOString() } }).code, "invalid_recovery_timestamp")
  assert.equal(checkForged({ ...baseClaim, claimedAt: new Date(NOW + 11 * MIN).toISOString() }).code, "invalid_recovery_timestamp")

  // Malformed/unverified effects, tampered reconciledEffects, tampered fencingCoverage
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, effects: "not-array" } }).code, "unverified_recovery_effects")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, effects: [{ ...validRf.effects[0], key: " op-1 " }] } }).code, "unverified_recovery_effects")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, effects: [{ key: "op-1", destination: dest, fencing: "fenced", state: "absent" }] } }).code, "unverified_recovery_effects")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, reconciledEffects: [] } }).code, "unverified_recovery_effects")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fencingCoverage: { ...validRf.fencingCoverage, allReportedDestinationsFenced: false } } }).code, "unverified_recovery_effects")

  // Broken parent chain: 0 parents, 2 parents, wrong parent
  assert.equal(checkForged(baseClaim, []).code, "unverified_recovery_lineage")
  assert.equal(checkForged(baseClaim, [validFreeze, tokenB]).code, "unverified_recovery_lineage")
  assert.equal(checkForged(baseClaim, [tokenB]).code, "unverified_recovery_lineage")

  // Freeze commit missing claim.json, corrupt claim.json, not a recovery freeze, disagreeing freeze metadata
  const noClaimFreeze = pushRawRef(clones.a, ref, { content: null, fileName: "other.txt", parents: [tokenB] })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: noClaimFreeze } }, [noClaimFreeze]).code, "unverified_recovery_lineage")
  const badJsonFreeze = pushRawRef(clones.a, ref, { content: "{bad", parents: [tokenB] })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: badJsonFreeze } }, [badJsonFreeze]).code, "unverified_recovery_lineage")
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: tokenB } }, [tokenB]).code, "unverified_recovery_lineage")

  const wrongTargetFreeze = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      recovery: {
        kind: "abrupt",
        fromOwner: SESSION_B,
        fromHost: "host-b",
        fromToken: tokenB,
        targetOwner: SESSION_C2,
        targetHost: "host-c",
        initiatedAt: validRf.initiatedAt,
        receipt: validReceipt,
      },
    }),
    parents: [tokenB],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: wrongTargetFreeze } }, [wrongTargetFreeze]).code, "unverified_recovery_lineage")

  // Freeze commit receipt disagrees with recoveredFrom.receipt -> unverified_recovery_lineage
  const diffRec = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 9 * MIN).toISOString() }), identity)
  const diffReceiptFreeze = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: diffRec },
    }),
    parents: [tokenB],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: diffReceiptFreeze } }, [diffReceiptFreeze]).code, "unverified_recovery_lineage")

  // Freeze commit parent != fromToken (0 parents on freeze)
  const orphanFreeze = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      recovery: {
        kind: "abrupt",
        fromOwner: SESSION_B,
        fromHost: "host-b",
        fromToken: tokenB,
        targetOwner: SESSION_C,
        targetHost: "host-c",
        initiatedAt: validRf.initiatedAt,
        receipt: validReceipt,
      },
    }),
    parents: [],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: orphanFreeze } }, [orphanFreeze]).code, "unverified_recovery_lineage")

  // fromToken commit missing claim.json or wrong owner
  const noClaimFrom = pushRawRef(clones.a, ref, { content: null, fileName: "x.txt", parents: [] })
  const freezeForNoClaimFrom = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: noClaimFrom, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: validReceipt },
    }),
    parents: [noClaimFrom],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fromToken: noClaimFrom, recoveryToken: freezeForNoClaimFrom, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } } }, [freezeForNoClaimFrom]).code, "unverified_recovery_lineage")

  const wrongOwnerFrom = pushRawRef(clones.a, ref, { content: JSON.stringify({ card, owner: SESSION_A, host: "host-b", claimedAt: new Date(NOW).toISOString() }), parents: [] })
  const freezeForWrongOwner = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: wrongOwnerFrom, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: validReceipt },
    }),
    parents: [wrongOwnerFrom],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fromToken: wrongOwnerFrom, recoveryToken: freezeForWrongOwner, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } } }, [freezeForWrongOwner]).code, "unverified_recovery_lineage")

  // Tampered receipt inside recoveredFrom + freeze commit (e.g. observedAt after recoveredAt, or loss="unknown")
  const lateObsReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, observedAt: new Date(NOW + 13 * MIN).toISOString() }), identity)
  const freezeLateObs = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: lateObsReceipt },
    }),
    parents: [tokenB],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: freezeLateObs, receipt: lateObsReceipt, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } } }, [freezeLateObs]).code, "unverified_recovery_receipt")

  const unknownLossReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, overrides: { loss: "unknown" } }), identity)
  const freezeBadReceipt = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: accAB.transferredFrom.acceptedAt,
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: unknownLossReceipt },
    }),
    parents: [tokenB],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, recoveryToken: freezeBadReceipt, receipt: unknownLossReceipt, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } } }, [freezeBadReceipt]).code, "unverified_recovery_receipt")

  // Recovery initiated BEFORE A->B planned handoff acceptance -> invalid_recovery_timestamp (on a zero-effects planned A->B card so priorFencedDestinations is empty)
  const earlyCard = "work/early-rec"
  const ea0 = (await claimCard({ authority: clones.a, host: "host-a", card: earlyCard, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const ea1 = (await initiateTransfer({ authority: clones.a, host: "host-a", card: earlyCard, owner: SESSION_A, leaseToken: ea0, toOwner: SESSION_B, toHost: "host-b", hostRelease: "released", oldEffects: [], now: NOW + 5 * MIN, env })).transferToken
  const eaB = (await acceptTransfer({ authority: clones.b, host: "host-b", card: earlyCard, owner: SESSION_B, transferToken: ea1, newEffects: [], now: NOW + 6 * MIN, env })).leaseToken
  const earlyInit = new Date(NOW + 5 * MIN).toISOString()
  const earlyReceipt = signReceipt(buildAbruptPayload({ card: earlyCard, leaseToken: eaB, observedAt: new Date(NOW + 7 * MIN).toISOString() }), identity)
  const freezeEarly = pushRawRef(clones.a, leaseRef(earlyCard), {
    content: JSON.stringify({
      card: earlyCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW + 6 * MIN).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: eaB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: earlyInit, receipt: earlyReceipt },
    }),
    parents: [eaB],
  })
  pushRawRef(clones.a, leaseRef(earlyCard), {
    content: JSON.stringify({
      card: earlyCard,
      owner: SESSION_C,
      host: "host-c",
      claimedAt: new Date(NOW + 8 * MIN).toISOString(),
      recoveredFrom: { ...validRf, fromToken: eaB, recoveryToken: freezeEarly, initiatedAt: earlyInit, recoveredAt: new Date(NOW + 8 * MIN).toISOString(), receipt: earlyReceipt, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } },
    }),
    parents: [freezeEarly],
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: earlyCard, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 15 * MIN, env }).code, "invalid_recovery_timestamp")

  // Planned A->B hop with corrupt transferredFrom under B->C abrupt recovery propagates planned error
  const forgedB = pushRawRef(clones.a, ref, {
    content: JSON.stringify({ card, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW + 6 * MIN).toISOString(), transferredFrom: "corrupt" }),
    parents: [],
  })
  const recForForgedB = signReceipt(buildAbruptPayload({ card, leaseToken: forgedB, observedAt: new Date(NOW + 10 * MIN).toISOString() }), identity)
  const freezeForForgedB = pushRawRef(clones.a, ref, {
    content: JSON.stringify({
      card,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW + 6 * MIN).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: forgedB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: validRf.initiatedAt, receipt: recForForgedB },
    }),
    parents: [forgedB],
  })
  assert.equal(checkForged({ ...baseClaim, recoveredFrom: { ...validRf, fromToken: forgedB, recoveryToken: freezeForForgedB, receipt: recForForgedB, effects: [], reconciledEffects: [], fencingCoverage: { ...validRf.fencingCoverage, reportedFencedDestinations: [] } } }, [freezeForForgedB]).code, "invalid_transfer_record")

  // Tampered destination hook fails live fenced-destination verification in verifyRecoveredFromRecord!
  pushRawRef(clones.a, ref, { content: JSON.stringify(baseClaim), parents: [validFreeze] })
  writeFileSync(path.join(dest, "hooks", "desk-fence-gate.mjs"), "// tampered\n")
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 15 * MIN, env }).code, "unverified_recovery_effects")

  // Simulated rev-list failure via spawn seam
  const revFail = inspectLeaseTransfer({
    authority: clones.a,
    card,
    expectedPredecessor: SESSION_A,
    recoveryPublicKeys: [identity.publicKeyPath],
    now: NOW + 15 * MIN,
    env,
    spawn: (cmd, args, opts) => (args.includes("rev-list") ? { status: 1, stdout: "", stderr: "rev-list failed" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(revFail.code, "unverified_recovery_lineage")

  // Simulated freeze rev-list failure on second rev-list call
  let revCalls = 0
  const revFail2 = inspectLeaseTransfer({
    authority: clones.a,
    card,
    expectedPredecessor: SESSION_A,
    recoveryPublicKeys: [identity.publicKeyPath],
    now: NOW + 15 * MIN,
    env,
    spawn: (cmd, args, opts) => {
      if (args.includes("rev-list")) {
        revCalls += 1
        if (revCalls === 2) return { status: 1, stdout: "", stderr: "rev-list 2 failed" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(revFail2.code, "unverified_recovery_lineage")

  // Corrupt claim.recovery validation branches via assessLease
  for (const badRec of [
    null,
    { kind: "planned" },
    { kind: "abrupt", fromOwner: "other" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "wrong-host" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: "short" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_B },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: "bad-date" },
    { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: tokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW).toISOString(), receipt: null },
  ]) {
    const assessed = assessLease({ claim: { card, owner: SESSION_B, host: "host-b", recovery: badRec }, now: NOW })
    assert.equal(assessed.state, "recovery_held")
    assert.equal(assessed.holds[0].code, "invalid_recovery_record")
  }
  // Corrupt recovery record on remote ref causes parseClaimRecord to throw leasesAuthorityInvalid
  pushRawRef(clones.a, ref, { content: JSON.stringify({ card, owner: SESSION_B, host: "host-b", recovery: { kind: "planned" } }) })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, now: NOW + 15 * MIN, env }).code, "lease_authority_invalid")
})

test("scenario 6: abrupt-recovery.js exhaustive unit coverage, CLI drains leases recover end to end, and coded Ouro AX errors", async () => {
  const card = "work/cli-abrupt"
  const { root, authBare, clones, dest, work, env, identity } = await initFixture(card)

  // Unit coverage for canonicalJson (arrays with undefined, nested objects, primitives)
  assert.equal(canonicalJson({ b: 1, a: [1, undefined, { z: true, a: null }], c: undefined }), '{"a":[1,null,{"a":null,"z":true}],"b":1}')

  // Unit coverage for loadTrustedPublicKey & readReceiptInput edge cases
  assert.equal(loadTrustedPublicKey("").code, "receipt_untrusted")
  assert.equal(loadTrustedPublicKey(path.join(root, "nope.pem")).code, "receipt_untrusted")
  const dirKey = path.join(root, "dir-key")
  mkdirSync(dirKey, { recursive: true })
  assert.equal(loadTrustedPublicKey(dirKey).code, "receipt_untrusted")
  const symKey = path.join(root, "sym-key.pem")
  symlinkSync(identity.publicKeyPath, symKey)
  assert.equal(loadTrustedPublicKey(symKey).code, "receipt_untrusted")
  // Also cover Windows fallback path (noFollow: 0 -> lstatSync) on symlink, missing file, and valid file!
  assert.equal(loadTrustedPublicKey(symKey, { noFollow: 0 }).code, "receipt_untrusted")
  assert.equal(loadTrustedPublicKey(path.join(root, "nope-win.pem"), { noFollow: 0 }).code, "receipt_untrusted")
  assert.equal(loadTrustedPublicKey(identity.publicKeyPath, { noFollow: 0 }).ok, true)
  const emptyKey = path.join(root, "empty.pem")
  writeFileSync(emptyKey, "   \n")
  assert.equal(loadTrustedPublicKey(emptyKey).code, "receipt_untrusted")
  const junkKey = path.join(root, "junk.pem")
  writeFileSync(junkKey, "not a pem")
  assert.equal(loadTrustedPublicKey(junkKey).code, "receipt_untrusted")
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } })
  const rsaPath = path.join(root, "rsa.pem")
  writeFileSync(rsaPath, rsa.publicKey)
  assert.equal(loadTrustedPublicKey(rsaPath).code, "receipt_untrusted")
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const unreadableKey = path.join(root, "unreadable.pem")
    writeFileSync(unreadableKey, identity.publicKeyPem)
    chmodSync(unreadableKey, 0o000)
    assert.equal(loadTrustedPublicKey(unreadableKey).code, "receipt_untrusted")
    chmodSync(unreadableKey, 0o644)
  }

  assert.equal(readReceiptInput(null).code, "receipt_invalid")
  assert.equal(readReceiptInput("").code, "receipt_invalid")
  assert.equal(readReceiptInput(path.join(root, "nope.json")).code, "receipt_invalid")
  assert.equal(readReceiptInput(dirKey).code, "receipt_invalid")
  const symRec = path.join(root, "sym-rec.json")
  const badJsonRec = path.join(root, "bad-json.json")
  writeFileSync(badJsonRec, "{not-json")
  symlinkSync(badJsonRec, symRec)
  assert.equal(readReceiptInput(symRec).code, "receipt_invalid")
  assert.equal(readReceiptInput(symRec, { noFollow: 0 }).code, "receipt_invalid")
  assert.equal(readReceiptInput(badJsonRec).code, "receipt_invalid")
  const arrRec = path.join(root, "arr.json")
  writeFileSync(arrRec, "[]")
  assert.equal(readReceiptInput(arrRec).code, "receipt_invalid")
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const unreadableRec = path.join(root, "unreadable.json")
    writeFileSync(unreadableRec, "{}")
    chmodSync(unreadableRec, 0o000)
    assert.equal(readReceiptInput(unreadableRec).code, "receipt_invalid")
    chmodSync(unreadableRec, 0o644)
  }

  // Unit coverage for every schema rejection branch in verifyReceiptIntegrity
  const tok = "a".repeat(40)
  const basePayload = buildAbruptPayload({ card, leaseToken: tok, observedAt: new Date(NOW + MIN).toISOString() })
  const baseSigned = signReceipt(basePayload, identity)
  const trustedMap = loadTrustedPublicKeySet([identity.publicKeyPem]).keys
  const checkInt = (raw) => verifyReceiptIntegrity(raw, {
    trustedKeys: trustedMap,
    expectedCard: card,
    expectedLeaseToken: tok,
    expectedSessionId: SESSION_B,
    expectedHost: "host-b",
    claimedAt: new Date(NOW).toISOString(),
    now: NOW + 5 * MIN,
  })
  for (const bad of [
    null,
    { ...baseSigned, schemaVersion: 2 },
    { ...baseSigned, kind: "bogus" },
    { ...baseSigned, sessionId: " bad " },
    { ...baseSigned, host: "" },
    { ...baseSigned, hostRelease: "bogus" },
    { ...baseSigned, loss: "bogus" },
    { ...baseSigned, descendantsChecked: "yes" },
    { ...baseSigned, livePids: ["x"] },
    { ...baseSigned, reasonCode: "" },
    { ...baseSigned, reason: 42 },
    { ...baseSigned, pid: -1 },
    { ...baseSigned, processGroup: 0 },
    { ...baseSigned, processStartedAt: "2026-12-16 12:00:00" },
    { ...baseSigned, processStartRaw: "" },
    { ...baseSigned, observedAt: "not-iso" },
    { ...baseSigned, observedAt: "2026-99-99T00:00:00Z" },
    { ...baseSigned, observedAt: "2026-02-30T00:00:00Z" },
    { ...baseSigned, card: "badcard" },
    { ...baseSigned, leaseToken: "not-sha" },
    { ...baseSigned, schedule: " " },
  ]) {
    assert.equal(checkInt(bad).code, "receipt_invalid")
  }
  // Missing/non-finite now rejects future timestamps fail-closed!
  assert.equal(verifyReceiptIntegrity(baseSigned, {
    trustedKeys: trustedMap,
    expectedCard: card,
    expectedLeaseToken: tok,
    expectedSessionId: SESSION_B,
    expectedHost: "host-b",
    claimedAt: new Date(NOW).toISOString(),
    now: undefined,
  }).code, "receipt_future_timestamp")
  // Invalid claimedAt triggers receipt_pre_claim_timestamp
  assert.equal(verifyReceiptIntegrity(baseSigned, {
    trustedKeys: trustedMap,
    expectedCard: card,
    expectedLeaseToken: tok,
    expectedSessionId: SESSION_B,
    expectedHost: "host-b",
    claimedAt: null,
    now: NOW + 5 * MIN,
  }).code, "receipt_pre_claim_timestamp")
  // Non-Map trustedKeys fails closed as receipt_untrusted
  assert.equal(verifyReceiptIntegrity(baseSigned, {
    trustedKeys: null,
    expectedCard: card,
    expectedLeaseToken: tok,
    expectedSessionId: SESSION_B,
    expectedHost: "host-b",
    claimedAt: new Date(NOW).toISOString(),
    now: NOW + 5 * MIN,
  }).code, "receipt_untrusted")
  // loadTrustedPublicKeySet edge cases (empty, invalid entry, bad file)
  assert.equal(loadTrustedPublicKeySet([]).code, "recovery_public_key_required")
  assert.equal(loadTrustedPublicKeySet([""]).code, "receipt_untrusted")
  assert.equal(loadTrustedPublicKeySet([path.join(root, "nope.pem")]).code, "receipt_untrusted")
  // Non-canonical base64url signature (sets an unused trailing bit on the 86th char so it decodes to 64 bytes but does not round-trip)
  const b64url = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  const sigChars = baseSigned.provenance.signature.split("")
  sigChars[sigChars.length - 1] = b64url[b64url.indexOf(sigChars[sigChars.length - 1]) ^ 1]
  assert.equal(checkInt({ ...baseSigned, provenance: { ...baseSigned.provenance, signature: sigChars.join("") } }).code, "receipt_tampered")
  // verifyShepherdAbruptReceipt error with missing receipt, bad publicKeyPem, and valid publicKeyPem
  assert.equal(verifyShepherdAbruptReceipt({ receipt: null, publicKeyPem: identity.publicKeyPem, expectedCard: card, expectedLeaseToken: tok, expectedSessionId: SESSION_B, expectedHost: "host-b", claimedAt: new Date(NOW).toISOString(), now: NOW + 5 * MIN }).code, "receipt_invalid")
  assert.equal(verifyShepherdAbruptReceipt({ receipt: baseSigned, publicKeyPem: "bad", expectedCard: card, expectedLeaseToken: tok, expectedSessionId: SESSION_B, expectedHost: "host-b", claimedAt: new Date(NOW).toISOString(), now: NOW + 5 * MIN }).code, "receipt_untrusted")
  assert.equal(verifyShepherdAbruptReceipt({ receipt: baseSigned, publicKeyPem: identity.publicKeyPem, expectedCard: card, expectedLeaseToken: tok, expectedSessionId: SESSION_B, expectedHost: "host-b", claimedAt: new Date(NOW).toISOString(), now: NOW + 5 * MIN }).ok, true)

  // Input validation errors on recoverAbruptLoss & CLI (exit 2 / exit 1)
  const keepersC = path.join(root, "keepers-c.json")
  writeFileSync(keepersC, JSON.stringify({ host: "host-c", repo: clones.c, peers: [] }))
  const emptyFx = path.join(root, "empty.json")
  writeFileSync(emptyFx, "[]")
  const dummyReceipt = path.join(root, "dummy-receipt.json")
  writeFileSync(dummyReceipt, JSON.stringify(baseSigned))

  for (const args of [
    ["leases", "recover", "--card", " ", "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--effects", emptyFx, "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--schedule", " ", "--effects", emptyFx, "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--destination", " ", "--op", "op-1", "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--destination", dest, "--op", "op-1", "--effects", emptyFx, "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--destination", dest, "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--destination", dest, "--op", " ", "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--destination", dest, "--op", "op-1", "--ref", " ", "--config", keepersC],
    ["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--op", "op-1", "--config", keepersC],
  ]) {
    const res = await cli(args, { now: () => NOW + 10 * MIN, env })
    assert.equal(res.code, 2, `expected exit 2 for ${args.join(" ")}, got ${res.code}: ${res.err}`)
    assert.match(res.err, /drains: leases: .*Fix: Pass non-empty --card, --owner, --receipt, and --public-key/u)
  }
  // Empty array operations directly in JS API
  await assert.rejects(
    () => recoverAbruptLoss({ authority: clones.c, host: "host-c", card, owner: SESSION_C, receipt: dummyReceipt, publicKeyPath: identity.publicKeyPath, destination: dest, operations: [], now: NOW, env }),
    (err) => typeof err?.leasesRecoveryInputInvalid === "string",
  )

  // Local mode (no shared Git repo) -> recovered: false, lease_authority_required; peers without repo -> exit 1 leases-authority-required
  const localEnv = { ...env, XDG_STATE_HOME: path.join(root, "local-xdg") }
  const localRes = await cli(["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--effects", emptyFx], { now: () => NOW, env: localEnv })
  assert.equal(localRes.code, 0)
  assert.equal(JSON.parse(localRes.out).reason, "lease_authority_required")

  const peersNoRepo = path.join(root, "keepers-peers.json")
  writeFileSync(peersNoRepo, JSON.stringify({ host: "host-c", peers: [{ host: "host-b", publicKey: "k" }] }))
  const peersRes = await cli(["leases", "recover", "--card", card, "--owner", SESSION_C, "--receipt", dummyReceipt, "--public-key", identity.publicKeyPath, "--effects", emptyFx, "--config", peersNoRepo], { now: () => NOW, env })
  assert.equal(peersRes.code, 1)
  assert.match(peersRes.err, /drains: leases: .*without a shared repo.*Fix:/u)

  // No lease -> no_lease; transferring -> transfer_in_progress; claim without host -> invalid_claim_host
  const noLeaseRes = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: "work/none", owner: SESSION_C, receipt: dummyReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW, env })
  assert.equal(noLeaseRes.reason, "no_lease")

  const noHostCard = "work/no-host"
  pushRawRef(clones.a, leaseRef(noHostCard), { content: JSON.stringify({ card: noHostCard, owner: SESSION_B, claimedAt: new Date(NOW).toISOString() }) })
  const noHostRes = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: noHostCard, owner: SESSION_C, receipt: dummyReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + MIN, env })
  assert.equal(noHostRes.reason, "invalid_claim_host")

  // Active planned handoff -> transfer_in_progress
  const xferCard = "work/in-xfer"
  const xt0 = (await claimCard({ authority: clones.a, host: "host-a", card: xferCard, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  await initiateTransfer({ authority: clones.a, host: "host-a", card: xferCard, owner: SESSION_A, leaseToken: xt0, toOwner: SESSION_B, toHost: "host-b", now: NOW + MIN, env })
  const xferRes = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: xferCard, owner: SESSION_C, receipt: dummyReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })
  assert.equal(xferRes.reason, "transfer_in_progress")

  // Resume with corrupt/missing fromToken commit -> unverified_recovery_lineage
  const orphanRecCard = "work/orphan-rec"
  const fakeFrom = "b".repeat(40)
  const orphanReceipt = signReceipt(buildAbruptPayload({ card: orphanRecCard, leaseToken: fakeFrom, observedAt: new Date(NOW + MIN).toISOString() }), identity)
  pushRawRef(clones.a, leaseRef(orphanRecCard), {
    content: JSON.stringify({
      card: orphanRecCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: fakeFrom, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + MIN).toISOString(), receipt: orphanReceipt },
    }),
  })
  const orphanRes = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: orphanRecCard, owner: SESSION_C, receipt: orphanReceipt, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })
  assert.equal(orphanRes.reason, "unverified_recovery_lineage")

  // End-to-end CLI `drains leases recover` with real fenced destination + duplicate --op deduplication + --repo / --branch!
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const cliReceipt = signReceipt(buildAbruptPayload({ card, leaseToken: accAB.leaseToken, observedAt: new Date(NOW + 12 * MIN).toISOString() }), identity)
  const cliReceiptPath = path.join(root, "cli-receipt.json")
  writeFileSync(cliReceiptPath, JSON.stringify(cliReceipt, null, 2))
  const cliOk = await cli([
    "leases", "recover",
    "--card", card,
    "--owner", SESSION_C,
    "--receipt", cliReceiptPath,
    "--public-key", identity.publicKeyPath,
    "--destination", dest,
    "--op", "op-1", "--op", "op-1",
    "--ref", "refs/heads/work",
    "--repo", "o/r2",
    "--branch", "work2",
    "--config", keepersC,
  ], { now: () => NOW + 15 * MIN, env })
  assert.equal(cliOk.code, 0, cliOk.err)
  const parsedOk = JSON.parse(cliOk.out)
  assert.equal(parsedOk.recovered, true)
  assert.equal(parsedOk.owner, SESSION_C)
  assert.equal(parsedOk.reconciledEffects.length, 1)
  assert.equal(parsedOk.lineage.mode, "planned_handoff_then_abrupt_recovery")

  // Real standalone `drains.js` subprocess check with `--effects empty.json` on a zero-effects card!
  const zeroCard = "work/zero-fx"
  const zt = (await claimCard({ authority: clones.b, host: "host-b", card: zeroCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const zReceipt = signReceipt(buildAbruptPayload({ card: zeroCard, leaseToken: zt, observedAt: new Date(NOW + 5 * MIN).toISOString() }), identity)
  const zReceiptPath = path.join(root, "zero-receipt.json")
  writeFileSync(zReceiptPath, JSON.stringify(zReceipt, null, 2))
  const sub = spawnSync(process.execPath, [
    DRAINS_SCRIPT, "leases", "recover",
    "--card", zeroCard,
    "--owner", SESSION_C,
    "--receipt", zReceiptPath,
    "--public-key", identity.publicKeyPath,
    "--effects", emptyFx,
    "--config", keepersC,
  ], { encoding: "utf8", env, windowsHide: true })
  assert.equal(sub.status, 0, sub.stderr)
  const subJson = JSON.parse(sub.stdout)
  assert.equal(subJson.recovered, true)
  assert.deepEqual(subJson.reconciledEffects, [])
  assert.equal(subJson.lineage.mode, "abrupt_recovery")

  // Simulated CAS conflict on freeze commit and on finalization commit via spawn seam!
  const casCard = "work/cas-seam"
  const ct = (await claimCard({ authority: clones.b, host: "host-b", card: casCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const cReceipt = signReceipt(buildAbruptPayload({ card: casCard, leaseToken: ct, observedAt: new Date(NOW + 5 * MIN).toISOString() }), identity)
  // Default now parameter on recoverAbruptLoss + buildRecoveryLineage fallback when prior transferredFrom is unverified
  const unvOriginCard = "work/unv-origin"
  const unvB = pushRawRef(clones.b, leaseRef(unvOriginCard), {
    content: JSON.stringify({ card: unvOriginCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), transferredFrom: { fromOwner: SESSION_A } }),
  })
  const unvRec = signReceipt(buildAbruptPayload({ card: unvOriginCard, leaseToken: unvB, observedAt: new Date(NOW + MIN).toISOString() }), identity)
  const unvRes = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: unvOriginCard, owner: SESSION_C, receipt: unvRec, publicKeyPath: identity.publicKeyPath, effects: [], env })
  assert.equal(unvRes.recovered, true)
  assert.equal(unvRes.lineage.mode, "abrupt_recovery")

  // Simulated CAS conflict where the lease ref disappeared concurrently (currentOwner === null)
  let pushCount = 0
  const freezeConflict = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card: casCard,
    owner: SESSION_C,
    receipt: cReceipt,
    publicKeyPath: identity.publicKeyPath,
    effects: [],
    now: NOW + 6 * MIN,
    env,
    spawn: (cmd, args, opts) => {
      if (args.includes("push")) {
        pushCount += 1
        git(authBare, "update-ref", "-d", leaseRef(casCard))
        return { status: 1, stdout: "", stderr: " ! [rejected] (stale info)" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(freezeConflict.recovered, false)
  assert.equal(freezeConflict.reason, "recovery_conflict")
  assert.equal(freezeConflict.currentOwner, null)
  assert.equal(pushCount, 1)

  // Restore casCard for Step 3 finalization conflict test
  const ct2 = (await claimCard({ authority: clones.b, host: "host-b", card: casCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const cReceipt2 = signReceipt(buildAbruptPayload({ card: casCard, leaseToken: ct2, observedAt: new Date(NOW + 5 * MIN).toISOString() }), identity)
  let pushCount2 = 0
  const finConflict = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card: casCard,
    owner: SESSION_C,
    receipt: cReceipt2,
    publicKeyPath: identity.publicKeyPath,
    effects: [],
    now: NOW + 6 * MIN,
    env,
    spawn: (cmd, args, opts) => {
      if (args.includes("push")) {
        pushCount2 += 1
        if (pushCount2 === 2) return { status: 1, stdout: "", stderr: " ! [rejected] (stale info)" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(finConflict.recovered, false)
  assert.equal(finConflict.reason, "recovery_conflict")
  assert.equal(pushCount2, 2)
})

test("scenario 7: adversarial hardening — schedule-pinning isolation, pinned Ed25519 keys on cutover, non-origin remotes, prior-destination enforcement, abandoned-freeze supersession, and zero-crash guards", async () => {
  const card = "work/hardened"
  const { root, authBare, clones, dest, work, env, sPaths, identity } = await initFixture(card)
  const { accAB } = await setupPlannedAB({ clones, authBare, dest, work, card, env })
  const tokenB = accAB.leaseToken

  // 1. readKeeperConfig validates recoveryPublicKeys (accepts valid list, rejects non-array / empty strings).
  const badKeepers = path.join(root, "bad-keepers.json")
  writeFileSync(badKeepers, JSON.stringify({ host: "h", peers: [], recoveryPublicKeys: "not-array" }))
  assert.throws(() => readKeeperConfig(badKeepers), (e) => typeof e?.keepersConfigInvalid === "string")
  writeFileSync(badKeepers, JSON.stringify({ host: "h", peers: [], recoveryPublicKeys: [""] }))
  assert.throws(() => readKeeperConfig(badKeepers), (e) => typeof e?.keepersConfigInvalid === "string")

  // 2. Known fenced destination from A -> B planned handoff CANNOT be bypassed via --effects [] or another destination!
  const receiptB = signReceipt(buildAbruptPayload({ card, leaseToken: tokenB, schedule: "sched-a", observedAt: new Date(NOW + 10 * MIN).toISOString() }), identity)
  const bypassEmpty = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptB,
    publicKeyPath: identity.publicKeyPath,
    effects: [],
    schedule: "sched-a",
    now: NOW + 12 * MIN,
    env,
  })
  assert.equal(bypassEmpty.recovered, false)
  assert.equal(bypassEmpty.reason, "missing_effect_readback")
  const otherDest = initFencedDestination({ destination: path.join(root, "other-dest.git"), authority: authBare, card, now: NOW }).destination
  const bypassWrongDest = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card,
    owner: SESSION_C,
    receipt: receiptB,
    publicKeyPath: identity.publicKeyPath,
    destination: otherDest,
    operations: ["op-1"],
    schedule: "sched-a",
    now: NOW + 12 * MIN,
    env,
  })
  assert.equal(bypassWrongDest.recovered, false)
  assert.equal(bypassWrongDest.reason, "missing_effect_readback")

  // 3. Custom non-"origin" Git remote ("upstream") completes recoverAbruptLoss cleanly across Step 1, Step 2, and Step 3!
  const upClone = path.join(root, "c-upstream")
  git(root, "clone", "-q", "-o", "upstream", authBare, "c-upstream")
  const recUpstream = await recoverAbruptLoss({
    authority: { repo: upClone, remote: "upstream", host: "host-c" },
    card,
    owner: SESSION_C,
    receipt: receiptB,
    publicKeyPath: identity.publicKeyPath,
    destination: dest,
    operations: ["op-1"],
    targetRef: "refs/heads/work",
    schedule: "sched-a",
    now: NOW + 12 * MIN,
    env,
  })
  assert.equal(recUpstream.recovered, true)

  // 4. Pinned Ed25519 key enforcement + schedule-pinned receipt isolation in inspectLeaseTransfer & pollSchedules!
  // Without recoveryPublicKeys -> held as recovery_public_key_required.
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, expectedSchedule: "sched-a", now: NOW + 15 * MIN, env }).code, "recovery_public_key_required")
  // With invalid recoveryPublicKeys entry -> held as unverified_recovery_receipt.
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: SESSION_A, expectedSchedule: "sched-a", recoveryPublicKeys: [path.join(root, "nope.pem")], now: NOW + 15 * MIN, env }).code, "unverified_recovery_receipt")
  // With pinned key: sched-a gets cutover, sched-b on the SAME card is HELD fail-closed (no cross-schedule leakage)!
  writeFileSync(sPaths.config, JSON.stringify({
    schedules: [
      { name: "sched-a", session: SESSION_A, prompt: "Run A.", everyMinutes: 30, lease: { card } },
      { name: "sched-b", session: SESSION_A, prompt: "Run B.", everyMinutes: 30, lease: { card } },
    ],
  }))
  await pollSchedules({ paths: sPaths, now: NOW, ackCommand: ["node", "drains.js"], env })
  const schedPoll = await pollSchedules({ paths: sPaths, now: NOW + 35 * MIN, ackCommand: ["node", "drains.js"], env })
  assert.equal(schedPoll.wakes.length, 1)
  assert.equal(schedPoll.wakes[0].name, "sched-a")
  assert.equal(schedPoll.wakes[0].cutover.to, SESSION_C)
  assert.equal(schedPoll.decisions.length, 1)
  assert.equal(schedPoll.decisions[0].schedule, "sched-b")
  assert.equal(schedPoll.decisions[0].code, "unverified_recovery_receipt")

  // 5. Forged 64-zero-byte signature pushed directly to refs/leases/<sha> with real frozen #2802 proofs is REJECTED cryptographically!
  const forgeCard = "work/zero-sig-forge"
  const forgeDest = initFencedDestination({ destination: path.join(root, "forge-dest.git"), authority: authBare, card: forgeCard, now: NOW }).destination
  const ftB = (await claimCard({ authority: clones.b, host: "host-b", card: forgeCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const rawPayload = buildAbruptPayload({ card: forgeCard, leaseToken: ftB, observedAt: new Date(NOW + 2 * MIN).toISOString() })
  const forgedReceipt = {
    ...rawPayload,
    provenance: {
      scheme: SHEPHERD_PROVENANCE_SCHEME,
      keyId: identity.keyId,
      digest: sha256Hex(canonicalJson(rawPayload)),
      signature: Buffer.alloc(64).toString("base64url"),
    },
  }
  const fFreeze = pushRawRef(clones.b, leaseRef(forgeCard), {
    content: JSON.stringify({
      card: forgeCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: ftB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 3 * MIN).toISOString(), receipt: forgedReceipt },
    }),
    parents: [ftB],
  })
  const forgedRb = await readDestinationEffects({ destination: forgeDest, card: forgeCard, operations: ["op-1"], authority: authBare, now: NOW + 4 * MIN, env })
  pushRawRef(clones.b, leaseRef(forgeCard), {
    content: JSON.stringify({
      card: forgeCard,
      owner: SESSION_C,
      host: "host-c",
      claimedAt: new Date(NOW + 5 * MIN).toISOString(),
      recoveredFrom: {
        kind: "abrupt",
        fromOwner: SESSION_B,
        fromHost: "host-b",
        fromToken: ftB,
        recoveryToken: fFreeze,
        initiatedAt: new Date(NOW + 3 * MIN).toISOString(),
        recoveredAt: new Date(NOW + 5 * MIN).toISOString(),
        hostRelease: "released",
        loss: "verified",
        receipt: forgedReceipt,
        effects: forgedRb.effects,
        reconciledEffects: [{ key: "op-1", destination: forgeDest, fencing: "fenced", state: "absent", disposition: "confirmed_absent_safe_to_apply" }],
        fencingCoverage: { leaseAuthorityFenced: true, readbackRecorded: true, reportedFencedDestinations: [forgeDest], unfencedDestinations: [], unknownFencingDestinations: [], allReportedDestinationsFenced: true, note: "Lease fencing covers only destinations with verified opt-in fenced-destination proof enforcing the live leaseToken; unverified caller-supplied flags, unlisted, unfenced, or unknown-fencing destinations are never covered." },
      },
    }),
    parents: [fFreeze],
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: forgeCard, expectedPredecessor: SESSION_B, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 6 * MIN, env }).code, "unverified_recovery_receipt")

  // 6. Forged recoveredFrom omitting a prior fenced destination from A -> B fails verifyRecoveredFromRecord!
  const omitCard = "work/omit-prior"
  const omitDest = initFencedDestination({ destination: path.join(root, "omit-dest.git"), authority: authBare, card: omitCard, now: NOW }).destination
  const { accAB: omitAB } = await setupPlannedAB({ clones, authBare, dest: omitDest, work, card: omitCard, env })
  const omitReceipt = signReceipt(buildAbruptPayload({ card: omitCard, leaseToken: omitAB.leaseToken, observedAt: new Date(NOW + 10 * MIN).toISOString() }), identity)
  const omitFreeze = pushRawRef(clones.b, leaseRef(omitCard), {
    content: JSON.stringify({
      card: omitCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: omitAB.transferredFrom.acceptedAt,
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: omitAB.leaseToken, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 11 * MIN).toISOString(), receipt: omitReceipt },
    }),
    parents: [omitAB.leaseToken],
  })
  pushRawRef(clones.b, leaseRef(omitCard), {
    content: JSON.stringify({
      card: omitCard,
      owner: SESSION_C,
      host: "host-c",
      claimedAt: new Date(NOW + 12 * MIN).toISOString(),
      recoveredFrom: {
        kind: "abrupt",
        fromOwner: SESSION_B,
        fromHost: "host-b",
        fromToken: omitAB.leaseToken,
        recoveryToken: omitFreeze,
        initiatedAt: new Date(NOW + 11 * MIN).toISOString(),
        recoveredAt: new Date(NOW + 12 * MIN).toISOString(),
        hostRelease: "released",
        loss: "verified",
        receipt: omitReceipt,
        effects: [],
        reconciledEffects: [],
        fencingCoverage: { leaseAuthorityFenced: true, readbackRecorded: true, reportedFencedDestinations: [], unfencedDestinations: [], unknownFencingDestinations: [], allReportedDestinationsFenced: true, note: "Lease fencing covers only destinations with verified opt-in fenced-destination proof enforcing the live leaseToken; unverified caller-supplied flags, unlisted, unfenced, or unknown-fencing destinations are never covered." },
      },
    }),
    parents: [omitFreeze],
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: omitCard, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 15 * MIN, env }).code, "unverified_recovery_effects")

  // 7. Abandoned T_freeze supersession (C1 dies mid-recovery -> C2 presents signed receipt for C1 on T_freeze -> completes cleanly & verifies end-to-end)!
  const supCard = "work/supersede-freeze"
  const supDest = initFencedDestination({ destination: path.join(root, "sup-dest.git"), authority: authBare, card: supCard, now: NOW }).destination
  const { accAB: supAB } = await setupPlannedAB({ clones, authBare, dest: supDest, work, card: supCard, env })
  const supTokenB = supAB.leaseToken
  const supRecB = signReceipt(buildAbruptPayload({ card: supCard, leaseToken: supTokenB, observedAt: new Date(NOW + 10 * MIN).toISOString() }), identity)
  const freezeC1 = pushRawRef(clones.c, leaseRef(supCard), {
    content: JSON.stringify({
      card: supCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: supAB.transferredFrom.acceptedAt,
      repo: "o/r",
      branch: "work",
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: supTokenB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 12 * MIN).toISOString(), receipt: supRecB },
    }),
    parents: [supTokenB],
  })
  // Resume clock-skew guard (now < initiatedAt) holds cleanly as invalid_recovery_timestamp!
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: supCard, owner: SESSION_C, receipt: supRecB, publicKeyPath: identity.publicKeyPath, destination: supDest, operations: ["op-1"], now: NOW + 11 * MIN, env })).reason, "invalid_recovery_timestamp")
  // Resume against non-local remote holds cleanly as unverified_destination_fencing (never throws exit 2)!
  const nonLocalResume = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card: supCard,
    owner: SESSION_C,
    receipt: supRecB,
    publicKeyPath: identity.publicKeyPath,
    destination: supDest,
    operations: ["op-1"],
    now: NOW + 13 * MIN,
    env,
    spawn: (cmd, args, opts) => {
      if (args.includes("remote") && args.includes("get-url")) return { status: 0, stdout: "https://github.com/example/repo.git\n", stderr: "" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(nonLocalResume.recovered, false)
  assert.equal(nonLocalResume.reason, "unverified_destination_fencing")
  // Resume with missing prior fenced destination holds cleanly after freeze!
  const resumeMissPrior = await recoverAbruptLoss({
    authority: clones.c,
    host: "host-c",
    card: supCard,
    owner: SESSION_C,
    receipt: supRecB,
    publicKeyPath: identity.publicKeyPath,
    effects: [],
    now: NOW + 13 * MIN,
    env,
  })
  assert.equal(resumeMissPrior.recovered, false)
  assert.equal(resumeMissPrior.reason, "missing_effect_readback")

  // Self-supersession by B or C1 on freezeC1 is refused; invalid supersession receipt is refused; bad prior dest on supersession is refused!
  const recC1Dead = signReceipt(buildAbruptPayload({ card: supCard, leaseToken: freezeC1, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 14 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.b, host: "host-b", card: supCard, owner: SESSION_B, receipt: recC1Dead, publicKeyPath: identity.publicKeyPath, destination: supDest, operations: ["op-1"], now: NOW + 15 * MIN, env })).reason, "self_recovery_forbidden")
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: supCard, owner: SESSION_C2, receipt: { ...recC1Dead, reason: "tampered" }, publicKeyPath: identity.publicKeyPath, destination: supDest, operations: ["op-1"], now: NOW + 15 * MIN, env })).reason, "receipt_tampered")
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: supCard, owner: SESSION_C2, receipt: recC1Dead, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 15 * MIN, env })).reason, "missing_effect_readback")
  // Superseding freeze CAS conflict returns recovery_conflict!
  const supCasFail = await recoverAbruptLoss({
    authority: clones.c2,
    host: "host-c2",
    card: supCard,
    owner: SESSION_C2,
    receipt: recC1Dead,
    publicKeyPath: identity.publicKeyPath,
    destination: supDest,
    operations: ["op-1"],
    now: NOW + 15 * MIN,
    env,
    spawn: (cmd, args, opts) => (args.includes("push") ? { status: 1, stdout: "", stderr: " ! [rejected] (stale info)" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(supCasFail.reason, "recovery_conflict")

  // Valid supersession by C2 succeeds and verifies full A -> B -> freezeC1 -> freezeC2 -> C2 lineage under pinned keys!
  const superseded = await recoverAbruptLoss({
    authority: clones.c2,
    host: "host-c2",
    card: supCard,
    owner: SESSION_C2,
    receipt: recC1Dead,
    publicKeyPath: identity.publicKeyPath,
    destination: supDest,
    operations: ["op-1"],
    now: NOW + 15 * MIN,
    env,
  })
  assert.equal(superseded.recovered, true)
  assert.equal(superseded.owner, SESSION_C2)
  assert.equal(superseded.lineage.mode, "planned_handoff_then_abrupt_recovery")
  const supCutover = inspectLeaseTransfer({ authority: clones.a, card: supCard, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 16 * MIN, env })
  assert.equal(supCutover.state, "cutover")
  assert.equal(supCutover.cutover.from, SESSION_A)
  assert.equal(supCutover.cutover.to, SESSION_C2)

  // Adversarial malformed supersession records on refs/leases/<sha> fail closed cleanly!
  assert.equal(assessLease({ claim: { card: supCard, owner: SESSION_B, host: "host-b", recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: supTokenB, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW).toISOString(), receipt: supRecB, supersededToken: "short" } }, now: NOW }).holds[0].code, "invalid_recovery_record")
  // Superseding chain with broken parent, invalid prev freeze, wrong prev target, backdated timestamp, bad supersededReceipt, and superseding broken chain on recoverAbruptLoss!
  git(clones.a, "fetch", "-q", "origin", `+${leaseRef(supCard)}:refs/test-tmp/sup-base`)
  const validSupRf = superseded.recoveredFrom
  const validSupClaim = { card: supCard, owner: SESSION_C2, host: "host-c2", claimedAt: validSupRf.recoveredAt, recoveredFrom: validSupRf }
  const pushSupCheck = (freezeObj, freezeParents, rfOverride = {}) => {
    const fOid = pushRawRef(clones.a, leaseRef(supCard), { content: JSON.stringify(freezeObj), parents: freezeParents })
    pushRawRef(clones.a, leaseRef(supCard), { content: JSON.stringify({ ...validSupClaim, recoveredFrom: { ...validSupRf, recoveryToken: fOid, ...rfOverride } }), parents: [fOid] })
    return inspectLeaseTransfer({ authority: clones.a, card: supCard, expectedPredecessor: SESSION_A, recoveryPublicKeys: [identity.publicKeyPath], now: NOW + 20 * MIN, env })
  }
  const baseSupFreeze = {
    card: supCard,
    owner: SESSION_B,
    host: "host-b",
    claimedAt: supAB.transferredFrom.acceptedAt,
    recovery: {
      kind: "abrupt",
      fromOwner: SESSION_B,
      fromHost: "host-b",
      fromToken: supTokenB,
      targetOwner: SESSION_C2,
      targetHost: "host-c2",
      initiatedAt: validSupRf.initiatedAt,
      receipt: supRecB,
      supersededTargetOwner: SESSION_C,
      supersededTargetHost: "host-c",
      supersededToken: freezeC1,
      supersededReceipt: recC1Dead,
    },
  }
  // Parent != supersededToken
  assert.equal(pushSupCheck(baseSupFreeze, [supTokenB]).code, "unverified_recovery_lineage")
  // Superseded token is not a freeze commit
  assert.equal(pushSupCheck({ ...baseSupFreeze, recovery: { ...baseSupFreeze.recovery, supersededToken: supTokenB } }, [supTokenB]).code, "unverified_recovery_lineage")
  // Superseded target disagrees with prev freeze
  assert.equal(pushSupCheck({ ...baseSupFreeze, recovery: { ...baseSupFreeze.recovery, supersededTargetOwner: SESSION_A } }, [freezeC1]).code, "unverified_recovery_lineage")
  // Superseding initiatedAt predates prior freeze initiatedAt
  const backInit = new Date(NOW + 11 * MIN).toISOString()
  assert.equal(pushSupCheck({ ...baseSupFreeze, recovery: { ...baseSupFreeze.recovery, initiatedAt: backInit } }, [freezeC1], { initiatedAt: backInit }).code, "invalid_recovery_timestamp")
  // Superseded receipt observedAt postdates superseding freeze initiatedAt
  const lateSupRec = signReceipt(buildAbruptPayload({ card: supCard, leaseToken: freezeC1, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 16 * MIN).toISOString() }), identity)
  assert.equal(pushSupCheck({ ...baseSupFreeze, recovery: { ...baseSupFreeze.recovery, supersededReceipt: lateSupRec } }, [freezeC1]).code, "unverified_recovery_receipt")
  // Superseded receipt tampered
  assert.equal(pushSupCheck({ ...baseSupFreeze, recovery: { ...baseSupFreeze.recovery, supersededReceipt: { ...recC1Dead, reason: "tampered" } } }, [freezeC1]).code, "unverified_recovery_receipt")
  // Superseding a freeze whose own chain is broken holds as unverified_recovery_lineage
  const brokenSupCard = "work/broken-sup"
  const brkFreeze = pushRawRef(clones.c, leaseRef(brokenSupCard), {
    content: JSON.stringify({
      card: brokenSupCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: "e".repeat(40), targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + MIN).toISOString(), receipt: supRecB },
    }),
    parents: [],
  })
  const brkRecC1 = signReceipt(buildAbruptPayload({ card: brokenSupCard, leaseToken: brkFreeze, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: brokenSupCard, owner: SESSION_C2, receipt: brkRecC1, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 3 * MIN, env })).reason, "unverified_recovery_lineage")

  // 8. Zero uncaught TypeError on malformed recoveredFrom:null / recoveredFrom:{} / non-exact prior dest, superseding claim without repo/branch, pre-freeze non-empty --effects, and verifyTransferredFromRecord rejecting recovery_held fromToken!
  const nullRfCard = "work/null-rf"
  pushRawRef(clones.c, leaseRef(nullRfCard), { content: JSON.stringify({ card: nullRfCard, owner: SESSION_C, host: "host-c", claimedAt: new Date(NOW).toISOString(), recoveredFrom: null }) })
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: nullRfCard, owner: SESSION_C, receipt: supRecB, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + MIN, env })).reason, "self_recovery_forbidden")
  pushRawRef(clones.c, leaseRef(nullRfCard), { content: JSON.stringify({ card: nullRfCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recoveredFrom: { fencingCoverage: { reportedFencedDestinations: [""] } } }) })
  const nullRfTok = git(authBare, "--git-dir", authBare, "rev-parse", leaseRef(nullRfCard))
  const nullRfRec = signReceipt(buildAbruptPayload({ card: nullRfCard, leaseToken: nullRfTok, observedAt: new Date(NOW + MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: nullRfCard, owner: SESSION_C, receipt: nullRfRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })).recovered, true)
  // Also cover empty recoveredFrom object {} on idempotent retry guard!
  pushRawRef(clones.c, leaseRef(nullRfCard), { content: JSON.stringify({ card: nullRfCard, owner: SESSION_C, host: "host-c", claimedAt: new Date(NOW).toISOString(), recoveredFrom: {} }) })
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: nullRfCard, owner: SESSION_C, receipt: nullRfRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 2 * MIN, env })).reason, "self_recovery_forbidden")
  const bareSupCard = "work/bare-sup"
  const bs0 = (await claimCard({ authority: clones.b, host: "host-b", card: bareSupCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const bsRecB = signReceipt(buildAbruptPayload({ card: bareSupCard, leaseToken: bs0, observedAt: new Date(NOW + MIN).toISOString() }), identity)
  const bsFreeze = pushRawRef(clones.c, leaseRef(bareSupCard), {
    content: JSON.stringify({ card: bareSupCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: bs0, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 2 * MIN).toISOString(), receipt: bsRecB } }),
    parents: [bs0],
  })
  const bsRecC1 = signReceipt(buildAbruptPayload({ card: bareSupCard, leaseToken: bsFreeze, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 3 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: bareSupCard, owner: SESSION_C2, receipt: bsRecC1, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 4 * MIN, env })).recovered, true)

  // 9. Second-audit regressions: forged B receipt during supersession rejected, schedule-pinned supersession works end to end, backdated freeze claimedAt rejected, C2 resuming & idempotently retrying with recC1, and multi-host keys via auth.recoveryPublicKeys!
  const forgedSupBCard = "work/forged-sup-b"
  const fsb0 = (await claimCard({ authority: clones.b, host: "host-b", card: forgedSupBCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const fsbFreeze = pushRawRef(clones.c, leaseRef(forgedSupBCard), {
    content: JSON.stringify({ card: forgedSupBCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: fsb0, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + MIN).toISOString(), receipt: {} } }),
    parents: [fsb0],
  })
  const fsbRecC1 = signReceipt(buildAbruptPayload({ card: forgedSupBCard, leaseToken: fsbFreeze, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: forgedSupBCard, owner: SESSION_C2, receipt: fsbRecC1, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 3 * MIN, env })).reason, "unverified_recovery_receipt")

  // Backdated freeze claimedAt disagrees with predecessor commit -> unverified_recovery_lineage!
  const backClaimFreeze = pushRawRef(clones.c, leaseRef(forgedSupBCard), {
    content: JSON.stringify({ card: forgedSupBCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW - 5 * MIN).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: fsb0, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + MIN).toISOString(), receipt: signReceipt(buildAbruptPayload({ card: forgedSupBCard, leaseToken: fsb0, observedAt: new Date(NOW - 2 * MIN).toISOString() }), identity) } }),
    parents: [fsb0],
  })
  const backRec = signReceipt(buildAbruptPayload({ card: forgedSupBCard, leaseToken: fsb0, observedAt: new Date(NOW - 2 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: forgedSupBCard, owner: SESSION_C, receipt: backRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 3 * MIN, env })).reason, "unverified_recovery_lineage")
  assert.ok(backClaimFreeze)

  // Schedule-pinned multi-host supersession (host-b identity signs B, host-c identity signs C1, both pinned in auth.recoveryPublicKeys) + C2 resume with recC1 + C2 idempotent retry with recC1 + inspectLeaseTransfer!
  const hostCIdentity = makeShepherdIdentity(path.join(root, "shepherd-host-c"))
  const mhCard = "work/multi-host-sup"
  const mh0 = (await claimCard({ authority: clones.b, host: "host-b", card: mhCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const mhRecB = signReceipt(buildAbruptPayload({ card: mhCard, leaseToken: mh0, schedule: "sched-mh", observedAt: new Date(NOW + MIN).toISOString() }), identity)
  const mhFreeze1 = pushRawRef(clones.c, leaseRef(mhCard), {
    content: JSON.stringify({ card: mhCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: mh0, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 2 * MIN).toISOString(), receipt: mhRecB } }),
    parents: [mh0],
  })
  const mhRecC1 = signReceipt(buildAbruptPayload({ card: mhCard, leaseToken: mhFreeze1, sessionId: SESSION_C, host: "host-c", schedule: "sched-mh", observedAt: new Date(NOW + 3 * MIN).toISOString() }), hostCIdentity)
  // Invalid recoveryPublicKeys in auth fails closed during supersession and resume!
  assert.equal((await recoverAbruptLoss({ authority: { repo: clones.c2, host: "host-c2", recoveryPublicKeys: [path.join(root, "bad-k.pem")] }, card: mhCard, owner: SESSION_C2, receipt: mhRecC1, publicKeyPath: hostCIdentity.publicKeyPath, schedule: "sched-mh", effects: [], now: NOW + 4 * MIN, env })).reason, "receipt_untrusted")

  // Simulate C2 crashing after committing mhFreeze2 (holding missing_effect_readback on step 2 via manual push of mhFreeze2), then resuming mhFreeze2 with recC1!
  const mhFreeze2 = pushRawRef(clones.c2, leaseRef(mhCard), {
    content: JSON.stringify({
      card: mhCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW).toISOString(),
      recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: mh0, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW + 4 * MIN).toISOString(), receipt: mhRecB, supersededTargetOwner: SESSION_C, supersededTargetHost: "host-c", supersededToken: mhFreeze1, supersededReceipt: mhRecC1 },
    }),
    parents: [mhFreeze1],
  })
  // Bad recoveryPublicKeys on resume fails closed cleanly!
  assert.equal((await recoverAbruptLoss({ authority: { repo: clones.c2, host: "host-c2", recoveryPublicKeys: [path.join(root, "bad-k.pem")] }, card: mhCard, owner: SESSION_C2, receipt: mhRecC1, publicKeyPath: hostCIdentity.publicKeyPath, schedule: "sched-mh", effects: [], now: NOW + 5 * MIN, env })).reason, "receipt_untrusted")
  // C2 resumes its own superseding freeze using recC1 + multi-host recoveryPublicKeys!
  const mhResumed = await recoverAbruptLoss({
    authority: { repo: clones.c2, host: "host-c2", recoveryPublicKeys: [identity.publicKeyPath, hostCIdentity.publicKeyPath] },
    card: mhCard,
    owner: SESSION_C2,
    receipt: mhRecC1,
    publicKeyPath: hostCIdentity.publicKeyPath,
    schedule: "sched-mh",
    effects: [],
    now: NOW + 5 * MIN,
    env,
  })
  assert.equal(mhResumed.recovered, true)
  assert.equal(mhResumed.recoveryToken, mhFreeze2)
  // C2 idempotent lost-reply retry using recC1 succeeds; tampered recC1 or unrelated receipt falls through cleanly!
  const mhIdem = await recoverAbruptLoss({
    authority: { repo: clones.c2, host: "host-c2", recoveryPublicKeys: [identity.publicKeyPath, hostCIdentity.publicKeyPath] },
    card: mhCard,
    owner: SESSION_C2,
    receipt: mhRecC1,
    publicKeyPath: hostCIdentity.publicKeyPath,
    schedule: "sched-mh",
    effects: [],
    now: NOW + 6 * MIN,
    env,
  })
  assert.equal(mhIdem.recovered, true)
  assert.equal(mhIdem.alreadyRecoveredByCaller, true)
  assert.equal(mhIdem.leaseToken, mhResumed.leaseToken)
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: mhCard, owner: SESSION_C2, receipt: { ...mhRecC1, reason: "tampered" }, publicKeyPath: hostCIdentity.publicKeyPath, schedule: "sched-mh", effects: [], now: NOW + 6 * MIN, env })).reason, "self_recovery_forbidden")
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: mhCard, owner: SESSION_C2, receipt: signReceipt(buildAbruptPayload({ card: mhCard, leaseToken: "d".repeat(40), observedAt: new Date(NOW + 5 * MIN).toISOString() }), identity), publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 6 * MIN, env })).reason, "self_recovery_forbidden")
  // inspectLeaseTransfer verifies schedule-pinned multi-host supersession for sched-mh and rejects sched-other!
  const mhCut = inspectLeaseTransfer({ authority: clones.a, card: mhCard, expectedPredecessor: SESSION_B, expectedSchedule: "sched-mh", recoveryPublicKeys: [identity.publicKeyPath, hostCIdentity.publicKeyPath], now: NOW + 6 * MIN, env })
  assert.equal(mhCut.state, "cutover")
  assert.equal(mhCut.cutover.to, SESSION_C2)
  const mhWrongSched = inspectLeaseTransfer({ authority: clones.a, card: mhCard, expectedPredecessor: SESSION_B, expectedSchedule: "sched-other", recoveryPublicKeys: [identity.publicKeyPath, hostCIdentity.publicKeyPath], now: NOW + 6 * MIN, env })
  assert.equal(mhWrongSched.code, "unverified_recovery_receipt")

  // Corrupt supersededToken commit on resume holds as unverified_recovery_lineage; bad recoveryToken on idempotent retry falls through cleanly!
  const badPrevCard = "work/bad-prev-sup"
  const bp0 = (await claimCard({ authority: clones.b, host: "host-b", card: badPrevCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  git(clones.c2, "fetch", "-q", "origin", `+${leaseRef(badPrevCard)}:refs/test-tmp/bp0`)
  const fakeSup = "f".repeat(40)
  const fakeSupRec = signReceipt(buildAbruptPayload({ card: badPrevCard, leaseToken: fakeSup, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW + 3 * MIN).toISOString(), receipt: mhRecB, supersededTargetOwner: SESSION_C, supersededTargetHost: "host-c", supersededToken: fakeSup, supersededReceipt: fakeSupRec } }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: fakeSupRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 4 * MIN, env })).reason, "unverified_recovery_lineage")
  // Idempotent retry when rf.recoveryToken is missing or points to a broken supersededToken falls through cleanly!
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0 } }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: fakeSupRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 5 * MIN, env })).reason, "self_recovery_forbidden")
  const badFreezeForIdem = pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW + 3 * MIN).toISOString(), receipt: mhRecB, supersededTargetOwner: SESSION_C, supersededTargetHost: "host-c", supersededToken: fakeSup, supersededReceipt: fakeSupRec } }),
  })
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, recoveryToken: badFreezeForIdem } }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: fakeSupRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 5 * MIN, env })).reason, "self_recovery_forbidden")
  const nonRecSupFreeze = pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW + 3 * MIN).toISOString(), receipt: mhRecB, supersededTargetOwner: SESSION_C, supersededTargetHost: "host-c", supersededToken: bp0, supersededReceipt: fakeSupRec } }),
  })
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, recoveryToken: nonRecSupFreeze } }),
  })
  const bp0SupRec = signReceipt(buildAbruptPayload({ card: badPrevCard, leaseToken: bp0, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  // Using leaseToken !== rf.fromToken? Use a second active claim oid so loaded.receipt.leaseToken !== rf.fromToken while === fr.supersededToken!
  const bpOther = (await claimCard({ authority: clones.b, host: "host-b", card: "work/other-bp", owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  git(clones.c2, "fetch", "-q", "origin", `+${leaseRef("work/other-bp")}:refs/test-tmp/other-bp`)
  const nonRecSupFreeze2 = pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, targetOwner: SESSION_C2, targetHost: "host-c2", initiatedAt: new Date(NOW + 3 * MIN).toISOString(), receipt: mhRecB, supersededTargetOwner: SESSION_C, supersededTargetHost: "host-c", supersededToken: bpOther, supersededReceipt: bp0SupRec } }),
  })
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, recoveryToken: nonRecSupFreeze2 } }),
  })
  const bpOtherRec = signReceipt(buildAbruptPayload({ card: badPrevCard, leaseToken: bpOther, sessionId: SESSION_C, host: "host-c", observedAt: new Date(NOW + 2 * MIN).toISOString() }), identity)
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: bpOtherRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 5 * MIN, env })).reason, "self_recovery_forbidden")
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, recoveryToken: fakeSup } }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: fakeSupRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 5 * MIN, env })).reason, "self_recovery_forbidden")
  // Also cover readCommitClaim returning an active claim (no recovery field) for rf.recoveryToken!
  pushRawRef(clones.c2, leaseRef(badPrevCard), {
    content: JSON.stringify({ card: badPrevCard, owner: SESSION_C2, host: "host-c2", claimedAt: new Date(NOW + 4 * MIN).toISOString(), recoveredFrom: { fromOwner: SESSION_B, fromHost: "host-b", fromToken: bp0, recoveryToken: bp0 } }),
  })
  assert.equal((await recoverAbruptLoss({ authority: clones.c2, host: "host-c2", card: badPrevCard, owner: SESSION_C2, receipt: bpOtherRec, publicKeyPath: identity.publicKeyPath, effects: [], now: NOW + 5 * MIN, env })).reason, "self_recovery_forbidden")

  // Pre-freeze non-empty --effects when dest already synced to a descendant freeze returns pre_freeze_readback_forbidden (never TypeError!)
  const preFxCard = "work/prefx-guard"
  const preFxDest = initFencedDestination({ destination: path.join(root, "prefx-dest.git"), authority: authBare, card: preFxCard, now: NOW }).destination
  const pfTokB = (await claimCard({ authority: clones.b, host: "host-b", card: preFxCard, owner: SESSION_B, now: NOW, env, push: () => null })).leaseToken
  const pfRecB = signReceipt(buildAbruptPayload({ card: preFxCard, leaseToken: pfTokB, observedAt: new Date(NOW + MIN).toISOString() }), identity)
  pushRawRef(clones.b, leaseRef(preFxCard), {
    content: JSON.stringify({ card: preFxCard, owner: SESSION_B, host: "host-b", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_B, fromHost: "host-b", fromToken: pfTokB, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + 2 * MIN).toISOString(), receipt: pfRecB } }),
    parents: [pfTokB],
  })
  const pfSyncedRb = await readDestinationEffects({ destination: preFxDest, card: preFxCard, operations: ["op-1"], authority: authBare, now: NOW + 3 * MIN, env })
  // Reset ref back to pfTokB (active, pre-freeze) and attempt pre-freeze --effects with pfSyncedRb.effects -> holds as pre_freeze_readback_forbidden!
  git(authBare, "--git-dir", authBare, "update-ref", leaseRef(preFxCard), pfTokB)
  const preFxGuard = await recoverAbruptLoss({ authority: clones.c, host: "host-c", card: preFxCard, owner: SESSION_C, receipt: pfRecB, publicKeyPath: identity.publicKeyPath, effects: pfSyncedRb.effects, now: NOW + 4 * MIN, env })
  assert.equal(preFxGuard.recovered, false)
  assert.equal(preFxGuard.reason, "pre_freeze_readback_forbidden")

  // verifyTransferredFromRecord rejects a recovery_held freeze commit as fromToken!
  const xferFromRecCard = "work/xfer-from-rec"
  const xfrA = (await claimCard({ authority: clones.a, host: "host-a", card: xferFromRecCard, owner: SESSION_A, now: NOW, env, push: () => null })).leaseToken
  const xfrFreeze = pushRawRef(clones.a, leaseRef(xferFromRecCard), {
    content: JSON.stringify({ card: xferFromRecCard, owner: SESSION_A, host: "host-a", claimedAt: new Date(NOW).toISOString(), recovery: { kind: "abrupt", fromOwner: SESSION_A, fromHost: "host-a", fromToken: xfrA, targetOwner: SESSION_C, targetHost: "host-c", initiatedAt: new Date(NOW + MIN).toISOString(), receipt: pfRecB } }),
    parents: [xfrA],
  })
  const xfrTransfer = pushRawRef(clones.a, leaseRef(xferFromRecCard), {
    content: JSON.stringify({ card: xferFromRecCard, owner: SESSION_A, host: "host-a", claimedAt: new Date(NOW).toISOString(), transfer: { fromOwner: SESSION_A, fromHost: "host-a", fromToken: xfrFreeze, toOwners: [SESSION_B], toHosts: ["host-b"], initiatedAt: new Date(NOW + 2 * MIN).toISOString(), updatedAt: new Date(NOW + 2 * MIN).toISOString(), hostRelease: "released", oldEffects: [] } }),
    parents: [xfrFreeze],
  })
  pushRawRef(clones.a, leaseRef(xferFromRecCard), {
    content: JSON.stringify({
      card: xferFromRecCard,
      owner: SESSION_B,
      host: "host-b",
      claimedAt: new Date(NOW + 3 * MIN).toISOString(),
      transferredFrom: {
        fromOwner: SESSION_A,
        fromHost: "host-a",
        fromToken: xfrFreeze,
        transferToken: xfrTransfer,
        initiatedAt: new Date(NOW + 2 * MIN).toISOString(),
        acceptedAt: new Date(NOW + 3 * MIN).toISOString(),
        hostRelease: "released",
        oldEffects: [],
        newEffects: [],
        reconciledEffects: [],
        fencingCoverage: { leaseAuthorityFenced: true, readbackRecorded: true, reportedFencedDestinations: [], unfencedDestinations: [], unknownFencingDestinations: [], allReportedDestinationsFenced: true, note: "Lease fencing covers only destinations with verified opt-in fenced-destination proof enforcing the live leaseToken; unverified caller-supplied flags, unlisted, unfenced, or unknown-fencing destinations are never covered." },
      },
    }),
    parents: [xfrTransfer],
  })
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card: xferFromRecCard, expectedPredecessor: SESSION_A, now: NOW + 4 * MIN, env }).code, "unverified_transfer_lineage")
})
