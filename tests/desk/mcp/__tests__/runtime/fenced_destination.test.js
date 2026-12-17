// Opt-in disposable fenced Git destination, atomic destination-side (generation, operationId, target effect)
// enforcement, real readback producer, and anti-spoofing verification in leases.js (#2802).
import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import {
  CANONICAL_GATE_DIGEST,
  FENCE_MANIFEST_FILE,
  FENCE_MANIFEST_KIND,
  ZERO_OID,
  checkReconciledProofs,
  checkStructuralEffectProof,
  cleanAllGitEnv,
  effectRef,
  fenceRef,
  initFencedDestination,
  normalizeEffectProof,
  publishFencedEffect,
  readDestinationEffects,
  resolveLocalBareAuthority,
  verifyEffectReadbackProof,
  verifyFencedDestination,
} from "../../../../../plugins/desk/mcp/src/runtime/fenced-destination.js"
import { acceptTransfer, claimCard, initiateTransfer, inspectLeaseTransfer, leaseRef, leaseStatus, verifyLease } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const FENCED_MODULE_URL = new URL("../../../../../plugins/desk/mcp/src/runtime/fenced-destination.js", import.meta.url).href
const LEASES_MODULE_URL = new URL("../../../../../plugins/desk/mcp/src/runtime/leases.js", import.meta.url).href
const DRAINS_SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const NOW = Date.parse("2026-12-16T12:00:00Z")
const MIN = 60_000

const gitOut = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true }).toString("utf8").trim()
const bareRefsSnapshot = (bareDir) => {
  const run = spawnSync("git", ["--git-dir", bareDir, "show-ref"], { encoding: "utf8", windowsHide: true })
  return run.status === 0 ? run.stdout.trim() : ""
}

const initPair = (card, { targetRefs } = {}) => {
  const root = scratch("fenced-pair-")
  gitOut(root, "init", "-q", "--bare", "authority.git")
  const authBare = path.join(root, "authority.git")
  const clones = {}
  for (const name of ["a", "b", "c"]) {
    gitOut(root, "clone", "-q", authBare, name)
    clones[name] = path.join(root, name)
  }
  const destPath = path.join(root, "dest.git")
  const destInfo = initFencedDestination({ destination: destPath, authority: authBare, card, targetRefs, now: NOW })
  const workClones = {}
  for (const name of ["wa", "wb"]) {
    gitOut(root, "clone", "-q", destInfo.destination, name)
    const dir = path.join(root, name)
    gitOut(dir, "config", "user.name", name)
    gitOut(dir, "config", "user.email", `${name}@example.test`)
    workClones[name] = dir
  }
  const env = { ...process.env, COPILOT_HOME: path.join(root, "cop"), XDG_STATE_HOME: path.join(root, "xdg") }
  return { root, authBare, clones, dest: destInfo.destination, destInfo, workClones, env }
}

const makeWorkCommit = (cloneDir, file, body) => {
  writeFileSync(path.join(cloneDir, file), body)
  gitOut(cloneDir, "add", file)
  gitOut(cloneDir, "commit", "-q", "-m", file)
  return gitOut(cloneDir, "rev-parse", "HEAD")
}

const makePlumbingCommit = (cloneDir, fileName, json, parentOid = null) => {
  const blob = spawnSync("git", ["-C", cloneDir, "hash-object", "-w", "--stdin"], { input: `${JSON.stringify(json, null, 1)}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const tree = spawnSync("git", ["-C", cloneDir, "mktree"], { input: `100644 blob ${blob}\t${fileName}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const args = ["-C", cloneDir, "-c", "user.name=adv", "-c", "user.email=adv@example.test", "commit-tree", tree, ...(parentOid ? ["-p", parentOid] : []), "-m", fileName]
  return spawnSync("git", args, { encoding: "utf8", windowsHide: true }).stdout.trim()
}

const spawnNodeWorker = (scriptBody, payload) => new Promise((resolve, reject) => {
  execFile(process.execPath, ["--input-type=module", "-e", scriptBody], {
    env: { ...process.env, FENCED_WORKER_PAYLOAD: JSON.stringify(payload) },
    timeout: 60_000,
    windowsHide: true,
  }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`${error.message}\n${stderr}`))
    resolve(JSON.parse(stdout))
  })
})

const completeFencedTransfer = async ({ clones, authBare, dest, card, fromOwner, fromHost, fromToken, toOwner, toHost, ops, targetRef, now, env }) => {
  const open = await initiateTransfer({
    authority: clones.a,
    host: fromHost,
    card,
    owner: fromOwner,
    leaseToken: fromToken,
    toOwner,
    toHost,
    now,
    env,
  })
  assert.equal(open.initiated, true)
  const oldRb = await readDestinationEffects({ destination: dest, card, operations: ops, targetRef, authority: authBare, now: now + 1000, env })
  assert.equal(oldRb.fenced, true)
  const ready = await initiateTransfer({
    authority: clones.a,
    host: fromHost,
    card,
    owner: fromOwner,
    leaseToken: open.transferToken,
    hostRelease: "released",
    oldEffects: oldRb.effects,
    now: now + 2000,
    env,
  })
  assert.equal(ready.state, "transferring")
  const newRb = await readDestinationEffects({ destination: dest, card, operations: ops, targetRef, authority: authBare, now: now + 3000, env })
  assert.equal(newRb.fenced, true)
  const accepted = await acceptTransfer({
    authority: clones.b,
    host: toHost,
    card,
    owner: toOwner,
    transferToken: ready.transferToken,
    newEffects: newRb.effects,
    now: now + 4000,
    env,
  })
  return { open, oldRb, ready, newRb, accepted }
}

test("scenario 1: real lost-response adoption proves applied op without replay, and post-acceptance successor commits verify cleanly", async () => {
  const card = "work/lost-reply"
  const { authBare, clones, dest, workClones, env } = initPair(card)

  const takeA = await claimCard({ authority: clones.a, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })
  assert.equal(takeA.taken, true)
  const g0 = takeA.leaseToken

  // Writer A commits op-1 atomically, then loses/discards the reply before acknowledging.
  const c1 = makeWorkCommit(workClones.wa, "op1.txt", "first operation\n")
  const lostReply = publishFencedEffect({
    destination: dest,
    clone: workClones.wa,
    card,
    owner: "sa",
    host: "host-a",
    leaseToken: g0,
    operationId: "op-1",
    targetRef: "refs/heads/work",
    now: NOW + 10_000,
    env,
  })
  assert.equal(lostReply.published, true)
  assert.equal(lostReply.newTargetOid, c1)

  // Planned handoff A -> B reads back BOTH lost-reply op-1 (applied) and not-yet-sent op-2 (absent).
  const { oldRb, newRb, accepted } = await completeFencedTransfer({
    clones,
    authBare,
    dest,
    card,
    fromOwner: "sa",
    fromHost: "host-a",
    fromToken: g0,
    toOwner: "sb",
    toHost: "host-b",
    ops: ["op-1", "op-2"],
    targetRef: "refs/heads/work",
    now: NOW + MIN,
    env,
  })
  assert.equal(oldRb.effects[0].state, "applied")
  assert.equal(oldRb.effects[0].ref, c1)
  assert.equal(oldRb.effects[1].state, "absent")
  assert.equal(newRb.effects[0].state, "applied")
  assert.equal(newRb.effects[0].ref, c1)
  assert.equal(accepted.transferred, true)
  assert.deepEqual(accepted.reconciledEffects.map((r) => [r.key, r.disposition, r.ref ?? null]), [
    ["op-1", "already_applied_do_not_replay", c1],
    ["op-2", "confirmed_absent_safe_to_apply", null],
  ])

  // Successor B fetches op-1's target commit, adopts without replaying op-1, and publishes op-2 under new generation G2.
  const g2 = accepted.leaseToken
  gitOut(workClones.wb, "fetch", "-q", "origin", "refs/heads/work:refs/heads/work")
  gitOut(workClones.wb, "checkout", "-q", "work")
  const c2 = makeWorkCommit(workClones.wb, "op2.txt", "second operation\n")
  const pub2 = publishFencedEffect({
    destination: dest,
    clone: workClones.wb,
    card,
    owner: "sb",
    host: "host-b",
    leaseToken: g2,
    operationId: "op-2",
    targetRef: "refs/heads/work",
    now: NOW + 2 * MIN,
    env,
  })
  assert.equal(pub2.published, true)
  assert.equal(pub2.newTargetOid, c2)

  // Post-acceptance schedule cutover inspection stays verified even after successor B legitimately applied previously-absent op-2 under G2!
  const inspected = inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: "sa", now: NOW + 3 * MIN, env })
  assert.equal(inspected.state, "cutover")
  assert.equal(inspected.cutover.from, "sa")
  assert.equal(inspected.cutover.to, "sb")
  // And if acceptedOid does NOT precede op-2's post-freeze receipt generation, verifyEffectReadbackProof fails closed!
  assert.equal(
    verifyEffectReadbackProof(newRb.effects[1], {
      card,
      authorityGitDir: authBare,
      fromToken: g0,
      transferToken: accepted.previousTransferToken,
      acceptedOid: "f".repeat(40),
      env,
    }).code,
    "uncertain_effect_outcome",
  )

  // Repo-local core.hooksPath points strictly to canonical <dest>/hooks (works even when invoked from another CWD!).
  const configuredHooksPath = gitOut(dest, "--git-dir", dest, "config", "--local", "--get", "core.hooksPath")
  assert.equal(configuredHooksPath, path.join(dest, "hooks").replace(/\\/gu, "/"))

  // Regression: running `git --git-dir <dest> update-ref` from an UNRELATED working directory STILL runs hooks/reference-transaction and rejects!
  const unrelatedCwd = scratch("unrelated-cwd-")
  const outsideUpdate = spawnSync("git", ["--git-dir", dest, "update-ref", "refs/heads/work", c1], { cwd: unrelatedCwd, encoding: "utf8", windowsHide: true })
  assert.notEqual(outsideUpdate.status, 0)
  assert.match(outsideUpdate.stderr, /desk-fenced-destination: rejected/)
})

test("scenario 2: same-ID conflicts fail atomically sequentially, via raw git push, and in a real 2-process OS race with zero partial mutation", async () => {
  const card = "work/same-id"
  const { authBare, clones, dest, destInfo, workClones, env } = initPair(card)

  const g0 = (await claimCard({ authority: clones.a, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })).leaseToken

  // 2a. Two real OS child processes race concurrently on the EXACT SAME operationId "op-dup-race".
  const cA = makeWorkCommit(workClones.wa, "race-a.txt", "a\n")
  const cB = makeWorkCommit(workClones.wb, "race-b.txt", "b\n")
  const publishWorker = `
    import { publishFencedEffect } from ${JSON.stringify(FENCED_MODULE_URL)};
    const p = JSON.parse(process.env.FENCED_WORKER_PAYLOAD);
    process.stdout.write(JSON.stringify(publishFencedEffect(p)));
  `
  const race = await Promise.all([
    spawnNodeWorker(publishWorker, { destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: "op-dup-race", targetRef: "refs/heads/work", commit: cA, now: NOW + 1000 }),
    spawnNodeWorker(publishWorker, { destination: dest, clone: workClones.wb, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: "op-dup-race", targetRef: "refs/heads/work", commit: cB, now: NOW + 1000 }),
  ])
  const winners = race.filter((r) => r.published)
  const losers = race.filter((r) => !r.published)
  assert.equal(winners.length, 1, JSON.stringify(race))
  assert.equal(losers.length, 1, JSON.stringify(race))
  assert.ok(["duplicate_operation_id", "ref_cas_conflict", "push_rejected"].includes(losers[0].reason), JSON.stringify(losers[0]))

  const snapAfterWin = bareRefsSnapshot(dest)
  const winnerOid = winners[0].newTargetOid
  assert.equal(gitOut(dest, "--git-dir", dest, "rev-parse", "refs/heads/work"), winnerOid)

  // 2b. Sequential replay of same operationId under live G0 fails atomically with zero ref change.
  const winClone = winnerOid === cA ? workClones.wa : workClones.wb
  const cFollow = makeWorkCommit(winClone, "dup-follow.txt", "replay attempt\n")
  const dupSeq = publishFencedEffect({
    destination: dest,
    clone: winClone,
    card,
    owner: "sa",
    host: "host-a",
    leaseToken: g0,
    operationId: "op-dup-race",
    targetRef: "refs/heads/work",
    commit: cFollow,
    now: NOW + 2000,
    env,
  })
  assert.equal(dupSeq.published, false)
  assert.equal(dupSeq.reason, "duplicate_operation_id")
  assert.equal(bareRefsSnapshot(dest), snapAfterWin)

  // 2c. Raw `git push --atomic` (without --force-with-lease) attempting to force-overwrite existing receipt ref is rejected server-side by pre-receive.
  const curFenceOid = gitOut(dest, "--git-dir", dest, "rev-parse", fenceRef(card))
  gitOut(winClone, "fetch", "-q", dest, `+${fenceRef(card)}:refs/tmp/f`)
  const rawReceipt = makePlumbingCommit(winClone, "receipt.json", {
    schemaVersion: 1,
    kind: "desk-fenced-effect-receipt",
    destinationId: destInfo.destinationId,
    card,
    operationId: "op-dup-race",
    generation: g0,
    owner: "sa",
    host: "host-a",
    targetRef: "refs/heads/work",
    oldTargetOid: winnerOid,
    newTargetOid: cFollow,
    fencePrevOid: curFenceOid,
    committedAt: new Date(NOW + 3000).toISOString(),
  })
  const rawFence = makePlumbingCommit(winClone, "fence.json", {
    schemaVersion: 1,
    kind: "effect",
    status: "active",
    destinationId: destInfo.destinationId,
    card,
    generation: g0,
    owner: "sa",
    host: "host-a",
    operationId: "op-dup-race",
    receiptRef: effectRef(card, "op-dup-race"),
    receiptCommit: rawReceipt,
    targetRef: "refs/heads/work",
    oldTargetOid: winnerOid,
    newTargetOid: cFollow,
    seq: 2,
    recordedAt: new Date(NOW + 3000).toISOString(),
  }, curFenceOid)
  const rawPush = spawnSync("git", [
    "-C", winClone, "push", "--atomic", dest,
    `${cFollow}:refs/heads/work`,
    `+${rawReceipt}:${effectRef(card, "op-dup-race")}`,
    `${rawFence}:${fenceRef(card)}`,
  ], { encoding: "utf8", windowsHide: true })
  assert.notEqual(rawPush.status, 0)
  assert.match(rawPush.stderr, /duplicate_operation_id/)
  assert.equal(bareRefsSnapshot(dest), snapAfterWin)

  // 2d. Even after handoff to successor B under fresh G2, replaying op-dup-race still fails atomically!
  const { accepted } = await completeFencedTransfer({
    clones, authBare, dest, card, fromOwner: "sa", fromHost: "host-a", fromToken: g0, toOwner: "sb", toHost: "host-b",
    ops: ["op-dup-race"], targetRef: "refs/heads/work", now: NOW + MIN, env,
  })
  assert.equal(accepted.transferred, true)
  const snapAfterTransfer = bareRefsSnapshot(dest)
  const dupUnderG2 = publishFencedEffect({
    destination: dest,
    clone: winClone,
    card,
    owner: "sb",
    host: "host-b",
    leaseToken: accepted.leaseToken,
    operationId: "op-dup-race",
    targetRef: "refs/heads/work",
    commit: cFollow,
    now: NOW + 2 * MIN,
    env,
  })
  assert.equal(dupUnderG2.published, false)
  assert.equal(dupUnderG2.reason, "duplicate_operation_id")
  assert.equal(bareRefsSnapshot(dest), snapAfterTransfer)
})

test("scenarios 3 & 5: stale writer after git fetch with fresh operation ID and every raw Git bypass fail atomically with zero partial mutation", async () => {
  const card = "work/stale-fresh-op"
  const { authBare, clones, dest, destInfo, workClones, env } = initPair(card)

  const g0 = (await claimCard({ authority: clones.a, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })).leaseToken
  makeWorkCommit(workClones.wa, "op1.txt", "by A\n")
  assert.equal(publishFencedEffect({
    destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: "op-1", targetRef: "refs/heads/work", now: NOW + 1000, env,
  }).published, true)

  // Handoff A -> B, and B commits op-2 under G2.
  const { accepted } = await completeFencedTransfer({
    clones, authBare, dest, card, fromOwner: "sa", fromHost: "host-a", fromToken: g0, toOwner: "sb", toHost: "host-b",
    ops: ["op-1"], targetRef: "refs/heads/work", now: NOW + MIN, env,
  })
  const g2 = accepted.leaseToken
  gitOut(workClones.wb, "fetch", "-q", "origin", "refs/heads/work:refs/heads/work")
  gitOut(workClones.wb, "checkout", "-q", "work")
  const c2 = makeWorkCommit(workClones.wb, "op2.txt", "by B\n")
  assert.equal(publishFencedEffect({
    destination: dest, clone: workClones.wb, card, owner: "sb", host: "host-b", leaseToken: g2, operationId: "op-2", targetRef: "refs/heads/work", now: NOW + 2 * MIN, env,
  }).published, true)

  // Stale writer A fetches B's latest target & fence commits and creates a fast-forward commit T3 with a BRAND-NEW operation ID "op-3-fresh"!
  gitOut(workClones.wa, "fetch", "-q", "origin", "+refs/heads/work:refs/heads/work", `+${fenceRef(card)}:refs/tmp/fence`)
  gitOut(workClones.wa, "checkout", "-q", "work")
  const c3 = makeWorkCommit(workClones.wa, "op3.txt", "rogue fresh op by stale A\n")
  const curFenceOid = gitOut(dest, "--git-dir", dest, "rev-parse", fenceRef(card))
  const curFenceSeq = JSON.parse(gitOut(dest, "--git-dir", dest, "cat-file", "-p", `${curFenceOid}:fence.json`)).seq
  const snap = bareRefsSnapshot(dest)

  // 3a. Stale writer A attempts publishFencedEffect with old generation G0 and brand-new op-3-fresh -> rejected [stale_generation].
  const staleFresh = publishFencedEffect({
    destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: "op-3-fresh", targetRef: "refs/heads/work", commit: c3, now: NOW + 3 * MIN, env,
  })
  assert.equal(staleFresh.published, false)
  assert.equal(staleFresh.reason, "stale_generation")
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3b. Stale writer A reads live G2 from authority, keeps its own owner "sa" -> rejected [owner_mismatch].
  const ownerSpoof = publishFencedEffect({
    destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g2, operationId: "op-3-owner", targetRef: "refs/heads/work", commit: c3, now: NOW + 3 * MIN, env,
  })
  assert.equal(ownerSpoof.published, false)
  assert.equal(ownerSpoof.reason, "owner_mismatch")
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3c. Stale writer A uses live G2 + owner "sb" with wrong host "host-a" -> rejected [host_mismatch].
  const hostSpoof = publishFencedEffect({
    destination: dest, clone: workClones.wa, card, owner: "sb", host: "host-a", leaseToken: g2, operationId: "op-3-host", targetRef: "refs/heads/work", commit: c3, now: NOW + 3 * MIN, env,
  })
  assert.equal(hostSpoof.published, false)
  assert.equal(hostSpoof.reason, "host_mismatch")
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3d. Raw `git push` target-only (missing receipt & fence) -> rejected [atomic_binding_required].
  const targetOnly = spawnSync("git", ["-C", workClones.wa, "push", "--atomic", dest, `${c3}:refs/heads/work`], { encoding: "utf8", windowsHide: true })
  assert.notEqual(targetOnly.status, 0)
  assert.match(targetOnly.stderr, /atomic_binding_required/)
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3e. Raw `git push` receipt-only (missing target & fence) -> rejected [atomic_binding_required].
  const rCommit = makePlumbingCommit(workClones.wa, "receipt.json", {
    schemaVersion: 1, kind: "desk-fenced-effect-receipt", destinationId: destInfo.destinationId, card, operationId: "op-3-raw",
    generation: g2, owner: "sb", host: "host-b", targetRef: "refs/heads/work", oldTargetOid: c2, newTargetOid: c3, fencePrevOid: curFenceOid, committedAt: new Date(NOW + 3 * MIN).toISOString(),
  })
  const receiptOnly = spawnSync("git", ["-C", workClones.wa, "push", "--atomic", dest, `${rCommit}:${effectRef(card, "op-3-raw")}`], { encoding: "utf8", windowsHide: true })
  assert.notEqual(receiptOnly.status, 0)
  assert.match(receiptOnly.stderr, /atomic_binding_required/)
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3f. Raw `git push` WITHOUT `--atomic` where one ref conflicts -> reference-transaction prepared aborts remaining refs with ZERO partial mutation!
  const fCommit = makePlumbingCommit(workClones.wa, "fence.json", {
    schemaVersion: 1, kind: "effect", status: "active", destinationId: destInfo.destinationId, card,
    generation: g2, owner: "sb", host: "host-b", operationId: "op-3-raw", receiptRef: effectRef(card, "op-3-raw"), receiptCommit: rCommit,
    targetRef: "refs/heads/work", oldTargetOid: c2, newTargetOid: c3, seq: curFenceSeq + 1, recordedAt: new Date(NOW + 3 * MIN).toISOString(),
  }, curFenceOid)
  const nonAtomicPartial = spawnSync("git", [
    "-C", workClones.wa, "push", dest,
    `${c3}:refs/heads/work`,
    `${rCommit}:${effectRef(card, "op-1")}`, // conflicts with existing op-1!
    `${fCommit}:${fenceRef(card)}`,
  ], { encoding: "utf8", windowsHide: true })
  assert.notEqual(nonAtomicPartial.status, 0)
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3g. Deleting target, receipt, or fence ref is rejected [delete_forbidden], and pushing unfenced refs/tags/* is rejected [unfenced_ref_forbidden].
  for (const delRef of [`:refs/heads/work`, `:${effectRef(card, "op-1")}`, `:${fenceRef(card)}`]) {
    const del = spawnSync("git", ["-C", workClones.wa, "push", "--atomic", dest, delRef], { encoding: "utf8", windowsHide: true })
    assert.notEqual(del.status, 0)
    assert.match(del.stderr, /delete_forbidden/)
    assert.equal(bareRefsSnapshot(dest), snap)
  }
  const tagPush = spawnSync("git", ["-C", workClones.wa, "push", "--atomic", dest, `${c3}:refs/tags/sneaky`], { encoding: "utf8", windowsHide: true })
  assert.notEqual(tagPush.status, 0)
  assert.match(tagPush.stderr, /unfenced_ref_forbidden/)
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3h. Non-fast-forward force push by active owner B is rejected [non_fast_forward] with zero mutation.
  gitOut(workClones.wb, "checkout", "-q", "--orphan", "rewritten")
  const cDivergent = makeWorkCommit(workClones.wb, "rewrite.txt", "divergent\n")
  const nff = publishFencedEffect({
    destination: dest, clone: workClones.wb, card, owner: "sb", host: "host-b", leaseToken: g2, operationId: "op-nff", targetRef: "refs/heads/work", commit: cDivergent, now: NOW + 4 * MIN, env,
  })
  assert.equal(nff.published, false)
  assert.equal(nff.reason, "non_fast_forward")
  assert.equal(bareRefsSnapshot(dest), snap)

  // 3i. Writes during active handoff (transfer_in_progress) are rejected atomically with zero mutation.
  const openedB = await initiateTransfer({ authority: clones.b, host: "host-b", card, owner: "sb", leaseToken: g2, toOwner: "sc", toHost: "host-c", now: NOW + 5 * MIN, env })
  assert.equal(openedB.initiated, true)
  const duringTransfer = publishFencedEffect({
    destination: dest, clone: workClones.wa, card, owner: "sb", host: "host-b", leaseToken: g2, operationId: "op-during-xfer", targetRef: "refs/heads/work", commit: c3, now: NOW + 5 * MIN + 1000, env,
  })
  assert.equal(duringTransfer.published, false)
  assert.equal(duringTransfer.reason, "transfer_in_progress")
  assert.equal(bareRefsSnapshot(dest), snap)
})

test("scenario 4: concurrent OS-process race between destination write and lease handoff + readback linearizes with zero split-brain and zero partial state", async () => {
  const publishWorker = `
    import { publishFencedEffect } from ${JSON.stringify(FENCED_MODULE_URL)};
    const p = JSON.parse(process.env.FENCED_WORKER_PAYLOAD);
    process.stdout.write(JSON.stringify(publishFencedEffect(p)));
  `
  const transferWorker = `
    import { initiateTransfer } from ${JSON.stringify(LEASES_MODULE_URL)};
    import { readDestinationEffects } from ${JSON.stringify(FENCED_MODULE_URL)};
    const p = JSON.parse(process.env.FENCED_WORKER_PAYLOAD);
    const open = await initiateTransfer({
      authority: p.authorityClone,
      host: p.fromHost,
      card: p.card,
      owner: p.fromOwner,
      leaseToken: p.fromToken,
      toOwner: p.toOwner,
      toHost: p.toHost,
      now: p.now,
    });
    const rb = await readDestinationEffects({
      destination: p.destination,
      card: p.card,
      operations: [p.operationId],
      targetRef: p.targetRef,
      authority: p.authBare,
      now: p.now + 500,
    });
    process.stdout.write(JSON.stringify({ open, rb }));
  `

  for (let round = 0; round < 6; round++) {
    const card = `work/race-${round}`
    const { authBare, clones, dest, workClones, env } = initPair(card)
    const g0 = (await claimCard({ authority: clones.a, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })).leaseToken
    const cInit = makeWorkCommit(workClones.wa, `seed-${round}.txt`, `seed ${round}\n`)
    assert.equal(publishFencedEffect({
      destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: `op-seed-${round}`, targetRef: "refs/heads/work", commit: cInit, now: NOW + 1000, env,
    }).published, true)

    const opId = `op-race-${round}`
    const cRace = makeWorkCommit(workClones.wa, `race-${round}.txt`, `race ${round}\n`)

    // Launch real concurrent OS child processes: writer pushing op-race vs handoff freezing authority & destination!
    const [writeRes, xferRes] = await Promise.all([
      spawnNodeWorker(publishWorker, {
        destination: dest, clone: workClones.wa, card, owner: "sa", host: "host-a", leaseToken: g0, operationId: opId, targetRef: "refs/heads/work", commit: cRace, now: NOW + 5000,
      }),
      spawnNodeWorker(transferWorker, {
        authorityClone: clones.a, authBare, destination: dest, card, fromOwner: "sa", fromHost: "host-a", fromToken: g0, toOwner: "sb", toHost: "host-b", operationId: opId, targetRef: "refs/heads/work", now: NOW + 5000,
      }),
    ])

    assert.equal(xferRes.open.initiated, true)
    assert.equal(xferRes.rb.fenced, true)
    assert.equal(xferRes.rb.fenceStatus, "frozen")
    const fx = xferRes.rb.effects[0]

    const liveTarget = gitOut(dest, "--git-dir", dest, "rev-parse", "refs/heads/work")
    const receiptCheck = spawnSync("git", ["--git-dir", dest, "rev-parse", "--verify", "--quiet", effectRef(card, opId)], { encoding: "utf8", windowsHide: true })

    if (writeRes.published) {
      // Linearization order: Write happened BEFORE Transfer Freeze.
      assert.equal(liveTarget, cRace, `round ${round}: target ref must hold cRace when write succeeded`)
      assert.equal(receiptCheck.status, 0, `round ${round}: receipt ref must exist when write succeeded`)
      assert.equal(fx.state, "applied", `round ${round}: readback must observe applied when write won`)
      assert.equal(fx.ref, cRace)
    } else {
      // Linearization order: Transfer Freeze happened BEFORE Write -> zero partial target or receipt mutation!
      assert.equal(liveTarget, cInit, `round ${round}: target ref must remain cInit when write lost`)
      assert.notEqual(receiptCheck.status, 0, `round ${round}: receipt ref must NOT exist when write lost`)
      assert.equal(fx.state, "absent", `round ${round}: readback must observe absent when transfer won`)
    }

    // Complete handoff -> accept using the frozen readback and confirm successor receives exact disposition.
    const ready = await initiateTransfer({
      authority: clones.a, host: "host-a", card, owner: "sa", leaseToken: xferRes.open.transferToken, hostRelease: "released", oldEffects: xferRes.rb.effects, now: NOW + 10_000, env,
    })
    assert.equal(ready.state, "transferring")
    const rbB = await readDestinationEffects({ destination: dest, card, operations: [opId], targetRef: "refs/heads/work", authority: authBare, now: NOW + 11_000, env })
    const acc = await acceptTransfer({
      authority: clones.b, host: "host-b", card, owner: "sb", transferToken: ready.transferToken, newEffects: rbB.effects, now: NOW + 12_000, env,
    })
    assert.equal(acc.transferred, true)
    assert.equal(acc.reconciledEffects[0].disposition, writeRes.published ? "already_applied_do_not_replay" : "confirmed_absent_safe_to_apply")
  }
})

test("scenario 6: unverified caller-supplied fenced flags, plain/tampered/missing destinations, pre-freeze readbacks, and cross-authority/cross-hop replays hold fail-closed", async () => {
  const card = "work/fail-closed"
  const { root, authBare, clones, dest, workClones, env } = initPair(card)
  const g0 = (await claimCard({ authority: clones.a, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })).leaseToken

  // 6a. Plain unfenced bare Git repo -> readDestinationEffects reports fencing: "unfenced", state: "unknown".
  const plainBare = path.join(root, "plain.git")
  gitOut(root, "init", "-q", "--bare", plainBare)
  const plainRb = await readDestinationEffects({ destination: plainBare, card, operations: ["op-1"], authority: authBare, now: NOW, env })
  assert.equal(plainRb.fenced, false)
  assert.equal(plainRb.fencing, "unfenced")
  assert.equal(plainRb.effects[0].fencing, "unfenced")
  assert.equal(plainRb.effects[0].state, "unknown")

  // 6b. Missing / non-bare destination -> readDestinationEffects reports fencing: "unknown", state: "unknown".
  const missingRb = await readDestinationEffects({ destination: path.join(root, "does-not-exist.git"), card, operations: ["op-1"], now: NOW, env })
  assert.equal(missingRb.fenced, false)
  assert.equal(missingRb.fencing, "unknown")
  assert.equal(missingRb.effects[0].fencing, "unknown")
  const nonBareRb = await readDestinationEffects({ destination: clones.a, card, operations: ["op-1"], now: NOW, env })
  assert.equal(nonBareRb.fenced, false)
  assert.equal(nonBareRb.fencing, "unknown")

  // 6c. Pre-freeze readback (taken while lease is still active at G0, BEFORE handoff opens!) produces fenceStatus: "active" and MUST hold fail-closed!
  const preFreezeRb = await readDestinationEffects({ destination: dest, card, operations: ["op-1"], targetRef: "refs/heads/work", authority: authBare, now: NOW + 1000, env })
  assert.equal(preFreezeRb.fenced, true)
  assert.equal(preFreezeRb.fenceStatus, "active")

  const openWithPreFreeze = await initiateTransfer({
    authority: clones.a, host: "host-a", card, owner: "sa", leaseToken: g0, toOwner: "sb", toHost: "host-b", hostRelease: "released", oldEffects: preFreezeRb.effects, now: NOW + 2000, env,
  })
  assert.equal(openWithPreFreeze.initiated, true)
  assert.equal(openWithPreFreeze.state, "transfer_held")
  assert.equal(openWithPreFreeze.holds[0].code, "unverified_destination_fencing")
  assert.equal(openWithPreFreeze.fencingCoverage.allReportedDestinationsFenced, false)

  // 6d. Bare caller-supplied `fencing: "fenced"` (NO proof) against plain OR fenced repo holds fail-closed in handoff, status, accept, AND inspectLeaseTransfer!
  const spoofedBare = [{ key: "op-1", destination: plainBare, fencing: "fenced", state: "absent" }]
  const spoofHandoff = await initiateTransfer({
    authority: clones.a, host: "host-a", card, owner: "sa", leaseToken: openWithPreFreeze.transferToken, hostRelease: "released", oldEffects: spoofedBare, now: NOW + 3000, env,
  })
  assert.equal(spoofHandoff.state, "transfer_held")
  assert.equal(spoofHandoff.holds[0].code, "unverified_destination_fencing")
  const spoofStatus = await leaseStatus({ authority: clones.b, host: "host-b", now: NOW + 3500, env, push: () => null })
  assert.equal(spoofStatus.leases[0].state, "transfer_held")
  const spoofAccept = await acceptTransfer({ authority: clones.b, host: "host-b", card, owner: "sb", transferToken: spoofHandoff.transferToken, newEffects: spoofedBare, now: NOW + 4000, env })
  assert.equal(spoofAccept.transferred, false)
  assert.equal(spoofAccept.reason, "unverified_destination_fencing")
  const spoofInspect = inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: "sa", now: NOW + 4500, env })
  assert.equal(spoofInspect.state, "held")
  assert.equal(spoofInspect.code, "transfer_held")

  // 6e. Cross-authority spoofing: fenced destination bound to authority2.git is rejected on authority1.git!
  const auth2Bare = path.join(root, "authority2.git")
  gitOut(root, "init", "-q", "--bare", auth2Bare)
  const auth2Clone = path.join(root, "auth2-clone")
  gitOut(root, "clone", "-q", auth2Bare, auth2Clone)
  const a2Take = await claimCard({ authority: auth2Clone, host: "host-a", card, owner: "sa", now: NOW, env, push: () => null })
  await initiateTransfer({ authority: auth2Clone, host: "host-a", card, owner: "sa", leaseToken: a2Take.leaseToken, toOwner: "sb", toHost: "host-b", now: NOW + 1000, env })
  const destForAuth2 = initFencedDestination({ destination: path.join(root, "dest2.git"), authority: auth2Bare, card, now: NOW, env }).destination
  const crossAuthRb = await readDestinationEffects({ destination: destForAuth2, card, operations: ["op-1"], authority: auth2Bare, now: NOW + 2000, env })
  assert.equal(crossAuthRb.fenced, true)
  const crossAuthHandoff = await initiateTransfer({
    authority: clones.a, host: "host-a", card, owner: "sa", leaseToken: spoofHandoff.transferToken, hostRelease: "released", oldEffects: crossAuthRb.effects, now: NOW + 5000, env,
  })
  assert.equal(crossAuthHandoff.state, "transfer_held")
  assert.equal(crossAuthHandoff.holds[0].code, "unverified_destination_fencing")
  assert.deepEqual(crossAuthHandoff.fencingCoverage.unfencedDestinations, [destForAuth2])

  // 6f. Valid frozen readback -> becomes transferring -> then tampering hooks / +x / core.hooksPath / out-of-band target ref immediately flips status & accept back to transfer_held!
  const validRb = await readDestinationEffects({ destination: dest, card, operations: ["op-1"], targetRef: "refs/heads/work", authority: authBare, now: NOW + 6000, env })
  assert.equal(validRb.fenced, true)
  assert.equal(validRb.fenceStatus, "frozen")
  const ready = await initiateTransfer({
    authority: clones.a, host: "host-a", card, owner: "sa", leaseToken: crossAuthHandoff.transferToken, hostRelease: "released", oldEffects: validRb.effects, now: NOW + 7000, env,
  })
  assert.equal(ready.state, "transferring")

  // Tamper 1: edit 1 byte of hooks/desk-fence-gate.mjs -> leaseStatus AND acceptTransfer detect tamper live!
  const gateFile = path.join(dest, "hooks", "desk-fence-gate.mjs")
  const origGate = readFileSync(gateFile, "utf8")
  writeFileSync(gateFile, `${origGate}\n// tampered\n`)
  assert.equal((await leaseStatus({ authority: clones.b, host: "host-b", now: NOW + 8000, env, push: () => null })).leases[0].state, "transfer_held")
  const tamperedAccept = await acceptTransfer({ authority: clones.b, host: "host-b", card, owner: "sb", transferToken: ready.transferToken, newEffects: validRb.effects, now: NOW + 8000, env })
  assert.equal(tamperedAccept.transferred, false)
  assert.equal(tamperedAccept.reason, "unverified_destination_fencing")
  writeFileSync(gateFile, origGate)

  // Tamper 2: chmod -x on hooks/pre-receive (POSIX) -> detected even though SHA-256 matches!
  if (process.platform !== "win32") {
    const preReceiveFile = path.join(dest, "hooks", "pre-receive")
    chmodSync(preReceiveFile, 0o644)
    assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "hook_tampered")
    chmodSync(preReceiveFile, 0o755)
  }

  // Tamper 3: change core.hooksPath (including relative "hooks"!) or set receive.procReceiveRefs -> detected!
  const canonicalHooks = path.join(dest, "hooks").replace(/\\/gu, "/")
  gitOut(dest, "--git-dir", dest, "config", "--local", "receive.procReceiveRefs", "refs/heads/")
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "hooks_config_tampered")
  gitOut(dest, "--git-dir", dest, "config", "--local", "--unset", "receive.procReceiveRefs")

  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "hooks")
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "hooks_config_tampered")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", `${canonicalHooks} `)
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "hooks_config_tampered")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "/tmp/evil")
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "hooks_config_tampered")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", canonicalHooks)

  // Tamper 4: out-of-band target ref write bypassing hooks -> target_chain_mismatch caught!
  const rogueCommit = makeWorkCommit(workClones.wa, "oob.txt", "out-of-band\n")
  // Temporarily disable hook, force-update refs/heads/work on disk, then re-enable hook!
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(dest, "--git-dir", dest, "fetch", "-q", workClones.wa, `${rogueCommit}:refs/tmp/oob`)
  gitOut(dest, "--git-dir", dest, "update-ref", "refs/heads/work", rogueCommit)
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", canonicalHooks)
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "target_chain_mismatch")
  // Restore clean state by removing rogue target ref while hooks disabled, then re-enabling.
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(dest, "--git-dir", dest, "update-ref", "-d", "refs/heads/work")
  gitOut(dest, "--git-dir", dest, "update-ref", "-d", "refs/tmp/oob")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", canonicalHooks)

  // Tamper 5 (Regression): swapping effect.destination to an unfenced URL/path while keeping a valid proof MUST hold fail-closed!
  const spoofedDestFx = [{ ...validRb.effects[0], destination: "https://github.com/ourostack/desk" }]
  const spoofedDestAccept = await acceptTransfer({ authority: clones.b, host: "host-b", card, owner: "sb", transferToken: ready.transferToken, newEffects: spoofedDestFx, now: NOW + 8500, env })
  assert.equal(spoofedDestAccept.transferred, false)
  assert.ok(spoofedDestAccept.holds.some((h) => h.code === "unverified_destination_fencing"))
  assert.equal(spoofedDestAccept.fencingCoverage.allReportedDestinationsFenced, false)
  assert.ok(!spoofedDestAccept.fencingCoverage.reportedFencedDestinations.includes("https://github.com/ourostack/desk"))

  // Tamper 6 (Regression): orphan out-of-band receipt ref under refs/desk-effects/* not on fence chain -> receipt_chain_mismatch caught!
  const orphanRec = makePlumbingCommit(workClones.wa, "receipt.json", { fake: true })
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(dest, "--git-dir", dest, "fetch", "-q", workClones.wa, `${orphanRec}:refs/tmp/orph`)
  gitOut(dest, "--git-dir", dest, "update-ref", effectRef(card, "op-orphan"), orphanRec)
  gitOut(dest, "--git-dir", dest, "update-ref", "-d", "refs/tmp/orph")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", canonicalHooks)
  assert.equal(verifyFencedDestination({ destination: dest, expectedAuthorityGitDir: authBare, expectedCard: card, env }).code, "receipt_chain_mismatch")
  const orphanRb = await readDestinationEffects({ destination: dest, card, operations: ["op-orphan"], authority: authBare, now: NOW + 8700, env })
  assert.equal(orphanRb.fenced, false)
  assert.equal(orphanRb.fencing, "unfenced")
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(dest, "--git-dir", dest, "update-ref", "-d", effectRef(card, "op-orphan"))
  gitOut(dest, "--git-dir", dest, "config", "--local", "core.hooksPath", canonicalHooks)

  // 6g. Complete Hop 1 cleanly, then prove Hop-1 proof CANNOT be replayed into Hop 2!
  const hop1RbB = await readDestinationEffects({ destination: dest, card, operations: ["op-1"], targetRef: "refs/heads/work", authority: authBare, now: NOW + 9000, env })
  const hop1Acc = await acceptTransfer({ authority: clones.b, host: "host-b", card, owner: "sb", transferToken: ready.transferToken, newEffects: hop1RbB.effects, now: NOW + 10_000, env })
  assert.equal(hop1Acc.transferred, true)

  // Also test inspectLeaseTransfer failing when destination hooks are tampered AFTER acceptance!
  writeFileSync(gateFile, `${origGate}\n// post-accept tamper\n`)
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: "sa", now: NOW + 11_000, env }).code, "unverified_transfer_effects")
  writeFileSync(gateFile, origGate)
  assert.equal(inspectLeaseTransfer({ authority: clones.a, card, expectedPredecessor: "sa", now: NOW + 11_000, env }).state, "cutover")

  // Hop 2 (B -> C): replaying Hop 1's valid frozen proof MUST hold fail-closed!
  const hop2Open = await initiateTransfer({
    authority: clones.b, host: "host-b", card, owner: "sb", leaseToken: hop1Acc.leaseToken, toOwner: "sc", toHost: "host-c", now: NOW + 12_000, env,
  })
  const hop2Replay = await initiateTransfer({
    authority: clones.b, host: "host-b", card, owner: "sb", leaseToken: hop2Open.transferToken, hostRelease: "released", oldEffects: hop1RbB.effects, now: NOW + 13_000, env,
  })
  assert.equal(hop2Replay.state, "transfer_held")
  assert.equal(hop2Replay.holds[0].code, "unverified_destination_fencing")
})

test("drains leases fence, publish, and readback CLI commands work end to end and surface coded Ouro AX errors", async () => {
  const root = scratch("fenced-cli-")
  const authBare = path.join(root, "authority.git")
  gitOut(root, "init", "-q", "--bare", authBare)
  const cloneA = path.join(root, "a")
  const cloneB = path.join(root, "b")
  gitOut(root, "clone", "-q", authBare, cloneA)
  gitOut(root, "clone", "-q", authBare, cloneB)
  const stateA = path.join(root, "state-a")
  const stateB = path.join(root, "state-b")
  mkdirSync(stateA, { recursive: true })
  mkdirSync(stateB, { recursive: true })
  const cfgA = path.join(stateA, "keepers.json")
  const cfgB = path.join(stateB, "keepers.json")
  writeFileSync(cfgA, JSON.stringify({ host: "host-a", repo: cloneA, peers: [] }))
  writeFileSync(cfgB, JSON.stringify({ host: "host-b", repo: cloneB, peers: [] }))
  const envA = { ...process.env, XDG_STATE_HOME: stateA, COPILOT_HOME: path.join(stateA, "cop") }
  const envB = { ...process.env, XDG_STATE_HOME: stateB, COPILOT_HOME: path.join(stateB, "cop") }

  const runCliInProc = async (argv, env) => {
    const out = []
    const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: DRAINS_SCRIPT, io, env, now: () => NOW })
    return { code, stdout: out.join(""), stderr: err.join("") }
  }

  // Invalid inputs return coded exit 2 (leases-destination-invalid); bad keepers.json returns exit 1.
  const badDest = await runCliInProc(["leases", "fence", "--destination", " ", "--card", "work/c", "--authority", authBare], envA)
  assert.equal(badDest.code, 2)
  assert.match(badDest.stderr, /requires --destination/)

  const badRef = await runCliInProc(["leases", "fence", "--destination", path.join(root, "badref.git"), "--card", "work/c", "--authority", authBare, "--ref", "refs/tags/nope"], envA)
  assert.equal(badRef.code, 2)
  assert.match(badRef.stderr, /must start with "refs\/heads\/"/)

  const colocated = await runCliInProc(["leases", "fence", "--destination", authBare, "--card", "work/c", "--authority", authBare], envA)
  assert.equal(colocated.code, 2)
  assert.match(colocated.stderr, /separate bare Git repository/)

  // Happy path via CLI: fence -> take -> publish -> handoff -> readback -> handoff update -> readback -> accept.
  const dest = path.join(root, "dest.git")
  const fenced = await runCliInProc(["leases", "fence", "--destination", dest, "--card", "work/cli2", "--ref", "refs/heads/work", "--config", cfgA], envA)
  assert.equal(fenced.code, 0, fenced.stderr)
  assert.equal(JSON.parse(fenced.stdout).fenced, true)

  const taken = await runCliInProc(["leases", "take", "--card", "work/cli2", "--owner", "sa", "--config", cfgA], envA)
  const g0 = JSON.parse(taken.stdout).leaseToken

  const workDir = path.join(root, "work")
  gitOut(root, "clone", "-q", dest, workDir)
  gitOut(workDir, "config", "user.name", "sa")
  gitOut(workDir, "config", "user.email", "sa@example.test")
  const commit1 = makeWorkCommit(workDir, "a.txt", "hello\n")

  // Explicit --host and default host from keepers.json both work; unfenced destination in publish fails with exit 2.
  const badPub = await runCliInProc(["leases", "publish", "--destination", path.join(root, "missing.git"), "--clone", workDir, "--card", "work/cli2", "--owner", "sa", "--token", g0, "--op", "op-1", "--ref", "refs/heads/work", "--host", "host-a"], envA)
  assert.equal(badPub.code, 2)

  const pub = await runCliInProc(["leases", "publish", "--destination", dest, "--clone", workDir, "--card", "work/cli2", "--owner", "sa", "--token", g0, "--op", "op-1", "--ref", "refs/heads/work", "--config", cfgA], envA)
  assert.equal(pub.code, 0, pub.stderr)
  assert.equal(JSON.parse(pub.stdout).newTargetOid, commit1)

  const open = await runCliInProc(["leases", "handoff", "--card", "work/cli2", "--owner", "sa", "--token", g0, "--to-owner", "sb", "--to-host", "host-b", "--config", cfgA], envA)
  const t1 = JSON.parse(open.stdout).transferToken

  const rb1 = await runCliInProc(["leases", "readback", "--destination", dest, "--card", "work/cli2", "--op", "op-1", "--op", "op-2", "--ref", "refs/heads/work", "--config", cfgA], envA)
  assert.equal(rb1.code, 0, rb1.stderr)
  const rb1File = path.join(stateA, "rb1.json")
  writeFileSync(rb1File, rb1.stdout)

  const ready = await runCliInProc(["leases", "handoff", "--card", "work/cli2", "--owner", "sa", "--token", t1, "--host-release", "released", "--effects", rb1File, "--config", cfgA], envA)
  assert.equal(JSON.parse(ready.stdout).state, "transferring")
  const t1Ready = JSON.parse(ready.stdout).transferToken

  const rb2 = await runCliInProc(["leases", "readback", "--destination", dest, "--card", "work/cli2", "--op", "op-1", "--op", "op-2", "--ref", "refs/heads/work", "--authority", authBare], envB)
  assert.equal(rb2.code, 0, rb2.stderr)
  const rb2File = path.join(stateB, "rb2.json")
  writeFileSync(rb2File, rb2.stdout)

  const acc = await runCliInProc(["leases", "accept", "--card", "work/cli2", "--owner", "sb", "--token", t1Ready, "--effects", rb2File, "--config", cfgB], envB)
  assert.equal(acc.code, 0, acc.stderr)
  const accJson = JSON.parse(acc.stdout)
  assert.equal(accJson.transferred, true)
  assert.equal(accJson.reconciledEffects[0].disposition, "already_applied_do_not_replay")
  assert.equal(accJson.reconciledEffects[1].disposition, "confirmed_absent_safe_to_apply")

  // Bare JSON array [] works directly with --effects too (backward-compatible with #2790), as well as readback's { effects: [...] } object!
  const bareArrayFile = path.join(stateA, "empty-effects.json")
  writeFileSync(bareArrayFile, "[]")
  const bareArrayCheck = await runCliInProc(["leases", "handoff", "--card", "work/cli2", "--owner", "sa", "--token", g0, "--to-owner", "sb", "--to-host", "host-b", "--effects", bareArrayFile, "--config", cfgA], envA)
  assert.equal(bareArrayCheck.code, 0)
  assert.equal(JSON.parse(bareArrayCheck.stdout).reason, "stale_token")

  // Verify default host fallback when keepers.json has no host, and coded exit 1 for leases-destination-unavailable.
  const cfgNoHost = path.join(stateA, "keepers-nohost.json")
  writeFileSync(cfgNoHost, JSON.stringify({ repo: cloneA, peers: [] }))
  const pubFallback = await runCliInProc(["leases", "publish", "--destination", dest, "--clone", workDir, "--card", "work/cli2", "--owner", "sa", "--token", g0, "--op", "op-stale", "--ref", "refs/heads/work", "--config", cfgNoHost], envA)
  assert.equal(pubFallback.code, 0)
  assert.equal(JSON.parse(pubFallback.stdout).published, false)

  // Missing git on PATH triggers leases-destination-unavailable (exit 1) cleanly through CLI.
  const noGitEnv = { ...envA, PATH: path.join(root, "empty-bin") }
  mkdirSync(noGitEnv.PATH, { recursive: true })
  const unavailCli = await runCliInProc(["leases", "fence", "--destination", path.join(root, "unavail.git"), "--card", "work/u", "--authority", authBare], noGitEnv)
  assert.equal(unavailCli.code, 2) // resolveLocalBareAuthority sees git failure as invalid authority
  const emptyUnavailDest = path.join(root, "readonly-parent")
  mkdirSync(emptyUnavailDest)
  if (process.platform !== "win32") {
    chmodSync(emptyUnavailDest, 0o555)
    try {
      const roCli = await runCliInProc(["leases", "fence", "--destination", path.join(emptyUnavailDest, "child.git"), "--card", "work/ro", "--authority", authBare], envA)
      assert.equal(roCli.code, 1)
    } finally {
      chmodSync(emptyUnavailDest, 0o755)
    }
  }
})

test("exhaustive validation and failure-branch coverage for fenced-destination helpers and proof verifiers", async () => {
  const root = scratch("fenced-edges-")
  const authBare = path.join(root, "auth.git")
  gitOut(root, "init", "-q", "--bare", authBare)
  const authClone = path.join(root, "auth-clone")
  gitOut(root, "clone", "-q", authBare, authClone)
  const env = { ...process.env, COPILOT_HOME: path.join(root, "cop") }

  // resolveLocalBareAuthority branches
  assert.equal(resolveLocalBareAuthority("", "origin", { env }).ok, false)
  assert.equal(resolveLocalBareAuthority(path.join(root, "nope"), "origin", { env }).ok, false)
  const notGitDir = path.join(root, "not-git")
  mkdirSync(notGitDir)
  assert.equal(resolveLocalBareAuthority(notGitDir, "origin", { env }).ok, false)
  if (process.platform !== "win32") {
    const authLink = path.join(root, "auth-link")
    symlinkSync(authBare, authLink)
    assert.equal(resolveLocalBareAuthority(authLink, "origin", { env }).ok, false)
  }
  assert.equal(resolveLocalBareAuthority(authBare, "origin", { env }).ok, true)
  assert.equal(resolveLocalBareAuthority(authClone, "origin", { env }).ok, true)
  assert.equal(resolveLocalBareAuthority(authClone, "missing-remote", { env }).ok, false)
  // Remote HTTPS URL (hosted GitHub!) is refused!
  const hostedClone = path.join(root, "hosted-clone")
  gitOut(root, "init", "-q", hostedClone)
  gitOut(hostedClone, "remote", "add", "origin", "https://github.com/ourostack/desk.git")
  assert.equal(resolveLocalBareAuthority(hostedClone, "origin", { env }).ok, false)
  // Relative local non-bare remote is refused!
  const nonBareRemote = path.join(root, "non-bare-remote")
  gitOut(root, "init", "-q", nonBareRemote)
  const cloneOfNonBare = path.join(root, "clone-of-nonbare")
  gitOut(root, "init", "-q", cloneOfNonBare)
  gitOut(cloneOfNonBare, "remote", "add", "origin", "../non-bare-remote")
  assert.equal(resolveLocalBareAuthority(cloneOfNonBare, "origin", { env }).ok, false)
  // Missing local remote target is refused!
  const cloneOfMissing = path.join(root, "clone-of-missing")
  gitOut(root, "init", "-q", cloneOfMissing)
  gitOut(cloneOfMissing, "remote", "add", "origin", path.join(root, "vanished.git"))
  assert.equal(resolveLocalBareAuthority(cloneOfMissing, "origin", { env }).ok, false)
  // rev-parse --absolute-git-dir failure seam
  assert.equal(resolveLocalBareAuthority(authBare, "origin", {
    env,
    spawn: (cmd, args, opts) => (args.includes("--absolute-git-dir") ? { status: 1, stdout: "", stderr: "boom" } : spawnSync(cmd, args, opts)),
  }).ok, false)

  // initFencedDestination validation branches
  assert.throws(() => initFencedDestination({ destination: "", authority: authBare, card: "c" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: authBare, card: "" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: authBare, card: "c", targetRefs: [] }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: authBare, card: "c", targetRefs: [""] }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: authBare, card: "c", targetRefs: ["refs/heads/bad..ref"] }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: authBare, card: "c", targetRefs: ["refs/heads/bad.lock"] }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), card: "c" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), authority: notGitDir, card: "c" }), (e) => typeof e.leasesDestinationInvalid === "string")
  const cfgNoRepo = path.join(root, "keepers-norepo.json")
  writeFileSync(cfgNoRepo, JSON.stringify({ host: "h", peers: [] }))
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), card: "c", configPath: cfgNoRepo }), (e) => typeof e.leasesDestinationInvalid === "string")
  const cfgBadRepo = path.join(root, "keepers-badrepo.json")
  writeFileSync(cfgBadRepo, JSON.stringify({ host: "h", repo: notGitDir, peers: [] }))
  assert.throws(() => initFencedDestination({ destination: path.join(root, "d1"), card: "c", configPath: cfgBadRepo }), (e) => typeof e.leasesDestinationInvalid === "string")

  const regularFile = path.join(root, "a-file")
  writeFileSync(regularFile, "x")
  assert.throws(() => initFencedDestination({ destination: regularFile, authority: authBare, card: "c" }), (e) => typeof e.leasesDestinationInvalid === "string")
  const nonEmptyNonGit = path.join(root, "nonempty")
  mkdirSync(nonEmptyNonGit)
  writeFileSync(path.join(nonEmptyNonGit, "x"), "1")
  assert.throws(() => initFencedDestination({ destination: nonEmptyNonGit, authority: authBare, card: "c" }), (e) => typeof e.leasesDestinationInvalid === "string")

  // Empty existing directory initializes cleanly, deduplicating repeated targetRefs, and second init on same dir refuses!
  const emptyDir = path.join(root, "empty-dest.git")
  mkdirSync(emptyDir)
  const inited = initFencedDestination({ destination: emptyDir, authority: authBare, card: "work/empty", targetRefs: ["refs/heads/main", "refs/heads/main"], now: NOW, env })
  assert.deepEqual(inited.targetRefs, ["refs/heads/main"])
  assert.throws(() => initFencedDestination({ destination: emptyDir, authority: authBare, card: "work/empty" }), (e) => typeof e.leasesDestinationInvalid === "string")

  // Existing bare repo initializes cleanly too; symlink checks on POSIX.
  const existingBare = path.join(root, "existing.git")
  gitOut(root, "init", "-q", "--bare", existingBare)
  if (process.platform !== "win32") {
    const destLink = path.join(root, "dest-link")
    symlinkSync(existingBare, destLink)
    assert.throws(() => initFencedDestination({ destination: destLink, authority: authBare, card: "work/s" }), (e) => typeof e.leasesDestinationInvalid === "string")
    const hooksLinkBare = path.join(root, "hooks-link.git")
    gitOut(root, "init", "-q", "--bare", hooksLinkBare)
    rmSync(path.join(hooksLinkBare, "hooks"), { recursive: true, force: true })
    symlinkSync(notGitDir, path.join(hooksLinkBare, "hooks"))
    assert.throws(() => initFencedDestination({ destination: hooksLinkBare, authority: authBare, card: "work/s" }), (e) => typeof e.leasesDestinationInvalid === "string")
    const hookFileLinkBare = path.join(root, "hookfile-link.git")
    gitOut(root, "init", "-q", "--bare", hookFileLinkBare)
    symlinkSync(regularFile, path.join(hookFileLinkBare, "hooks", "pre-receive"))
    assert.throws(() => initFencedDestination({ destination: hookFileLinkBare, authority: authBare, card: "work/s" }), (e) => typeof e.leasesDestinationInvalid === "string")
  }
  assert.equal(initFencedDestination({ destination: existingBare, authority: authBare, card: "work/ex", now: NOW, env }).fenced, true)

  // Spawn error seams for initFencedDestination (git init / for-each-ref / config failure).
  const failInitEmpty = path.join(root, "fail-init-empty")
  mkdirSync(failInitEmpty)
  assert.throws(() => initFencedDestination({
    destination: failInitEmpty, authority: authBare, card: "work/e", env,
    spawn: (cmd, args, opts) => (args[0] === "init" ? { status: 1, stdout: "", stderr: "init fail" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  assert.throws(() => initFencedDestination({
    destination: path.join(root, "fail-init-new"), authority: authBare, card: "work/e", env,
    spawn: (cmd, args, opts) => (args[0] === "init" ? { status: 1, stdout: "", stderr: "" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  const failForEach = path.join(root, "fail-foreach.git")
  gitOut(root, "init", "-q", "--bare", failForEach)
  assert.throws(() => initFencedDestination({
    destination: failForEach, authority: authBare, card: "work/e", env,
    spawn: (cmd, args, opts) => (args.includes("for-each-ref") ? { status: 1, stdout: "", stderr: "fer fail" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  assert.throws(() => initFencedDestination({
    destination: failForEach, authority: authBare, card: "work/e", env,
    spawn: (cmd, args, opts) => (args.includes("core.hooksPath") ? { status: 1, stdout: "", stderr: "cfg fail" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")

  // verifyFencedDestination edge branches
  assert.equal(verifyFencedDestination({ destination: "" }).code, "destination_missing")
  assert.equal(verifyFencedDestination({ destination: regularFile }).code, "destination_untrusted")
  const badManifestBare = path.join(root, "bad-manifest.git")
  gitOut(root, "init", "-q", "--bare", badManifestBare)
  writeFileSync(path.join(badManifestBare, FENCE_MANIFEST_FILE), "{bad")
  assert.equal(verifyFencedDestination({ destination: badManifestBare }).code, "fence_manifest_invalid")
  writeFileSync(path.join(badManifestBare, FENCE_MANIFEST_FILE), JSON.stringify({ schemaVersion: 2 }))
  assert.equal(verifyFencedDestination({ destination: badManifestBare }).code, "fence_manifest_invalid")
  assert.equal(verifyFencedDestination({ destination: existingBare, expectedCard: "work/other", env }).code, "fence_card_mismatch")

  // Authority unreachable / co-located / mismatch / missing hooks dir / corrupt fence chain branches
  const tamperedAuthBare = path.join(root, "tauth.git")
  initFencedDestination({ destination: tamperedAuthBare, authority: authBare, card: "work/ta", now: NOW, env })
  const origTaManifest = JSON.parse(readFileSync(path.join(tamperedAuthBare, FENCE_MANIFEST_FILE), "utf8"))
  writeFileSync(path.join(tamperedAuthBare, FENCE_MANIFEST_FILE), JSON.stringify({ ...origTaManifest, authorityGitDir: path.join(root, "gone.git") }))
  assert.equal(verifyFencedDestination({ destination: tamperedAuthBare, env }).code, "authority_unreachable")
  writeFileSync(path.join(tamperedAuthBare, FENCE_MANIFEST_FILE), JSON.stringify({ ...origTaManifest, authorityGitDir: tamperedAuthBare }))
  assert.equal(verifyFencedDestination({ destination: tamperedAuthBare, env }).code, "authority_colocated")
  writeFileSync(path.join(tamperedAuthBare, FENCE_MANIFEST_FILE), JSON.stringify(origTaManifest))
  const otherAuth = path.join(root, "other-auth.git")
  gitOut(root, "init", "-q", "--bare", otherAuth)
  assert.equal(verifyFencedDestination({ destination: tamperedAuthBare, expectedAuthorityGitDir: otherAuth, env }).code, "authority_mismatch")

  // Missing hooks directory
  rmSync(path.join(tamperedAuthBare, "hooks"), { recursive: true, force: true })
  assert.equal(verifyFencedDestination({ destination: tamperedAuthBare, env }).code, "hooks_missing")

  // Windows platform check branch (platform: "win32" skips X_OK)
  assert.equal(verifyFencedDestination({ destination: existingBare, env, platform: "win32" }).ok, true)

  // Fence chain corruption branches in verifyFencedDestination
  const chainBare = path.join(root, "chain.git")
  const chainInfo = initFencedDestination({ destination: chainBare, authority: authBare, card: "work/chain", now: NOW, env })
  const chainWork = path.join(root, "chain-work")
  gitOut(root, "clone", "-q", chainInfo.destination, chainWork)
  gitOut(chainWork, "config", "user.name", "t")
  gitOut(chainWork, "config", "user.email", "t@t")
  const cSeed = makeWorkCommit(chainWork, "s.txt", "s\n")
  // Seed a fence commit directly (disabling hooks temporarily) for each chain corruption mode.
  const chainHooks = path.join(chainInfo.destination, "hooks").replace(/\\/gu, "/")
  const writeRawFence = (oid) => {
    gitOut(chainInfo.destination, "--git-dir", chainInfo.destination, "config", "--local", "core.hooksPath", "/dev/null")
    gitOut(chainInfo.destination, "--git-dir", chainInfo.destination, "fetch", "-q", chainWork, `${oid}:refs/tmp/seed`)
    gitOut(chainInfo.destination, "--git-dir", chainInfo.destination, "update-ref", fenceRef("work/chain"), oid)
    gitOut(chainInfo.destination, "--git-dir", chainInfo.destination, "update-ref", "-d", "refs/tmp/seed")
    gitOut(chainInfo.destination, "--git-dir", chainInfo.destination, "config", "--local", "core.hooksPath", chainHooks)
  }
  const badJsonFence = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", destinationId: "wrong" })
  writeRawFence(badJsonFence)
  assert.equal(verifyFencedDestination({ destination: chainInfo.destination, env }).code, "fence_chain_invalid")

  const badKindFence = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "bogus", destinationId: chainInfo.destinationId, card: "work/chain", seq: 1, generation: "a".repeat(40) })
  writeRawFence(badKindFence)
  assert.equal(verifyFencedDestination({ destination: chainInfo.destination, env }).code, "fence_chain_invalid")

  const badEffHist = makePlumbingCommit(chainWork, "fence.json", {
    schemaVersion: 1, kind: "effect", status: "active", destinationId: chainInfo.destinationId, card: "work/chain", seq: 1, generation: "a".repeat(40),
    operationId: "op", targetRef: "refs/heads/work", oldTargetOid: "b".repeat(40), newTargetOid: cSeed, receiptRef: effectRef("work/chain", "op"), receiptCommit: cSeed,
  })
  writeRawFence(badEffHist)
  assert.equal(verifyFencedDestination({ destination: chainInfo.destination, env }).code, "target_chain_mismatch")

  const badReceiptRef = makePlumbingCommit(chainWork, "fence.json", {
    schemaVersion: 1, kind: "effect", status: "active", destinationId: chainInfo.destinationId, card: "work/chain", seq: 1, generation: "a".repeat(40),
    operationId: "op", targetRef: "refs/heads/work", oldTargetOid: ZERO_OID, newTargetOid: cSeed, receiptRef: effectRef("work/chain", "op"), receiptCommit: cSeed,
  })
  writeRawFence(badReceiptRef)
  assert.equal(verifyFencedDestination({ destination: chainInfo.destination, env }).code, "receipt_chain_mismatch")

  // Non-linear merge commit in fence chain
  const p1 = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "active", destinationId: chainInfo.destinationId, card: "work/chain", seq: 1, generation: "a".repeat(40) })
  const p2 = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "active", destinationId: chainInfo.destinationId, card: "work/chain", seq: 1, generation: "b".repeat(40) })
  const mergeBlob = spawnSync("git", ["-C", chainWork, "hash-object", "-w", "--stdin"], { input: JSON.stringify({ schemaVersion: 1, kind: "sync", status: "active", destinationId: chainInfo.destinationId, card: "work/chain", seq: 2, generation: "a".repeat(40) }), encoding: "utf8", windowsHide: true }).stdout.trim()
  const mergeTree = spawnSync("git", ["-C", chainWork, "mktree"], { input: `100644 blob ${mergeBlob}\tfence.json\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const mergeCommit = gitOut(chainWork, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", mergeTree, "-p", p1, "-p", p2, "-m", "merge")
  writeRawFence(mergeCommit)
  assert.equal(verifyFencedDestination({ destination: chainInfo.destination, env }).code, "fence_chain_invalid")

  // rev-list & for-each-ref failure seams on verifyFencedDestination (both receipt_refs_unreadable and target_refs_unreadable)
  assert.equal(verifyFencedDestination({
    destination: chainInfo.destination, env,
    spawn: (cmd, args, opts) => (args.includes("rev-list") ? { status: 1, stdout: "", stderr: "rl fail" } : spawnSync(cmd, args, opts)),
  }).code, "fence_chain_unreadable")
  assert.equal(verifyFencedDestination({
    destination: existingBare, env,
    spawn: (cmd, args, opts) => (args.includes("for-each-ref") && args.includes("refs/desk-effects/") ? { status: 1, stdout: "", stderr: "rec fer fail" } : spawnSync(cmd, args, opts)),
  }).code, "receipt_refs_unreadable")
  assert.equal(verifyFencedDestination({
    destination: existingBare, env,
    spawn: (cmd, args, opts) => (args.includes("for-each-ref") && args.includes("refs/heads/") ? { status: 1, stdout: "", stderr: "tgt fer fail" } : spawnSync(cmd, args, opts)),
  }).code, "target_refs_unreadable")

  // Fence chain generation regression and effect-after-frozen-sync at same generation are caught fail-closed!
  const gRegCard = "work/greg"
  const gRegTake = await claimCard({ authority: authClone, host: "host-a", card: gRegCard, owner: "sa", now: NOW, env, push: () => null })
  const gRegOpen = await initiateTransfer({ authority: authClone, host: "host-a", card: gRegCard, owner: "sa", leaseToken: gRegTake.leaseToken, toOwner: "sb", toHost: "host-b", now: NOW + 1000, env })
  const gRegDest = initFencedDestination({ destination: path.join(root, "greg.git"), authority: authBare, card: gRegCard, now: NOW, env })
  const gRegHooks = path.join(gRegDest.destination, "hooks").replace(/\\/gu, "/")
  const writeGregFence = (oid) => {
    gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", "/dev/null")
    gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "fetch", "-q", chainWork, `${oid}:refs/tmp/g`)
    gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", fenceRef(gRegCard), oid)
    gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", "-d", "refs/tmp/g")
    gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", gRegHooks)
  }
  // Non-commit (blob) fence ref, invalid sync status, and frozen -> active sync reactivation at same generation are all caught!
  const blobOid = spawnSync("git", ["--git-dir", gRegDest.destination, "hash-object", "-w", "--stdin"], { input: "not-a-commit\n", encoding: "utf8", windowsHide: true }).stdout.trim()
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", fenceRef(gRegCard), blobOid)
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", gRegHooks)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "fence_chain_invalid")

  const fBadSyncStatus = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "bogus", destinationId: gRegDest.destinationId, card: gRegCard, seq: 1, generation: gRegOpen.transferToken })
  writeGregFence(fBadSyncStatus)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "fence_chain_invalid")

  const fLater = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "frozen", destinationId: gRegDest.destinationId, card: gRegCard, seq: 1, generation: gRegOpen.transferToken })
  const fReactivated = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "active", destinationId: gRegDest.destinationId, card: gRegCard, seq: 2, generation: gRegOpen.transferToken }, fLater)
  writeGregFence(fReactivated)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "fence_chain_invalid")

  const fRegressed = makePlumbingCommit(chainWork, "fence.json", { schemaVersion: 1, kind: "sync", status: "active", destinationId: gRegDest.destinationId, card: gRegCard, seq: 2, generation: gRegTake.leaseToken }, fLater)
  writeGregFence(fRegressed)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "fence_chain_invalid")
  const fEffAfterFrozen = makePlumbingCommit(chainWork, "fence.json", {
    schemaVersion: 1, kind: "effect", status: "active", destinationId: gRegDest.destinationId, card: gRegCard, seq: 2, generation: gRegOpen.transferToken,
    operationId: "op-after-freeze", receiptRef: effectRef(gRegCard, "op-after-freeze"), receiptCommit: cSeed, targetRef: "refs/heads/work", oldTargetOid: ZERO_OID, newTargetOid: cSeed,
  }, fLater)
  writeGregFence(fEffAfterFrozen)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "fence_chain_invalid")
  // Receipt ref mismatch (right count=1, wrong OID!) hits exact receiptCommit comparison in verifyFenceChainAndTargets!
  const fGoodEff = makePlumbingCommit(chainWork, "fence.json", {
    schemaVersion: 1, kind: "effect", status: "active", destinationId: gRegDest.destinationId, card: gRegCard, seq: 1, generation: gRegTake.leaseToken,
    operationId: "op-wrong-oid", receiptRef: effectRef(gRegCard, "op-wrong-oid"), receiptCommit: cSeed, targetRef: "refs/heads/work", oldTargetOid: ZERO_OID, newTargetOid: cSeed,
  })
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "fetch", "-q", chainWork, `${fGoodEff}:refs/tmp/g1`, `${fLater}:refs/tmp/g2`)
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", fenceRef(gRegCard), fGoodEff)
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", effectRef(gRegCard, "op-wrong-oid"), fLater)
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", "-d", "refs/tmp/g1")
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "update-ref", "-d", "refs/tmp/g2")
  gitOut(gRegDest.destination, "--git-dir", gRegDest.destination, "config", "--local", "core.hooksPath", gRegHooks)
  assert.equal(verifyFencedDestination({ destination: gRegDest.destination, expectedAuthorityGitDir: authBare, expectedCard: gRegCard, env }).code, "receipt_chain_mismatch")

  // readDestinationEffects validation & failure paths
  await assert.rejects(() => readDestinationEffects({ destination: "", card: "c", operations: ["op"] }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "", operations: ["op"] }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "c", operations: [] }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "c", operations: [" "] }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "c", operations: ["op"], targetRef: " " }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "c", operations: ["op"], authority: notGitDir }), (e) => typeof e.leasesDestinationInvalid === "string")
  await assert.rejects(() => readDestinationEffects({ destination: existingBare, card: "c", operations: ["op"], configPath: cfgBadRepo }), (e) => typeof e.leasesDestinationInvalid === "string")
  // targetRef outside manifest.targetRefs
  const outOfRef = await readDestinationEffects({ destination: inited.destination, card: "work/empty", operations: ["op-1", "op-1"], targetRef: "refs/heads/other", configPath: cfgNoRepo, env })
  assert.equal(outOfRef.fenced, false)
  assert.equal(outOfRef.reason, "target_ref_unfenced")
  // No active lease on authority -> fence sync fails fail-closed
  const noLeaseRb = await readDestinationEffects({ destination: existingBare, card: "work/ex", operations: ["op-1"], env })
  assert.equal(noLeaseRb.fenced, false)
  assert.equal(noLeaseRb.reason, "no_active_lease")

  // Corrupt lease claim on authority -> authority_corrupt
  const corruptClaimCommit = makePlumbingCommit(authClone, "claim.json", { card: "wrong" })
  gitOut(authClone, "push", "-q", "origin", `+${corruptClaimCommit}:${leaseRef("work/ex")}`)
  const corruptAuthRb = await readDestinationEffects({ destination: existingBare, card: "work/ex", operations: ["op-1"], env })
  assert.equal(corruptAuthRb.reason, "authority_corrupt")

  // Non-transient update-ref failure and repeated transient contention in syncDestinationFence
  const goodClaim = await claimCard({ authority: authClone, host: "host-a", card: "work/sync-test", owner: "sa", now: NOW, env, push: () => null })
  assert.equal(goodClaim.taken, true)
  const syncBare = initFencedDestination({ destination: path.join(root, "sync-test.git"), authority: authBare, card: "work/sync-test", now: NOW, env }).destination
  const syncFailRb = await readDestinationEffects({
    destination: syncBare, card: "work/sync-test", operations: ["op-1"], env,
    spawn: (cmd, args, opts) => (args.includes("update-ref") ? { status: 1, stdout: "", stderr: "hard failure" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(syncFailRb.reason, "fence_sync_failed")
  // Transient lock retry then succeed on attempt 2!
  let syncAttempts = 0
  const syncRetryOk = await readDestinationEffects({
    destination: syncBare, card: "work/sync-test", operations: ["op-1"], env,
    spawn: (cmd, args, opts) => {
      if (args.includes("update-ref") && syncAttempts++ === 0) return { status: 1, stdout: "", stderr: "cannot lock ref" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(syncRetryOk.fenced, true)
  // Second readback when already synced hits idempotent fast-path!
  const syncIdemp = await readDestinationEffects({ destination: syncBare, card: "work/sync-test", operations: ["op-1"], env })
  assert.equal(syncIdemp.fenceHead, syncRetryOk.fenceHead)

  // Persistent transient contention exhausts retries cleanly (fence_sync_contended)
  const syncBare2 = initFencedDestination({ destination: path.join(root, "sync-test2.git"), authority: authBare, card: "work/sync-test", now: NOW, env }).destination
  const contended = await readDestinationEffects({
    destination: syncBare2, card: "work/sync-test", operations: ["op-1"], env,
    spawn: (cmd, args, opts) => (args.includes("update-ref") ? { status: 1, stdout: "", stderr: "cannot lock ref" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(contended.reason, "fence_sync_contended")

  // Corrupt receipt blob on a valid chained receipt ref -> readback emits state: "unknown", fencing: "unknown"
  const corruptRecBare = initFencedDestination({ destination: path.join(root, "corrupt-rec.git"), authority: authBare, card: "work/sync-test", now: NOW, env }).destination
  const corruptRecHooks = path.join(corruptRecBare, "hooks").replace(/\\/gu, "/")
  const badRecCommit = makePlumbingCommit(chainWork, "receipt.json", { broken: true })
  const corruptRecManifest = JSON.parse(readFileSync(path.join(corruptRecBare, FENCE_MANIFEST_FILE), "utf8"))
  const chainedBadFence = makePlumbingCommit(chainWork, "fence.json", {
    schemaVersion: 1,
    kind: "effect",
    status: "active",
    destinationId: corruptRecManifest.destinationId,
    card: "work/sync-test",
    generation: goodClaim.leaseToken,
    owner: "sa",
    host: "host-a",
    operationId: "op-corrupt",
    receiptRef: effectRef("work/sync-test", "op-corrupt"),
    receiptCommit: badRecCommit,
    targetRef: "refs/heads/work",
    oldTargetOid: ZERO_OID,
    newTargetOid: cSeed,
    seq: 1,
    recordedAt: new Date(NOW).toISOString(),
  })
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "config", "--local", "core.hooksPath", "/dev/null")
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "fetch", "-q", chainWork, `${badRecCommit}:refs/tmp/badrec`, `${chainedBadFence}:refs/tmp/badfence`, `${cSeed}:refs/tmp/badtgt`)
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", effectRef("work/sync-test", "op-corrupt"), badRecCommit)
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", fenceRef("work/sync-test"), chainedBadFence)
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", "refs/heads/work", cSeed)
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", "-d", "refs/tmp/badrec")
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", "-d", "refs/tmp/badfence")
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "update-ref", "-d", "refs/tmp/badtgt")
  gitOut(corruptRecBare, "--git-dir", corruptRecBare, "config", "--local", "core.hooksPath", corruptRecHooks)
  const corruptRecRb = await readDestinationEffects({ destination: corruptRecBare, card: "work/sync-test", operations: ["op-corrupt"], env })
  assert.equal(corruptRecRb.effects[0].state, "unknown")
  assert.equal(corruptRecRb.effects[0].fencing, "unknown")

  // publishFencedEffect validation & error seams
  assert.throws(() => publishFencedEffect({ destination: "", clone: chainWork, card: "c", owner: "o", leaseToken: "a".repeat(40), operationId: "op", targetRef: "refs/heads/w" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => publishFencedEffect({ destination: syncBare, clone: chainWork, card: "c", owner: "o", leaseToken: "not-hex", operationId: "op", targetRef: "refs/heads/w" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => publishFencedEffect({ destination: badManifestBare, clone: chainWork, card: "c", owner: "o", leaseToken: "a".repeat(40), operationId: "op", targetRef: "refs/heads/w" }), (e) => typeof e.leasesDestinationInvalid === "string")
  writeFileSync(path.join(badManifestBare, FENCE_MANIFEST_FILE), JSON.stringify({ kind: "x" }))
  assert.throws(() => publishFencedEffect({ destination: badManifestBare, clone: chainWork, card: "c", owner: "o", leaseToken: "a".repeat(40), operationId: "op", targetRef: "refs/heads/w" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => publishFencedEffect({ destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: "a".repeat(40), operationId: "op", targetRef: "refs/heads/w", commit: "nonexistent-commit" }), (e) => typeof e.leasesDestinationInvalid === "string")
  assert.throws(() => publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-f", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("fetch") ? { status: 1, stdout: "", stderr: "fetch boom" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  assert.throws(() => publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-f", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("hash-object") ? { status: 1, stdout: "", stderr: "ho boom" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  assert.throws(() => publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-f", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("mktree") ? { status: 1, stdout: "", stderr: "mt boom" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  assert.throws(() => publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-f", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("commit-tree") ? { status: 1, stdout: "", stderr: "ct boom" } : spawnSync(cmd, args, opts)),
  }), (e) => typeof e.leasesDestinationUnavailable === "string")
  // Generic push rejection without hook code + transient lock push rejection
  const genericReject = publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-gen", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("push") ? { status: 1, stdout: "", stderr: "remote rejected generic" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(genericReject.reason, "push_rejected")
  const casReject = publishFencedEffect({
    destination: syncBare, clone: chainWork, card: "work/sync-test", owner: "sa", leaseToken: goodClaim.leaseToken, operationId: "op-cas", targetRef: "refs/heads/w", env,
    spawn: (cmd, args, opts) => (args.includes("push") ? { status: 1, stdout: "", stderr: "cannot lock ref" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(casReject.reason, "ref_cas_conflict")

  // normalizeEffectProof, checkStructuralEffectProof, verifyEffectReadbackProof, checkReconciledProofs branches
  const baseProof = {
    kind: FENCE_MANIFEST_KIND,
    schemaVersion: 1,
    destinationGitDir: syncBare,
    destinationId: "id-1",
    authorityGitDir: authBare,
    card: "work/c",
    operationId: "op-1",
    receiptRef: effectRef("work/c", "op-1"),
    receiptCommit: null,
    fenceRef: fenceRef("work/c"),
    fenceHead: "a".repeat(40),
    fenceStatus: "frozen",
    fenceGeneration: "b".repeat(40),
    hookDigest: CANONICAL_GATE_DIGEST,
  }
  assert.deepEqual(normalizeEffectProof(baseProof, "p", "err"), baseProof)
  const badProofs = [
    null,
    { ...baseProof, extra: 1 },
    { ...baseProof, kind: "wrong" },
    { ...baseProof, schemaVersion: 2 },
    { ...baseProof, card: " " },
    { ...baseProof, receiptRef: " " },
    { ...baseProof, fenceRef: " " },
    { ...baseProof, receiptCommit: "bad" },
    { ...baseProof, targetRef: " " },
    { ...baseProof, generation: "bad" },
    { ...baseProof, fenceHead: "bad" },
    { ...baseProof, fenceStatus: "bogus" },
    { ...baseProof, fenceGeneration: "bad" },
    { ...baseProof, hookDigest: "bad" },
  ]
  for (const bp of badProofs) {
    assert.throws(() => normalizeEffectProof(bp, "p", "err"), (e) => typeof e.err === "string")
  }
  assert.equal(checkStructuralEffectProof({ key: "op-1", fencing: "unfenced", state: "absent" }, "work/c").ok, true)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent" }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: { ...baseProof, card: "other" } }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: { ...baseProof, receiptRef: "refs/desk-effects/wrong" } }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: { ...baseProof, hookDigest: "0".repeat(64) } }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: { ...baseProof, fenceStatus: "active" } }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "applied", ref: "c".repeat(40), proof: baseProof }, "work/c").ok, false)
  assert.equal(checkStructuralEffectProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: { ...baseProof, receiptCommit: "c".repeat(40) } }, "work/c").ok, false)

  assert.equal(verifyEffectReadbackProof({ key: "op-1", fencing: "unfenced", state: "absent" }, { card: "work/c" }).ok, true)
  assert.equal(verifyEffectReadbackProof({ key: "op-1", destination: syncBare, fencing: "fenced", state: "absent", proof: baseProof }, { card: "work/c", authorityGitDir: null }).ok, false)

  assert.equal(checkReconciledProofs({ key: "op-1" }, { key: "op-1" }).ok, true)
  assert.equal(checkReconciledProofs({ key: "op-1", destination: "/wrong", proof: baseProof }, { key: "op-1", destination: syncBare, proof: baseProof }).ok, false)
  assert.equal(checkReconciledProofs({ key: "op-1", destination: syncBare, proof: baseProof }, { key: "op-1", destination: syncBare, proof: { ...baseProof, destinationId: "id-2" } }).ok, false)
  assert.equal(checkReconciledProofs({ key: "op-1", destination: syncBare, proof: baseProof }, { key: "op-1", destination: syncBare, proof: { ...baseProof, fenceHead: "c".repeat(40) } }, { live: true, authorityGitDir: authBare, env }).ok, false)
  assert.equal(checkReconciledProofs({ key: "op-1", destination: syncBare, proof: baseProof }, { key: "op-1", destination: syncBare, proof: { ...baseProof, fenceGeneration: "d".repeat(40) } }, { live: true, env }).ok, false)

  // Case-insensitive GIT_* stripping on Windows (mixed-case git_config_parameters / git_dir stripped cleanly)
  const strippedMixed = cleanAllGitEnv({ git_dir: "/evil", Git_Config_Count: "1", GIT_PREFIX: "x", Path: "/usr/bin" })
  assert.equal("git_dir" in strippedMixed, false)
  assert.equal("Git_Config_Count" in strippedMixed, false)
  assert.equal("GIT_PREFIX" in strippedMixed, false)
  assert.ok(strippedMixed.Path.includes(path.dirname(process.execPath)))

  // Additional branch coverage: single string targetRefs / operations, empty PATH in env, manifest directory (not file),
  // bare commit plumbing failure seams, syncDestinationFence corrupt fence / hostless claim / unreadable targets,
  // verifyEffectReadbackProof deep tamper branches, leases.js local verifyLease during transfer, resolveLocalBareAuthority fail, and proof alignment mismatch!
  assert.equal(cleanAllGitEnv({ GIT_DIR: "/x" }).PATH, path.dirname(process.execPath))
  assert.equal(cleanAllGitEnv({ PATH: path.dirname(process.execPath) }).PATH, path.dirname(process.execPath))
  // Branch with refs/heads/unrelated outside targetRefs: ["refs/heads/only"] exercises matchesTargetRef false branch
  const strRefDest = path.join(root, "str-ref.git")
  gitOut(root, "init", "-q", "--bare", strRefDest)
  gitOut(strRefDest, "--git-dir", strRefDest, "fetch", "-q", chainWork, `${cSeed}:refs/heads/unrelated`)
  assert.equal(initFencedDestination({ destination: strRefDest, authority: authBare, card: "work/str", targetRefs: "refs/heads/only", now: NOW, env }).targetRefs[0], "refs/heads/only")
  // Unset core.hooksPath triggers localHooksPath.status !== 0 branch (L756)
  const unsetHooksBare = path.join(root, "unset-hooks.git")
  initFencedDestination({ destination: unsetHooksBare, authority: authBare, card: "work/uh", now: NOW, env })
  gitOut(unsetHooksBare, "--git-dir", unsetHooksBare, "config", "--local", "--unset", "core.hooksPath")
  assert.equal(verifyFencedDestination({ destination: unsetHooksBare, env }).code, "hooks_config_tampered")
  const dirAsManifest = path.join(root, "dir-manifest.git")
  gitOut(root, "init", "-q", "--bare", dirAsManifest)
  mkdirSync(path.join(dirAsManifest, FENCE_MANIFEST_FILE))
  assert.equal(verifyFencedDestination({ destination: dirAsManifest, env }).code, "fence_manifest_missing")
  const badJsonPublish = path.join(root, "bad-json-pub.git")
  gitOut(root, "init", "-q", "--bare", badJsonPublish)
  writeFileSync(path.join(badJsonPublish, FENCE_MANIFEST_FILE), "{bad-json")
  assert.throws(() => publishFencedEffect({ destination: badJsonPublish, clone: chainWork, card: "work/c", owner: "sa", leaseToken: "a".repeat(40), operationId: "op", targetRef: "refs/heads/w" }), (e) => typeof e.leasesDestinationInvalid === "string")

  // Hostless claim on authority + single-string operations + syncDestinationFence plumbing failure seams
  const hostlessCard = "work/hostless"
  const hostlessClaim = makePlumbingCommit(authClone, "claim.json", { card: hostlessCard, owner: "sa", claimedAt: new Date(NOW).toISOString() })
  gitOut(authClone, "push", "-q", "origin", `+${hostlessClaim}:${leaseRef(hostlessCard)}`)
  const hostlessDest = initFencedDestination({ destination: path.join(root, "hostless.git"), authority: authBare, card: hostlessCard, now: NOW, env }).destination
  assert.equal((await readDestinationEffects({ destination: hostlessDest, card: hostlessCard, operations: "op-single", env })).fenced, true)
  // Idempotent readback on hostless claim hits `(prevFence.host ?? null) === desiredHost` with null!
  assert.equal((await readDestinationEffects({ destination: hostlessDest, card: hostlessCard, operations: "op-single", env })).fenced, true)

  // createBareCommit failure seams inside syncDestinationFence
  const syncPlumbDest = initFencedDestination({ destination: path.join(root, "sync-plumb.git"), authority: authBare, card: hostlessCard, now: NOW, env }).destination
  for (const failingCmd of ["hash-object", "mktree", "commit-tree"]) {
    await assert.rejects(() => readDestinationEffects({
      destination: syncPlumbDest, card: hostlessCard, operations: ["op-1"], env,
      spawn: (cmd, args, opts) => (args.includes(failingCmd) ? { status: 1, stdout: "", stderr: "" } : spawnSync(cmd, args, opts)),
    }), (e) => typeof e.leasesDestinationUnavailable === "string")
  }

  // Corrupt existing fence commit during syncDestinationFence + target_refs_unreadable during syncDestinationFence + postSyncChain failure seam
  let forEachCount = 0
  const syncTargetsFail = await readDestinationEffects({
    destination: syncPlumbDest, card: hostlessCard, operations: ["op-1"], env,
    spawn: (cmd, args, opts) => {
      if (args.includes("for-each-ref") && args.includes("refs/heads/") && ++forEachCount === 2) return { status: 1, stdout: "", stderr: "fer fail 2" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(syncTargetsFail.reason, "target_refs_unreadable")
  let postSyncForEach = 0
  const postSyncFail = await readDestinationEffects({
    destination: hostlessDest, card: hostlessCard, operations: ["op-1"], env,
    spawn: (cmd, args, opts) => {
      if (args.includes("for-each-ref") && args.includes("refs/desk-effects/") && ++postSyncForEach === 2) return { status: 1, stdout: "", stderr: "post-sync fail" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(postSyncFail.fenced, false)
  assert.equal(postSyncFail.reason, "receipt_refs_unreadable")

  // Corrupt fence blob on readBareJsonBlob (non-JSON + missing blob) during syncDestinationFence
  let catCount = 0
  const syncCorruptFence = await readDestinationEffects({
    destination: hostlessDest, card: hostlessCard, operations: ["op-1"], env,
    spawn: (cmd, args, opts) => {
      if (args.includes("cat-file") && args.some((a) => a.endsWith(":fence.json")) && ++catCount === 2) return { status: 0, stdout: "{not-json", stderr: "" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(syncCorruptFence.reason, "fence_corrupt")
  catCount = 0
  const syncMissingFence = await readDestinationEffects({
    destination: hostlessDest, card: hostlessCard, operations: ["op-1"], env,
    spawn: (cmd, args, opts) => {
      if (args.includes("cat-file") && args.some((a) => a.endsWith(":fence.json")) && ++catCount === 2) return { status: 1, stdout: "", stderr: "missing" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(syncMissingFence.reason, "fence_corrupt")

  // Deep verifyEffectReadbackProof tamper branches on a real fenced transfer!
  const vpCard = "work/vproof"
  const vpPair = initPair(vpCard, { targetRefs: ["refs/heads/work"] })
  const vpG0 = (await claimCard({ authority: vpPair.clones.a, host: "host-a", card: vpCard, owner: "sa", now: NOW, env: vpPair.env, push: () => null })).leaseToken
  makeWorkCommit(vpPair.workClones.wa, "vp1.txt", "v1\n")
  const vpPub = publishFencedEffect({
    destination: vpPair.dest, clone: vpPair.workClones.wa, card: vpCard, owner: "sa", host: "host-a", leaseToken: vpG0, operationId: "op-app", targetRef: "refs/heads/work", now: NOW + 1000, env: vpPair.env,
  })
  assert.equal(vpPub.published, true)
  const vpOpen = await initiateTransfer({ authority: vpPair.clones.a, host: "host-a", card: vpCard, owner: "sa", leaseToken: vpG0, toOwner: "sb", toHost: "host-b", now: NOW + 2000, env: vpPair.env })
  const vpRb = await readDestinationEffects({ destination: vpPair.dest, card: vpCard, operations: ["op-app", "op-abs"], targetRef: "refs/heads/work", authority: vpPair.authBare, now: NOW + 3000, env: vpPair.env })
  const [appFx, absFx] = vpRb.effects

  // 1. destinationId mismatch
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, destinationId: "wrong-id" } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 2. fenceGeneration outside transferToken lineage
  const otherCommit = makePlumbingCommit(vpPair.clones.a, "claim.json", { card: vpCard, owner: "sa" }, vpG0)
  gitOut(vpPair.clones.a, "push", "-q", "origin", `${otherCommit}:refs/heads/side`)
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, fenceGeneration: otherCommit } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 3. fenceHead not on destination fence chain
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, fenceHead: "f".repeat(40) } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 4. fenceHead is an ancestor effect commit (status === "active", NOT frozen!)
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, fenceHead: vpPub.fenceHead } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 5. applied targetRef outside destination manifest.targetRefs
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, targetRef: "refs/heads/other" } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 6. applied receiptCommit disagrees with live receipt ref
  assert.equal(verifyEffectReadbackProof({ ...appFx, proof: { ...appFx.proof, receiptCommit: "e".repeat(40) } }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, false)
  // 7. absent effect whose receipt ref actually exists on destination (pre-acceptance AND post-acceptance with pre-acceptance generation!)
  const fakeAbsentWithLiveReceipt = {
    ...absFx,
    key: "op-app",
    proof: { ...absFx.proof, operationId: "op-app", receiptRef: effectRef(vpCard, "op-app") },
  }
  assert.equal(verifyEffectReadbackProof(fakeAbsentWithLiveReceipt, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).code, "uncertain_effect_outcome")
  // Post-acceptance: op-app's receipt generation is vpG0 (predates acceptedOid = vpOpen.transferToken!) -> fails!
  assert.equal(verifyEffectReadbackProof(fakeAbsentWithLiveReceipt, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, acceptedOid: vpOpen.transferToken, env: vpPair.env }).code, "uncertain_effect_outcome")

  // 8. Non-descending proof alignment between oldEffects and newEffects inside acceptTransfer (hits leases.js L299!)
  const vpReady = await initiateTransfer({ authority: vpPair.clones.a, host: "host-a", card: vpCard, owner: "sa", leaseToken: vpOpen.transferToken, hostRelease: "released", oldEffects: [appFx], now: NOW + 4000, env: vpPair.env })
  const vpRb2 = await readDestinationEffects({ destination: vpPair.dest, card: vpCard, operations: ["op-app", "op-abs"], targetRef: "refs/heads/work", authority: vpPair.authBare, now: NOW + 5000, env: vpPair.env })
  // Extra verified fenced effect in newEffects hits unexpected_effect_readback with verified.ok === true (leases.js L270)!
  const extraVerifiedAccept = await acceptTransfer({ authority: vpPair.clones.b, host: "host-b", card: vpCard, owner: "sb", transferToken: vpReady.transferToken, newEffects: vpRb2.effects, now: NOW + 5500, env: vpPair.env })
  assert.equal(extraVerifiedAccept.transferred, false)
  assert.equal(extraVerifiedAccept.reason, "unexpected_effect_readback")
  // verifyEffectReadbackProof with state: "unknown" exercises non-applied/non-absent branch cleanly
  assert.equal(verifyEffectReadbackProof({ ...absFx, state: "unknown" }, { card: vpCard, authorityGitDir: vpPair.authBare, fromToken: vpG0, transferToken: vpOpen.transferToken, env: vpPair.env }).ok, true)
  // publishFencedEffect against a destination whose fence blob has no numeric seq exercises prevFence fallback cleanly
  const noSeqFence = makePlumbingCommit(chainWork, "fence.json", { broken: true })
  writeRawFence(noSeqFence)
  const corruptPrevPub = publishFencedEffect({
    destination: chainInfo.destination, clone: chainWork, card: "work/chain", owner: "sa", host: "host-a", leaseToken: "a".repeat(40), operationId: "op-c", targetRef: "refs/heads/work", commit: cSeed, env,
  })
  assert.equal(corruptPrevPub.published, false)
  // Swap old and new (put newer fenceHead in oldEffects, older fenceHead in newEffects) -> checkReconciledProofs fails!
  const vpReady2 = await initiateTransfer({ authority: vpPair.clones.a, host: "host-a", card: vpCard, owner: "sa", leaseToken: vpReady.transferToken, hostRelease: "released", oldEffects: [vpRb2.effects[0]], now: NOW + 6000, env: vpPair.env })
  const reversedAccept = await acceptTransfer({ authority: vpPair.clones.b, host: "host-b", card: vpCard, owner: "sb", transferToken: vpReady2.transferToken, newEffects: [appFx], now: NOW + 7000, env: vpPair.env })
  assert.equal(reversedAccept.transferred, false)
  assert.equal(reversedAccept.reason, "effect_readback_mismatch")

  // 9. leases.js: resolveLiveAuthorityGitDir returning null (non-local remote) holds fenced effect fail-closed!
  const nonLocalRes = await acceptTransfer({
    authority: vpPair.clones.b, host: "host-b", card: vpCard, owner: "sb", transferToken: vpReady2.transferToken, newEffects: [vpRb2.effects[0]], now: NOW + 7000, env: vpPair.env,
    spawn: (cmd, args, opts) => (args.includes("get-url") ? { status: 0, stdout: "https://github.com/ourostack/desk.git\n", stderr: "" } : spawnSync(cmd, args, opts)),
  })
  assert.equal(nonLocalRes.transferred, false)
  assert.equal(nonLocalRes.reason, "unverified_destination_fencing")

  // 10. leases.js: verifyLease in local claims.json mode while a transfer is active!
  const locDir = scratch("loc-verify-")
  const locPaths = { claims: path.join(locDir, "claims.json") }
  const locEnv = { ...process.env, COPILOT_HOME: path.join(locDir, "cop") }
  const lc0 = await claimCard({ paths: locPaths, host: "h1", card: "t/lv", owner: "s1", now: NOW, env: locEnv, push: () => null })
  const lc1 = await initiateTransfer({ paths: locPaths, host: "h1", card: "t/lv", owner: "s1", leaseToken: lc0.leaseToken, toOwner: "s2", now: NOW + 1000, env: locEnv })
  const lv = await verifyLease({ paths: locPaths, host: "h1", card: "t/lv", owner: "s1", leaseToken: lc1.transferToken, env: locEnv })
  assert.equal(lv.valid, false)
  assert.equal(lv.reason, "transfer_in_progress")
})
