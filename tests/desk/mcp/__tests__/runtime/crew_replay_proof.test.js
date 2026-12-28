import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { mine, other, heldFile, statusOf, git, write, save, publishedCrew } from "./_crew_sync_fixtures.js"
import { catchUpBehind, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { finalUnpushedCheck, readSyncStatus, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { pinCrewReplay, publishedCrewBatch } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"

test("a missing record in the squash never authorizes publishing the tail or recovering a different tip (#3287)", async () => {
  const { root, env, work, local, remote } = await publishedCrew({ record: false })
  const head = local(other, "Waiting")
  const before = remote("rev-parse", "main")
  const result = await work()
  assert.equal(result.reason, "publication_unverified")
  assert.equal(result.recover, `${head}:${before}`)
  const held = catchUpBehind({ root, env })
  assert.ok(held.recovery.commits.includes(head))
  assert.ok(held.recovery.files.includes(other))
  assert.equal(remote("rev-parse", "main"), before)
})

test("patch equivalence cannot hide a different Crew save or authorize replay (#3287)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew({ drafts: ["Reviewed"] })
  const head = local(other, "Different  spaces")
  const before = save(peer, other, "Different spaces")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const held = await work()
  assert.equal(held.reason, "publication_unverified")
  assert.equal(held.unpushed, null)
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [head])
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
  const final = finalUnpushedCheck({ root, env })
  assert.equal(final.state, "unpushed")
  assert.match(final.diagnostic, /could not verify/u)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal((await statusOf(root, env)).error, held.detail)
})

test("a reachable checkpoint alone cannot erase a local save (#3287 R1)", async () => {
  const { root, env, publication, local, remote, peer } = await publishedCrew()
  const head = local(other, "Only local")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: publication.merge, commits: [head] } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `HEAD:${other}`), "Only local")
  assert.equal(remote("ls-tree", "main", other), "")
  const onto = remote("rev-parse", "main")
  write(peer, other, "Different bytes")
  git(peer, "add", other)
  git(peer, "commit", "-qm", `Other edit\n\n(cherry picked from commit ${head})`)
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const merge = remote("rev-parse", "main")
  const candidate = { head: merge, onto, merge, commits: [head] }
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [], candidate } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  for (const invalid of [{ commits: [] }, { head: "f".repeat(40) }, { commits: [publication.head] }]) {
    updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [], candidate: { ...candidate, ...invalid } } })
    assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("an unreadable sync record stops an ordinary catch-up and leaves the Crew save in place (#3908)", async () => {
  const { root, env, local } = await publishedCrew()
  const head = local(other, "Waiting")
  writeFileSync(syncStatusPath({ root, env }), "{")
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.match(held.detail, /could not read the Crew sync record/u)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a repeated upstream edit cannot identify which Crew save reached main after a squash (#3287)", async () => {
  const { root, env, peer, local } = await publishedCrew()
  const head = local(other, "Same")
  save(peer, other, "Same")
  git(peer, "rm", "-q", other)
  git(peer, "commit", "-qm", "Undo")
  const target = save(peer, other, "Same")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const result = publishedCrewBatch({ root, env, git: runner(spawnSync, root), head, target, branch: "main", delivered: [] })
  assert.equal(result.reason, "publication_unverified")
  assert.deepEqual(result.recovery.commits, [head])
})

test("a hand-published change undone before a later delivery cannot prove the next local save (#3287 R2)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  save(peer, "x", "New X")
  git(peer, "rm", "-q", "x")
  git(peer, "commit", "-qm", "Remove X")
  git(peer, "push", "-q")
  write(root, heldFile, "Hold")
  local(other, "B")
  assert.equal((await work()).result, "behind")
  const head = local("x", "New X")
  write(root, heldFile, `Original ${heldFile}`)
  const result = await work()
  assert.equal(result.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("ls-tree", "main", "x"), "")
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [head])
})

test("a source trailer cannot turn a conflicting non-card into an allowed resolution (#3287 R1b)", async () => {
  const { root, peer, env, local, publication } = await publishedCrew()
  const head = local("x.txt", "My version")
  const onto = save(peer, "x.txt", "Peer version")
  write(peer, "x.txt", "Unrelated edit")
  git(peer, "commit", "-qam", `Edit\n\n(cherry picked from commit ${head})`)
  const merge = git(peer, "rev-parse", "HEAD")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [],
    candidate: { head: merge, onto, merge, commits: [head] } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "show", "HEAD:x.txt"), "My version")
})

test("a replay missing a pick cannot reserve both Crew saves (#3287)", async () => {
  const { root, local, publication } = await publishedCrew()
  const first = local(other, "First")
  const second = local("later.md", "Second")
  const replay = { head: first, replayed: [first, second], empty: [] }
  assert.equal(pinCrewReplay(runner(spawnSync, root), publication.head, replay), null)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a Crew replay that Git cannot pin stays local without any branch push (#3287 R3b)", async () => {
  const { root, work, local, remote } = await publishedCrew()
  const head = local(other, "Only local")
  const before = remote("rev-parse", "main")
  const result = await work((cmd, args, opts) => {
    if (args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/crew-replays/")))
      return { status: 1, stdout: "", stderr: "ref write failed" }
    assert.ok(!args.includes("push"))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

function bundle(peer, file, bytes) {
  write(peer, file, bytes)
  write(peer, "bundle.txt", "Also published")
  git(peer, "add", file, "bundle.txt")
  git(peer, "commit", "-qm", "Publish several files")
}

test("a newer hand-published edit keeps a bundled draft out of replay (#3287 R2b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  const draft = local(mine, "Draft again")
  local(mine, "Reviewed again")
  const unrelated = local(other, "Independent")
  bundle(peer, mine, "Draft again")
  save(peer, mine, "Reviewed again")
  git(peer, "push", "-q")
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  assert.equal(sync.unpushed.count, 2)
  const picks = []
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.deepEqual(picks, [unrelated])
  assert.equal(result.reason, "publication_unverified")
  assert.equal(remote("show", `main:${mine}`), "Reviewed again")
  assert.equal(remote("show", `main:${other}`), "Independent")
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [draft])
})

test("a bundled save and a real pick leave later Crew saves deliverable (#3287 R6b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Hand-published")
  local("new.md", "New")
  bundle(peer, other, "Hand-published")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  const result = await work()
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  local("later.md", "Later")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.equal(remote("show", "main:new.md"), "New")
  assert.equal(remote("show", `main:${other}`), "Hand-published")
  assert.equal(remote("rev-list", "--count", `${before}..main`), "2")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Hold")
})

test("an empty pick cannot be acknowledged if its files cannot be compared (#3287 R6b)", async () => {
  const { root, peer, local, work, remote } = await publishedCrew()
  const head = local(other, "Same")
  bundle(peer, other, "Same")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  const result = await work((cmd, args, opts) => args.includes("diff-tree") && args.includes("-t") && args.at(-1) === "HEAD"
    ? { status: 1, stdout: "", stderr: "missing tree" } : spawnSync(cmd, args, opts))
  assert.equal(result.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

test("a bundled no-op alone is verified before a later save, even if the peer edits it again (#3287 R6b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Same")
  bundle(peer, other, "Same")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("rev-parse", "main"), before)
  save(peer, other, "Peer changed this")
  git(peer, "push", "-q")
  local("later.md", "Also publish this")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", `main:${other}`), "Peer changed this")
  assert.equal(remote("show", "main:later.md"), "Also publish this")
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
})

test("checking a dirty Crew with many published batches takes a bounded number of Git calls (#3287 R3b)", async t => {
  const { root, env, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  const calls = []
  for (let n = 1; n <= 6; n++) {
    local(other, `Save ${n}`)
    assert.equal((await work()).result, "behind")
    if (n === 1 || n === 6) {
      let reads = 0
      const queue = catchUpBehind({ root, env, inspectOnly: true, spawnGit(cmd, args, opts) {
        reads++
        return spawnSync(cmd, args, opts)
      } })
      assert.equal(queue, "published")
      calls.push(reads)
    }
  }
  t.diagnostic(`Git calls for one and six batches: ${calls}`)
  assert.ok(calls[1] <= calls[0] + 1)
  assert.equal(remote("show", `main:${other}`), "Save 6")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work()).result, "ok")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})
