import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { mine, other, heldFile, statusOf, pushCli, git, write, save, publishedCrew } from "./_crew_sync_fixtures.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushNote, finalUnpushedCheck, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

for (const mode of ["caught up first", "clean before catch-up", "staged and unstaged edits"]) test(`new Crew saves reach the remote: ${mode} (#3287)`, async () => {
  const { root, work, local, remote, env } = await publishedCrew()
  const dirty = mode.startsWith("staged")
  if (dirty) {
    write(root, heldFile, "Another writer staged this")
    git(root, "add", "--", heldFile)
    write(root, heldFile, "Another writer is editing this")
    assert.equal((await work()).result, "behind")
  } else if (mode.startsWith("caught")) assert.equal((await work()).result, "ok")
  for (const text of ["New card", "Changed again"]) {
    const head = local(other, text)
    const result = await work()
    assert.equal(result.result, dirty ? "behind" : "ok", JSON.stringify(result))
    assert.equal(remote("show", `main:${other}`), text)
    assert.equal(readSyncStatus({ root, env }).unpushed, 0)
    if (dirty) {
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      assert.equal(git(root, "show", `:${heldFile}`), "Another writer staged this")
      assert.equal(readFileSync(join(root, heldFile), "utf8"), "Another writer is editing this")
      assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
      const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("already delivered") })
      assert.equal(sync.cause, "local_changes")
      assert.equal(sync.unpushed, undefined)
    } else assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  }
})

test("the next sync sends only waiting saves after a squash, even if a teammate edited a hand-published save (#3287)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  local(other, "Hand-published")
  save(peer, other, "Hand-published")
  save(peer, other, "Teammate's revision")
  const before = save(peer, mine, "Later edit")
  git(peer, "push", "-q")
  const waiting = local("new.md", "Waiting")
  updateSyncStatus(root, env, { blocked: true, reason: "publication_unverified", error: "The publication receipt ends before the last local save" })
  let scheduled
  const sync = await syncWorkspace({ root, env, scheduleDelivery: options => { scheduled = options } })
  assert.equal(sync.unpushed?.count, 1, JSON.stringify(sync))
  assert.equal(scheduled.root, root)
  assert.equal(scheduled.debounceMs, 0)
  const picks = []
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.result, "ok")
  assert.deepEqual(picks, [waiting])
  assert.equal(remote("show", "main:new.md"), "Waiting")
  assert.equal(remote("show", `main:${mine}`), "Later edit")
  assert.equal(remote("show", `main:${other}`), "Teammate's revision")
  assert.equal(remote("rev-list", "--count", `${before}..main`), "1")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
})

test("a missing squash receipt offers local recovery without replaying or claiming later saves (#3361)", async () => {
  const { root, env, peer, local, remote } = await publishedCrew()
  save(peer, mine, "Teammate's revision")
  const target = save(peer, other, "Same final text")
  git(peer, "push", "-q")
  const change = local(mine, "My revision")
  const draft = local(heldFile, "Unpublished draft")
  const undo = local(heldFile, `Original ${heldFile}`)
  const privateEdit = local(other, "Only here")
  const head = local(other, "Same final text")
  updateSyncStatus(root, env, { publication: null })

  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(sync.cause, "publication_unverified")
  const recover = sync.diagnostic.match(/--recover-crew ([^\s.]+)/u)?.[1]
  assert.ok(recover, sync.diagnostic)
  const worker = await pushCli(root, env)
  assert.equal(worker.code, 1)
  assert.ok(worker.output.includes(`--recover-crew ${recover}`), worker.output)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const ref = `refs/desk/crew-recovery/${head}`
  assert.equal(git(root, "for-each-ref", ref), "")

  const recovered = await pushCli(root, env, { recover })
  assert.equal(recovered.code, 0, recovered.output)
  assert.match(recovered.output, /unverified/u)
  for (const item of [ref, mine, heldFile, other, change, draft, undo, privateEdit, head]) assert.ok(recovered.output.includes(item), recovered.output)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(git(root, "show", `${ref}:${mine}`), "My revision")
  assert.equal(git(root, "show", `${ref}~3:${heldFile}`), "Unpublished draft")
  assert.equal(git(root, "show", `${ref}^:${other}`), "Only here")
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(remote("rev-parse", "main"), target)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Teammate's revision")
  assert.equal(readSyncStatus({ root, env }).publication, null)
})

test("receipt-free recovery refuses stale confirmation, staged changes and working edits (#3361)", async () => {
  const { root, env, local, publication } = await publishedCrew()
  updateSyncStatus(root, env, { publication: null })
  local(other, "Only here")
  const inspect = () => catchUpBehind({ root, env, inspectOnly: true }).recovery?.token
  const stale = inspect()
  assert.ok(stale)
  const head = local(mine, "A later edit")
  const recover = inspect()
  assert.ok(recover)
  assert.equal((await pushCli(root, env, { recover: stale })).code, 1)
  updateSyncStatus(root, env, { publication })
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  updateSyncStatus(root, env, { publication: null })
  write(root, heldFile, "Staged")
  git(root, "add", heldFile)
  const staged = await pushCli(root, env, { recover })
  assert.equal(staged.code, 1)
  assert.match(staged.output, /tracked files.*edits/iu)
  write(root, heldFile, "Working draft")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${heldFile}`), "Staged")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Working draft")
  assert.equal(git(root, "for-each-ref", `refs/desk/crew-recovery/${head}`), "")
  const saved = staged.output.match(/refs\/desk\/crew-recovery\/drafts-[0-9a-f]+/u)?.[0]
  assert.ok(saved, staged.output)
  assert.equal(git(root, "show", `${saved}~1:${heldFile}`), "Staged")
})

test("a teammate's matching final text cannot prove the local draft after a squash (#3361 R1)", async () => {
  const { root, env, peer, local, remote } = await publishedCrew()
  const target = save(peer, other, "Same")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const draft = local(other, "Private")
  const head = local(other, "Same")
  assert.deepEqual(catchUpBehind({ root, env, inspectOnly: true }).pending, [draft, head])
  updateSyncStatus(root, env, { publication: null })
  const held = catchUpBehind({ root, env, inspectOnly: true })
  assert.equal(held.reason, "publication_unverified", JSON.stringify(held))
  const worker = await pushCli(root, env)
  assert.equal(worker.code, 1, worker.output)
  assert.ok(worker.output.includes(`--recover-crew ${held.recovery.token}`))
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const recovered = await pushCli(root, env, { recover: held.recovery.token })
  assert.equal(recovered.code, 0, recovered.output)
  assert.ok(recovered.output.includes(draft) && recovered.output.includes(other))
  assert.equal(git(root, "show", `refs/desk/crew-recovery/${head}^:${other}`), "Private")
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(remote("rev-parse", "main"), target)
})

test("a matching earlier squash proves one write per file after the receipt disappears (#3361)", async () => {
  const { root, env, peer, remote } = await publishedCrew({ drafts: ["Reviewed"], changeShared: true, updateShared: false })
  save(peer, heldFile, "Later teammate edit")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { publication: null })
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-recovery"), "")
})

test("a matching squash cannot prove a private edit made after a teammate supplied the final text (#3361)", async () => {
  const { root, env, peer, local, onto, publication } = await publishedCrew({ drafts: ["Reviewed"], updateShared: false })
  git(peer, "switch", "-q", "-c", "combined", onto)
  write(peer, mine, "Reviewed")
  write(peer, other, "Same")
  git(peer, "add", mine, other)
  git(peer, "commit", "-qm", "Publish both cards together")
  const target = git(peer, "rev-parse", "HEAD")
  git(root, "fetch", "-q", peer, "combined")
  git(root, "update-ref", "refs/remotes/origin/main", target)
  updateSyncStatus(root, env, { publication: { ...publication, merge: target } })
  const draft = local(other, "Private")
  const head = local(other, "Same")
  assert.equal(git(root, "diff", "--name-only", head, target), "")
  assert.deepEqual(catchUpBehind({ root, env, inspectOnly: true }).pending, [draft, head])
  let recover
  for (const delivered of [[], [publication.head, draft, head]]) {
    updateSyncStatus(root, env, { publication: null, delivered })
    const held = catchUpBehind({ root, env, delivered })
    assert.equal(held.reason, "publication_unverified", JSON.stringify(held))
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.ok(held.recovery.commits.includes(draft))
    recover = held.recovery.token
  }
  const recovered = await pushCli(root, env, { recover })
  assert.equal(recovered.code, 0, recovered.output)
  assert.equal(git(root, "show", `refs/desk/crew-recovery/${head}^:${other}`), "Private")
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

test("clearing a receipt keeps intermediate drafts for review even on a single card (#3361)", async () => {
  const { root, env, publication } = await publishedCrew()
  updateSyncStatus(root, env, { publication: null })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.ok(held.recovery.commits.includes(git(root, "rev-parse", `${publication.head}^`)))
  assert.equal(git(root, "rev-parse", "HEAD"), publication.head)
})

test("separate upstream changes in order verify a whole batch with a missing tool record and receipt (#3361)", async () => {
  const { root, env, peer, local } = await publishedCrew({ drafts: ["Reviewed"], record: false })
  local(other, "Second save")
  const target = save(peer, other, "Second save")
  git(peer, "push", "-q")
  updateSyncStatus(root, env, { publication: null })
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("both saves reached the Crew") })
  assert.equal(sync.state, "synced", sync.diagnostic)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

test("an incomplete delivery record or unreadable upstream history stops an offered recovery (#3361)", async () => {
  const { root, env, peer, local, onto } = await publishedCrew({ updateShared: false })
  const target = save(peer, mine, "Same")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  local(mine, "Private")
  const head = local(mine, "Same")
  updateSyncStatus(root, env, { publication: null })
  const recover = catchUpBehind({ root, env, inspectOnly: true }).recovery.token
  const refuse = async (reason, spawnGit) => {
    const result = await pushCli(root, env, { recover, spawnGit })
    assert.equal(result.code, 1, result.output)
    assert.match(result.output, reason)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "for-each-ref", "refs/desk/crew-recovery"), "")
  }
  const failLog = flag => (cmd, args, opts) => args.includes("log") && args.includes(flag) && args.at(-1) === `${onto}..${target}`
    ? { status: 1 } : spawnSync(cmd, args, opts)
  await refuse(/could not list.*changes/iu, failLog("--raw"))
  await refuse(/could not list.*files/iu, failLog("-m"))
  updateSyncStatus(root, env, { crew_delivery: { head, target, batches: [] } })
  await refuse(/delivery record.*receipt/iu)
})

test("a conflicting save stays local, counts exclude the squash, and recovery keeps only unpublished work on the review list (#3287)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  const before = save(peer, "notes.txt", "Peer")
  git(peer, "push", "-q")
  const conflict = local("notes.txt", "Local")
  local(other, "Independent")
  const result = await work()
  assert.equal(result.reason, "conflict")
  assert.equal(result.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.equal(result.recover, `${git(root, "rev-parse", "HEAD")}:${remote("rev-parse", "main")}`)
  assert.equal(remote("show", `main:${other}`), "Independent")
  assert.equal(remote("show", "main:notes.txt"), "Peer")
  const retry = await pushCli(root, env)
  assert.equal(retry.code, 1)
  assert.ok(retry.output.includes(`--recover-crew ${result.recover}`), retry.output)
  assert.equal(remote("rev-list", "--count", `${before}..main`), "1")
  const next = local("later.md", "New")
  const reply = deskPushNote({ root, env, note: "queued" })
  assert.equal(reply.desk_unpushed, 2)
  assert.match(reply.desk_note, /only on this machine/u)
  const token = `${next}:${remote("rev-parse", "main")}`
  const recovered = await pushCli(root, env, { recover: token })
  assert.equal(recovered.code, 0, recovered.output)
  assert.match(recovered.output, /unpublished/iu)
  assert.match(recovered.output, new RegExp(conflict))
  assert.doesNotMatch(recovered.output, /other\/task|plan\/task/u)
  assert.equal(git(root, "show", `refs/desk/crew-recovery/${next}:notes.txt`), "Local")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
})

test("a failed Crew push keeps its proof, leaves both drafts alone and retries just the new save (#3287)", async () => {
  const { root, env, work, remote, local, publication } = await publishedCrew()
  const head = local(other, "New")
  write(root, heldFile, "Staged")
  git(root, "add", heldFile)
  write(root, heldFile, "Editing")
  const before = remote("rev-parse", "main")
  let reserved
  const blocked = await work((cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    reserved = readSyncStatus({ root, env }).crew_delivery?.candidate
    return { status: 128, stderr: "Authentication failed", stdout: "" }
  })
  assert.deepEqual(reserved.commits, [head])
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
  assert.equal(blocked.reason, "auth_failed")
  assert.equal(blocked.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(readSyncStatus({ root, env }).publication.merge, publication.merge)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 1)
  assert.equal(blocked.recover, `${head}:${before}`)
  assert.equal((await pushCli(root, env, { recover: blocked.recover })).code, 1)
  assert.equal(deliver({ root, env }).state, "delivered")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal((await work()).result, "behind")
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(remote("show", `main:${other}`), "New")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${heldFile}`), "Staged")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Editing")
})

test("a new save cannot turn an unverified Crew prefix into permission to publish (#3287)", async () => {
  const { root, env, publication, work, remote, local, onto } = await publishedCrew()
  const head = local(other, "New")
  const before = remote("rev-parse", "main")
  for (const change of [{ pending_checks: true }, { base: "other" }, { merge: onto }, { merge: head }, { head }, { head: "f".repeat(40) }, { source_head: null }]) {
    updateSyncStatus(root, env, { publication: { ...publication, ...change } })
    if (change.pending_checks) assert.match(deskPushNote({ root, env, note: "queued" }).desk_note, /only on this machine/u)
    const result = await work((cmd, args, opts) => {
      assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
      return spawnSync(cmd, args, opts)
    })
    assert.equal(result.reason, "publication_unverified")
    assert.equal(result.recover, undefined)
  }
  updateSyncStatus(root, env, { publication })
  const partial = (cmd, args, opts) => args.includes(`${publication.head}..${head}`) && args.includes("--raw")
    ? { status: 0, stdout: "" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit: partial }).reason, "publication_unverified")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: head, commits: [head] } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

test("a new edit to a published Crew card goes through the ordinary card merge without replaying the drafts (#3287)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  save(peer, mine, "Reviewed\nPeer edit\n")
  git(peer, "push", "-q")
  write(root, heldFile, "Other writer")
  const head = local(mine, "Reviewed\nMy edit\n")
  assert.equal((await work()).result, "behind")
  const merged = remote("show", `main:${mine}`)
  assert.match(merged, /Peer edit/u)
  assert.match(merged, /My edit/u)
  assert.doesNotMatch(merged, /Draft/u)
  const published = remote("rev-parse", "main")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("rev-parse", "main"), published)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
})

test("a conflict posted while counting a failed push cannot replace another worker's newer block (#3287 R5)", async () => {
  const { root, env, local, work } = await publishedCrew()
  local(other, "Waiting")
  let refused = false
  let raced = false
  const newer = { blocked: true, reason: "conflict", paths: ["late"], unpushed: 3, error: "Another worker",
    publication: { head: "other" }, quarantine: { paths: ["late"] }, partial_delivery: true }
  const result = await work((cmd, args, opts) => {
    if (args.includes("push")) {
      refused = true
      return { status: 128, stdout: "", stderr: "Authentication failed" }
    }
    if (refused && !raced && args.includes("--raw")) {
      raced = true
      updateSyncStatus(root, env, newer)
    }
    return spawnSync(cmd, args, opts)
  })
  assert.ok(raced)
  const after = readSyncStatus({ root, env })
  for (const [key, value] of Object.entries(newer)) assert.deepEqual(after[key], value, key)
  assert.equal(result.reason, "conflict")
})

test("a later recovery hold does not replace a newer block or offer its obsolete pair (#3287 R5)", async () => {
  const { root, env, work, local } = await publishedCrew({ record: false })
  local(other, "New")
  let raced = false
  const result = await work((cmd, args, opts) => {
    if (!raced && args.includes("--raw")) {
      raced = true
      updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: 4, error: "Another worker" })
    }
    return spawnSync(cmd, args, opts)
  })
  assert.ok(raced)
  assert.equal(result.reason, "auth_failed")
  assert.equal(result.recover, undefined)
  assert.equal(readSyncStatus({ root, env }).error, "Another worker")
})

test("recovery and session end count only the undo after a verified delivery (#3287 R6)", async () => {
  const { root, env, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Added")
  assert.equal((await work()).result, "behind")
  git(root, "rm", "-q", other)
  git(root, "commit", "-qm", "Undo")
  const undo = git(root, "rev-parse", "HEAD")
  recordToolCommit(root, env, undo)
  const queue = catchUpBehind({ root, env })
  assert.deepEqual(queue.recovery.commits, [undo])
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 1)
  assert.match(finalUnpushedCheck({ root, env }).diagnostic, /1 local commit/u)
  assert.equal((await work()).result, "behind")
  assert.equal(remote("ls-tree", "main", other), "")
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  const { crew_delivery } = readSyncStatus({ root, env })
  for (const command of ["for-each-ref", "--diff-merges=first-parent"]) {
    const missing = (cmd, args, opts) => args.includes(command) ? { status: 1, stdout: "", stderr: "missing proof" } : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit: missing }).reason, "publication_unverified")
  }
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, head: crew_delivery.batches[0].commits[0] } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
})

test("the CLI distinguishes verified publication from an unchanged checkout and a save explains its block (#3287 R7)", async () => {
  const { root, env, local, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "New")
  updateSyncStatus(root, env, { blocked: true, reason: "auth_failed" })
  const note = deskPushNote({ root, env, note: "queued" })
  assert.match(note.desk_note, /credentials/u)
  assert.match(note.desk_note, /retry|retries/u)
  const result = await pushCli(root, env)
  assert.equal(result.code, 1)
  assert.match(result.output, /published.*checkout is still behind/iu)
  assert.equal(remote("show", `main:${other}`), "New")
  const status = await statusOf(root, env)
  assert.equal(status.unpushed, 0)
  assert.equal(status.checkout.state, "behind")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Hold")
})

test("a stale delivered list cannot make a new Crew save look published (#3287)", async () => {
  const { root, env, work, local, remote } = await publishedCrew({ drafts: ["Reviewed"] })
  const head = local(other, "Not on the remote")
  updateSyncStatus(root, env, { delivered: [head] })
  const note = deskPushNote({ root, env, note: "queued" })
  assert.equal(note.desk_unpushed, 1)
  assert.equal(note.desk_push_blocked, undefined)
  assert.equal((await work()).result, "ok")
  assert.equal(remote("show", `main:${other}`), "Not on the remote")
})

test("reading a waiting count never advances a Crew checkout or clears its record (#3287)", async () => {
  const { root, env, peer, work } = await publishedCrew()
  assert.equal((await work()).result, "ok")
  const head = git(root, "rev-parse", "HEAD")
  save(peer, mine, "Remote")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const before = readSyncStatus({ root, env })
  deskPushNote({ root, env, note: "queued" })
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Reviewed")
  assert.deepEqual(readSyncStatus({ root, env }), before)
})

for (const blocked of [false, true]) test(`a newer publication record survives the worker that delivered a Crew tail (blocked: ${blocked}) (#3287)`, async () => {
  const { root, env, work, local, remote, publication } = await publishedCrew()
  local(other, "Waiting")
  const newer = { ...publication, url: "https://github.example/example/team/pull/3" }
  const result = await work((cmd, args, opts) => {
    if (args.includes("push")) updateSyncStatus(root, env, { publication: newer, blocked, reason: "auth_failed", unpushed: 4 })
    return spawnSync(cmd, args, opts)
  })
  assert.equal(remote("show", `main:${other}`), "Waiting")
  if (blocked) {
    assert.equal(result.reason, "auth_failed")
    assert.equal(result.unpushed, 4)
  } else assert.equal(result.result, "ok")
  assert.deepEqual(readSyncStatus({ root, env }).publication, newer)
})

test("the save reply counts only the waiting Crew saves, including the one just committed (#3287)", async () => {
  const { root, env, local, remote } = await publishedCrew()
  env.DESK_PUBLICATION = "deferred"
  updateSyncStatus(root, env, { blocked: true, reason: "publication_unverified", error: "The publication receipt ends before the last local save" })
  local(other, "Waiting")
  const before = remote("rev-parse", "main")
  for (const n of [2, 3]) {
    const input = { files: [{ path: `desks/red/work/report-${n}.md`, content: "New entry" }], message: "Record progress" }
    const reply = await callTool({ deskRoot: root, env, person: "red", name: "desk_save", input })
    assert.ok(!reply.isError, reply.content[0].text)
    const saved = JSON.parse(reply.content[0].text)
    assert.equal(saved.status, "committed")
    assert.equal(saved.desk_pushed, false)
    assert.equal(saved.desk_unpushed, n, saved.desk_note)
    assert.match(saved.desk_note, /only on this machine/u)
    assert.doesNotMatch(saved.desk_note, /pushing them|receipt ends/u)
    assert.equal(remote("rev-parse", "main"), before)
  }
})
