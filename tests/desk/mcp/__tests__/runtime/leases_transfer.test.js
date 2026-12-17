import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { initFencedDestination, publishFencedEffect, readDestinationEffects } from "../../../../../plugins/desk/mcp/src/runtime/fenced-destination.js"
import { LEASE_MS, acceptTransfer, assessLease, claimCard, initiateTransfer, leasePaths, leaseRef, leaseStatus, verifyLease } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const LEASES_MODULE_URL = new URL("../../../../../plugins/desk/mcp/src/runtime/leases.js", import.meta.url).href
const DRAINS_SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const NOW = Date.parse("2026-11-26T12:00:00Z")
const MIN = 60_000

const writeSession = (copilotHome, id, event) => {
  const dir = path.join(copilotHome, "session-state", id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`)
}

const initSharedAuthority = () => {
  const root = scratch("leases-xfer-git-")
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true })
  git(root, "init", "-q", "--bare", "origin.git")
  const clones = {}
  for (const name of ["a", "b", "c", "d"]) {
    git(root, "clone", "-q", "origin.git", name)
    clones[name] = path.join(root, name)
  }
  return { root, bare: path.join(root, "origin.git"), clones, git }
}

const spawnTransferWorker = (payload) => new Promise((resolve, reject) => {
  const code = `
    import { acceptTransfer, initiateTransfer } from ${JSON.stringify(LEASES_MODULE_URL)};
    const input = JSON.parse(process.env.LEASE_XFER_WORKER);
    const fn = input.op === "initiate" ? initiateTransfer : acceptTransfer;
    try {
      const result = await fn({ ...input.args, env: process.env });
      process.stdout.write(JSON.stringify({ ok: true, result }));
    } catch (error) {
      const detail = error instanceof Error ? { message: error.message, code: error.code } : error;
      process.stdout.write(JSON.stringify({ ok: false, error: detail }));
    }
  `
  execFile(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...payload.env, LEASE_XFER_WORKER: JSON.stringify(payload) },
    timeout: 60_000,
    windowsHide: true,
  }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`${error.message}\n${stderr}`))
    resolve(JSON.parse(stdout))
  })
})

const initFencedDest = (bareAuthority, card) => {
  const root = scratch("leases-xfer-dest-")
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true }).toString("utf8").trim()
  const dest = path.join(root, "dest.git")
  const info = initFencedDestination({ destination: dest, authority: bareAuthority, card, now: NOW })
  git(root, "clone", "-q", info.destination, "work")
  const clone = path.join(root, "work")
  git(clone, "config", "user.name", "writer")
  git(clone, "config", "user.email", "writer@example.test")
  const commitFile = (name, text) => {
    writeFileSync(path.join(clone, name), text)
    git(clone, "add", name)
    git(clone, "commit", "-q", "-m", name)
    return git(clone, "rev-parse", "HEAD")
  }
  return { root, dest: info.destination, clone, commitFile, git }
}

const pushRawCommit = (clone, git, ref, content) => {
  const blob = spawnSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf8", windowsHide: true }).stdout.trim()
  const tree = spawnSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${blob}\tclaim.json\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const commit = git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "seed").toString("utf8").trim()
  git(clone, "push", "-q", "origin", `+${commit}:${ref}`)
  return commit
}

test("planned exclusive handoff on real bare Git rotates tokens, rejects surviving writers, reconciles old/new effects, and keeps single-hop lineage", async () => {
  const { clones, bare, git } = initSharedAuthority()
  const copilotA = scratch("cop-a-")
  const copilotB = scratch("cop-b-")
  const copilotC = scratch("cop-c-")
  // Predecessor remains active (no artificial shutdown) while handing off one active assignment.
  writeSession(copilotA, "sa", { type: "user.message", timestamp: new Date(NOW).toISOString() })
  writeSession(copilotB, "sb", { type: "user.message", timestamp: new Date(NOW).toISOString() })
  writeSession(copilotC, "sc", { type: "user.message", timestamp: new Date(NOW).toISOString() })
  const envA = { ...process.env, COPILOT_HOME: copilotA }
  const envB = { ...process.env, COPILOT_HOME: copilotB }
  const envC = { ...process.env, COPILOT_HOME: copilotC }

  const initial = await claimCard({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", repo: "o/r", branch: "feat/1", now: NOW, env: envA, push: () => null })
  assert.equal(initial.taken, true)
  const t0 = initial.leaseToken

  // Opt-in disposable fenced destination bound to this bare Git authority + card, with one committed op and one absent op.
  const fenced = initFencedDest(bare, "work/handoff")
  fenced.commitFile("step-1.txt", "step 1\n")
  const pub1 = publishFencedEffect({
    destination: fenced.dest,
    clone: fenced.clone,
    card: "work/handoff",
    owner: "sa",
    host: "host-a",
    leaseToken: t0,
    operationId: "commit:step-1",
    targetRef: "refs/heads/feat/1",
    now: NOW + 30_000,
    env: envA,
  })
  assert.equal(pub1.published, true)

  // Active predecessor blocks ordinary `claimCard` takeover from host-b.
  const blockedTake = await claimCard({ authority: clones.b, host: "host-b", card: "work/handoff", owner: "sb", now: NOW + MIN, env: envB, push: () => null })
  assert.equal(blockedTake.taken, false)

  // Phase 1a: Predecessor freezes the assignment with incomplete host release and no effect readback yet -> held fail-closed.
  const opened = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/handoff",
    owner: "sa",
    leaseToken: t0,
    toOwner: "sb",
    toHost: "host-b",
    now: NOW + 2 * MIN,
    env: envA,
  })
  assert.equal(opened.initiated, true)
  assert.equal(opened.updated, false)
  assert.equal(opened.state, "transfer_held")
  assert.equal(opened.previousToken, t0)
  assert.notEqual(opened.transferToken, t0)
  assert.deepEqual(opened.holds.map((h) => h.code), ["incomplete_host_release", "missing_old_effect_readback"])
  assert.equal(opened.fencingCoverage.readbackRecorded, false)
  assert.equal(opened.fencingCoverage.allReportedDestinationsFenced, false)
  const t1 = opened.transferToken

  // Surviving predecessor's old token T0 is immediately rejected as stale_token; intermediate T1 is rejected as transfer_in_progress.
  const staleT0 = await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", leaseToken: t0, env: envA })
  assert.equal(staleT0.valid, false)
  assert.equal(staleT0.reason, "stale_token")
  const midT1 = await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", leaseToken: t1, env: envA })
  assert.equal(midT1.valid, false)
  assert.equal(midT1.reason, "transfer_in_progress")
  assert.equal(midT1.transferState, "transfer_held")

  // Every host sees the exact same deterministic transfer_held verdict from Git (zero cross-host split-view).
  for (const [clone, host, env] of [[clones.a, "host-a", envA], [clones.b, "host-b", envB], [clones.c, "host-c", envC]]) {
    const stat = await leaseStatus({ authority: clone, host, now: NOW + 3 * MIN, env, push: () => null })
    assert.equal(stat.leases[0].state, "transfer_held")
    assert.equal(stat.leases[0].transfer.transferToken, t1)
  }

  // Successor cannot accept while host release is incomplete or readbacks are missing.
  const refusedHeld = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/handoff", owner: "sb", transferToken: t1, now: NOW + 3 * MIN, env: envB })
  assert.equal(refusedHeld.transferred, false)
  assert.equal(refusedHeld.reason, "incomplete_host_release")
  assert.deepEqual(refusedHeld.holds.map((h) => h.code), ["incomplete_host_release", "missing_old_effect_readback", "missing_new_effect_readback"])

  // Phase 1b: Host layer confirms release and runs real destination readback (atomically freezing the destination fence at T1).
  const oldReadback = await readDestinationEffects({
    destination: fenced.dest,
    card: "work/handoff",
    operations: ["commit:step-1", "deploy:step-2"],
    targetRef: "refs/heads/feat/1",
    authority: bare,
    now: NOW + 3.5 * MIN,
    env: envA,
  })
  assert.equal(oldReadback.fenced, true)
  const oldEffects = oldReadback.effects
  const updated = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/handoff",
    owner: "sa",
    leaseToken: t1,
    hostRelease: "released",
    oldEffects,
    now: NOW + 4 * MIN,
    env: envA,
  })
  assert.equal(updated.initiated, true)
  assert.equal(updated.updated, true)
  assert.equal(updated.state, "transferring")
  assert.deepEqual(updated.holds, [])
  assert.deepEqual(updated.fencingCoverage.reportedFencedDestinations, [fenced.dest])
  assert.equal(updated.fencingCoverage.allReportedDestinationsFenced, true)
  const t1Ready = updated.transferToken

  // No-op update with identical scope/release/effects refuses without rotating transferToken.
  const noop = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/handoff",
    owner: "sa",
    leaseToken: t1Ready,
    now: NOW + 4 * MIN,
    env: envA,
  })
  assert.equal(noop.initiated, false)
  assert.equal(noop.reason, "no_transfer_change")
  assert.equal(noop.transferToken, t1Ready)

  // Phase 2: Successor runs its own independent destination readback and atomically accepts exclusive ownership.
  const newReadback = await readDestinationEffects({
    destination: fenced.dest,
    card: "work/handoff",
    operations: ["commit:step-1", "deploy:step-2"],
    targetRef: "refs/heads/feat/1",
    authority: bare,
    now: NOW + 4.5 * MIN,
    env: envB,
  })
  assert.equal(newReadback.fenced, true)
  const accepted = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/handoff",
    owner: "sb",
    transferToken: t1Ready,
    newEffects: newReadback.effects,
    now: NOW + 5 * MIN,
    env: envB,
  })
  assert.equal(accepted.transferred, true)
  assert.equal(accepted.owner, "sb")
  assert.equal(accepted.host, "host-b")
  assert.equal(accepted.previousOwner, "sa")
  assert.equal(accepted.previousToken, t0)
  assert.equal(accepted.previousTransferToken, t1Ready)
  assert.deepEqual(accepted.reconciledEffects.map((r) => [r.key, r.disposition]), [
    ["commit:step-1", "already_applied_do_not_replay"],
    ["deploy:step-2", "confirmed_absent_safe_to_apply"],
  ])
  const t2 = accepted.leaseToken

  // Verify Git commit parent chain T0 -> T1 -> T1Ready -> T2 on the bare authority.
  const tip = git(clones.a, "--git-dir", bare, "rev-parse", leaseRef("work/handoff")).toString("utf8").trim()
  assert.equal(tip, t2)
  assert.equal(git(clones.a, "--git-dir", bare, "rev-parse", `${t2}^`).toString("utf8").trim(), t1Ready)
  assert.equal(git(clones.a, "--git-dir", bare, "rev-parse", `${t1Ready}^`).toString("utf8").trim(), t1)
  assert.equal(git(clones.a, "--git-dir", bare, "rev-parse", `${t1}^`).toString("utf8").trim(), t0)

  // Surviving predecessor cannot verify T0, T1, T1Ready, or steal T2; successor verifies T2 cleanly.
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", leaseToken: t0, env: envA })).reason, "stale_token")
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", leaseToken: t1Ready, env: envA })).reason, "stale_token")
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sa", leaseToken: t2, env: envA })).reason, "owner_mismatch")
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "work/handoff", owner: "sb", leaseToken: t2, env: envA })).reason, "host_mismatch")
  assert.equal((await verifyLease({ authority: clones.b, host: "host-b", card: "work/handoff", owner: "sb", leaseToken: t2, env: envB })).valid, true)

  // Retrying accept with the already-accepted transfer token tells the caller its own acceptance landed.
  const retryAccept = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/handoff", owner: "sb", transferToken: t1Ready, newEffects: oldEffects, now: NOW + 6 * MIN, env: envB })
  assert.equal(retryAccept.transferred, false)
  assert.equal(retryAccept.reason, "no_active_transfer")
  assert.equal(retryAccept.alreadyAcceptedByCaller, true)
  assert.equal(retryAccept.currentToken, t2)

  // Second hop (sb@host-b -> sc@host-c) keeps transferredFrom bounded to one hop (no recursive nesting).
  const hop2Open = await initiateTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/handoff",
    owner: "sb",
    leaseToken: t2,
    toOwner: "sc",
    toHost: "host-c",
    hostRelease: "released",
    oldEffects: [],
    now: NOW + 7 * MIN,
    env: envB,
  })
  assert.equal(hop2Open.initiated, true)
  const hop2Accept = await acceptTransfer({
    authority: clones.c,
    host: "host-c",
    card: "work/handoff",
    owner: "sc",
    transferToken: hop2Open.transferToken,
    newEffects: [],
    repo: "o/r2",
    branch: "feat/2",
    now: NOW + 8 * MIN,
    env: envC,
  })
  assert.equal(hop2Accept.transferred, true)
  assert.equal(hop2Accept.transferredFrom.fromOwner, "sb")
  assert.equal("transferredFrom" in hop2Accept.transferredFrom, false)
  const finalStatus = await leaseStatus({ authority: clones.c, host: "host-c", now: NOW + 9 * MIN, env: envC, push: () => null })
  assert.equal(finalStatus.leases[0].state, "held")
  assert.equal(finalStatus.leases[0].owner, "sc")
  assert.equal(finalStatus.leases[0].transferredFrom.fromOwner, "sb")
})

test("two contenders racing concurrently on real bare Git elect strictly one winner via CAS, and retargeting recovers a failed successor", async () => {
  const { clones, bare, git } = initSharedAuthority()
  const env = { ...process.env, COPILOT_HOME: scratch("cop-race-") }

  const initial = await claimCard({ authority: clones.a, host: "host-a", card: "work/race", owner: "sa", now: NOW, env, push: () => null })
  assert.equal(initial.taken, true)

  // Open a handoff explicitly scoped to two contenders: sb@host-b and sc@host-c (sd@host-d is out of scope).
  const raceDest = initFencedDest(bare, "work/race")
  const freezeOpen = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/race",
    owner: "sa",
    leaseToken: initial.leaseToken,
    toOwners: ["sb", "sc", "sb"],
    toHosts: ["host-b", "host-c"],
    hostRelease: "released",
    now: NOW + MIN,
    env,
  })
  assert.equal(freezeOpen.initiated, true)
  const fx = (await readDestinationEffects({ destination: raceDest.dest, card: "work/race", operations: ["k1"], authority: bare, now: NOW + MIN + 1000, env })).effects
  const open = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/race",
    owner: "sa",
    leaseToken: freezeOpen.transferToken,
    oldEffects: fx,
    now: NOW + MIN + 2000,
    env,
  })
  assert.equal(open.initiated, true)
  assert.equal(open.state, "transferring")
  assert.deepEqual(open.transfer.toOwners, ["sb", "sc"])

  // Out-of-scope contender (owner or host) is rejected fail-closed before touching Git.
  const wrongOwner = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/race", owner: "sd", transferToken: open.transferToken, newEffects: fx, now: NOW + 2 * MIN, env })
  assert.equal(wrongOwner.transferred, false)
  assert.equal(wrongOwner.reason, "scope_mismatch")
  const wrongHost = await acceptTransfer({ authority: clones.d, host: "host-d", card: "work/race", owner: "sb", transferToken: open.transferToken, newEffects: fx, now: NOW + 2 * MIN, env })
  assert.equal(wrongHost.transferred, false)
  assert.equal(wrongHost.reason, "scope_mismatch")

  // Two real OS processes race concurrently against the bare Git remote to accept the same transferToken.
  const race = await Promise.all([
    spawnTransferWorker({ op: "accept", env: { COPILOT_HOME: scratch("cop-w1-") }, args: { authority: clones.b, host: "host-b", card: "work/race", owner: "sb", transferToken: open.transferToken, newEffects: fx, now: NOW + 3 * MIN } }),
    spawnTransferWorker({ op: "accept", env: { COPILOT_HOME: scratch("cop-w2-") }, args: { authority: clones.c, host: "host-c", card: "work/race", owner: "sc", transferToken: open.transferToken, newEffects: fx, now: NOW + 3 * MIN } }),
  ])
  assert.ok(race.every((r) => r.ok), JSON.stringify(race))
  const winners = race.filter((r) => r.result.transferred)
  const losers = race.filter((r) => !r.result.transferred)
  assert.equal(winners.length, 1, `expected strictly 1 winner, got ${JSON.stringify(race)}`)
  assert.equal(losers.length, 1)
  assert.ok(["transfer_conflict", "no_active_transfer"].includes(losers[0].result.reason), losers[0].result.reason)
  assert.equal(losers[0].result.currentOwner, winners[0].result.owner)
  assert.equal(losers[0].result.currentToken, winners[0].result.leaseToken)
  assert.equal(git(clones.a, "--git-dir", bare, "rev-parse", leaseRef("work/race")).toString("utf8").trim(), winners[0].result.leaseToken)

  // Monotonic retargeting recovers when an intended successor fails without ever unfreezing T0.
  const c2 = await claimCard({ authority: clones.a, host: "host-a", card: "work/retarget", owner: "sa", now: NOW, env, push: () => null })
  const open2 = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/retarget",
    owner: "sa",
    leaseToken: c2.leaseToken,
    toOwner: "dead-s",
    toHost: "host-b",
    hostRelease: "released",
    oldEffects: [],
    now: NOW + MIN,
    env,
  })
  const retargeted = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/retarget",
    owner: "sa",
    leaseToken: open2.transferToken,
    toOwner: "live-s",
    toHost: "host-c",
    now: NOW + 2 * MIN,
    env,
  })
  assert.equal(retargeted.initiated, true)
  assert.equal(retargeted.updated, true)
  assert.notEqual(retargeted.transferToken, open2.transferToken)
  // Old target's stale transferToken is rejected; predecessor's original token stays dead.
  const staleTarget = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/retarget", owner: "dead-s", transferToken: open2.transferToken, newEffects: [], now: NOW + 3 * MIN, env })
  assert.equal(staleTarget.transferred, false)
  assert.equal(staleTarget.reason, "stale_transfer_token")
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "work/retarget", owner: "sa", leaseToken: c2.leaseToken, env })).reason, "stale_token")
  const liveAccepted = await acceptTransfer({ authority: clones.c, host: "host-c", card: "work/retarget", owner: "live-s", transferToken: retargeted.transferToken, newEffects: [], now: NOW + 3 * MIN, env })
  assert.equal(liveAccepted.transferred, true)
})

test("uncertain effects, unfenced destinations, readback drift, and unknown host release all hold fail-closed without claiming coverage", async () => {
  const { clones, bare } = initSharedAuthority()
  const env = { ...process.env, COPILOT_HOME: scratch("cop-fx-") }

  const base = await claimCard({ authority: clones.a, host: "host-a", card: "work/fx", owner: "sa", now: NOW, env, push: () => null })
  const fxDest = initFencedDest(bare, "work/fx")
  fxDest.commitFile("applied.txt", "applied\n")
  const pubApplied = publishFencedEffect({
    destination: fxDest.dest,
    clone: fxDest.clone,
    card: "work/fx",
    owner: "sa",
    host: "host-a",
    leaseToken: base.leaseToken,
    operationId: "k-applied",
    targetRef: "refs/heads/b",
    now: NOW + 10_000,
    env,
  })
  assert.equal(pubApplied.published, true)

  // Open with unknown host release + uncertain, unfenced, unknown-fencing, and unverified caller-supplied "fenced" effects.
  const held = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/fx",
    owner: "sa",
    leaseToken: base.leaseToken,
    toOwner: "sb",
    toHost: "host-b",
    hostRelease: "unknown",
    oldEffects: [
      { key: "e-uncertain", destination: "sink:fenced-a", fencing: "fenced", state: "unknown" },
      { key: "e-unfenced", destination: "webhook:external", fencing: "unfenced", state: "absent" },
      { key: "e-unk-fence", destination: "api:opaque", fencing: "unknown", state: "applied", ref: "r-1" },
      { key: "e-mixed", destination: "sink:fenced-a", fencing: "unfenced", state: "absent" },
    ],
    now: NOW + MIN,
    env,
  })
  assert.equal(held.initiated, true)
  assert.equal(held.state, "transfer_held")
  assert.deepEqual(held.fencingCoverage.reportedFencedDestinations, [])
  assert.deepEqual(held.fencingCoverage.unfencedDestinations, ["sink:fenced-a", "webhook:external"])
  assert.deepEqual(held.fencingCoverage.unknownFencingDestinations, ["api:opaque", "sink:fenced-a"])
  assert.equal(held.fencingCoverage.allReportedDestinationsFenced, false)
  assert.match(held.fencingCoverage.note, /never covered/i)
  assert.ok(held.holds.some((h) => h.code === "unverified_destination_fencing"))

  const refuseHeld = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/fx", owner: "sb", transferToken: held.transferToken, newEffects: [], now: NOW + 2 * MIN, env })
  assert.equal(refuseHeld.transferred, false)
  assert.equal(refuseHeld.reason, "unknown_host_release")
  assert.ok(refuseHeld.holds.some((h) => h.code === "unfenced_destination"))
  assert.ok(refuseHeld.holds.some((h) => h.code === "unknown_destination_fencing"))
  assert.ok(refuseHeld.holds.some((h) => h.code === "uncertain_effect_outcome"))

  // Reconcile pre-transfer effects cleanly from real destination readback so we can test every post-transfer readback failure mode.
  const cleanOld = (await readDestinationEffects({ destination: fxDest.dest, card: "work/fx", operations: ["k-applied", "k-absent"], targetRef: "refs/heads/b", authority: bare, now: NOW + 2.5 * MIN, env })).effects
  const ready = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/fx",
    owner: "sa",
    leaseToken: held.transferToken,
    hostRelease: "released",
    oldEffects: cleanOld,
    now: NOW + 3 * MIN,
    env,
  })
  assert.equal(ready.state, "transferring")

  // 1. Missing pre-transfer key in successor readback.
  const missingKey = await acceptTransfer({ authority: clones.b, host: "host-b", card: "work/fx", owner: "sb", transferToken: ready.transferToken, newEffects: [cleanOld[0]], now: NOW + 4 * MIN, env })
  assert.equal(missingKey.transferred, false)
  assert.equal(missingKey.reason, "missing_effect_readback")

  // 2. Unexpected extra keys (including unfenced, unknown fencing, and unknown state).
  const extraKeys = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: ready.transferToken,
    newEffects: [
      ...cleanOld,
      { key: "extra-fenced", destination: "sink:extra", fencing: "fenced", state: "absent" },
      { key: "extra-unfenced", destination: "ext:un", fencing: "unfenced", state: "applied", ref: "x1" },
      { key: "extra-unk", destination: "ext:unk", fencing: "unknown", state: "unknown" },
    ],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(extraKeys.transferred, false)
  assert.equal(extraKeys.reason, "unexpected_effect_readback")
  assert.ok(extraKeys.holds.some((h) => h.code === "unfenced_destination"))
  assert.ok(extraKeys.holds.some((h) => h.code === "unknown_destination_fencing"))
  assert.ok(extraKeys.holds.some((h) => h.code === "uncertain_effect_outcome"))

  // 3. Surviving writer drift: state flipped from absent to applied.
  const stateFlip = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: ready.transferToken,
    newEffects: [cleanOld[0], { ...cleanOld[1], state: "applied", ref: "rogue-1" }],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(stateFlip.transferred, false)
  assert.ok(stateFlip.holds.some((h) => h.code === "effect_readback_mismatch"))

  // 4. Surviving writer drift: applied ref changed, and absent ref added or removed.
  const refDrift = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: ready.transferToken,
    newEffects: [{ ...cleanOld[0], ref: "sha-2" }, cleanOld[1]],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(refDrift.transferred, false)
  assert.ok(refDrift.holds.some((h) => h.code === "effect_readback_mismatch"))
  const absentRefAdded = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: ready.transferToken,
    newEffects: [cleanOld[0], { ...cleanOld[1], ref: "r-new" }],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(absentRefAdded.transferred, false)
  assert.equal(absentRefAdded.reason, "effect_readback_mismatch")
  const withAbsentRef = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/fx",
    owner: "sa",
    leaseToken: ready.transferToken,
    oldEffects: [cleanOld[0], { ...cleanOld[1], ref: "r-old" }],
    now: NOW + 4 * MIN,
    env,
  })
  const absentRefDropped = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: withAbsentRef.transferToken,
    newEffects: [cleanOld[0], cleanOld[1]],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(absentRefDropped.transferred, false)
  assert.equal(absentRefDropped.reason, "effect_readback_mismatch")
  const restoredReady = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/fx",
    owner: "sa",
    leaseToken: withAbsentRef.transferToken,
    oldEffects: cleanOld,
    now: NOW + 4 * MIN,
    env,
  })
  const readyToken = restoredReady.transferToken

  // 5. Destination changed between old and new readback, and missing newEffects never reports full fenced coverage.
  const missingNewFx = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: readyToken,
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(missingNewFx.transferred, false)
  assert.equal(missingNewFx.reason, "missing_new_effect_readback")
  assert.equal(missingNewFx.fencingCoverage.readbackRecorded, false)
  assert.equal(missingNewFx.fencingCoverage.allReportedDestinationsFenced, false)

  const destDrift = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: readyToken,
    newEffects: [{ ...cleanOld[0], destination: "git:other/b" }, cleanOld[1]],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(destDrift.transferred, false)
  assert.ok(destDrift.holds.some((h) => h.code === "effect_readback_mismatch"))
  assert.ok(destDrift.holds.some((h) => h.code === "unverified_destination_fencing"))

  // 6. Successor observes unknown state or unfenced/unknown fencing on a known key, and divergent old/new fencing preserves both holds with exact destination attribution.
  const postUnknown = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: readyToken,
    newEffects: [
      { key: "k-applied", destination: fxDest.dest, fencing: "unfenced", state: "unknown" },
      { key: "k-absent", destination: fxDest.dest, fencing: "unknown", state: "absent" },
    ],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(postUnknown.transferred, false)
  assert.ok(postUnknown.holds.some((h) => h.code === "unfenced_destination" && h.destination === fxDest.dest))
  assert.ok(postUnknown.holds.some((h) => h.code === "unknown_destination_fencing" && h.destination === fxDest.dest))
  assert.ok(postUnknown.holds.some((h) => h.code === "uncertain_effect_outcome"))

  const mixedOld = await initiateTransfer({
    authority: clones.a,
    host: "host-a",
    card: "work/fx",
    owner: "sa",
    leaseToken: readyToken,
    oldEffects: [{ key: "k-mixed", destination: "old-dest", fencing: "unfenced", state: "absent" }],
    now: NOW + 4 * MIN,
    env,
  })
  const mixedAccept = await acceptTransfer({
    authority: clones.b,
    host: "host-b",
    card: "work/fx",
    owner: "sb",
    transferToken: mixedOld.transferToken,
    newEffects: [{ key: "k-mixed", destination: "new-dest", fencing: "unknown", state: "absent" }],
    now: NOW + 4 * MIN,
    env,
  })
  assert.equal(mixedAccept.transferred, false)
  assert.ok(mixedAccept.holds.some((h) => h.code === "unfenced_destination" && h.destination === "old-dest"))
  assert.ok(mixedAccept.holds.some((h) => h.code === "unknown_destination_fencing" && h.destination === "new-dest"))

  // Setting oldEffects back to null re-holds on missing_old_effect_readback.
  const cleared = await initiateTransfer({ authority: clones.a, host: "host-a", card: "work/fx", owner: "sa", leaseToken: mixedOld.transferToken, oldEffects: null, now: NOW + 5 * MIN, env })
  assert.equal(cleared.state, "transfer_held")
  assert.equal(cleared.holds[0].code, "missing_old_effect_readback")
})

test("no timeout takeover, no forced steal, no self-handoff clock reset, and cold recovery works strictly from bare Git", async () => {
  const { clones, bare } = initSharedAuthority()
  const copilotA = scratch("cop-cold-a-")
  writeSession(copilotA, "sa", { type: "session.shutdown", timestamp: new Date(NOW).toISOString() })
  const envA = { ...process.env, COPILOT_HOME: copilotA }

  const c1 = await claimCard({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "sa", now: NOW, env: envA, push: () => null })
  // Self-handoff to same owner on same host is forbidden.
  const selfOpen = await initiateTransfer({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "sa", leaseToken: c1.leaseToken, toOwner: "sa", toHost: "host-a", now: NOW + MIN, env: envA })
  assert.equal(selfOpen.initiated, false)
  assert.equal(selfOpen.reason, "self_transfer_forbidden")

  // Open transfer with hostRelease incomplete (held) and also test ready (transferring) against time lapse + ended session.
  const held = await initiateTransfer({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "sa", leaseToken: c1.leaseToken, toOwners: ["sa", "sb"], toHosts: ["host-a", "host-b"], hostRelease: "incomplete", oldEffects: [], now: NOW + MIN, env: envA })
  assert.equal(held.state, "transfer_held")

  // Even 10x LEASE_MS later AND with predecessor's local session shut down, claimCard refuses takeover!
  const stealHeld = await claimCard({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "thief", now: NOW + 10 * LEASE_MS, env: envA, push: () => null })
  assert.equal(stealHeld.taken, false)
  assert.equal(stealHeld.state, "transfer_held")
  assert.match(stealHeld.status[0], /resolve the hold via drains leases handoff/)

  // Self-accept by predecessor is forbidden even when predecessor appeared in a multi-host target list.
  const selfAccept = await acceptTransfer({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "sa", transferToken: held.transferToken, newEffects: [], now: NOW + 2 * MIN, env: envA })
  assert.equal(selfAccept.transferred, false)
  assert.equal(selfAccept.reason, "self_accept_forbidden")

  // Confirm host release so state becomes transferring; claimCard STILL refuses takeover after 10x LEASE_MS!
  const ready = await initiateTransfer({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "sa", leaseToken: held.transferToken, hostRelease: "released", now: NOW + 2 * MIN, env: envA })
  assert.equal(ready.state, "transferring")
  const stealReady = await claimCard({ authority: clones.a, host: "host-a", card: "work/no-steal", owner: "thief", now: NOW + 10 * LEASE_MS, env: envA, push: () => null })
  assert.equal(stealReady.taken, false)
  assert.equal(stealReady.state, "transferring")
  assert.match(stealReady.status[0], /run drains leases accept/)

  // Cold recovery: brand-new clone of the bare Git authority with zero prior state or chat history.
  const coldRoot = scratch("cold-clone-")
  execFileSync("git", ["clone", "-q", bare, "cold"], { cwd: coldRoot, stdio: "pipe", windowsHide: true })
  const coldClone = path.join(coldRoot, "cold")
  const coldEnv = { ...process.env, COPILOT_HOME: scratch("cold-cop-") }
  const observed = await leaseStatus({ authority: coldClone, host: "host-b", now: NOW + 5 * LEASE_MS, env: coldEnv, push: () => null })
  assert.equal(observed.leases.length, 1)
  assert.equal(observed.leases[0].state, "transferring")
  assert.equal(observed.leases[0].transfer.transferToken, ready.transferToken)
  const coldDone = await acceptTransfer({ authority: coldClone, host: "host-b", card: "work/no-steal", owner: "sb", transferToken: observed.leases[0].transfer.transferToken, newEffects: [], now: NOW + 5 * LEASE_MS, env: coldEnv })
  assert.equal(coldDone.transferred, true)
  assert.equal(coldDone.owner, "sb")
  assert.equal((await verifyLease({ authority: coldClone, host: "host-b", card: "work/no-steal", owner: "sb", leaseToken: coldDone.leaseToken, env: coldEnv })).valid, true)
})

test("validation, guardrails, local-mode token rotation, conflicts, and corrupt remote transfer refs all fail closed", async () => {
  const { clones, git } = initSharedAuthority()
  const env = { ...process.env, COPILOT_HOME: scratch("cop-val-") }

  // Missing/invalid inputs throw coded errors.
  await assert.rejects(() => initiateTransfer({ authority: clones.a, host: "host-a", card: " ", owner: "sa", leaseToken: "tok", env }), (e) => typeof e.leasesTransferInputInvalid === "string")
  await assert.rejects(() => initiateTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "sa", leaseToken: "tok", hostRelease: "bogus", env }), (e) => typeof e.leasesTransferInputInvalid === "string")
  await assert.rejects(() => initiateTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "sa", leaseToken: "tok", toOwners: [], env }), (e) => typeof e.leasesTransferInputInvalid === "string")
  await assert.rejects(() => initiateTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "sa", leaseToken: "tok", toOwners: [" "], env }), (e) => typeof e.leasesTransferInputInvalid === "string")
  await assert.rejects(() => acceptTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "", transferToken: "tok", env }), (e) => typeof e.leasesTransferInputInvalid === "string")

  // Invalid effect arrays throw leasesEffectsInvalid.
  const badEffects = [
    "not-array",
    ["not-object"],
    [{ key: "", destination: "d", fencing: "fenced", state: "absent" }],
    [{ key: "k", destination: "d", fencing: "fenced", state: "absent" }, { key: "k", destination: "d", fencing: "fenced", state: "absent" }],
    [{ key: "k", destination: "", fencing: "fenced", state: "absent" }],
    [{ key: "k", destination: "d", fencing: "bad", state: "absent" }],
    [{ key: "k", destination: "d", fencing: "fenced", state: "none" }],
    [{ key: "k", destination: "d", fencing: "fenced", state: "applied" }],
    [{ key: "k", destination: "d", fencing: "fenced", state: "absent", ref: "   " }],
  ]
  for (const fx of badEffects) {
    await assert.rejects(() => initiateTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "sa", leaseToken: "tok", oldEffects: fx, env }), (e) => typeof e.leasesEffectsInvalid === "string")
  }
  await assert.rejects(() => acceptTransfer({ authority: clones.a, host: "host-a", card: "t/c", owner: "sb", transferToken: "tok", newEffects: "bad", env }), (e) => typeof e.leasesEffectsInvalid === "string")

  // Refusals for missing lease, stale token, owner/host mismatch, missing scope, and no active transfer.
  assert.equal((await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/none", owner: "sa", leaseToken: "tok", toOwner: "sb", toHost: "host-b", env })).reason, "no_lease")
  assert.equal((await acceptTransfer({ authority: clones.a, host: "host-a", card: "t/none", owner: "sb", transferToken: "tok", newEffects: [], env })).reason, "no_lease")

  const claimed = await claimCard({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", now: NOW, env, push: () => null })
  assert.equal((await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: "wrong", toOwner: "sb", toHost: "host-b", env })).reason, "stale_token")
  assert.equal((await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "other", leaseToken: claimed.leaseToken, toOwner: "sb", toHost: "host-b", env })).reason, "owner_mismatch")
  assert.equal((await initiateTransfer({ authority: clones.b, host: "host-b", card: "t/guards", owner: "sa", leaseToken: claimed.leaseToken, toOwner: "sb", toHost: "host-b", env })).reason, "host_mismatch")
  assert.equal((await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: claimed.leaseToken, env })).reason, "transfer_scope_required")
  assert.equal((await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: claimed.leaseToken, toOwner: "sb", env })).reason, "transfer_scope_required")
  const noActive = await acceptTransfer({ authority: clones.b, host: "host-b", card: "t/guards", owner: "sb", transferToken: claimed.leaseToken, newEffects: [], env })
  assert.equal(noActive.reason, "no_active_transfer")
  assert.equal(noActive.alreadyAcceptedByCaller, false)

  // Git CAS conflict on initiateTransfer and acceptTransfer via injected conflict push.
  const openForConflict = await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: claimed.leaseToken, toOwner: "sb", toHost: "host-b", hostRelease: "released", oldEffects: [], now: NOW, env })
  assert.equal(openForConflict.initiated, true)
  const staleDuringTransfer = await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: claimed.leaseToken, hostRelease: "released", env })
  assert.equal(staleDuringTransfer.reason, "stale_token")
  assert.equal(staleDuringTransfer.state, "transferring")

  const conflictSpawn = (cmd, args, opts) => {
    if (args[2] === "push") return { status: 1, stdout: "", stderr: "! [rejected] (stale info)\n" }
    return spawnSync(cmd, args, opts)
  }
  const initConflict = await initiateTransfer({ authority: clones.a, host: "host-a", card: "t/guards", owner: "sa", leaseToken: openForConflict.transferToken, toOwner: "sc", now: NOW + MIN, env, spawn: conflictSpawn })
  assert.equal(initConflict.initiated, false)
  assert.equal(initConflict.reason, "transfer_conflict")
  assert.equal(initConflict.state, "transferring")

  const acceptConflict = await acceptTransfer({ authority: clones.b, host: "host-b", card: "t/guards", owner: "sb", transferToken: openForConflict.transferToken, newEffects: [], now: NOW + MIN, env, spawn: conflictSpawn })
  assert.equal(acceptConflict.transferred, false)
  assert.equal(acceptConflict.reason, "transfer_conflict")
  assert.equal(acceptConflict.state, "transferring")

  // Corrupt remote transfer records throw leasesAuthorityInvalid on read (zero wildcard toHosts, no padded strings, no non-string dates, no self-only targets).
  const validTransfer = { fromOwner: "sa", fromHost: "host-a", fromToken: "a".repeat(40), toOwners: ["sb"], toHosts: ["host-b"], initiatedAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), hostRelease: "released", oldEffects: [] }
  const badTransfers = [
    null,
    { ...validTransfer, fromOwner: "other" },
    { ...validTransfer, fromOwner: " sa " },
    { ...validTransfer, fromToken: "" },
    { ...validTransfer, fromHost: "" },
    { ...validTransfer, fromHost: "host-wrong" },
    { ...validTransfer, initiatedAt: "not-a-date" },
    { ...validTransfer, initiatedAt: 1 },
    { ...validTransfer, hostRelease: "bogus" },
    { ...validTransfer, toOwners: [] },
    { ...validTransfer, toOwners: [" sb "] },
    { ...validTransfer, toHosts: [] },
    { ...validTransfer, toHosts: [""] },
    { ...validTransfer, toOwners: ["sa"], toHosts: ["host-a"] },
    { ...validTransfer, oldEffects: "bad" },
    { ...validTransfer, oldEffects: [{ key: " k ", destination: "d", fencing: "fenced", state: "absent" }] },
  ]
  for (const bad of badTransfers) {
    pushRawCommit(clones.a, git, leaseRef("t/corrupt-xfer"), JSON.stringify({ card: "t/corrupt-xfer", owner: "sa", host: "host-a", transfer: bad }))
    await assert.rejects(() => leaseStatus({ authority: clones.b, host: "host-b", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")
  }

  // Multi-host keepers.json without shared repo refuses initiateTransfer and acceptTransfer.
  const mhState = scratch("mh-xfer-")
  const mhEnv = { ...process.env, XDG_STATE_HOME: mhState, COPILOT_HOME: path.join(mhState, "cop") }
  const mhPaths = leasePaths({ env: mhEnv })
  mkdirSync(path.dirname(mhPaths.config), { recursive: true })
  writeFileSync(mhPaths.config, JSON.stringify({ host: "laptop", peers: [{ host: "mini" }] }))
  await assert.rejects(() => initiateTransfer({ paths: mhPaths, card: "t/c", owner: "s1", leaseToken: "tok", toOwner: "s2", env: mhEnv }), (e) => typeof e.leasesAuthorityRequired === "string")
  await assert.rejects(() => acceptTransfer({ paths: mhPaths, card: "t/c", owner: "s2", transferToken: "tok", newEffects: [], env: mhEnv }), (e) => typeof e.leasesAuthorityRequired === "string")

  // Single-host local claims.json mode rotates tokens monotonically even at identical timestamps, holds unverified fenced claims fail-closed, and handles malformed stored transfers fail-closed.
  const localDir = scratch("local-xfer-")
  const localPaths = { claims: path.join(localDir, "claims.json") }
  const localEnv = { ...process.env, COPILOT_HOME: path.join(localDir, "cop") }
  const l0 = await claimCard({ paths: localPaths, host: "host-local", card: "t/local", owner: "s1", now: NOW, env: localEnv, push: () => null })
  const l1 = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/local", owner: "s1", leaseToken: l0.leaseToken, toOwner: "s2", hostRelease: "incomplete", oldEffects: [{ key: "k", destination: "d", fencing: "fenced", state: "absent", ref: "r0" }], now: NOW, env: localEnv })
  assert.equal(l1.initiated, true)
  assert.equal(l1.state, "transfer_held")
  assert.ok(l1.holds.some((h) => h.code === "unverified_destination_fencing"))
  assert.notEqual(l1.transferToken, l0.leaseToken)
  // Local mode cannot verify fenced external destinations; clearing to zero external effects ([]) completes cleanly.
  const l1b = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/local", owner: "s1", leaseToken: l1.transferToken, hostRelease: "released", oldEffects: [], now: NOW, env: localEnv })
  assert.equal(l1b.initiated, true)
  assert.notEqual(l1b.transferToken, l1.transferToken)
  const l2 = await acceptTransfer({ paths: localPaths, host: "host-local", card: "t/local", owner: "s2", transferToken: l1b.transferToken, newEffects: [], now: NOW, env: localEnv })
  assert.equal(l2.transferred, true)
  assert.notEqual(l2.leaseToken, l1b.transferToken)

  // Local mode CAS conflict when claims.json changes before lock acquisition.
  const lockRace = await claimCard({ paths: localPaths, host: "host-local", card: "t/local-race", owner: "s1", now: NOW, env: localEnv, push: () => null })
  const openLocalRace = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/local-race", owner: "s1", leaseToken: lockRace.leaseToken, toOwner: "s2", hostRelease: "released", oldEffects: [], now: NOW, env: localEnv })
  assert.equal(openLocalRace.initiated, true)
  // Trigger local conflict by racing two concurrent child processes on the same claims.json.
  const localRace = await Promise.all([
    spawnTransferWorker({ op: "accept", env: { COPILOT_HOME: path.join(localDir, "cop") }, args: { paths: localPaths, host: "host-local", card: "t/local-race", owner: "s2", transferToken: openLocalRace.transferToken, newEffects: [], now: NOW } }),
    spawnTransferWorker({ op: "initiate", env: { COPILOT_HOME: path.join(localDir, "cop") }, args: { paths: localPaths, host: "host-local", card: "t/local-race", owner: "s1", leaseToken: openLocalRace.transferToken, toOwner: "s3", now: NOW } }),
  ])
  assert.ok(localRace.every((r) => r.ok), JSON.stringify(localRace))
  assert.equal(localRace.filter((r) => r.result.transferred || r.result.initiated).length, 1)

  // Malformed local transfer record fails closed in assessLease, leaseStatus, initiateTransfer, and acceptTransfer.
  const badLocal = { card: "t/bad-local", owner: "s1", transfer: { fromOwner: "wrong" } }
  writeFileSync(localPaths.claims, JSON.stringify({ claims: [badLocal] }))
  const badAssess = assessLease({ claim: badLocal, now: NOW })
  assert.equal(badAssess.state, "transfer_held")
  assert.equal(badAssess.holds[0].code, "invalid_transfer_record")
  const badStat = await leaseStatus({ paths: localPaths, host: "host-local", now: NOW, env: localEnv, push: () => null })
  assert.equal(badStat.leases[0].state, "transfer_held")
  assert.equal("transfer" in badStat.leases[0], false)
  const badTok = badStat.leases[0].leaseToken
  assert.equal((await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/bad-local", owner: "s1", leaseToken: badTok, hostRelease: "released", env: localEnv })).reason, "invalid_transfer_record")
  assert.equal((await acceptTransfer({ paths: localPaths, host: "host-local", card: "t/bad-local", owner: "s2", transferToken: badTok, newEffects: [], env: localEnv })).reason, "invalid_transfer_record")

  // Direct local-mode transfer_conflict coverage when claims.json is modified or cleared while waiting on claims.lock,
  // plus legacy claims without host/claimedAt and explicit paths.lock.
  const explicitLocalPaths = { claims: localPaths.claims, lock: `${localPaths.claims}.lock` }
  writeFileSync(localPaths.claims, JSON.stringify({ claims: [{ card: "t/legacy-xfer", owner: "s1" }] }))
  const legacyStat = (await leaseStatus({ paths: explicitLocalPaths, host: "host-local", now: NOW, env: localEnv, push: () => null })).leases[0]
  const legacyOpened = await initiateTransfer({ paths: explicitLocalPaths, host: "host-local", card: "t/legacy-xfer", owner: "s1", leaseToken: legacyStat.leaseToken, toOwner: "s2", hostRelease: "released", oldEffects: [], now: NOW, env: localEnv })
  assert.equal(legacyOpened.initiated, true)
  const legacyAccepted = await acceptTransfer({ paths: explicitLocalPaths, host: "host-local", card: "t/legacy-xfer", owner: "s2", transferToken: legacyOpened.transferToken, newEffects: [], now: NOW, env: localEnv })
  assert.equal(legacyAccepted.transferred, true)

  // Local mode missing-card refusals and accepting a pre-seeded transfer record without revision.
  assert.equal((await initiateTransfer({ paths: explicitLocalPaths, host: "host-local", card: "t/missing-local", owner: "s1", leaseToken: "tok", toOwner: "s2", env: localEnv })).reason, "no_lease")
  assert.equal((await acceptTransfer({ paths: explicitLocalPaths, host: "host-local", card: "t/missing-local", owner: "s2", transferToken: "tok", newEffects: [], env: localEnv })).reason, "no_lease")
  writeFileSync(localPaths.claims, JSON.stringify({ claims: [{ card: "t/no-rev", owner: "s1", host: "host-local", transfer: { fromOwner: "s1", fromHost: "host-local", fromToken: "a".repeat(40), toOwners: ["s2"], toHosts: ["host-local"], initiatedAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), hostRelease: "released", oldEffects: [] } }] }))
  const noRevStat = (await leaseStatus({ paths: explicitLocalPaths, host: "host-local", now: NOW, env: localEnv, push: () => null })).leases[0]
  assert.equal((await acceptTransfer({ paths: explicitLocalPaths, host: "host-local", card: "t/no-rev", owner: "s2", transferToken: noRevStat.leaseToken, newEffects: [], now: NOW, env: localEnv })).transferred, true)

  const writeAtomicJson = (file, obj) => {
    const tmp = `${file}.swap.tmp`
    writeFileSync(tmp, JSON.stringify(obj))
    renameSync(tmp, file)
  }
  writeFileSync(localPaths.claims, JSON.stringify({ claims: [{ card: "t/wait", owner: "s1", host: "host-local", claimedAt: new Date(NOW).toISOString() }] }))
  const waitStat = (await leaseStatus({ paths: localPaths, host: "host-local", now: NOW, env: localEnv, push: () => null })).leases[0]
  const lockFile = `${localPaths.claims}.lock`
  writeFileSync(lockFile, "1\n")
  setTimeout(() => {
    writeAtomicJson(localPaths.claims, { claims: [{ card: "t/wait", owner: "s9" }] })
    rmSync(lockFile, { force: true })
  }, 200)
  const waitedNoHost = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/wait", owner: "s1", leaseToken: waitStat.leaseToken, toOwner: "s2", hostRelease: "released", oldEffects: [], now: NOW, env: localEnv, lockPollMs: 15 })
  assert.equal(waitedNoHost.initiated, false)
  assert.equal(waitedNoHost.reason, "transfer_conflict")
  assert.equal(waitedNoHost.currentOwner, "s9")
  assert.equal(waitedNoHost.currentHost, null)

  // Also cover claims.json cleared mid-wait on initiateTransfer (currentOwner === null).
  const clearedStat = (await leaseStatus({ paths: localPaths, host: "host-local", now: NOW, env: localEnv, push: () => null })).leases[0]
  writeFileSync(lockFile, "1\n")
  setTimeout(() => {
    writeAtomicJson(localPaths.claims, { claims: [] })
    rmSync(lockFile, { force: true })
  }, 200)
  const waitedEmpty = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/wait", owner: "s9", leaseToken: clearedStat.leaseToken, toOwner: "s2", hostRelease: "released", oldEffects: [], now: NOW, env: localEnv, lockPollMs: 15 })
  assert.equal(waitedEmpty.initiated, false)
  assert.equal(waitedEmpty.reason, "transfer_conflict")
  assert.equal(waitedEmpty.currentOwner, null)

  // Deterministic local lock conflict for acceptTransfer when claims.json is cleared concurrently.
  const cWait = await claimCard({ paths: localPaths, host: "host-local", card: "t/wait2", owner: "s9", now: NOW, env: localEnv, push: () => null })
  const openForWaitAccept = await initiateTransfer({ paths: localPaths, host: "host-local", card: "t/wait2", owner: "s9", leaseToken: cWait.leaseToken, toOwner: "s2", hostRelease: "released", oldEffects: [], now: NOW, env: localEnv })
  assert.equal(openForWaitAccept.initiated, true)
  writeFileSync(lockFile, "1\n")
  setTimeout(() => {
    writeAtomicJson(localPaths.claims, { claims: [] })
    rmSync(lockFile, { force: true })
  }, 200)
  const waitedAccept = await acceptTransfer({ paths: localPaths, host: "host-local", card: "t/wait2", owner: "s2", transferToken: openForWaitAccept.transferToken, newEffects: [], now: NOW, env: localEnv, lockPollMs: 15 })
  assert.equal(waitedAccept.transferred, false)
  assert.equal(waitedAccept.reason, "transfer_conflict")
  assert.equal(waitedAccept.currentOwner, null)

  // Git conflict snapshot when remote ref disappears right after push conflict.
  let pushRejected = false
  const vanishSpawn = (cmd, args, opts) => {
    if (args[2] === "push") {
      pushRejected = true
      return { status: 1, stdout: "", stderr: "! [rejected] (stale info)\n" }
    }
    if (pushRejected && args[2] === "ls-remote") return { status: 2, stdout: "", stderr: "" }
    return spawnSync(cmd, args, opts)
  }
  const vanishRes = await acceptTransfer({ authority: clones.b, host: "host-b", card: "t/guards", owner: "sb", transferToken: openForConflict.transferToken, newEffects: [], now: NOW + MIN, env, spawn: vanishSpawn })
  assert.equal(vanishRes.transferred, false)
  assert.equal(vanishRes.reason, "transfer_conflict")
  assert.equal(vanishRes.currentOwner, null)
})

test("drains leases handoff and accept work end to end through runDrainsCli and the standalone drains.js script on real bare Git", async () => {
  const { clones } = initSharedAuthority()
  const stateA = scratch("cli-state-a-")
  const stateB = scratch("cli-state-b-")
  const cfgA = path.join(stateA, "keepers-a.json")
  const cfgB = path.join(stateB, "keepers-b.json")
  writeFileSync(cfgA, JSON.stringify({ host: "host-a", repo: clones.a, peers: [] }))
  writeFileSync(cfgB, JSON.stringify({ host: "host-b", repo: clones.b, peers: [] }))
  const envA = { ...process.env, XDG_STATE_HOME: stateA, COPILOT_HOME: path.join(stateA, "cop") }
  const envB = { ...process.env, XDG_STATE_HOME: stateB, COPILOT_HOME: path.join(stateB, "cop") }

  const runInProc = async (argv, env) => {
    const out = []; const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: DRAINS_SCRIPT, io, env, now: () => NOW })
    return { code, stdout: out.join(""), stderr: err.join("") }
  }

  // Claim via CLI on host-a.
  const taken = await runInProc(["leases", "take", "--card", "work/cli", "--owner", "sa", "--config", cfgA], envA)
  assert.equal(taken.code, 0)
  const takenJson = JSON.parse(taken.stdout)
  assert.equal(takenJson.taken, true)

  // Invalid --effects paths and malformed JSON return coded leases-effects-invalid (exit 1); blank required fields exit 2.
  const badEmptyFx = await runInProc(["leases", "handoff", "--card", "work/cli", "--owner", "sa", "--token", takenJson.leaseToken, "--to-owner", "sb", "--to-host", "host-b", "--effects", " ", "--config", cfgA], envA)
  assert.equal(badEmptyFx.code, 1)
  assert.match(badEmptyFx.stderr, /effect readback data is invalid.*--effects path must not be empty/)

  const missingFx = await runInProc(["leases", "handoff", "--card", "work/cli", "--owner", "sa", "--token", takenJson.leaseToken, "--to-owner", "sb", "--to-host", "host-b", "--effects", path.join(stateA, "missing.json"), "--config", cfgA], envA)
  assert.equal(missingFx.code, 1)
  assert.match(missingFx.stderr, /effect readback data is invalid.*cannot be read/)

  const brokenJsonFile = path.join(stateA, "broken.json")
  writeFileSync(brokenJsonFile, "{bad")
  const badJsonFx = await runInProc(["leases", "handoff", "--card", "work/cli", "--owner", "sa", "--token", takenJson.leaseToken, "--to-owner", "sb", "--to-host", "host-b", "--effects", brokenJsonFile, "--config", cfgA], envA)
  assert.equal(badJsonFx.code, 1)
  assert.match(badJsonFx.stderr, /effect readback data is invalid.*not valid JSON/)

  const nullJsonFile = path.join(stateA, "null.json")
  writeFileSync(nullJsonFile, "null")
  const nullJsonFx = await runInProc(["leases", "accept", "--card", "work/cli", "--owner", "sb", "--token", takenJson.leaseToken, "--effects", nullJsonFile, "--config", cfgB], envB)
  assert.equal(nullJsonFx.code, 1)
  assert.match(nullJsonFx.stderr, /effect readback data is invalid.*must contain a JSON array/)

  const blankInput = await runInProc(["leases", "accept", "--card", "work/cli", "--owner", " ", "--token", "tok", "--config", cfgB], envB)
  assert.equal(blankInput.code, 2)
  assert.match(blankInput.stderr, /requires non-empty card, owner, and transferToken/)

  // Real opt-in fenced destination -> publish op via CLI -> freeze handoff -> readback -> update handoff -> cold subprocess readback & accept on host-b!
  const cliDestRoot = scratch("cli-dest-")
  const cliDest = path.join(cliDestRoot, "dest.git")
  const fenceRes = await runInProc(["leases", "fence", "--destination", cliDest, "--card", "work/cli", "--config", cfgA], envA)
  assert.equal(fenceRes.code, 0, fenceRes.stderr)
  const cliWork = path.join(cliDestRoot, "work")
  execFileSync("git", ["clone", "-q", cliDest, cliWork], { stdio: "pipe", windowsHide: true })
  execFileSync("git", ["-C", cliWork, "config", "user.name", "sa"], { stdio: "pipe", windowsHide: true })
  execFileSync("git", ["-C", cliWork, "config", "user.email", "sa@example.test"], { stdio: "pipe", windowsHide: true })
  writeFileSync(path.join(cliWork, "op.txt"), "pr:1\n")
  execFileSync("git", ["-C", cliWork, "add", "op.txt"], { stdio: "pipe", windowsHide: true })
  execFileSync("git", ["-C", cliWork, "commit", "-q", "-m", "pr:1"], { stdio: "pipe", windowsHide: true })

  const pubCli = await runInProc([
    "leases", "publish",
    "--destination", cliDest,
    "--clone", cliWork,
    "--card", "work/cli",
    "--owner", "sa",
    "--token", takenJson.leaseToken,
    "--op", "pr:1",
    "--ref", "refs/heads/work",
    "--config", cfgA,
  ], envA)
  assert.equal(pubCli.code, 0, pubCli.stderr)
  assert.equal(JSON.parse(pubCli.stdout).published, true)

  const openFreeze = await runInProc([
    "leases", "handoff",
    "--card", "work/cli",
    "--owner", "sa",
    "--token", takenJson.leaseToken,
    "--to-owner", "sb",
    "--to-host", "host-b",
    "--config", cfgA,
  ], envA)
  assert.equal(openFreeze.code, 0, openFreeze.stderr)
  const openFreezeJson = JSON.parse(openFreeze.stdout)

  const oldReadbackCli = await runInProc([
    "leases", "readback",
    "--destination", cliDest,
    "--card", "work/cli",
    "--op", "pr:1",
    "--ref", "refs/heads/work",
    "--config", cfgA,
  ], envA)
  assert.equal(oldReadbackCli.code, 0, oldReadbackCli.stderr)
  const effectsFile = path.join(stateA, "effects.json")
  writeFileSync(effectsFile, oldReadbackCli.stdout)

  const handoff = await runInProc([
    "leases", "handoff",
    "--card", "work/cli",
    "--owner", "sa",
    "--token", openFreezeJson.transferToken,
    "--host-release", "released",
    "--effects", effectsFile,
    "--config", cfgA,
  ], envA)
  assert.equal(handoff.code, 0, handoff.stderr)
  const handoffJson = JSON.parse(handoff.stdout)
  assert.equal(handoffJson.initiated, true)
  assert.equal(handoffJson.state, "transferring")

  // Real CLI subprocess cold-reads status, runs its own destination readback, and accepts on host-b.
  const subStatus = spawnSync(process.execPath, [DRAINS_SCRIPT, "leases", "status", "--config", cfgB], { encoding: "utf8", env: envB, windowsHide: true })
  assert.equal(subStatus.status, 0, subStatus.stderr)
  const statusJson = JSON.parse(subStatus.stdout)
  assert.equal(statusJson.leases[0].state, "transferring")
  assert.equal(statusJson.leases[0].transfer.transferToken, handoffJson.transferToken)

  const subReadback = spawnSync(process.execPath, [
    DRAINS_SCRIPT, "leases", "readback",
    "--destination", cliDest,
    "--card", "work/cli",
    "--op", "pr:1",
    "--ref", "refs/heads/work",
    "--config", cfgB,
  ], { encoding: "utf8", env: envB, windowsHide: true })
  assert.equal(subReadback.status, 0, subReadback.stderr)
  const newEffectsFile = path.join(stateB, "new-effects.json")
  writeFileSync(newEffectsFile, subReadback.stdout)

  const subAccept = spawnSync(process.execPath, [
    DRAINS_SCRIPT, "leases", "accept",
    "--card", "work/cli",
    "--owner", "sb",
    "--token", statusJson.leases[0].transfer.transferToken,
    "--effects", newEffectsFile,
    "--config", cfgB,
  ], { encoding: "utf8", env: envB, windowsHide: true })
  assert.equal(subAccept.status, 0, subAccept.stderr)
  const acceptJson = JSON.parse(subAccept.stdout)
  assert.equal(acceptJson.transferred, true)
  assert.equal(acceptJson.owner, "sb")
  assert.equal(acceptJson.host, "host-b")
  assert.notEqual(acceptJson.leaseToken, handoffJson.transferToken)

  // Also cover in-process runDrainsCli for `leases accept` cleanly.
  const already = await runInProc([
    "leases", "accept",
    "--card", "work/cli",
    "--owner", "sb",
    "--token", handoffJson.transferToken,
    "--effects", newEffectsFile,
    "--config", cfgB,
  ], envB)
  assert.equal(already.code, 0)
  assert.equal(JSON.parse(already.stdout).alreadyAcceptedByCaller, true)
})
