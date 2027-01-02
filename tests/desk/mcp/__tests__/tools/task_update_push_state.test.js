// #2187: what the next task_update reply says about a background push that did not deliver. A retained block is never erased by
// a read Desk could not make, a push that could not even be scheduled is visible, and delivery that happened stays "pushed".

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, mkdirSync } from "node:fs"
import { EventEmitter } from "node:events"
import * as os from "node:os"
import { spawn, spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { recordWaitingSaves } from "../../../../../plugins/desk/mcp/src/runtime/overdue-saves.js"
import { defaultSpawnWorker, deskPushNote, readSyncStatus, runPushWorker, schedulePush, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { mkTempDeskRoot } from "./_helpers.js"

const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n\n**Next step:** Keep the existing owner.\n"
const instantClock = { sleep: () => Promise.resolve() }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// Everything a test makes lives under one registered outer folder, so the helper's cleanup removes all of it.
async function fixture() {
  const outer = await mkTempDeskRoot()
  const root = path.join(outer, "desk")
  const origin = path.join(outer, "origin.git")
  await fs.mkdir(root)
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
  return { root, origin, outer }
}

const update = (deskRoot, input, extra = {}) => task_update({ deskRoot, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, ...extra })

// Another machine changed the same plain file, which Desk cannot merge on its own.
async function conflictWithOrigin(shared) {
  const { root, origin } = shared
  await fs.writeFile(path.join(root, "notes.txt"), "mine\n")
  git(root, ["add", "notes.txt"])
  git(root, ["commit", "-q", "-m", "local notes"])
  const other = path.join(shared.outer, "other")
  spawnSync("git", ["clone", "-q", origin, other], { encoding: "utf8" })
  git(other, ["config", "user.email", "o@example.com"])
  git(other, ["config", "user.name", "Other"])
  await fs.writeFile(path.join(other, "notes.txt"), "theirs\n")
  git(other, ["add", "notes.txt"])
  git(other, ["commit", "-q", "-m", "remote notes"])
  git(other, ["push", "-q", "origin", "main"])
}

const failPending = (cmd, args, opts) => (args.includes("--cherry-pick") ? { status: 128, stdout: "", stderr: "fatal: bad revision" } : spawnSync(cmd, args, opts))

test("#3731: task_update warns about stale files separately from the new save", async () => {
  const shared = await fixture()
  await conflictWithOrigin(shared)
  const { root } = shared
  git(root, ["fetch", "-q", "origin"])
  const paths = ["notes.txt", "another draft.md"]
  for (const name of paths) await fs.writeFile(path.join(root, name), "a draft\n")
  const blocked = age => updateSyncStatus(root, process.env, { blocked: false, unpushed: 0,
    checkout: { state: "behind", reason: "local_changes", paths, since: new Date(Date.now() - age).toISOString() } })
  blocked(5 * 60_000)
  assert.doesNotMatch((await update(root, { note: "First change." })).desk_note, /out of date/u)
  const { checkout } = blocked(61 * 60_000)
  for (const input of [{ note: "Still working." }, { log: "Recorded progress." }]) {
    const reply = await update(root, input)
    assert.equal(reply.desk_push, "pending")
    assert.match(reply.desk_note, /files .*checkout.*out of date/iu)
    for (const detail of [checkout.since, ...paths]) assert.ok(reply.desk_note.includes(detail), reply.desk_note)
  }
})

test("#3731: a stale checkout and an overdue outgoing save retain separate ages on the same reply", async () => {
  const shared = await fixture()
  const { root } = shared
  await conflictWithOrigin(shared)
  git(root, ["fetch", "-q", "origin"])
  const since = new Date(Date.now() - 70 * 60_000).toISOString()
  const date = new Date(Date.now() - 45 * 60_000).toISOString()
  const env = process.env
  await fs.writeFile(path.join(root, "waiting.md"), "Only here.\n")
  git(root, ["add", "--", "waiting.md"])
  const save = spawnSync("git", ["-C", root, "commit", "-qm", "Unpublished note"], {
    env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, encoding: "utf8",
  })
  assert.equal(save.status, 0, save.stderr)
  const head = git(root, ["rev-parse", "HEAD"])
  recordWaitingSaves({ root, env, commits: [head], head, branch: "main" })
  await fs.writeFile(path.join(root, "notes.txt"), "a draft\n")
  updateSyncStatus(root, env, { checkout: { state: "behind", reason: "local_changes", paths: ["notes.txt"], since } })
  // The reply gives Git 1.5 seconds before it says "unknown". This test is about the age, so it waits for a slow Git.
  const spawnGit = (cmd, args, options) => spawnSync(cmd, args, { ...options, timeout: 120_000 })
  const reply = await update(root, { note: "More progress." }, { spawnGit })
  const full = await desk_status({ deskRoot: root, env })
  const compact = compactStatus(full)
  assert.ok(reply.desk_oldest_unpublished.age_minutes >= 45)
  assert.equal(reply.desk_oldest_unpublished.saved_at, full.sync.oldest_unpublished.saved_at)
  assert.match(reply.desk_note, /oldest save still only on this machine/u)
  assert.ok(compact.notes.some(note => note.includes("oldest save still only on this machine")))
  assert.equal(compact.state, "degraded")
  for (const text of [reply.desk_note, full.sync.checkout_warning, compact.sync]) assert.ok(text.includes(since) && text.includes("notes.txt"), text)
})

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
  assert.match(reply.desk_note, /Fix: run node .*sync-push\.js.* --root /u, "the reply names the recovery command")
})

test("#3846: a file several commits are blocked on is listed once, with when the push failed and that this save is queued", async () => {
  const shared = await fixture()
  const { root } = shared
  await conflictWithOrigin(shared)
  for (const text of ["mine again\n", "mine once more\n"]) {
    await fs.writeFile(path.join(root, "notes.txt"), text)
    git(root, ["commit", "-qam", "more local notes"])
  }
  await runPushWorker({ root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })
  const { at, paths } = readSyncStatus({ root, env: process.env })
  assert.deepEqual(paths, ["notes.txt"])

  const queued = { schedulePush: args => schedulePush({ ...args, spawnWorker() {} }) }
  const reply = await update(root, { note: "Next update." }, queued)
  assert.equal(reply.desk_push, "pending")
  assert.equal(reply.desk_push_failed_at, at)
  assert.equal(reply.desk_note.split("notes.txt").length, 2, reply.desk_note)
  assert.match(reply.desk_note, /^This save is queued: /u)
  assert.ok(reply.desk_note.includes(`the last push failed at ${at} because`), reply.desk_note)
  const { log } = await update(root, { note: "And a log.", log: "Entry." }, queued)
  assert.ok(log.desk_note.includes(at), log.desk_note)

  const full = await desk_status({ deskRoot: root, env: process.env })
  assert.equal(full.sync.failed_at, at)
  const compact = compactStatus(full)
  for (const text of [compact.sync, ...compact.notes.filter(note => note.startsWith("Pushing"))]) assert.ok(text.includes(`last push failed at ${at}`), text)
})

test("#3846: once a push by hand delivers the blocked work, the next answers drop the block", async () => {
  const shared = await fixture()
  const { root } = shared
  await conflictWithOrigin(shared)
  await runPushWorker({ root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })
  git(root, ["pull", "-q", "--rebase", "-X", "theirs", "origin", "main"])
  assert.equal((await update(root, { note: "Still waiting." })).desk_push_blocked, "conflict", "a rebase delivers nothing")

  // The push and the save below must be younger than the block, and Git keeps whole seconds.
  const beforePush = new Date(Date.now() - 1000).toISOString()
  git(root, ["push", "-q", "origin", "main"])
  assert.equal((await desk_status({ deskRoot: root, env: process.env })).sync.blocked, false)
  assert.deepEqual(deskPushNote({ root, note: "Saved.", hasPendingLocal: true }), { desk_note: "Saved." }, "a log that waits to be sent says nothing about the old block")
  updateSyncStatus(root, process.env, { at: beforePush })
  const reply = await update(root, { note: "After the push." })
  assert.equal("desk_push_blocked" in reply, false, reply.desk_note)
  assert.equal(readSyncStatus({ root, env: process.env }).blocked, true, "only the worker clears the record")
})

test("a pending read that fails neither clears an earlier block nor stays silent in the reply", async () => {
  const shared = await fixture()
  await conflictWithOrigin(shared)
  await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })

  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], spawnGit: failPending, fileProblem() {} })
  assert.deepEqual(worker, { result: "blocked", reason: "conflict", unpushed: null }, "an unreadable pending list is not success, and keeps the cause")
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).blocked, true)

  const reply = await update(shared.root, { note: "Again." }, { spawnGit: failPending })
  assert.equal(reply.desk_pushed, false)
  assert.ok(reply.desk_push_blocked, "the retained block is still reported")
  assert.equal(reply.desk_push_blocked, "conflict", "the original cause, not a generic one")
  assert.deepEqual(readSyncStatus({ root: shared.root, env: process.env }).paths, ["notes.txt"])
  assert.match(reply.desk_note, /could not count/u)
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
  assert.equal(reply.desk_push, "blocked")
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

test("a new background push is pending even when the last push failed", async () => {
  const { root } = await fixture()
  updateSyncStatus(root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  const retry = { schedulePush: args => schedulePush({ ...args, spawnWorker() {} }) }
  const reply = await update(root, { note: "Retry.", log: "Retry the worker." }, retry)
  assert.equal(reply.desk_push, "pending")
  assert.equal(reply.desk_pushed, false)
  assert.equal(reply.desk_push_blocked, "auth_failed")
  assert.equal(reply.desk_unpushed, 1)
  assert.equal(reply.log.desk_push, "pending")
  assert.equal(reply.log.desk_push_blocked, "auth_failed")
  assert.equal(reply.log.committer, "background_worker")
  const log = await update(root, { log: "Keep the failed attempt." }, retry)
  assert.equal(log.desk_push, "pending")
  assert.equal(log.desk_push_blocked, "auth_failed")
  assert.equal(log.commit, "queued")
  assert.doesNotMatch(log.desk_note, /Desk committed this/u)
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

test("without a remote, neither an unreadable pending list nor a failed scheduling is reported as a block", async () => {
  const shared = await fixture()
  git(shared.root, ["remote", "remove", "origin"])
  schedulePush({ root: shared.root, spawnWorker() { throw new Error("spawn EAGAIN") } })
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }), null)

  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  const reply = await update(shared.root, { note: "No remote." }, { spawnGit: failPending })
  assert.equal("desk_push_blocked" in reply, false)
})

test("failed count queries are not an absent upstream: the retained block is still reported", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  const unreadable = (cmd, args, opts) => (args.includes("--cherry-pick") || args.includes("--left-right") ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(cmd, args, opts))
  const reply = await update(shared.root, { note: "Counts fail." }, { spawnGit: unreadable })
  assert.equal(reply.desk_push_blocked, "auth_failed")
  assert.match(reply.desk_note, /could not count/u)
})

test("an unreadable status record is reported while commits may be waiting, never the optimistic note", async () => {
  const shared = await fixture()
  const file = syncStatusPath({ root: shared.root, env: process.env })
  mkdirSync(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "{not json")
  const reply = await update(shared.root, { note: "Status unreadable." })
  assert.equal(reply.desk_push_blocked, "status_unreadable")
  assert.equal("desk_unpushed" in reply, false, "a count taken without the delivered record is not stated as definite")
  assert.match(reply.desk_note, /could not confirm it reached the remote.*could not be read.*up to 1 local Desk commit/u)
  assert.doesNotMatch(reply.desk_note, /last push failed/u)
  const uncounted = await update(shared.root, { note: "Neither readable." }, { spawnGit: failPending })
  assert.match(uncounted.desk_note, /could not be counted either/u)
})

test("an unreadable pending list while the upstream has gone is skipped and keeps the earlier block", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  let gone = false
  const spawnGit = (cmd, args, opts) => {
    if (gone && args.includes("config") && args.includes("--get")) return { status: 1, stdout: "", stderr: "" }
    if (args.includes("--cherry-pick")) gone = true
    return failPending(cmd, args, opts)
  }
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, spawnGit, fileProblem() {} })
  assert.deepEqual(worker, { result: "skipped", reason: "upstream_gone" })
  assert.equal(readSyncStatus({ root: shared.root, env: process.env }).reason, "auth_failed")
})

test("an earlier block with no recorded reason is kept as unreadable when the pending list cannot be read", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  updateSyncStatus(shared.root, process.env, { blocked: true, paths: [] })
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], spawnGit: failPending, fileProblem() {} })
  assert.deepEqual(worker, { result: "blocked", reason: "pending_unreadable", unpushed: null })
})

test("an unreadable pending list keeps the recorded cause, paths and error, and a retryable cause is still retried", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  updateSyncStatus(shared.root, process.env, { blocked: true, reason: "unreachable", paths: ["notes.txt"], unpushed: 1, error: "could not resolve host" })
  const waits = []
  const clock = { sleep: (ms) => { waits.push(ms); return Promise.resolve() } }

  const worker = await runPushWorker({ root: shared.root, clock, retryDelaysMs: [7, 9], spawnGit: failPending, fileProblem() {} })

  assert.deepEqual(worker, { result: "blocked", reason: "unreachable", unpushed: null })
  assert.ok(waits.includes(7) && waits.includes(9), "the retry budget ran")
  const status = readSyncStatus({ root: shared.root, env: process.env })
  assert.equal(status.reason, "unreachable")
  assert.equal(status.unpushed, null, "the old count is marked unknown, not kept as current")
  assert.deepEqual(status.paths, ["notes.txt"])
  assert.equal(status.error, "could not resolve host")
})

test("a worker with no PID leaves the log for session start and records the async error", async () => {
  const { root } = await fixture()
  let failed
  const spawnImpl = () => {
    const child = spawn(path.join(root, "missing-worker"), [], { stdio: "ignore" })
    failed = new Promise(resolve => child.once("error", resolve))
    return child
  }
  const reply = await update(root, { log: "Waiting." }, {
    schedulePush: args => schedulePush({ ...args, spawnWorker: worker => defaultSpawnWorker({ ...worker, spawnImpl }) }),
  })
  assert.equal((await failed).code, "ENOENT")
  assert.equal(readSyncStatus({ root, env: process.env }).reason, "push_not_started")
  assert.equal(reply.desk_push, "blocked")
  assert.equal(reply.desk_push_blocked, "push_not_started")
  assert.equal(reply.committer, "next_session_start")
})

test("a spawn without a PID property leaves the log for session start before the EMFILE event", async () => {
  const { root } = await fixture()
  const child = Object.assign(new EventEmitter(), { unref() {} })
  const reply = await update(root, { log: "Waiting." }, {
    schedulePush: args => schedulePush({ ...args, spawnWorker: worker => defaultSpawnWorker({ ...worker, spawnImpl: () => child }) }),
  })
  child.emit("error", new Error("spawn EMFILE"))
  assert.equal(readSyncStatus({ root, env: process.env }).reason, "push_not_started")
  assert.equal(reply.desk_push, "blocked")
  assert.equal(reply.committer, "next_session_start")
})

test("a spawn that fails after scheduling is in the next reply, with the recovery command", async () => {
  const shared = await fixture()
  const child = Object.assign(new EventEmitter(), { pid: process.pid, unref() {} })
  const asynchronous = (args) => schedulePush({ ...args, spawnWorker: (worker) => defaultSpawnWorker({ ...worker, spawnImpl: () => child }) })

  const reply = await update(shared.root, { note: "Spawn will fail." }, { schedulePush: asynchronous })
  assert.equal(reply.desk_push_blocked, undefined, "nothing is known at the moment the reply is made")
  child.emit("error", new Error("spawn EAGAIN"))

  const next = await update(shared.root, { note: "Next." })
  assert.equal(next.desk_push_blocked, "push_not_started")
  assert.equal(next.desk_unpushed, 2)
  assert.match(next.desk_note, /Fix: run node .*sync-push\.js/u)
})

// A state folder outside the temp directory is refused under node:test, so the write returns null without touching it.
const REFUSED_STATE = { ...process.env, XDG_STATE_HOME: path.join(path.parse(os.tmpdir()).root, "desk-2187-refused-state") }

test("a start failure whose status write is refused stays in replies until something is delivered", async () => {
  const shared = await fixture()
  const env = REFUSED_STATE
  const failing = (args) => schedulePush({ ...args, env, spawnWorker() { throw new Error("spawn EAGAIN") } })
  await update(shared.root, { note: "Both fail." }, { env, schedulePush: failing })
  // A second failed start must not restart the age that decides whether a later push cleared it.
  await update(shared.root, { note: "Fails again." }, { env, schedulePush: failing })
  // The next real write schedules again and its child starts; that is not delivery.
  const started = (args) => schedulePush({ ...args, env, spawnWorker() {} })
  const reply = await update(shared.root, { note: "Next." }, { env, schedulePush: started })
  assert.equal(reply.desk_push_blocked, "push_not_started")
  const again = await update(shared.root, { note: "Again." }, { env, schedulePush: started })
  assert.equal(again.desk_push_blocked, "push_not_started", "a new child without delivery does not erase it")

  git(shared.root, ["push", "-q", "origin", "HEAD"])
  const after = deskPushNote({ root: shared.root, env, note: "Delivered." })
  assert.equal("desk_push_blocked" in after, false, "only a delivery clears it")
  assert.equal("desk_push_blocked" in deskPushNote({ root: shared.root, env, note: "Later." }), false)
})

test("a push recorded after an unrecorded start failure clears it even while commits are waiting", async () => {
  const shared = await fixture()
  schedulePush({ root: shared.root, env: REFUSED_STATE, spawnWorker() { throw new Error("spawn EAGAIN") } })
  await update(shared.root, { note: "Waiting." })
  const stillThere = deskPushNote({ root: shared.root, env: REFUSED_STATE, note: "x" })
  assert.equal(stillThere.desk_push_blocked, "push_not_started")

  updateSyncStatus(shared.root, process.env, { blocked: false, last_push_at: new Date(Date.now() + 60000).toISOString() })
  const reply = deskPushNote({ root: shared.root, env: process.env, note: "Pushed since." })
  assert.equal("desk_push_blocked" in reply, false)
  assert.equal("desk_push_blocked" in deskPushNote({ root: shared.root, env: REFUSED_STATE, note: "Gone." }), false, "the entry was dropped")
})

test("a preflight that cannot read the counts is recorded by the worker and in the next reply, not skipped", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "a.txt"), "a\n")
  git(shared.root, ["add", "a.txt"])
  git(shared.root, ["commit", "-q", "-m", "a"])
  const unreadable = (cmd, args, opts) => (args.includes("--cherry-pick") || args.includes("--left-right") ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(cmd, args, opts))
  const worker = await runPushWorker({ root: shared.root, clock: instantClock, retryDelaysMs: [], spawnGit: unreadable, fileProblem() {} })
  assert.equal(worker.reason, "pending_unreadable")
  const reply = await update(shared.root, { note: "Next." }, { spawnGit: unreadable })
  assert.equal(reply.desk_push_blocked, "pending_unreadable")
  assert.match(reply.desk_note, /could not confirm it reached the remote/u)
  assert.doesNotMatch(reply.desk_note, /last push failed/u, "only verification failed, not a push")
  assert.match(reply.desk_note, /could not be counted/u)
  const readable = await update(shared.root, { note: "Readable now." })
  assert.equal(readable.desk_push_blocked, "pending_unreadable")
  assert.match(readable.desk_note, /up to \d+ local Desk commit/u)
})

test("#2187: log-only task_update surfaces retained push blocks, failed scheduling, and unreadable status", async () => {
  // 1. Diverged clone with retained conflict block.
  const diverged = await fixture()
  await conflictWithOrigin(diverged)
  const worker = await runPushWorker({ root: diverged.root, clock: instantClock, retryDelaysMs: [], fileProblem() {} })
  assert.equal(worker.result, "blocked")
  const blockedLog = await update(diverged.root, { log: "Entry while diverged." })
  assert.equal(blockedLog.status, "logged")
  assert.equal(blockedLog.desk_push_blocked, "conflict")
  assert.ok(blockedLog.desk_unpushed >= 1)
  assert.match(blockedLog.desk_note, /not on the remote yet/u)
  assert.match(blockedLog.desk_note, /Fix: run node .*sync-push\.js/u)

  // 2. Clean clone with 0 commits ahead where log scheduling fails synchronously (push_not_started).
  const failedStart = await fixture()
  const failing = (args) => schedulePush({ ...args, spawnWorker() { throw new Error("spawn EAGAIN") } })
  const unstartedLog = await update(failedStart.root, { log: "Entry whose worker failed to start." }, { schedulePush: failing })
  assert.equal(unstartedLog.status, "logged")
  assert.equal(unstartedLog.desk_push_blocked, "push_not_started")
  assert.equal(unstartedLog.committer, "next_session_start")
  const retry = await update(failedStart.root, { log: "Retry the worker." }, { schedulePush: args => schedulePush({ ...args, spawnWorker() {} }) })
  assert.equal(retry.desk_push_blocked, "push_not_started")
  assert.equal(retry.desk_push, "pending")
  assert.equal(retry.committer, "background_worker")
  assert.equal("desk_unpushed" in unstartedLog, false, "0 committed unpushed commits is not reported as a misleading zero")
  assert.match(unstartedLog.desk_note, /local Desk changes are only on this machine/u)
  assert.match(unstartedLog.desk_note, /Fix: run node .*sync-push\.js/u)

  // 3. Clean clone with 0 commits ahead where status.json is unreadable.
  const corrupt = await fixture()
  const file = syncStatusPath({ root: corrupt.root, env: process.env })
  mkdirSync(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "{not json")
  const corruptLog = await update(corrupt.root, { log: "Entry with unreadable status." })
  assert.equal(corruptLog.status, "logged")
  assert.equal(corruptLog.desk_push_blocked, "status_unreadable")
  assert.equal("desk_unpushed" in corruptLog, false)
  assert.match(corruptLog.desk_note, /local Desk changes are waiting on this machine/u)
})
