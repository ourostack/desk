import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { removeTree } from "../_remove_tree.js"
import { LEASE_MS, assessLease, claimCard, ghLastPush, inspectGithubPushPage, inspectOwner, leasePaths, leaseRef, leaseStatus, takeClaim, verifyLease } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const LEASES_MODULE_URL = new URL("../../../../../plugins/desk/mcp/src/runtime/leases.js", import.meta.url).href
const NOW = Date.parse("2026-11-26T12:00:00Z")
const MIN = 60_000
const ago = (ms) => new Date(NOW - ms).toISOString()
const claim = (ms, extra = {}) => ({ card: "t/c", owner: "s1", claimedAt: ago(ms), ...extra })

const writeSession = (copilotHome, id, event) => {
  const dir = path.join(copilotHome, "session-state", id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), event === null ? "" : `${JSON.stringify(event)}\n`)
}

const initSharedAuthority = () => {
  const root = scratch("leases-git-")
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true })
  git(root, "init", "-q", "--bare", "origin.git")
  const clones = {}
  for (const name of ["a", "b", "c"]) {
    git(root, "clone", "-q", "origin.git", name)
    clones[name] = path.join(root, name)
  }
  return { root, bare: path.join(root, "origin.git"), clones, git }
}

const spawnClaimWorker = (payload) => new Promise((resolve, reject) => {
  const code = `
    import { claimCard } from ${JSON.stringify(LEASES_MODULE_URL)};
    const input = JSON.parse(process.env.LEASE_WORKER_INPUT);
    const push = input.pushMode === "none" ? () => null : input.pushMode === "unknown" ? () => ({ state: "unknown", reason: "push_lookup_failed", detail: "gh down" }) : undefined;
    try {
      const result = await claimCard({ ...input.args, env: process.env, push });
      process.stdout.write(JSON.stringify({ ok: true, result }));
    } catch (error) {
      const detail = error instanceof Error ? { message: error.message, code: error.code } : error;
      process.stdout.write(JSON.stringify({ ok: false, error: detail }));
    }
  `
  execFile(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...payload.env, LEASE_WORKER_INPUT: JSON.stringify(payload) },
    timeout: 60_000,
    windowsHide: true,
  }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`${error.message}\n${stderr}`))
    resolve(JSON.parse(stdout))
  })
})

test("a claim lapses after two hours with nothing pushed, and a push renews it", () => {
  assert.equal(assessLease({ claim: claim(119 * MIN), now: NOW }).state, "held")
  assert.equal(assessLease({ claim: claim(LEASE_MS), now: NOW }).state, "lapsed")
  assert.equal(assessLease({ claim: claim(5 * LEASE_MS), now: NOW, lastPushMs: NOW - 10 * MIN }).state, "held")
  assert.equal(assessLease({ claim: claim(5 * LEASE_MS), now: NOW, push: NOW - 10 * MIN }).state, "held")
  assert.equal(assessLease({ claim: claim(5 * LEASE_MS), now: NOW, push: "bad" }).state, "unknown")
})

test("a goal owned by a session that ended has no owner, however recent its push or even when push lookup failed", () => {
  assert.equal(assessLease({ claim: claim(MIN), now: NOW, lastPushMs: NOW, ownerEnded: true }).state, "ownerless")
  assert.equal(assessLease({ claim: claim(MIN), now: NOW, push: { state: "unknown", reason: "push_lookup_failed", detail: "timeout" }, owner: { state: "ended" } }).state, "ownerless")
})

test("gaming: a future start, a future push or a renewed-at in the claim file never stretch a lease", () => {
  assert.equal(assessLease({ claim: { ...claim(LEASE_MS), claimedAt: new Date(NOW + 10 * LEASE_MS).toISOString() }, now: NOW + LEASE_MS }).state, "lapsed")
  assert.equal(assessLease({ claim: claim(LEASE_MS), now: NOW, lastPushMs: NOW + 10 * LEASE_MS }).state, "lapsed")
  assert.equal(assessLease({ claim: { ...claim(LEASE_MS), renewedAt: ago(0), lastMessageAt: ago(0) }, now: NOW }).state, "lapsed")
  assert.equal(assessLease({ claim: { card: "t/c", owner: "s1" }, now: NOW }).state, "lapsed")
})

test("unknown push history and unverified owner liveness never count as lapsed or ownerless", () => {
  const unknownPush = assessLease({ claim: claim(3 * LEASE_MS), now: NOW, push: { state: "unknown", reason: "push_lookup_failed", detail: "gh api exited 1" } })
  assert.equal(unknownPush.state, "unknown")
  assert.equal(unknownPush.uncertainty[0].aspect, "push")
  assert.equal(unknownPush.uncertainty[0].reason, "push_lookup_failed")

  const defaultUnknownPush = assessLease({ claim: claim(3 * LEASE_MS), now: NOW, push: { state: "unknown" }, owner: { state: "unknown" } })
  assert.equal(defaultUnknownPush.state, "unknown")
  assert.equal(defaultUnknownPush.uncertainty.length, 2)

  const unknownOwner = assessLease({ claim: claim(10 * MIN), now: NOW, owner: { state: "unknown", reason: "remote_owner", detail: "owner s1 belongs to host-a" } })
  assert.equal(unknownOwner.state, "unknown")
  assert.equal(unknownOwner.uncertainty[0].aspect, "owner")
  assert.equal(unknownOwner.uncertainty[0].reason, "remote_owner")

  const defaultUnknownOwner = assessLease({ claim: claim(10 * MIN), now: NOW, owner: { state: "unknown" } })
  assert.equal(defaultUnknownOwner.state, "unknown")
  assert.equal(defaultUnknownOwner.uncertainty[0].reason, "owner_unverified")

  // Verified expiry still lapses even when remote owner liveness cannot be checked.
  const expiredRemote = assessLease({ claim: claim(3 * LEASE_MS), now: NOW, push: { state: "none" }, owner: { state: "unknown", reason: "remote_owner", detail: "host-a" } })
  assert.equal(expiredRemote.state, "lapsed")

  // A recent claim with a verified active local owner stays held even if GitHub is temporarily unavailable.
  const recentPushDown = assessLease({ claim: claim(10 * MIN), now: NOW, push: { state: "unknown", reason: "push_lookup_failed", detail: "down" }, owner: { state: "active" } })
  assert.equal(recentPushDown.state, "held")
})

test("gaming: claiming a held or unknown card again, by anyone, neither restarts its lease nor takes it", () => {
  const claims = [claim(110 * MIN)]
  const heldAssess = (c) => assessLease({ claim: c, now: NOW })
  for (const owner of ["s1", "s2"]) {
    const r = takeClaim({ claims, card: "t/c", owner, now: NOW, assess: heldAssess })
    assert.equal(r.taken, false)
    assert.equal(r.claims[0].claimedAt, claims[0].claimedAt)
  }
  const unknownAssess = (c) => assessLease({ claim: c, now: NOW, push: { state: "unknown", reason: "push_lookup_failed", detail: "down" } })
  const refused = takeClaim({ claims: [claim(3 * LEASE_MS)], card: "t/c", owner: "s2", now: NOW, assess: unknownAssess })
  assert.equal(refused.taken, false)
  assert.equal(refused.assessment.state, "unknown")

  const lapsed = takeClaim({ claims: [claim(3 * LEASE_MS)], card: "t/c", owner: "s2", now: NOW, assess: heldAssess })
  assert.equal(lapsed.taken, true)
  assert.equal(lapsed.claims[0].owner, "s2")
})

test("inspectGithubPushPage and ghLastPush distinguish pushes, confirmed absence, lookup failures and truncated history", () => {
  const otherEvent = (ms) => ({ type: "IssueCommentEvent", created_at: new Date(ms).toISOString() })
  const pushEvent = (ms, branch = "b") => ({ type: "PushEvent", payload: { ref: `refs/heads/${branch}` }, created_at: new Date(ms).toISOString() })

  // Matching push takes the latest non-future push, and handles future-only push too.
  assert.deepEqual(inspectGithubPushPage([pushEvent(NOW - 30 * MIN), pushEvent(NOW - 10 * MIN), pushEvent(NOW + 5 * MIN)], { branch: "b", now: NOW }), { state: "pushed", at: NOW - 10 * MIN })
  assert.deepEqual(inspectGithubPushPage([pushEvent(NOW - 10 * MIN), pushEvent(NOW - 30 * MIN)], { branch: "b", now: NOW }), { state: "pushed", at: NOW - 10 * MIN })
  assert.deepEqual(inspectGithubPushPage([pushEvent(NOW + 5 * MIN)], { branch: "b", now: NOW }), { state: "pushed", at: NOW + 5 * MIN })
  // Invalid or missing timestamp on a matching PushEvent is unknown.
  assert.equal(inspectGithubPushPage([{ type: "PushEvent", payload: { ref: "refs/heads/b" }, created_at: "not-a-date" }], { branch: "b", now: NOW }).reason, "push_lookup_invalid")
  assert.equal(inspectGithubPushPage([{ type: "PushEvent", payload: { ref: "refs/heads/b" } }], { branch: "b", now: NOW }).reason, "push_lookup_invalid")
  // Fewer than 100 events with no match confirms no push.
  assert.deepEqual(inspectGithubPushPage([otherEvent(NOW - MIN), pushEvent(NOW - MIN, "other")], { branch: "b", now: NOW }), { state: "none", reason: "no_matching_push" })
  // Full 100-event page covering back past the two-hour cutoff confirms no push in window.
  const fullCovering = Array.from({ length: 100 }, (_, i) => otherEvent(NOW - (i + 1) * 2 * MIN))
  assert.deepEqual(inspectGithubPushPage(fullCovering, { branch: "b", now: NOW }), { state: "none", reason: "no_push_in_window" })
  // Full 100-event page all newer than cutoff needs another page (returns null).
  const fullRecent = Array.from({ length: 100 }, (_, i) => otherEvent(NOW - (i + 1) * 1000))
  assert.equal(inspectGithubPushPage(fullRecent, { branch: "b", now: NOW }), null)
  // Full 100-event page with an unparseable timestamp on a non-matching event cannot prove cutoff coverage.
  const fullWithBadDate = [{ type: "WatchEvent", created_at: "bad" }, ...fullCovering.slice(1)]
  assert.equal(inspectGithubPushPage(fullWithBadDate, { branch: "b", now: NOW }), null)

  // ghLastPush: invalid target returns confirmed none (including default options).
  assert.deepEqual(ghLastPush("bad repo", "b"), { state: "none", reason: "no_push_target" })
  assert.deepEqual(ghLastPush("o/r", " ", { now: NOW }), { state: "none", reason: "no_push_target" })
  assert.deepEqual(ghLastPush(null, "b", { now: NOW }), { state: "none", reason: "no_push_target" })
  assert.ok(leasePaths().claims.endsWith("claims.json"))

  // ghLastPush: spawn error, non-zero exit, invalid JSON, non-array JSON.
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: null, error: new Error("enoent") }) }).reason, "push_lookup_failed")
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: 1, stderr: "rate limited\nmore" }) }).detail, "rate limited")
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: 1 }) }).detail, "gh api exited 1")
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: 0, stdout: "{bad" }) }).reason, "push_lookup_invalid")
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: 0, stdout: "{}" }) }).reason, "push_lookup_invalid")
  assert.equal(ghLastPush("o/r", "b", { now: NOW, spawn: () => ({ status: 0 }) }).reason, "push_lookup_invalid")

  // ghLastPush: paginates across pages and finds a push on page 2, or reports incomplete_event_history after maxPages.
  let calls = 0
  const pagedFound = ghLastPush("o/r", "b", {
    now: NOW,
    spawn: () => {
      calls += 1
      return { status: 0, stdout: JSON.stringify(calls === 1 ? fullRecent : [pushEvent(NOW - 45 * MIN)]) }
    },
  })
  assert.deepEqual(pagedFound, { state: "pushed", at: NOW - 45 * MIN })
  assert.equal(calls, 2)

  let truncatedCalls = 0
  const truncated = ghLastPush("o/r", "b", {
    now: NOW,
    maxPages: 2,
    spawn: () => { truncatedCalls += 1; return { status: 0, stdout: JSON.stringify(fullRecent) } },
  })
  assert.equal(truncated.state, "unknown")
  assert.equal(truncated.reason, "incomplete_event_history")
  assert.equal(truncatedCalls, 2)
})

test("inspectOwner reports active, ended, remote, missing, unreadable and invalid owner ids accurately", async () => {
  const copilotHome = scratch("owner-cop-")
  const env = { ...process.env, COPILOT_HOME: copilotHome }
  writeSession(copilotHome, "open-s", { type: "user.message", timestamp: ago(MIN) })
  writeSession(copilotHome, "empty-s", null)
  writeSession(copilotHome, "closed-s", { type: "session.shutdown", timestamp: ago(MIN) })
  // Directory at events.jsonl fails isFile() on POSIX and Windows alike; a plain file at the session folder hits ENOTDIR on POSIX.
  mkdirSync(path.join(copilotHome, "session-state", "dir-s", "events.jsonl"), { recursive: true })
  writeFileSync(path.join(copilotHome, "session-state", "file-s"), "not a directory")

  assert.deepEqual(await inspectOwner({ owner: "open-s", host: "host-a" }, { currentHost: "host-a", env }), { state: "active" })
  assert.deepEqual(await inspectOwner({ owner: "empty-s", host: "host-a" }, { currentHost: "host-a", env }), { state: "active" })
  assert.deepEqual(await inspectOwner({ owner: "closed-s", host: "host-a" }, { currentHost: "host-a", env }), { state: "ended" })

  // Remote owner is never checked against local session history (even if same id happens to be closed locally).
  const remote = await inspectOwner({ owner: "closed-s", host: "host-a" }, { currentHost: "host-b", env })
  assert.equal(remote.state, "unknown")
  assert.equal(remote.reason, "remote_owner")

  // Missing local history is unknown (both with and without a recorded host).
  const missingLocal = await inspectOwner({ owner: "missing-s", host: "host-a" }, { currentHost: "host-a", env })
  assert.equal(missingLocal.state, "unknown")
  assert.equal(missingLocal.reason, "owner_history_missing")
  const missingLegacy = await inspectOwner({ owner: "missing-s" }, { currentHost: "host-a", env })
  assert.equal(missingLegacy.state, "unknown")
  assert.equal(missingLegacy.reason, "owner_history_missing")
  assert.match(missingLegacy.detail, /another host/)

  // Unreadable local history is unknown, never ended.
  const unreadable = await inspectOwner({ owner: "dir-s", host: "host-a" }, { currentHost: "host-a", env })
  assert.equal(unreadable.state, "unknown")
  assert.equal(unreadable.reason, "owner_history_unreadable")
  const nonDirParent = await inspectOwner({ owner: "file-s", host: "host-a" }, { currentHost: "host-a", env })
  assert.equal(nonDirParent.state, "unknown")

  // Path-traversal or non-string owner id is unknown; default env works too.
  const badOwner = await inspectOwner({ owner: "../escape", host: "host-a" }, { currentHost: "host-a" })
  assert.equal(badOwner.state, "unknown")
  assert.equal(badOwner.reason, "owner_history_unreadable")
})

test("local claims refuse takeover when owner history is missing or push lookup fails, and allow takeover when ended or lapsed", async () => {
  const home = scratch("leases-")
  const copilotHome = path.join(home, "copilot")
  const paths = { claims: path.join(home, "claims.json") }
  const env = { ...process.env, COPILOT_HOME: copilotHome }
  const noPush = () => null

  // Initial claim succeeds; missing owner history makes status unknown and refuses takeover while within two hours.
  assert.equal((await claimCard({ paths, card: "t/c", owner: "s1", host: "host-a", repo: "o/r", branch: "b", now: NOW, env, push: noPush })).taken, true)
  const blockedMissing = await claimCard({ paths, card: "t/c", owner: "s2", host: "host-a", now: NOW + MIN, env, push: noPush })
  assert.equal(blockedMissing.taken, false)
  assert.equal(blockedMissing.owner, "s1")
  assert.equal(blockedMissing.state, "unknown")
  assert.match(blockedMissing.status[0], /takeover refused/)
  assert.equal((await leaseStatus({ paths, host: "host-a", now: NOW + 2 * MIN, env, push: noPush })).leases[0].state, "unknown")

  // After two hours, a failing push lookup (or throwing push fn with Error or string) still refuses takeover conservatively.
  const pushError = () => { throw new Error("network down") }
  const blockedPush = await claimCard({ paths, card: "t/c", owner: "s2", host: "host-a", now: NOW + 3 * LEASE_MS, env, push: pushError })
  assert.equal(blockedPush.taken, false)
  assert.equal(blockedPush.state, "unknown")
  assert.equal(blockedPush.uncertainty[0].aspect, "push")
  const blockedStringThrow = await claimCard({ paths, card: "t/c", owner: "s2", host: "host-a", now: NOW + 3 * LEASE_MS, env, push: () => { throw "raw failure" } })
  assert.equal(blockedStringThrow.uncertainty[0].detail, "raw failure")

  // When no push is confirmed after two hours, takeover succeeds cleanly.
  const takenAfterExpiry = await claimCard({ paths, card: "t/c", owner: "s2", host: "host-a", now: NOW + 3 * LEASE_MS, env, push: noPush })
  assert.equal(takenAfterExpiry.taken, true)
  assert.equal(takenAfterExpiry.owner, "s2")

  // When s2's local session records shutdown, s3 can take over immediately even within two hours.
  writeSession(copilotHome, "s2", { type: "session.shutdown", timestamp: new Date(NOW + 3 * LEASE_MS + MIN).toISOString() })
  assert.equal((await leaseStatus({ paths, host: "host-a", now: NOW + 3 * LEASE_MS + 2 * MIN, env, push: noPush })).leases[0].state, "ownerless")
  const takenAfterShutdown = await claimCard({ paths, card: "t/c", owner: "s3", host: "host-a", now: NOW + 3 * LEASE_MS + 2 * MIN, env, push: noPush })
  assert.equal(takenAfterShutdown.taken, true)
  assert.equal(takenAfterShutdown.owner, "s3")
})

test("gaming: corrupting claims.json stops the call; it does not read as no claims and free every card", async () => {
  const home = scratch("leases-bad-")
  const paths = { claims: path.join(home, "claims.json") }
  writeFileSync(paths.claims, "{not json")
  await assert.rejects(() => leaseStatus({ paths, now: NOW, env: { ...process.env, COPILOT_HOME: path.join(home, "copilot") } }), (error) => typeof error.leasesFileInvalid === "string")
})

test("concurrent local processes racing on the same claims.json produce strictly one winner, and different cards both persist", async () => {
  const home = scratch("leases-race-local-")
  const claimsFile = path.join(home, "claims.json")
  const copilotHome = path.join(home, "copilot")
  const env = { COPILOT_HOME: copilotHome }

  // 5 concurrent processes racing on the exact same card.
  const results = await Promise.all(["w1", "w2", "w3", "w4", "w5"].map((owner) =>
    spawnClaimWorker({
      env,
      pushMode: "none",
      args: { paths: { claims: claimsFile }, card: "t/race", owner, host: "host-a", now: NOW },
    }),
  ))
  assert.ok(results.every((r) => r.ok), JSON.stringify(results))
  const winners = results.filter((r) => r.result.taken)
  assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`)
  const persisted = JSON.parse(readFileSync(claimsFile, "utf8")).claims
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].owner, winners[0].result.owner)
  for (const loser of results.filter((r) => !r.result.taken)) {
    assert.equal(loser.result.owner, winners[0].result.owner)
  }

  // Concurrent processes claiming different cards do not clobber each other.
  const diff = await Promise.all(["t/alpha", "t/beta", "t/gamma"].map((card, i) =>
    spawnClaimWorker({
      env,
      pushMode: "none",
      args: { paths: { claims: claimsFile }, card, owner: `o${i}`, host: "host-a", now: NOW },
    }),
  ))
  assert.ok(diff.every((r) => r.ok && r.result.taken), JSON.stringify(diff))
  const allCards = JSON.parse(readFileSync(claimsFile, "utf8")).claims.map((c) => c.card).sort()
  assert.deepEqual(allCards, ["t/alpha", "t/beta", "t/gamma", "t/race"])
})

test("local lock retries on busy, times out explicitly when held, and exhausts cleanly on relentless CAS conflict", async () => {
  const home = scratch("leases-lock-")
  const paths = { claims: path.join(home, "claims.json"), lock: path.join(home, "claims.lock") }
  const env = { ...process.env, COPILOT_HOME: path.join(home, "copilot") }

  // Hold claims.lock so claimCard hits EEXIST, retries and times out explicitly with leasesAuthorityUnavailable.
  writeFileSync(paths.lock, "99999\n")
  try {
    await assert.rejects(
      () => claimCard({ paths, card: "t/c", owner: "s1", host: "host-a", now: NOW, env, push: () => null, lockTimeoutMs: 60, lockPollMs: 15 }),
      (error) => typeof error?.leasesAuthorityUnavailable === "string" && /held by another lease process/.test(error.leasesAuthorityUnavailable),
    )
  } finally {
    rmSync(paths.lock, { force: true })
  }

  // Relentless CAS conflict on every attempt throws leasesAuthorityUnavailable explicitly.
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/c", owner: "s0", host: "host-a", claimedAt: ago(3 * LEASE_MS) }] }))
  let seq = 0
  await assert.rejects(
    () => claimCard({
      paths,
      card: "t/c",
      owner: "s1",
      host: "host-a",
      now: NOW,
      env,
      push: () => {
        seq += 1
        // Mutate claims.json right before the lock-protected compare so CAS fails every iteration.
        writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/c", owner: `s0-${seq}`, host: "host-a", claimedAt: ago(3 * LEASE_MS) }] }))
        return null
      },
    }),
    (error) => typeof error?.leasesAuthorityUnavailable === "string",
  )
})

test("independent host clients racing against a shared Git authority elect strictly one owner and safely hand off after verified expiry", async () => {
  const { clones, bare, git } = initSharedAuthority()
  const copilotA = scratch("cop-a-")
  const copilotB = scratch("cop-b-")
  const copilotC = scratch("cop-c-")
  writeSession(copilotA, "sa", { type: "user.message", timestamp: ago(MIN) })
  writeSession(copilotB, "sb", { type: "user.message", timestamp: ago(MIN) })
  writeSession(copilotC, "sc", { type: "user.message", timestamp: ago(MIN) })

  // Three independent hosts race simultaneously to claim the same card via the shared Git remote.
  const initial = await Promise.all([
    spawnClaimWorker({ env: { COPILOT_HOME: copilotA }, pushMode: "none", args: { authority: clones.a, host: "host-a", card: "t/shared", owner: "sa", repo: "o/r", branch: "b", now: NOW } }),
    spawnClaimWorker({ env: { COPILOT_HOME: copilotB }, pushMode: "none", args: { authority: { repo: clones.b, host: "host-b" }, card: "t/shared", owner: "sb", repo: "o/r", branch: "b", now: NOW } }),
    spawnClaimWorker({ env: { COPILOT_HOME: copilotC }, pushMode: "none", args: { authority: clones.c, host: "host-c", card: "t/shared", owner: "sc", repo: "o/r", branch: "b", now: NOW } }),
  ])
  assert.ok(initial.every((r) => r.ok), JSON.stringify(initial))
  const winners = initial.filter((r) => r.result.taken)
  assert.equal(winners.length, 1, `expected strictly 1 winner across hosts, got ${JSON.stringify(initial)}`)
  const firstWinner = winners[0].result

  // Every host sees the exact same authoritative claim; the owner's host sees held, other hosts see unknown (remote_owner).
  const copilotByHost = { "host-a": copilotA, "host-b": copilotB, "host-c": copilotC }
  const cloneByHost = { "host-a": clones.a, "host-b": clones.b, "host-c": clones.c }
  for (const h of ["host-a", "host-b", "host-c"]) {
    const status = await leaseStatus({ authority: cloneByHost[h], host: h, now: NOW + MIN, env: { ...process.env, COPILOT_HOME: copilotByHost[h] }, push: () => null })
    assert.equal(status.leases.length, 1)
    assert.equal(status.leases[0].owner, firstWinner.owner)
    assert.equal(status.leases[0].host, firstWinner.host)
    assert.equal(status.leases[0].state, h === firstWinner.host ? "held" : "unknown")
  }

  // A different host cannot take over while fresh or after expiry when GitHub push lookup fails.
  const otherHosts = ["host-a", "host-b", "host-c"].filter((h) => h !== firstWinner.host)
  const freshRefused = await claimCard({ authority: cloneByHost[otherHosts[0]], host: otherHosts[0], card: "t/shared", owner: "challenger", now: NOW + 10 * MIN, env: { ...process.env, COPILOT_HOME: copilotByHost[otherHosts[0]] }, push: () => null })
  assert.equal(freshRefused.taken, false)
  assert.equal(freshRefused.state, "unknown")
  assert.equal(freshRefused.uncertainty[0].reason, "remote_owner")

  const failedPushRefused = await claimCard({ authority: cloneByHost[otherHosts[0]], host: otherHosts[0], card: "t/shared", owner: "challenger", now: NOW + 3 * LEASE_MS, env: { ...process.env, COPILOT_HOME: copilotByHost[otherHosts[0]] }, push: () => ({ state: "unknown", reason: "push_lookup_failed", detail: "gh down" }) })
  assert.equal(failedPushRefused.taken, false)
  assert.equal(failedPushRefused.state, "unknown")
  assert.equal(failedPushRefused.uncertainty[0].reason, "push_lookup_failed")

  // After verified expiry, two other hosts race to take over; strictly one succeeds, chaining onto the prior commit.
  const firstOid = git(clones.a, "--git-dir", bare, "rev-parse", leaseRef("t/shared")).toString("utf8").trim()
  const handoff = await Promise.all(otherHosts.map((h, i) =>
    spawnClaimWorker({
      env: { COPILOT_HOME: copilotByHost[h] },
      pushMode: "none",
      args: { authority: cloneByHost[h], host: h, card: "t/shared", owner: `next-${i}`, now: NOW + 3 * LEASE_MS },
    }),
  ))
  assert.ok(handoff.every((r) => r.ok), JSON.stringify(handoff))
  const handoffWinners = handoff.filter((r) => r.result.taken)
  assert.equal(handoffWinners.length, 1, `expected strictly 1 handoff winner, got ${JSON.stringify(handoff)}`)
  const secondOid = git(clones.a, "--git-dir", bare, "rev-parse", leaseRef("t/shared")).toString("utf8").trim()
  const parentOid = git(clones.a, "--git-dir", bare, "rev-parse", `${secondOid}^`).toString("utf8").trim()
  assert.equal(parentOid, firstOid, "handoff commit chains onto the expired claim commit")

  // leaseStatus sorts multiple claims deterministically and in-process takeover after expiry chains cleanly too.
  assert.equal((await claimCard({ authority: clones.a, host: "host-a", card: "a/first", owner: "sa", now: NOW + 3 * LEASE_MS, env: { ...process.env, COPILOT_HOME: copilotA }, push: () => null })).taken, true)
  assert.equal((await claimCard({ authority: clones.b, host: "host-b", card: "a/first", owner: "sb", now: NOW + 6 * LEASE_MS, env: { ...process.env, COPILOT_HOME: copilotB }, push: () => null })).taken, true)
  const all = await leaseStatus({ authority: clones.b, host: "host-b", now: NOW + 6 * LEASE_MS + MIN, env: { ...process.env, COPILOT_HOME: copilotB }, push: () => null })
  assert.deepEqual(all.leases.map((l) => l.card), ["a/first", "t/shared"])
})

test("shared Git authority fails explicitly when empty, unreachable, timed out, corrupt or under continuous contention", async () => {
  const { clones, bare, git } = initSharedAuthority()
  const env = { ...process.env, COPILOT_HOME: scratch("cop-err-") }

  // Empty shared remote returns no leases (also exercises default now & env).
  assert.deepEqual((await leaseStatus({ authority: clones.a, host: "host-a", push: () => null })).leases, [])
  assert.equal((await claimCard({ authority: clones.a, host: "host-a", card: "t/default-now", owner: "s0", push: () => null })).taken, true)
  // Empty for-each-ref result after ls-remote still cleans up cleanly without calling update-ref --stdin.
  const emptyForEach = await leaseStatus({ authority: clones.a, host: "host-a", now: NOW, env, push: () => null, spawn: (cmd, args) => args[2] === "for-each-ref" ? { status: 0, stdout: "" } : { status: 0, stdout: "0".repeat(40) + "\tref\n" } })
  assert.deepEqual(emptyForEach.leases, [])

  // Unreachable authority (not a git repo) fails explicitly.
  const notRepo = scratch("not-a-repo-")
  await assert.rejects(() => claimCard({ authority: notRepo, card: "t/c", owner: "s1", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityUnavailable === "string")
  await assert.rejects(() => leaseStatus({ authority: notRepo, now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityUnavailable === "string")

  // Corrupt claim records on the remote fail explicitly with leasesAuthorityInvalid.
  const pushRaw = (ref, fileName, content) => {
    const blob = spawnSync("git", ["-C", clones.a, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf8", windowsHide: true }).stdout.trim()
    const tree = spawnSync("git", ["-C", clones.a, "mktree"], { input: `100644 blob ${blob}\t${fileName}\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
    const commit = git(clones.a, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "bad").toString("utf8").trim()
    git(clones.a, "push", "-q", "origin", `+${commit}:${ref}`)
    return blob
  }
  const ref = leaseRef("t/corrupt")
  pushRaw(ref, "claim.json", "{not json")
  await assert.rejects(() => claimCard({ authority: clones.b, card: "t/corrupt", owner: "s1", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")
  await assert.rejects(() => leaseStatus({ authority: clones.b, now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")

  pushRaw(ref, "claim.json", JSON.stringify({ card: "wrong/card", owner: "s1" }))
  await assert.rejects(() => claimCard({ authority: clones.b, card: "t/corrupt", owner: "s1", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")

  pushRaw(ref, "other.txt", "no claim file")
  await assert.rejects(() => claimCard({ authority: clones.b, card: "t/corrupt", owner: "s1", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")
  await assert.rejects(() => leaseStatus({ authority: clones.b, now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")

  // Non-commit ref object (a bare blob on bare origin) fails explicitly as invalid.
  const bareBlob = spawnSync("git", ["--git-dir", bare, "hash-object", "-w", "--stdin"], { input: "raw", encoding: "utf8", windowsHide: true }).stdout.trim()
  git(clones.a, "--git-dir", bare, "update-ref", ref, bareBlob)
  await assert.rejects(() => claimCard({ authority: clones.b, card: "t/corrupt", owner: "s1", now: NOW, env, push: () => null }), (e) => typeof e.leasesAuthorityInvalid === "string")

  // Injected git spawn failures exercise fetch failure, plumbing failure, push timeout readback (landed & unlanded), push refusal and CAS exhaustion.
  const fakeSpawn = (handler) => (cmd, args, opts) => handler(args.slice(2), opts)
  await assert.rejects(() => claimCard({ authority: clones.a, card: "t/x", owner: "s1", now: NOW, env, push: () => null, spawn: fakeSpawn((a) => a[0] === "ls-remote" ? { status: 0, stdout: "0".repeat(40) + "\tref\n" } : { status: 1, stderr: "fetch boom" }) }), (e) => /fetch boom/.test(e.leasesAuthorityUnavailable))
  await assert.rejects(() => leaseStatus({ authority: clones.a, now: NOW, env, push: () => null, spawn: fakeSpawn((a) => a[0] === "ls-remote" ? { status: 0, stdout: "0".repeat(40) + "\tref\n" } : { status: 1, stderr: "" }) }), (e) => /git fetch exited non-zero/.test(e.leasesAuthorityUnavailable))
  await assert.rejects(() => claimCard({ authority: clones.a, card: "t/x", owner: "s1", now: NOW, env, push: () => null, spawn: fakeSpawn((a) => a[0] === "ls-remote" ? { status: 2, stdout: "" } : { status: 1, error: new Error("plumb err") }) }), (e) => /plumb err/.test(e.leasesAuthorityUnavailable))

  // Push timed out but readback confirms our commit landed -> taken: true.
  let lsCalls = 0
  const commitSha = "a".repeat(40)
  const landedAfterTimeout = await claimCard({
    authority: clones.a,
    card: "t/timeout-ok",
    owner: "s1",
    now: NOW,
    env,
    push: () => null,
    spawn: fakeSpawn((a) => {
      if (a[0] === "ls-remote") { lsCalls += 1; return lsCalls === 1 ? { status: 2, stdout: "" } : { status: 0, stdout: `${commitSha}\t${leaseRef("t/timeout-ok")}\n` } }
      if (a[0] === "push") return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stderr: "" }
      return { status: 0, stdout: `${commitSha}\n` }
    }),
  })
  assert.equal(landedAfterTimeout.taken, true)

  // Push timed out and readback does NOT confirm our commit -> leasesAuthorityUnavailable.
  await assert.rejects(() => claimCard({
    authority: clones.a,
    card: "t/timeout-fail",
    owner: "s1",
    now: NOW,
    env,
    push: () => null,
    spawn: fakeSpawn((a) => {
      if (a[0] === "ls-remote") return { status: 2, stdout: "" }
      if (a[0] === "push") return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stderr: "" }
      return { status: 0, stdout: `${commitSha}\n` }
    }),
  }), (e) => /timed out/.test(e.leasesAuthorityUnavailable))

  // Non-conflict push failure fails immediately.
  await assert.rejects(() => claimCard({
    authority: clones.a,
    card: "t/denied",
    owner: "s1",
    now: NOW,
    env,
    push: () => null,
    spawn: fakeSpawn((a) => {
      if (a[0] === "ls-remote") return { status: 2, stdout: "" }
      if (a[0] === "push") return { status: 1, stderr: "! [remote rejected] (pre-receive hook declined)\n" }
      return { status: 0, stdout: `${commitSha}\n` }
    }),
  }), (e) => /pre-receive hook declined/.test(e.leasesAuthorityUnavailable))

  // Continuous CAS conflicts exhaust retries and fail explicitly.
  await assert.rejects(() => claimCard({
    authority: clones.a,
    card: "t/contention",
    owner: "s1",
    now: NOW,
    env,
    push: () => null,
    spawn: fakeSpawn((a) => {
      if (a[0] === "ls-remote") return { status: 2, stdout: "" }
      if (a[0] === "push") return { status: 1, stderr: "! [rejected] (stale info)\n" }
      return { status: 0, stdout: `${commitSha}\n` }
    }),
  }), (e) => /contention/.test(e.leasesAuthorityUnavailable))
})

test("keepers.json peers without a shared repo refuse host-local claims explicitly", async () => {
  const state = scratch("leases-multihost-")
  const env = { ...process.env, XDG_STATE_HOME: state, COPILOT_HOME: path.join(state, "cop") }
  const paths = leasePaths({ env })
  mkdirSync(path.dirname(paths.config), { recursive: true })
  writeFileSync(paths.config, JSON.stringify({ host: "laptop", peers: [{ host: "mini" }] }))
  await assert.rejects(
    () => claimCard({ paths, card: "t/c", owner: "s1", now: NOW, env, push: () => null }),
    (e) => typeof e.leasesAuthorityRequired === "string" && /mini/.test(e.leasesAuthorityRequired),
  )
  await assert.rejects(
    () => verifyLease({ paths, card: "t/c", owner: "s1", leaseToken: "tok", env }),
    (e) => typeof e.leasesAuthorityRequired === "string" && /mini/.test(e.leasesAuthorityRequired),
  )
})

test("claimCard, leaseStatus and verifyLease expose claimedAt and fencing leaseToken across local and shared Git authorities", async () => {
  const state = scratch("leases-token-local-")
  const env = { ...process.env, XDG_STATE_HOME: state, COPILOT_HOME: path.join(state, "cop") }
  const paths = leasePaths({ env })
  const missingLocal = await verifyLease({ card: "t/missing", owner: "s1", leaseToken: "none", env })
  assert.deepEqual(missingLocal, { valid: false, reason: "no_lease", card: "t/missing", currentOwner: null, currentHost: null, currentToken: null })

  const localClaim = await claimCard({ paths, card: "t/local", owner: "s1", host: "host-a", now: NOW, env, push: () => null })
  assert.equal(localClaim.taken, true)
  assert.match(localClaim.leaseToken, /^[0-9a-f]{64}$/u)

  const localStat = await leaseStatus({ paths, host: "host-a", now: NOW + MIN, env, push: () => null })
  assert.equal(localStat.leases[0].claimedAt, new Date(NOW).toISOString())
  assert.equal(localStat.leases[0].leaseToken, localClaim.leaseToken)

  assert.equal((await verifyLease({ paths, card: "t/local", owner: "s1", host: "host-a", leaseToken: localClaim.leaseToken, env })).valid, true)
  assert.equal((await verifyLease({ paths, card: "t/local", owner: "s1", host: "host-a", leaseToken: "stale", env })).reason, "stale_token")
  assert.equal((await verifyLease({ paths, card: "t/local", owner: "other", host: "host-a", leaseToken: localClaim.leaseToken, env })).reason, "owner_mismatch")
  assert.equal((await verifyLease({ paths, card: "t/local", owner: "s1", host: "host-b", leaseToken: localClaim.leaseToken, env })).reason, "host_mismatch")

  // Legacy claim without host or claimedAt still verifies, omits claimedAt in leaseStatus, and omits host on claimCard refusal.
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/legacy", owner: "s9", claimedAt: new Date(NOW).toISOString() }] }))
  const legacyRefused = await claimCard({ paths, card: "t/legacy", owner: "s2", host: "host-a", now: NOW + MIN, env, push: () => null })
  assert.equal(legacyRefused.taken, false)
  assert.equal("host" in legacyRefused, false)
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/legacy", owner: "s9" }] }))
  const legacyStat = await leaseStatus({ paths, host: "host-a", now: NOW, env, push: () => null })
  assert.equal("claimedAt" in legacyStat.leases[0], false)
  assert.equal((await verifyLease({ paths, card: "t/legacy", owner: "s9", host: "host-b", leaseToken: legacyStat.leases[0].leaseToken, env })).valid, true)

  // Shared Git CAS authority exposes commit OID as leaseToken and fences stale tokens after takeover.
  const { clones, bare, git } = initSharedAuthority()
  const gitMissing = await verifyLease({ authority: clones.a, host: "host-a", card: "t/none", owner: "s1", leaseToken: "0".repeat(40), env })
  assert.equal(gitMissing.valid, false)
  assert.equal(gitMissing.reason, "no_lease")

  const first = await claimCard({ authority: clones.a, host: "host-a", card: "t/fenced", owner: "sa", now: NOW, env, push: () => null })
  assert.equal(first.taken, true)
  const refOid = git(clones.a, "--git-dir", bare, "rev-parse", leaseRef("t/fenced")).toString("utf8").trim()
  assert.equal(first.leaseToken, refOid)

  const gitStat = await leaseStatus({ authority: clones.b, host: "host-b", now: NOW + MIN, env, push: () => null })
  assert.equal(gitStat.leases[0].claimedAt, new Date(NOW).toISOString())
  assert.equal(gitStat.leases[0].leaseToken, refOid)
  assert.equal((await verifyLease({ authority: clones.a, host: "host-a", card: "t/fenced", owner: "sa", leaseToken: first.leaseToken, env })).valid, true)

  const second = await claimCard({ authority: clones.b, host: "host-b", card: "t/fenced", owner: "sb", now: NOW + 3 * LEASE_MS, env, push: () => null })
  assert.equal(second.taken, true)
  assert.notEqual(second.leaseToken, first.leaseToken)

  const staleCheck = await verifyLease({ authority: clones.a, host: "host-a", card: "t/fenced", owner: "sa", leaseToken: first.leaseToken, env })
  assert.equal(staleCheck.valid, false)
  assert.equal(staleCheck.reason, "stale_token")
  assert.equal(staleCheck.currentOwner, "sb")
  assert.equal(staleCheck.currentHost, "host-b")
  assert.equal(staleCheck.currentToken, second.leaseToken)

  // allowTakeover: false refuses taking over even a lapsed or ownerless claim and reports the exact state.
  const noTakeoverGit = await claimCard({ authority: clones.a, host: "host-a", card: "t/fenced", owner: "sc", now: NOW + 10 * LEASE_MS, env, push: () => null, allowTakeover: false })
  assert.equal(noTakeoverGit.taken, false)
  assert.equal(noTakeoverGit.state, "lapsed")
  assert.match(noTakeoverGit.status[0], /takeover disabled; prior claim by sb is lapsed/u)

  const noTakeoverLocal = await claimCard({ paths, card: "t/legacy", owner: "s2", host: "host-a", now: NOW + 10 * LEASE_MS, env, push: () => null, allowTakeover: false })
  assert.equal(noTakeoverLocal.taken, false)
  assert.equal(noTakeoverLocal.state, "lapsed")
  assert.match(noTakeoverLocal.status[0], /takeover disabled; prior claim by s9 is lapsed/u)

  const noConfigStat = await leaseStatus({ paths: { claims: paths.claims }, now: NOW, env, push: () => null })
  assert.equal(noConfigStat.leases.length, 1)
  const objAuthStat = await leaseStatus({ authority: { repo: clones.a, host: "host-a" }, now: NOW, env, push: () => null })
  assert.equal(objAuthStat.leases.length, 1)
})


