import assert from "node:assert/strict"
import fs, { readFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { mine, other, heldFile, statusOf, git, write, save, protectedCrew } from "./_crew_sync_fixtures.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { deskPushNote, finalUnpushedCheck, readSyncStatus, runPushWorker, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

test("a protected Crew settles a delayed squash and publishes later saves only through checked branches (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge, picks } = fixture
  const first = local(other, "First")
  const second = local(other, "Second")
  const blocked = await work(standIn)
  assert.equal(blocked.reason, "publication_blocked")
  assert.equal(blocked.unpushed, 2)
  assert.equal((await statusOf(root, env)).unpushed, 2)
  assert.deepEqual(picks, [first, second])
  const head = local("new.md", "Third")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 3)
  assert.match(finalUnpushedCheck({ root, env }).diagnostic, /3 local commit/u)
  assert.equal((await statusOf(root, env)).unpushed, 3)
  const pending = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { unmerged_saves: [], publication: { ...pending.publication, merge: pending.crew_delivery.target } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  const wrongMerge = save(peer, "unrelated.md", "Not the proposal")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { crew_delivery: { ...pending.crew_delivery, candidate: { ...pending.crew_delivery.candidate, merge: wrongMerge } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  updateSyncStatus(root, env, { unmerged_saves: pending.unmerged_saves, publication: pending.publication, crew_delivery: pending.crew_delivery })
  merge()
  assert.equal((await work(standIn)).result, "behind")
  assert.deepEqual(picks, [first, second, head])
  assert.equal(remote("show", `main:${mine}`), "Teammate")
  assert.equal(remote("show", `main:${other}`), "Second")
  assert.equal(remote("show", "main:new.md"), "Third")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readSyncStatus({ root, env }).publication.source_head, head)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(fixture.pushes, 2)
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(fixture.pushes, 2)
})

test("desk_status waits for the worker to count skipped saves after a protected merge (#3287 R7e)", async () => {
  const { root, env, peer, work, local, remote, standIn, merge } = await protectedCrew()
  local(other, "Published")
  const first = await work((cmd, args, opts) => {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  })
  assert.equal(first.result, "behind")
  assert.equal((await statusOf(root, env)).unpushed, 0)

  save(peer, "notes.txt", "Peer")
  git(peer, "push", "-q")
  local("later.md", "Independent")
  const conflict = local("notes.txt", "Local")
  // The PR tracker has saved the merge, but the worker hasn't recorded the skips.
  const delivered = deliver({ root, env, spawnGit: standIn })
  assert.equal(delivered.state, "delivered")
  assert.equal(remote("show", "main:later.md"), "Independent")
  assert.equal(remote("show", "main:notes.txt"), "Peer")
  assert.deepEqual(catchUpBehind({ root, env, inspectOnly: true }).pending, [conflict])
  const interrupted = await statusOf(root, env)
  assert.equal(interrupted.unpushed, null, JSON.stringify(interrupted))
  assert.equal((await work(standIn)).reason, "conflict")
  assert.equal((await statusOf(root, env)).unpushed, 1)
  updateSyncStatus(root, env, { unpushed: 0 })
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(git(root, "rev-parse", "HEAD"), conflict)
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
})

test("a restart between protected publication and the worker's write cannot replay a squashed pair (#3287 R3)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge, picks, staged } = fixture
  const first = local(other, "Earlier draft")
  const second = local(other, "Reviewed")
  const publish = (cmd, args, opts) => {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  }
  const result = deliver({ root, env, spawnGit: publish })
  assert.equal(result.state, "delivered")
  assert.equal(remote("show", `main:${other}`), "Reviewed")
  save(peer, other, "Newer team version")
  git(peer, "push", "-q")
  const next = local("later.md", "Later")
  const resumed = await work(standIn)
  assert.equal(resumed.result, "behind", JSON.stringify(resumed))
  assert.deepEqual(picks, [first, second, next])
  assert.equal(remote("show", `main:${other}`), "Newer team version")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.deepEqual(staged[0].commits, [first, second])
})

test("the squash receipt survives pruning the replay branch, then retires at catch-up (#3287 R3b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, local, work, remote, standIn, merge, picks } = fixture
  const first = local(other, "Draft")
  const second = local(other, "Reviewed")
  const published = deliver({ root, env, spawnGit(cmd, args, opts) {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  } })
  assert.equal(published.state, "delivered")
  const candidate = fixture.receipt.headRefOid
  remote("update-ref", "-d", `refs/heads/desk/publish/${candidate}`, candidate)
  git(root, "fetch", "-q", "--prune")
  git(root, "reflog", "expire", "--expire=now", "--all")
  git(root, "gc", "--quiet", "--prune=now")
  save(peer, other, "Newer team edit")
  git(peer, "push", "-q")
  const next = local("later.md", "Later")
  const result = await work(standIn)
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.deepEqual(picks, [first, second, next])
  assert.equal(remote("show", `main:${other}`), "Newer team edit")
  assert.equal(remote("show", "main:later.md"), "Later")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

for (const state of ["MERGED", "CLOSED", "wrong head"]) test(`a ${state} result during protected requalification preserves the exact receipt (#3287 R4b)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge } = fixture
  const first = local(other, "First")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  const current = fixture.receipt
  let refreshed = false
  const requalify = (cmd, args, opts) => {
    if (cmd === "gh" && args[1] === "view") {
      if (args[2] === String(current.number)) {
        if (state === "CLOSED") {
          save(peer, "different.md", "Moved")
          git(peer, "push", "-q")
          current.state = "CLOSED"
        } else merge()
        return { status: 0, stdout: JSON.stringify({ ...current, state: "OPEN", mergeStateStatus: "DIRTY" }) }
      }
      if (fixture.receipt.state !== "OPEN") {
        refreshed = true
        return { status: 0, stdout: JSON.stringify({ ...fixture.receipt, ...(state === "wrong head" ? { headRefOid: first } : {}) }) }
      }
    }
    return standIn(cmd, args, opts)
  }
  const result = await work(requalify)
  assert.ok(refreshed)
  if (state === "wrong head") {
    assert.equal(result.result, "blocked")
    assert.equal(git(root, "rev-parse", "HEAD"), first)
    assert.equal(fixture.pushes, 1)
    assert.equal(readSyncStatus({ root, env }).unmerged_saves.length, 1)
    assert.equal((await work(standIn)).result, "behind")
    assert.equal(fixture.pushes, 1)
    return
  }
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.equal(remote("show", `main:${other}`), "First")
  assert.equal(readSyncStatus({ root, env }).publication.source_head, first)
  assert.equal(fixture.pushes, state === "CLOSED" ? 2 : 1)
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("pending checks do not replace a sibling's newer block during counting (#3287 R5b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, standIn } = fixture
  const head = local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  let now = 0
  let raced = false
  const winner = { blocked: true, reason: "auth_failed", unpushed: 4, publication: { head }, error: "Another worker" }
  const result = await runPushWorker({ root, env, debounceMs: 0, publicationClock: { now: () => now, sleep: ms => { now += ms } },
    clock: { sleep: async ms => { assert.equal(ms, 0, "must not retry a stale pending check") } },
    spawnGit(cmd, args, opts) {
      if (cmd === "gh" && args.some(arg => arg.includes("/status?"))) return { status: 0, stdout: '[{"statuses":[]}]' }
      if (now && !raced && args.includes("--raw")) {
        raced = true
        updateSyncStatus(root, env, winner)
      }
      return standIn(cmd, args, opts)
    } })
  assert.ok(raced)
  assert.equal(result.reason, winner.reason)
  assert.equal(result.unpushed, winner.unpushed)
  assert.deepEqual(readSyncStatus({ root, env }).publication, winner.publication)
})

test("a sibling settling the same proposal during counting wins over stale pending checks (#3287 R5b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, peer, standIn, merge } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  let now = 0
  let raced = false
  const result = await runPushWorker({ root, env, debounceMs: 0, publicationClock: { now: () => now, sleep: ms => { now += ms } },
    clock: { sleep: async ms => { assert.equal(ms, 0, "must recheck a concurrent settlement before sleeping") } },
    spawnGit(cmd, args, opts) {
      if (cmd === "gh" && args.some(arg => arg.includes("/status?"))) return { status: 0, stdout: '[{"statuses":[]}]' }
      if (now && !raced && args.includes("--raw")) {
        raced = true
        merge()
        git(root, "fetch", "-q")
        const { publication, crew_delivery } = readSyncStatus({ root, env })
        const oid = git(peer, "rev-parse", "HEAD")
        updateSyncStatus(root, env, { blocked: false, reason: null, unmerged_saves: [], publication: { ...publication, merge: oid },
          crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, merge: oid } } })
      }
      return standIn(cmd, args, opts)
    } })
  assert.ok(raced)
  assert.equal(result.result, "behind")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(fixture.pushes, 1)
})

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
