import assert from "node:assert/strict"
import fs, { readFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { mine, other, heldFile, statusOf, git, write, save, protectedCrew } from "./_crew_sync_fixtures.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { deskPushNote, finalUnpushedCheck, readSyncStatus, runPushWorker, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

test("the protected route requires a durable binding, and an uncertain push cannot authorize another replay (#3287 R3)", async () => {
  const fixture = await protectedCrew()
  const { root, env, local, work, remote, standIn, publication, picks } = fixture
  const before = remote("rev-parse", "main")
  const head = local(other, "Local")
  const changed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, { publication: { ...publication, url: "new" } })
    return standIn(cmd, args, opts)
  })
  assert.equal(changed.reason, "publication_unverified")
  assert.equal(fixture.pushes, 0)
  updateSyncStatus(root, env, { publication })
  const uncertain = await work((cmd, args, opts) => cmd === "gh" && args.includes("--head")
    ? { status: 1, stdout: "", stderr: "lost response" } : standIn(cmd, args, opts))
  assert.equal(uncertain.unpushed, null)
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal((await work(standIn)).reason, "publication_unverified")
  assert.equal(fixture.pushes, 1)
  assert.deepEqual(picks, [head, head])
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const reserved = readSyncStatus({ root, env }).crew_delivery
  save(fixture.peer, other, "Local")
  git(fixture.peer, "push", "-q")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).reason, "publication_unverified")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, reserved)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(fixture.pushes, 1)
})

test("a Crew reservation lost before the push leaves the existing proposal and local files alone (#3287 R3)", async t => {
  const { root, env, publication, local, standIn, remote } = await protectedCrew()
  const before = remote("rev-parse", "main")
  const head = local(other, "Local")
  const original = fs.renameSync
  let refused = false
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === syncStatusPath({ root, env })) {
      refused = true
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
    }
    return original(from, to)
  })
  syncBuiltinESMExports()
  let result
  try { result = deliver({ root, env, spawnGit: standIn }) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.ok(refused)
  assert.equal(result.reason, "publication_unverified")
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(remote("for-each-ref", "refs/heads/desk/publish"), "")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(readSyncStatus({ root, env }).publication, publication)
})

test("a Crew proposal already on main settles even when the API still reports it open (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const candidate = fixture.receipt.headRefOid
  git(peer, "fetch", "-q", "origin", `desk/publish/${candidate}`)
  git(peer, "merge", "--ff-only", "-q", "FETCH_HEAD")
  save(peer, other, "Teammate revision")
  git(peer, "push", "-q")
  assert.equal((await work(standIn)).result, "behind")
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, candidate)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(remote("show", `main:${other}`), "Teammate revision")
  assert.equal(fixture.pushes, 1)
})

test("a refused replacement leaves the original protected proposal bound to its source (#3287 R4)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, peer, standIn, remote } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const pending = readSyncStatus({ root, env })
  fixture.receipt.isDraft = false
  fixture.receipt.mergeable = "CONFLICTING"
  const before = save(peer, "other.md", "Base moved")
  git(peer, "push", "-q")
  for (const failure of ["for-each-ref", "update-ref"]) {
    const noPin = (cmd, args, opts) => args.includes(failure) && args.some(arg => arg.startsWith("refs/desk/crew-replays/"))
      ? { status: 1, stdout: "", stderr: "missing proof" } : standIn(cmd, args, opts)
    assert.equal((await work(noPin)).result, "blocked")
    assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, pending.crew_delivery)
    assert.equal(fixture.pushes, 1)
  }
  const race = (cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, { crew_delivery: { ...pending.crew_delivery, changed: true } })
    if (args.includes("push")) assert.fail("the candidate changed")
    return standIn(cmd, args, opts)
  }
  assert.equal((await work(race)).result, "blocked")
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, { ...pending.crew_delivery, changed: true })
  updateSyncStatus(root, env, { crew_delivery: pending.crew_delivery })
  let refused = false
  const denied = (cmd, args, opts) => {
    if (args.includes("push")) {
      refused = true
      return { status: 1, stdout: "", stderr: "refused by hook" }
    }
    return standIn(cmd, args, opts)
  }
  assert.equal((await work(denied)).result, "blocked")
  assert.ok(refused)
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, pending.crew_delivery)
  assert.equal(remote("rev-parse", "main"), before)
})

for (const state of ["OPEN", "CLOSED", "CONFLICTING"]) test(`settling ${state} protected Crew proposals leaves later saves deliverable (#3287 R4)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn } = fixture
  const first = local(other, "First")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  if (state !== "OPEN") {
    save(peer, "unrelated.md", "Base moved")
    git(peer, "push", "-q")
    if (state === "CONFLICTING") fixture.receipt.mergeable = state
    else fixture.receipt.state = state
  }
  const settled = await work(standIn)
  assert.equal(settled.result, "behind", JSON.stringify({ settled, calls: fixture.calls }))
  assert.equal(readSyncStatus({ root, env }).publication.source_head, first)
  assert.equal(remote("show", `main:${other}`), "First")
  local("later.md", "Later")
  assert.equal((await work(standIn)).result, "behind")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
})
