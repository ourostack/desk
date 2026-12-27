// desk_status's own sync section (M4-6 "agents never fight the desk" Part
// 3, Task 4; spec.md §2 "desk_status surfaces sync state"; controller
// ruling 5: local state only, no network call).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { waitForStatusInspection } from "../../../../../plugins/desk/mcp/src/server.js"
import { hasRemoteConfiguredAsync, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const env = process.env

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function mkBareOrigin() {
  const root = await mkTempRoot("desk-status-sync-origin-")
  git(root, ["init", "--bare", "-q"])
  return root
}

async function mkPlainRepo(prefix) {
  const root = await mkTempRoot(prefix)
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  // Never rely on the ambient `init.defaultBranch`: name the branch directly, the same way for every fixture.
  git(root, ["symbolic-ref", "HEAD", "refs/heads/main"])
  return root
}

async function writeAndCommit(root, name, content, message) {
  await fs.writeFile(path.join(root, name), content)
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", message])
}

async function mkOriginWithClone() {
  const origin = await mkBareOrigin()
  const cloneA = await mkPlainRepo("desk-status-sync-a-")
  git(cloneA, ["remote", "add", "origin", origin])
  await writeAndCommit(cloneA, "seed.md", "seed\n", "seed")
  git(cloneA, ["push", "-q", "-u", "origin", "main"])
  return { origin, cloneA }
}

function seedStatus(root, patch) {
  const file = syncStatusPath({ root, env })
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(patch)}\n`)
}

test("desk_status reports sync: \"no remote configured\" on a desk with no remote at all", async () => {
  const deskRoot = await mkPlainRepo("desk-status-sync-noremote-")
  await writeAndCommit(deskRoot, "seed.md", "seed\n", "seed")
  const body = await desk_status({ deskRoot, env })
  assert.equal(body.sync, "no remote configured")
})

test("desk_status reports sync: \"no remote configured\" on a plain non-Git desk", async () => {
  const deskRoot = await mkTempRoot("desk-status-sync-nongit-")
  const body = await desk_status({ deskRoot, env })
  assert.equal(body.sync, "no remote configured")
})

test("desk_status reports sync: null when the desk root itself is unavailable", async () => {
  const deskRoot = path.join(await mkTempRoot("desk-status-sync-missing-"), "nowhere")
  const body = await desk_status({ deskRoot, env })
  assert.equal(body.sync, null)
})

test("desk_status reports sync.blocked false, up to date, on a healthy repo with nothing ahead or behind", async () => {
  const { cloneA } = await mkOriginWithClone()
  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync, { blocked: false, ahead: 0, behind: 0, last_push_at: null })
})

test("desk_status reports ahead/behind counts and the worker's last recorded push time", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const lastPushAt = new Date("2026-01-01T00:00:00.000Z").toISOString()
  seedStatus(cloneA, { blocked: false, reason: null, paths: [], last_push_at: lastPushAt })

  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync, { blocked: false, ahead: 1, behind: 0, last_push_at: lastPushAt })
})

test("desk_status reports sync.blocked true with reason and paths when a push has failed twice", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const at = new Date().toISOString()
  seedStatus(cloneA, { blocked: true, reason: "push_rejected_after_retry", paths: ["more.md"], at })

  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync, { blocked: true, reason: "push_rejected_after_retry", failed_at: at, paths: ["more.md"], unpushed: null })
})

test("desk_status reports how many local commits a blocked push left off the remote", async () => {
  const { cloneA } = await mkOriginWithClone()
  seedStatus(cloneA, { blocked: true, reason: "auth_failed", paths: [], unpushed: 4 })
  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync, { blocked: true, reason: "auth_failed", paths: [], unpushed: 4 })
})

test("#3846: desk_status drops a block whose commits reached the remote, even once the clone is behind or has a newer save", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const at = new Date(Date.now() + 1000).toISOString()
  seedStatus(cloneA, { blocked: true, reason: "conflict", paths: ["more.md"], unpushed: 1, at })
  const sync = async () => (await desk_status({ deskRoot: cloneA, env })).sync
  assert.equal((await sync()).failed_at, at, "still only here")

  // Squashed into a newer commit nobody pushed, or left behind on another branch, the work is still only here.
  git(cloneA, ["commit", "-q", "--amend", "--no-edit", "--date", new Date(Date.now() + 60_000).toISOString()])
  assert.equal((await sync()).blocked, true, "newer than the block, but never pushed")
  const old = { blocked: true, reason: "conflict", paths: ["more.md"], unpushed: 1, at: new Date(Date.now() - 60_000).toISOString() }
  git(cloneA, ["checkout", "-q", "-b", "side", "origin/main"])
  git(cloneA, ["push", "-q", "-u", "origin", "side"])
  seedStatus(cloneA, { ...old, blocked_upstream: "refs/remotes/origin/main" })
  assert.equal((await sync()).blocked, true, "another branch says nothing about this one")
  git(cloneA, ["checkout", "-q", "main"])

  git(cloneA, ["push", "-q", "origin", "main"])
  const cloneB = await mkTempRoot("desk-status-sync-b-")
  git(cloneB, ["clone", "-q", "-b", "main", origin, "."])
  git(cloneB, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "theirs"])
  git(cloneB, ["push", "-q", "origin", "main"])
  git(cloneA, ["fetch", "-q"])
  seedStatus(cloneA, { ...old, blocked_upstream: "refs/remotes/origin/main" })
  assert.deepEqual(await sync(), { blocked: false, ahead: 0, behind: 1, last_push_at: null })

  git(cloneA, ["commit", "-q", "--allow-empty", "-m", "newer", "--date", new Date(Date.now() + 60_000).toISOString()])
  assert.equal((await sync()).blocked, false)
})

test("desk_status exposes checked-publication receipts and missing-receipt recovery truthfully", async () => {
  const { cloneA } = await mkOriginWithClone()
  const publication = { url: "https://github.example/example/workspace/pull/42", head: "a".repeat(40) }
  for (const receipt of [publication, null]) {
    seedStatus(cloneA, { blocked: true, reason: "publication_blocked", error: receipt ? "Required check failed. Fix: inspect the PR." : null, publication: receipt })
    const body = await desk_status({ deskRoot: cloneA, env })
    assert.deepEqual(body.sync.publication, receipt)
    assert.equal(body.sync.error, receipt ? "Required check failed. Fix: inspect the PR." : null)
  }
  seedStatus(cloneA, { blocked: false, publication })
  assert.deepEqual((await desk_status({ deskRoot: cloneA, env })).sync.publication, publication)
  assert.equal((await desk_status({ deskRoot: cloneA, env })).sync.publication_slo_breaches, undefined)

  const slowPub = { ...publication, duration_ms: 75_000, check_wait_ms: 72_000, slo_ms: 60_000, slo_exceeded: true, slow_checks: ["no-tandem-source"] }
  seedStatus(cloneA, { blocked: false, publication: slowPub, publication_slo_breaches: 2 })
  const slowOk = await desk_status({ deskRoot: cloneA, env })
  assert.equal(slowOk.sync.publication_slo_breaches, 2)
  assert.deepEqual(slowOk.sync.publication, slowPub)

  seedStatus(cloneA, { blocked: true, reason: "publication_blocked", error: "still pending", publication: slowPub, publication_slo_breaches: 3 })
  const slowBlocked = await desk_status({ deskRoot: cloneA, env })
  assert.equal(slowBlocked.sync.publication_slo_breaches, 3)
})

test("desk_status treats a blocked status with no reason, paths or count recorded as blocked: true, reason: null, paths: [], unpushed: null", async () => {
  const { cloneA } = await mkOriginWithClone()
  seedStatus(cloneA, { blocked: true })

  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync, { blocked: true, reason: null, paths: [], unpushed: null })
})

test("desk_status exposes scrubbed error detail for pending_unreadable when recorded (#2206)", async () => {
  const { cloneA } = await mkOriginWithClone()
  seedStatus(cloneA, { blocked: true, reason: "pending_unreadable", paths: [], unpushed: null, error: "git rev-list exited 128: fatal: bad revision '<upstream>...HEAD'" })
  const withDetail = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(withDetail.sync, {
    blocked: true,
    reason: "pending_unreadable",
    paths: [],
    unpushed: null,
    error: "git rev-list exited 128: fatal: bad revision '<upstream>...HEAD'",
  })

  seedStatus(cloneA, { blocked: true, reason: "pending_unreadable", paths: [], unpushed: null, error: null })
  const legacy = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(legacy.sync, { blocked: true, reason: "pending_unreadable", paths: [], unpushed: null })
})

test("off-thread DB inspection preserves a recorded failed pull even when local counts are clean", async () => {
  const { cloneA } = await mkOriginWithClone()
  const lastPull = { state: "unresolved", at: new Date().toISOString(), cause: "merge_conflict", message: "fixture conflict" }
  seedStatus(cloneA, { blocked: false, last_pull: lastPull })
  const body = await desk_status({ deskRoot: cloneA, env })
  assert.deepEqual(body.sync.last_pull, lastPull)
  assert.equal(body.sync.ahead, 0)
  assert.equal(body.sync.behind, 0)
})

test("desk_status's sync section makes no network call: a repo with a remote pointing nowhere resolves fast", async () => {
  const deskRoot = await mkPlainRepo("desk-status-sync-deadremote-")
  git(deskRoot, ["remote", "add", "origin", "https://127.0.0.1:1/does/not/exist.git"])
  await writeAndCommit(deskRoot, "seed.md", "seed\n", "seed")

  const started = Date.now()
  const body = await desk_status({ deskRoot, env })
  assert.ok(Date.now() - started < 2000, "sync status must never attempt to reach the remote")
  // No upstream has ever been fetched, so ahead/behind default to 0/0 rather than erroring.
  assert.deepEqual(body.sync, { blocked: false, ahead: 0, behind: 0, last_push_at: null })
})

test("the wait a session uses to close a status run also covers the run's Git reads", async () => {
  const deskRoot = await mkPlainRepo("desk-status-sync-owned-")
  const run = new AbortController()
  let ended = false
  const reading = hasRemoteConfiguredAsync(deskRoot, { signal: run.signal }).catch(() => { ended = true })
  run.abort(new Error("runtime status context ended"))
  await waitForStatusInspection(run.signal)
  await new Promise((resolve) => setImmediate(resolve))
  // The read had started a Git process in the desk folder. Windows cannot remove a folder a process is working in, so a session must not close before this.
  assert.equal(ended, true, "the wait lasts until the aborted run's Git read has ended")
  await reading
  await waitForStatusInspection(new AbortController().signal)
})

test("the wait a session uses to close a status run also lasts until the desk_status call itself has settled", async () => {
  const deskRoot = await mkPlainRepo("desk-status-call-owned-")
  for (const slug of ["one", "two", "three"]) {
    mkdirSync(path.join(deskRoot, "alpha", slug), { recursive: true })
    writeFileSync(path.join(deskRoot, "alpha", slug, "task.md"), `---\ntitle: ${slug}\nstatus: doing\n---\n`)
  }
  for (const abort of [false, true]) {
    const run = new AbortController()
    let settled = false
    const call = desk_status({ deskRoot, env, signal: run.signal }).then(() => "answered", () => "rejected").finally(() => { settled = true })
    if (abort) run.abort(new Error("runtime status context ended"))
    await waitForStatusInspection(run.signal)
    // The call reads task cards in the desk folder; Windows cannot remove a folder with a file open in it.
    assert.equal(settled, true, `the wait outlasts the call (aborted: ${abort})`)
    assert.equal(await call, abort ? "rejected" : "answered")
  }
})

test("the close wait for a desk_status call that never settles ends in an error", async () => {
  const deskRoot = await mkPlainRepo("desk-status-call-bounded-")
  // A read that takes no signal and never returns: the wait gives up with an error the session keeps the run for.
  const run = new AbortController()
  const reading = Promise.withResolvers()
  const release = Promise.withResolvers()
  const search = { searchStatus: async () => { reading.resolve(); await release.promise; throw new Error("released") } }
  const stuck = desk_status({ deskRoot, env, signal: run.signal, statusContext: { search } }).then(() => "answered", () => "rejected")
  await reading.promise
  run.abort(new Error("runtime status context ended"))
  await assert.rejects(waitForStatusInspection(run.signal, { callSettleMs: 50 }), { code: "status_call_not_settled" })
  release.resolve()
  assert.equal(await stuck, "rejected")
  // Once the call has settled, the next wait for the same run resolves.
  await waitForStatusInspection(run.signal, { callSettleMs: 50 })
})
