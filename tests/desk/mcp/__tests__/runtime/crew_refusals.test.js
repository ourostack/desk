import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { other, heldFile, statusOf, git, write, save, protectedCrew } from "./_crew_sync_fixtures.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { fetchAhead, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { caughtUpStatus, finalUnpushedCheck, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { settleSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"

test("a refused protected branch leaves the Crew save available to retry (#3287 R3)", async () => {
  const { root, env, work, local, standIn, remote } = await protectedCrew()
  const before = remote("rev-parse", "main")
  const head = local(other, "Waiting")
  const blocked = await work((cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts))
  assert.equal(blocked.reason, "publication_blocked")
  assert.equal(blocked.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.deepEqual(catchUpBehind({ root, env }).pending, [head])
  assert.equal(remote("rev-parse", "main"), before)
})

for (const retry of ["worker", "session", "dirty", "prior proposal", "concurrent block", "new proposal", "different receipt"]) test(`a hand-published Crew save settles its own refusal: ${retry} (#3287)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, standIn, remote } = fixture
  if (retry === "prior proposal") {
    local("earlier.md", "Published")
    const first = await work((cmd, args, opts) => {
      if (cmd === "gh" && args.includes("list") && args.includes("--head")) fixture.merge()
      return standIn(cmd, args, opts)
    })
    assert.equal(first.result, "behind")
  }
  const pushes = fixture.pushes
  const head = local(other, "Waiting")
  const refused = await work((cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts))
  assert.equal(refused.reason, "publication_blocked")
  assert.equal((await statusOf(root, env)).unpushed, 1)
  if (retry === "prior proposal") updateSyncStatus(root, env, { blocked_count_target: undefined })
  if (retry === "worker" || retry === "session") {
    save(peer, "unrelated.md", "Teammate")
    git(peer, "push", "-q")
    assert.equal(await fetchAhead({ root, env }), "fetched")
    assert.equal((await statusOf(root, env)).unpushed, null)
  }
  if (retry === "session") {
    assert.equal(finalUnpushedCheck({ root, env }).state, "unpushed")
    assert.equal((await statusOf(root, env)).unpushed, 1)
  }
  const published = save(peer, other, "Waiting")
  git(peer, "push", "-q")
  const dirty = retry === "dirty"
  if (!dirty) write(root, heldFile, `Original ${heldFile}`)
  const newer = retry === "concurrent block" ? { error: "Another proposal", unpushed: 2 }
    : retry === "new proposal" ? { unmerged_saves: [{ url: "https://github.example/example/team/pull/9", head, since: new Date().toISOString() }] } : null
  if (retry === "different receipt") updateSyncStatus(root, env, {
    publication: { head: published, base: "main", url: "https://github.example/example/team/pull/10" }, error: "Another proposal",
  })
  const before = readSyncStatus({ root, env })
  let recounted
  const resume = (cmd, args, opts) => {
    assert.ok(!args.includes("push"))
    if (retry === "worker" && cmd === "git" && args.includes("fetch") && !recounted) {
      assert.equal(finalUnpushedCheck({ root, env }).state, "unpushed")
      recounted = readSyncStatus({ root, env })
      assert.equal(recounted.unpushed, 1)
      assert.notEqual(recounted.blocked_count_target, before.blocked_count_target)
    }
    if (newer && args.includes("update-ref")) updateSyncStatus(root, env, newer)
    if (retry === "worker" && args.includes("update-ref")) updateSyncStatus(root, env, { fetchedAt: 1234, ffReady: null })
    return standIn(cmd, args, opts)
  }
  const result = retry === "session"
    ? await syncWorkspace({ root, env, spawnGit: resume, scheduleDelivery: () => assert.fail("already published") })
    : await work(resume)
  const sync = await statusOf(root, env)
  assert.equal(remote("rev-parse", "main"), published)
  assert.equal(git(root, "rev-parse", "HEAD"), dirty ? head : published)
  assert.equal(fixture.pushes, pushes)
  if (retry === "different receipt") {
    assert.equal(result.preserved, true)
    assert.equal(sync.error, "Another proposal")
    assert.deepEqual(sync.publication, before.publication)
    return
  }
  if (newer) {
    assert.equal(result.preserved, true)
    assert.equal(sync.blocked, true)
    const after = readSyncStatus({ root, env })
    assert.deepEqual(after.crew_delivery, before.crew_delivery)
    for (const [key, value] of Object.entries(newer)) assert.deepEqual(after[key], value)
    return
  }
  assert.equal(sync.blocked, false, JSON.stringify({ result, sync, published }))
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  if (retry === "worker") {
    const { fetchedAt, checkout } = readSyncStatus({ root, env })
    assert.equal(fetchedAt, 1234)
    assert.ok(recounted)
    assert.deepEqual(caughtUpStatus({ ...recounted, blocked_count_source: before.blocked_count_source }, checkout, before), {})
    assert.deepEqual(caughtUpStatus(recounted, checkout, { ...before, blocked_count_source: null }), {})
    assert.equal((await work(resume)).result, "ok")
  }
  if (dirty) {
    assert.equal(result.result, "behind")
    assert.equal(sync.unpushed, 0)
    assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
  } else {
    assert.equal(result.state ?? result.result, retry === "session" ? "synced" : "ok")
    assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  }
})

test("a Crew save published by hand after an interrupted refusal needs no second proposal (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, standIn } = fixture
  local(other, "Waiting")
  const refused = deliver({ root, env, spawnGit: (cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts) })
  assert.equal(refused.reason, "publication_blocked")
  const published = save(peer, other, "Waiting")
  git(peer, "push", "-q")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), published)
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.equal(fixture.pushes, 0)
})

test("closing a Crew proposal needs the right base and preserves another publication (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, standIn } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const { receipt } = fixture
  receipt.state = "CLOSED"
  receipt.baseRefName = "different"
  assert.deepEqual(settleSaves({ root, env, spawnGit: standIn }).waiting, [receipt.url])
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.head, receipt.headRefOid)
  receipt.baseRefName = "main"
  const newer = { ...fixture.publication, url: "https://github.example/example/team/pull/9" }
  updateSyncStatus(root, env, { publication: newer })
  assert.deepEqual(settleSaves({ root, env, spawnGit: standIn }).waiting, [])
  const after = readSyncStatus({ root, env })
  assert.deepEqual(after.publication, newer)
  assert.equal(after.crew_delivery.candidate, undefined)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})
