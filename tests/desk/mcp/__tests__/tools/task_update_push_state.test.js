// #2187: what the next task_update reply says about a background push that did not deliver. A retained block is never erased by
// a read Desk could not make, a push that could not even be scheduled is visible, and delivery that happened stays "pushed".

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { readSyncStatus, runPushWorker, schedulePush, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { mkTempDeskRoot } from "./_helpers.js"

const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n\n**Next step:** Keep the existing owner.\n"
const instantClock = { sleep: () => Promise.resolve() }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture() {
  const root = await mkTempDeskRoot()
  const origin = `${root}-origin.git`
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await fs.mkdir(path.join(root, "track/existing"), { recursive: true })
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD)
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "Published context"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  return { root, origin }
}

const update = (deskRoot, input, extra = {}) => task_update({ deskRoot, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, ...extra })

// Another machine changed the same plain file, which Desk cannot merge on its own.
async function conflictWithOrigin({ root, origin }) {
  await fs.writeFile(path.join(root, "notes.txt"), "mine\n")
  git(root, ["add", "notes.txt"])
  git(root, ["commit", "-q", "-m", "local notes"])
  const other = `${root}-other`
  spawnSync("git", ["clone", "-q", origin, other], { encoding: "utf8" })
  git(other, ["config", "user.email", "o@example.com"])
  git(other, ["config", "user.name", "Other"])
  await fs.writeFile(path.join(other, "notes.txt"), "theirs\n")
  git(other, ["add", "notes.txt"])
  git(other, ["commit", "-q", "-m", "remote notes"])
  git(other, ["push", "-q", "origin", "main"])
}

const failPending = (cmd, args, opts) => (args.includes("--cherry-pick") ? { status: 128, stdout: "", stderr: "fatal: bad revision" } : spawnSync(cmd, args, opts))

test("a diverged clone's retained block is in the next task_update reply, with the commits left and the reason", async () => {
  const shared = await fixture()
  await conflictWithOrigin(shared)
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })
  assert.equal(worker.result, "blocked")

  const reply = await update(shared.root, { note: "Next update." })

  assert.equal(reply.desk_pushed, false)
  assert.equal(reply.desk_push_blocked, "conflict")
  assert.ok(reply.desk_unpushed >= 1)
  assert.match(reply.desk_note, /not on the remote yet/u)
})

test("a pending read that fails neither clears an earlier block nor stays silent in the reply", async () => {
  const shared = await fixture()
  await conflictWithOrigin(shared)
  await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })

  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], spawnGit: failPending, fileProblem() {} })
  assert.equal(worker.result, "blocked", "an unreadable pending list is not success")
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).blocked, true)

  const reply = await update(shared.root, { note: "Again." }, { spawnGit: failPending })
  assert.equal(reply.desk_pushed, false)
  assert.ok(reply.desk_push_blocked, "the retained block is still reported")
  assert.match(reply.desk_note, /could not be counted|unreadable|could not read/iu)
  assert.equal("desk_unpushed" in reply, false, "no invented count")
})

test("an unreadable pending list with no earlier block is reported, not recorded as a clean push", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], spawnGit: failPending, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).blocked, true)
})

test("a push that could not even be scheduled is in the next reply, and an earlier block is kept", async () => {
  const shared = await fixture()
  const failing = (args) => schedulePush({ ...args, spawnWorker() { throw new Error("spawn EAGAIN") } })

  const reply = await update(shared.root, { note: "Scheduling fails." }, { schedulePush: failing })
  assert.equal(reply.desk_pushed, false)
  assert.equal(reply.desk_push_blocked, "push_not_started")
  assert.equal(reply.desk_unpushed, 1)
  assert.match(reply.desk_note, /could not start/u)

  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  await update(shared.root, { note: "Scheduling fails again." }, { schedulePush: failing })
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).reason, "auth_failed", "the earlier, more specific block stays")
})

test("deferred publication and a desk with no upstream are not scheduling failures", async () => {
  const shared = await fixture()
  const deferred = (args) => schedulePush({ ...args, env: { ...process.env, DESK_PUBLICATION: "deferred" }, spawnWorker() { throw new Error("must not run") } })
  const reply = await update(shared.root, { note: "Deferred." }, { schedulePush: deferred })
  assert.notEqual(reply.desk_push_blocked, "push_not_started")
})

test("a delivery that happens clears a block nobody read", async () => {
  const shared = await fixture()
  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  await fs.writeFile(path.join(shared.root, "b.txt"), "b\n")
  git(shared.root, ["add", "b.txt"])
  git(shared.root, ["commit", "-q", "-m", "b"])
  assert.equal((await runPushWorker({ root: shared.root, clock: instantClock, fileProblem() {} })).result, "ok")
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).blocked, false)
  const reply = await update(shared.root, { note: "After delivery." })
  assert.equal("desk_push_blocked" in reply, false)
})

test("without an upstream, neither an unreadable pending list nor a failed scheduling is reported as a block", async () => {
  const shared = await fixture()
  git(shared.root, ["remote", "remove", "origin"])
  schedulePush({ root: shared.root, spawnWorker() { throw new Error("spawn EAGAIN") } })
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }), null)

  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  const reply = await update(shared.root, { note: "No remote." }, { spawnGit: failPending })
  assert.equal("desk_push_blocked" in reply, false)
})

test("an unreadable pending list while the upstream has gone is skipped and keeps the earlier block", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  let checks = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("--left-right") && (checks += 1) > 1) return { status: 128, stdout: "", stderr: "fatal: no upstream configured" }
    return failPending(cmd, args, opts)
  }
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, spawnGit, fileProblem() {} })
  assert.deepEqual(worker, { result: "skipped", reason: "upstream_gone" })
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).reason, "auth_failed")
})
