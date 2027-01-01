// What a push worker does after another worker has published everything but a withheld file (#4479). Kept apart from sync_peer_published.test.js so that each fits in one test shard.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { bare, commit, git } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { markLogsPending, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { HELD_STEP, skip, WITHHELD, LOG, world, report, allPublishedBut, landedOnce, repairGuard, nextReplaysNothing, statusOf } from "./_peer_published.js"

for (const [name, kind, { later = false, allowed = false } = {}] of [
  ["a desk that has withheld a file before", { withheld: "earlier" }],
  ["a crew desk that has withheld a file before", { withheld: "earlier", crew: true }],
  ["a desk that withholds a file for the first time", { withheld: "new" }],
  ["a crew desk that withholds a file for the first time", { withheld: "new", crew: true }],
  ["a desk that withholds a file and then gets a newer save", { withheld: "earlier" }, { later: true }],
  ["a desk whose withheld file is now allowed", { withheld: "earlier" }, { allowed: true }],
]) {
  test(`the first worker stops once another has published all it can on ${name}`, { skip }, async (t) => {
    const w = await world(kind)
    const held = allowed ? [] : [WITHHELD]
    const first = await w.startFirst(t)
    if (allowed) repairGuard(w)
    const peer = w.run("peer")
    allPublishedBut(w, held)
    const tip = bare(w.origin, ["rev-parse", "main"])
    if (later) await commit(w.desk, "tasks/later.md", "later\n", "later save")
    w.mark()
    const status = await first.release()
    report(t, w)
    allPublishedBut(w, held)
    assert.equal(status, peer.status, first.said())
    const { before, after } = w.counts("first")
    assert.deepEqual(before, { steps: HELD_STEP, pushes: 0 })
    assert.equal(statusOf(w.desk).unpushed, held.length)
    if (later) {
      // Only the newer save is replayed. Its push is refused with the withheld file in it, then goes through without.
      assert.deepEqual(after, { steps: 1, pushes: 2 }, first.said())
      landedOnce(w, "tasks/later.md", "later\n")
    } else {
      assert.deepEqual(after, { steps: 0, pushes: 0 }, first.said())
      assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    }
    nextReplaysNothing(t, w)
    allPublishedBut(w, held)
  })
}

for (const withheld of ["earlier", "new"]) {
  const time = withheld === "new" ? "for the first time" : "again"

  for (const command of ["fetch", "push"]) {
    test(`a worker whose ${command} fails after another withheld a file ${time} keeps that worker's record`, { skip }, async (t) => {
      const w = await world({ withheld, heldAt: command })
      const first = await w.startFirst(t)
      w.run("peer")
      allPublishedBut(w)
      const recorded = readSyncStatus({ root: w.desk, env: process.env })
      const tip = bare(w.origin, ["rev-parse", "main"])
      writeFileSync(path.join(w.dir, "fail"), "")
      w.mark()
      await first.release()
      report(t, w)
      assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
      assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
      assert.deepEqual(readSyncStatus({ root: w.desk, env: process.env }).quarantine, recorded.quarantine)
      allPublishedBut(w)
      nextReplaysNothing(t, w)
    })
  }

  test(`the record is right when a worker that withheld a file ${time} is killed before it has counted what is left`, { skip }, async (t) => {
    const w = await world({ withheld, holdPeerOnce: "recorded" })
    const old = { at: "2026-01-01T00:00:00.000Z", last_push_at: "2026-01-01T00:00:00.000Z" }
    updateSyncStatus(w.desk, process.env, { ...old, blocked: true, reason: "unreachable", error: "an old failure", unpushed: 99 })
    const first = await w.startFirst(t)
    const peer = await w.start(t, "peer")
    process.kill(-peer.child.pid, "SIGKILL")
    await peer.exited
    // Until somebody counts, the record says the count isn't known.
    allPublishedBut(w)
    assert.equal(readSyncStatus({ root: w.desk, env: process.env }).unpushed, null)
    w.mark()
    await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
    allPublishedBut(w)
    const recorded = readSyncStatus({ root: w.desk, env: process.env })
    assert.ok(recorded.at > old.at && recorded.last_push_at > old.last_push_at, JSON.stringify(recorded))
    assert.doesNotMatch(recorded.error, /an old failure/u)
    nextReplaysNothing(t, w)
    assert.equal(recorded.unpushed, readSyncStatus({ root: w.desk, env: process.env }).unpushed)
    assert.equal(recorded.unpushed, 1)
  })

  for (const crew of [false, true]) test(`the peer dies after publishing ${time}, before writing the checkpoint${crew ? ", with a newer Crew save" : ""}`, { skip }, async (t) => {
    const w = await world({ withheld, crew, squashed: crew && withheld === "new", holdPeerOnce: "published" })
    const first = await w.startFirst(t)
    if (crew) {
      await commit(w.desk, "tasks/later.md", "later\n", "later save")
      recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
    }
    const peer = await w.start(t, "peer")
    process.kill(-peer.child.pid, "SIGKILL")
    await peer.exited
    if (withheld === "new") {
      git(w.elsewhere, ["pull", "-q", "--ff-only"])
      await commit(w.elsewhere, "notes/other.md", "independent\n", "other save")
      git(w.elsewhere, ["push", "-q", "origin", "HEAD:main"])
      git(w.desk, ["fetch", "-q"])
    }
    const tip = bare(w.origin, ["rev-parse", "main"])
    w.mark()
    assert.equal(await first.release(), 1, first.said())
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 })
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w)
    if (crew) landedOnce(w, "tasks/later.md", "later\n")
    assert.equal(statusOf(w.desk).unpushed, 1)
    assert.deepEqual(statusOf(w.desk).pending_isolations, [])
    nextReplaysNothing(t, w)
    assert.equal(statusOf(w.desk).unpushed, 1)
  })

  test(`a guard repaired after it refused a file ${time} is asked again by the worker started for that`, { skip }, async (t) => {
    const w = await world({ withheld, holdInGuard: `peer ${withheld === "new" ? 2 : 1}` })
    const peer = await w.start(t, "peer")
    repairGuard(w)
    const first = await w.startFirst(t)
    await peer.release()
    allPublishedBut(w)
    w.mark()
    assert.equal(await first.release(), 0, first.said())
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 1 }, first.said())
    allPublishedBut(w, [])
    w.nextRunIsQuiet()
  })
}

test("a log entry that couldn't be committed is tried again after another worker withheld a file", { skip }, async (t) => {
  const w = await world({ withheld: "earlier" })
  const entry = "\n## 2026-12-30 18:21\n\nstill waiting\n"
  await commit(w.desk, LOG, "# Log\n", "a log")
  assert.ok(recordLogEntry(w.desk, LOG, [entry]))
  appendFileSync(path.join(w.desk, LOG), entry)
  markLogsPending({ root: w.desk, env: process.env })
  const noCommits = path.join(w.dir, "no-commits")
  writeFileSync(noCommits, "")
  const first = await w.startFirst(t)
  w.runWithoutRetries("peer")
  allPublishedBut(w)
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]), "# Log\n")
  rmSync(noCommits)
  w.mark()
  await first.release()
  report(t, w)
  assert.equal(w.counts("first").after.steps, 1, first.said())
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]).split("still waiting").length, 2)
  allPublishedBut(w)
  nextReplaysNothing(t, w)
})

for (const refused of [false, true]) test(`a worker keeps its own retries when another ${refused ? "is refused" : "counts what is left"} after it withheld a file`, { skip }, async (t) => {
  const w = await world({ withheld: "new", crew: true, logged: true, holdPeerOnce: "recorded" })
  const entry = "\n## 2026-12-31 08:30\n\nstill waiting\n"
  const first = await w.startFirst(t, { retries: false })
  const noCommits = path.join(w.dir, "no-commits")
  writeFileSync(noCommits, "")
  assert.ok(recordLogEntry(w.desk, LOG, [entry]))
  appendFileSync(path.join(w.desk, LOG), entry)
  markLogsPending({ root: w.desk, env: process.env })
  const peer = await w.start(t, "peer")
  assert.equal(readSyncStatus({ root: w.desk, env: process.env }).unpushed, null)
  await first.release()
  assert.ok(readSyncStatus({ root: w.desk, env: process.env }).unpushed > 0, first.said())
  if (refused) w.runWithoutRetries("third")
  rmSync(noCommits)
  w.mark()
  await peer.release()
  report(t, w)
  assert.equal(w.counts("peer").after.steps, 1, peer.said())
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]).split("still waiting").length, 2, peer.said())
  allPublishedBut(w)
  nextReplaysNothing(t, w)
})

for (const withheld of ["earlier", "new"]) {
  test(`the first worker stops when a third was refused after another published (${withheld})`, { skip }, async (t) => {
    const w = await world({ withheld })
    const first = await w.startFirst(t, { asked: true })
    w.run("peer")
    w.run("third")
    allPublishedBut(w)
    const tip = bare(w.origin, ["rev-parse", "main"])
    w.mark()
    await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w)
  })
}
