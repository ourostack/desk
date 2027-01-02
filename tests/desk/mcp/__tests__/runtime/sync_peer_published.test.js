// What a push worker still does after another worker has published every waiting save (#4407, #4217 check 4).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { bare, commit, git, subjectsOnOrigin } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { readSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { SAVES, HELD_STEP, skip, subjects, KINDS, both, world, report } from "./_peer_published.js"

for (const [name, kind] of KINDS) {
  test(`after another worker publishes every waiting save on ${name}, the first one replays and pushes nothing more`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    assert.equal(w.run("peer").status, 0)
    assert.deepEqual(w.unpublished(), [], "the remote holds exactly the waiting saves")
    w.mark()
    const status = await first.release()
    report(t, w)
    assert.equal(status, 0, first.said())
    // The third step was already running when the peer published.
    assert.deepEqual(w.counts("first"), { before: { steps: HELD_STEP, pushes: 0 }, after: { steps: 0, pushes: 0 } })
    assert.ok(w.counts("peer").before.pushes > 0)
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`a peer whose push fails on ${name} has published nothing, so the first worker goes on`, { skip }, async (t) => {
    const w = await world(kind)
    w.refusePeerAfter(0)
    const first = await w.startFirst(t)
    assert.notEqual(w.runWithoutRetries("peer").status, 0)
    assert.ok(w.counts("peer").before.pushes > 0, "the peer tried")
    assert.deepEqual(w.unpublished(), subjects)
    w.mark()
    const status = await first.release()
    report(t, w)
    const { after } = w.counts("first")
    assert.ok(after.steps >= SAVES - HELD_STEP, JSON.stringify(after))
    if (kind.squashed) {
      // The peer changed the shared publication record, so the first worker stops before its push and the next run publishes.
      assert.equal(status, 1)
      assert.deepEqual(w.unpublished(), subjects)
      assert.equal(w.run("later").status, 0)
    } else {
      assert.equal(status, 0)
      assert.ok(after.pushes > 0, JSON.stringify(after))
    }
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`a peer that publishes only some saves on ${name} is not taken to have finished`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    if (kind.crew) w.publishSome(16)
    else {
      // The remote takes the peer's first batch of 16 and nothing after it. A crew desk sends everything in one push.
      w.refusePeerAfter(1)
      assert.notEqual(w.runWithoutRetries("peer").status, 0)
    }
    assert.deepEqual(w.unpublished(), subjects.slice(16))
    w.mark()
    const status = await first.release()
    report(t, w)
    const { after } = w.counts("first")
    assert.ok(after.steps >= SAVES - 16 && after.pushes > 0, JSON.stringify(after))
    if (kind.crew && !kind.squashed) {
      // With no receipt for an earlier publication, a crew desk asks for a review rather than guess which saves landed. It keeps them all.
      assert.equal(status, 1)
      assert.deepEqual(w.unpublished(), subjects.slice(16))
      assert.equal(git(w.desk, ["rev-parse", "HEAD"]).trim(), w.pending)
      return
    }
    assert.equal(status, 0)
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`saves left on ${name} by a worker that was killed mid-replay are published once by the next one`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    process.kill(-first.child.pid, "SIGKILL")
    await first.exited
    assert.deepEqual(w.unpublished(), subjects)
    w.mark()
    assert.equal(w.run("peer").status, 0)
    report(t, w)
    assert.deepEqual(w.unpublished(), [])
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })
}

// With no receipt, a crew desk asks for a review before its first replay step when a waiting save edits a file the remote also changed.
const RECEIPT = { crew: true, squashed: true }
for (const [name, kind, { dirty = false, later = false } = {}] of [
  ["a save merged with a remote edit", { ...RECEIPT, merged: true }],
  ["a save merged with a remote edit, under an uncommitted edit", { ...RECEIPT, merged: true }, { dirty: true }],
  ["everything and a newer save", RECEIPT, { later: true }],
  ["everything and a newer save, under an uncommitted edit", RECEIPT, { dirty: true, later: true }],
  ["a merged save and a newer one, under an uncommitted edit", { ...RECEIPT, merged: true }, { dirty: true, later: true }],
  ["a merged save on a desk whose remote refuses merge commits", { merged: true, linear: true }],
]) {
  test(`the first worker stops once another has published ${name}`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    if (later) {
      await commit(w.desk, "tasks/later.md", "later\n", "later save")
      recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
    }
    const draft = path.join(w.desk, "tasks/earlier.md")
    if (dirty) writeFileSync(draft, "somebody is still writing\n")
    const peer = w.run("peer").status
    const once = (subject) => assert.equal(subjectsOnOrigin(w.origin).filter((line) => line === subject).length, 1, subject)
    const published = () => {
      w.exactlyOnce()
      if (later) once("later save")
      if (kind.merged) {
        once("our edit")
        assert.ok(w.listed().includes("our edit"), "the published copy has a different patch, so Git still lists the save")
        assert.equal(bare(w.origin, ["show", "main:tasks/both.md"]), both("top from elsewhere", "bottom from the desk"))
      }
    }
    published()
    assert.equal(readSyncStatus({ root: w.desk, env: process.env }).blocked, false)
    w.mark()
    const status = await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first"), { before: { steps: HELD_STEP, pushes: 0 }, after: { steps: 0, pushes: 0 } }, first.said())
    published()
    assert.equal(status, peer, first.said())
    const recorded = readSyncStatus({ root: w.desk, env: process.env })
    assert.equal(recorded.blocked, false, recorded.reason)
    if (dirty) {
      assert.equal(readFileSync(draft, "utf8"), "somebody is still writing\n")
      assert.equal(recorded.checkout.reason, "local_changes")
    } else w.nextRunIsQuiet()
  })
}

for (const [how, leave] of [
  ["switches to another branch", async (desk) => { git(desk, ["switch", "-q", "-c", "other"]); await commit(desk, "notes/other.md", "other\n", "other work") }],
  ["detaches HEAD", (desk) => git(desk, ["checkout", "-q", "--detach", "HEAD~1"])],
]) {
  test(`saves that need a review are still reported when somebody ${how} during the delivery`, { skip }, async (t) => {
    const w = await world({ crew: true, heldAt: "fetch" })
    const first = await w.startFirst(t)
    w.publishSome(16)
    const tip = bare(w.origin, ["rev-parse", "main"])
    await leave(w.desk)
    // The run itself ends by asking for the original branch back, so what counts is the record.
    await first.release()
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    assert.equal(git(w.desk, ["rev-parse", "main"]).trim(), w.pending)
    git(w.desk, ["switch", "-q", "main"])
    const { blocked, reason } = readSyncStatus({ root: w.desk, env: process.env })
    assert.deepEqual({ blocked, reason }, { blocked: true, reason: "publication_unverified" }, first.said())
  })
}
