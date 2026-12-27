// A save or log entry whose commit was cut off is tried again until it lands, never holds the checkout behind, and is named while it waits (#3731).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commit, git, instantClock, mkShared, write } from "./_sync_delivery.js"
import { mkTempRoot } from "../_temp_roots.js"
import { logHeader, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { markLogsPending, retrySaves, runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { finishWaitingSaves, hasWaitingSaves, patientGit, savesStillWaiting } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitFailure } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { CAPTURE_DIR, waitingCaptures } from "../../../../../plugins/desk/mcp/src/util/capture-record.js"

const LOG = "tasks/ship/log.md"
const CARD = "tasks/ship/task.md"
const cutOff = () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) })
// The real Git, except that it is cut off at `verb`: `times` times, or always.
const cutAt = (verb, times = Infinity) => {
  let cut = 0
  return Object.assign((cmd, args, opts) => (args.includes(verb) && cut++ < times ? cutOff() : spawnSync(cmd, args, opts)), { count: () => cut })
}

async function desk() {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-waiting-state-")
  const shared = await mkShared()
  await commit(shared.elsewhere, CARD, "card\n", "seed task")
  await commit(shared.elsewhere, LOG, `${logHeader("tasks", "ship")}\n## 2026-12-27 10:00\n\nfirst\n`, "seed log")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])
  return { ...shared, root: shared.desk }
}

// What `task_update`'s `log` does: record the entry, append it, mark it.
function deskWrites(root, text, { mark = true } = {}) {
  const entry = `\n## 2026-12-27 18:21\n\n${text}\n`
  assert.ok(recordLogEntry(root, LOG, [entry]))
  appendFileSync(path.join(root, LOG), entry)
  if (mark) markLogsPending({ root, env: process.env })
}

async function entryFromElsewhere({ elsewhere }, text) {
  await commit(elsewhere, LOG, `${readFileSync(path.join(elsewhere, LOG), "utf8")}\n## 2026-12-27 18:00\n\n${text}\n`, "their entry")
  git(elsewhere, ["push", "-q", "origin", "main"])
}

const worker = (root, extra = {}) => runPushWorker({ root, env: process.env, clock: instantClock, fileProblem: () => {}, ...extra })
const pull = (root, scheduled = []) => syncWorkspace({ root, env: process.env, scheduleDelivery: (options) => { scheduled.push(options); return "pending" } })

function level({ root }, ...texts) {
  git(root, ["fetch", "-q", "origin"])
  assert.equal(git(root, ["rev-parse", "HEAD"]), git(root, ["rev-parse", "origin/main"]), "the checkout is level with main")
  assert.equal(git(root, ["status", "--porcelain"]), "")
  const log = readFileSync(path.join(root, LOG), "utf8")
  for (const text of texts) assert.equal(log.split(`\n${text}\n`).length, 2, `${text} is there once`)
}

test("a log commit that times out is made again by the same worker, and the checkout ends level with main with both sides' entries", async () => {
  const shared = await desk()
  deskWrites(shared.root, "ours")
  await entryFromElsewhere(shared, "theirs")
  const waits = []
  const spawnGit = cutAt("commit-tree", 1)
  await worker(shared.root, { spawnGit, retryDelaysMs: [2000], clock: { sleep: async (ms) => { waits.push(ms) } } })
  assert.ok(spawnGit.count() >= 2, "Git was cut off, then asked again")
  level(shared, "first", "ours", "theirs")
})

test("a worker stops after its last try and leaves the entry waiting for the next one", async () => {
  const shared = await desk()
  deskWrites(shared.root, "ours")
  const spawnGit = cutAt("commit-tree")
  await worker(shared.root, { spawnGit, retryDelaysMs: [1, 1] })
  assert.equal(spawnGit.count(), 3)
  assert.match(git(shared.root, ["status", "--porcelain"]), /log\.md/u)
  await worker(shared.root)
  level(shared, "ours")
})

test("a log that cannot be staged gets one more look, not every retry", async () => {
  const shared = await desk()
  deskWrites(shared.root, "ours")
  const spawnGit = cutAt("update-index")
  await worker(shared.root, { spawnGit, retryDelaysMs: [1, 1, 1] })
  assert.equal(spawnGit.count(), 2)
})

test("a pull stopped only by Desk's own entries commits them, and the delivery joins them with main's", async () => {
  const shared = await desk()
  await pull(shared.root)
  // Nothing marked this entry, so the pull does not look for it until it is in the way.
  deskWrites(shared.root, "ours", { mark: false })
  await entryFromElsewhere(shared, "theirs")
  git(shared.root, ["fetch", "-q", "origin"])
  const result = await pull(shared.root)
  assert.equal(result.state, "synced")
  assert.equal(result.unpushed.count, 1)
  await worker(shared.root)
  level(shared, "first", "ours", "theirs")
})

test("a pull that cannot commit the entries leaves them to the worker, on a desk without a remote too", async () => {
  const shared = await desk()
  mkdirSync(path.join(shared.root, ".git/hooks"), { recursive: true })
  writeFileSync(path.join(shared.root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  deskWrites(shared.root, "ours")
  await entryFromElsewhere(shared, "theirs")
  const scheduled = []
  const result = await pull(shared.root, scheduled)
  assert.equal(result.cause, "local_changes")
  assert.equal(scheduled.length, 1)
  git(shared.root, ["remote", "remove", "origin"])
  assert.equal((await pull(shared.root, scheduled)).nothingToSync, "no_remote")
  assert.equal(scheduled.length, 2)
  process.env.DESK_PUBLICATION = "deferred"
  try {
    await pull(shared.root, scheduled)
  } finally {
    delete process.env.DESK_PUBLICATION
  }
  assert.equal(scheduled.length, 2, "a session that publishes nothing starts no worker")
})

// A save of the card that Git cut off: staged, not committed, and recorded.
async function savedCutOff(root, text = "saved\n") {
  await write(root, CARD, text)
  const result = await desk_save({ deskRoot: root, input: { paths: [CARD], message: "Save the card" }, spawnGit: cutAt("commit"), schedulePush: () => assert.fail("nothing to push") })
  assert.equal(result.commit.status, "failed", JSON.stringify(result))
  return result
}

test("a save Git cut off says what it holds up, is named by desk_status, and is finished by the next worker", async () => {
  const shared = await desk()
  const result = await savedCutOff(shared.root)
  assert.match(result.commit.meanwhile, /tries this commit again.*desk_status names these files.*whole checkout stops taking in newer changes/su)
  assert.equal(hasWaitingSaves({ root: shared.root }), true)

  const retried = []
  const status = await desk_status({ deskRoot: shared.root, statusContext: { retrySaves: (options) => retried.push(options.root) } })
  assert.deepEqual(status.waiting_saves.map((save) => save.path), [CARD])
  assert.deepEqual(retried, [shared.root])
  // Without a stand-in, it is the real start, which does nothing in a test run.
  assert.deepEqual((await desk_status({ deskRoot: shared.root })).waiting_saves, status.waiting_saves)
  const note = compactStatus({ status: "ok", state: "ready", ...status }).notes.find((line) => line.includes(CARD))
  assert.match(note, /has not been able to commit them yet/u)

  await commit(shared.elsewhere, "notes/remote.md", "remote\n", "their change")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await worker(shared.root, { spawnGit: cutAt("commit-tree", 1), retryDelaysMs: [1, 1] })
  level(shared)
  assert.equal(readFileSync(path.join(shared.root, CARD), "utf8"), "saved\n")
  assert.equal(git(shared.root, ["log", "--format=%s", "-1", "--", CARD]).trim(), "Save the card")
  assert.equal(hasWaitingSaves({ root: shared.root }), false)
  assert.equal((await desk_status({ deskRoot: shared.root })).waiting_saves, undefined)
  // The agent may still be following the route it was given: its read-back says the change is committed.
  const [check] = result.commit.route_around.steps
  assert.equal(JSON.parse(spawnSync(check.argv[0], check.argv.slice(1), { encoding: "utf8" }).stdout).state, "committed")
})

test("a save cut off where Desk publishes through a pull request promises no retry, and the worker leaves it for the route", async () => {
  const shared = await desk()
  const { root } = shared
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["switch", "-q", "-c", "feature"])
  const linked = `${root}-linked`
  git(root, ["worktree", "add", "-q", "-b", "linked", linked, "main"])
  for (const checkout of [root, linked]) {
    const before = git(checkout, ["rev-parse", "HEAD"])
    await write(checkout, CARD, "saved\n")
    git(checkout, ["add", CARD])
    const capture = { before: before.trim(), branch: checkout === root ? "feature" : "linked", expected: [`100644 ${git(checkout, ["rev-parse", `:${CARD}`]).trim()}\t${CARD}`] }
    const commit = commitFailure({ root: checkout, paths: [CARD], message: "Save the card", committed: { ok: false, stderr: "timeout", readback: "absent", capture } })
    assert.equal(commit.status, "failed")
    assert.equal(commit.meanwhile, undefined, checkout)
    assert.equal(hasWaitingSaves({ root: checkout }), true)
    await worker(checkout)
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), before, "nothing is committed where it would never reach main")
    assert.equal(hasWaitingSaves({ root: checkout }), true)
  }
})

test("a save that cannot be read is tried again, one that a later save took along is settled, and one somebody changed is left alone", async () => {
  const { root } = await desk()
  const env = process.env
  await savedCutOff(root)
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: cutAt("symbolic-ref") }), true)

  // Somebody staged another version: it stays theirs, and still counts as waiting.
  await write(root, CARD, "somebody else\n")
  git(root, ["add", CARD])
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: spawnSync }), false)
  assert.equal(git(root, ["show", `:${CARD}`]), "somebody else\n")
  assert.equal(hasWaitingSaves({ root }), true)
  assert.deepEqual(savesStillWaiting({ root, env, spawnGit: cutOff }).map((save) => save.path), [CARD], "a Git that cannot answer hides nothing")

  git(root, ["commit", "-qm", "their save"])
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: spawnSync }), false)
  assert.equal(hasWaitingSaves({ root }), false)
})

test("records are read oldest first, for this desk only, and a damaged one is passed over", async () => {
  const { root } = await desk()
  await savedCutOff(root, "one\n")
  const stateDir = resolveDeskStateDir({ env: process.env })
  const folder = path.join(stateDir, CAPTURE_DIR)
  const [name] = readdirSync(folder)
  const record = JSON.parse(readFileSync(path.join(folder, name), "utf8"))
  const id = record.id.replace(/^.{8}/u, "00000000")
  // An older Desk wrote no desk_root.
  writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({ ...record, id, desk_root: undefined, created: "2026-12-26T00:00:00.000Z" }))
  writeFileSync(path.join(folder, "damaged.json"), "{")
  assert.deepEqual(waitingCaptures({ stateDir, deskRoot: root }).map((entry) => entry.id), [id, record.id])
  assert.deepEqual(waitingCaptures({ stateDir, deskRoot: "/elsewhere" }), [])
  assert.deepEqual(savesStillWaiting({ root, env: process.env }), [{ path: CARD, since: "2026-12-26T00:00:00.000Z" }])
})

test("an entry is named once it is overdue, until it is committed, and a folder that is no checkout has none", async () => {
  const { root } = await desk()
  const env = process.env
  const now = Date.now() + 120_000
  assert.deepEqual(savesStillWaiting({ root, env, now }), [])
  deskWrites(root, "ours")
  assert.deepEqual(savesStillWaiting({ root, env }), [], "the worker has not had its minute yet")
  assert.deepEqual(savesStillWaiting({ root, env, now }).map((save) => save.path), [LOG])
  git(root, ["commit", "-qam", "somebody commits it"])
  assert.deepEqual(savesStillWaiting({ root, env, now }), [])
  assert.deepEqual(savesStillWaiting({ root: await mkTempRoot("desk-waiting-plain-"), env, now }), [])
  assert.deepEqual(savesStillWaiting({ root: path.join(root, "missing"), env, now }), [])
})

test("the note names five files and counts the rest", () => {
  const waiting_saves = Array.from({ length: 7 }, (_, i) => ({ path: `t/${i}/log.md`, since: "2026-12-27T17:55:00.000Z" }))
  const [note] = compactStatus({ status: "ok", state: "ready", root: { path: "/d" }, waiting_saves }).notes
  assert.match(note, /t\/4\/log\.md \(since 2026-12-27T17:55:00\.000Z\) and 2 more\./u)
  assert.doesNotMatch(note, /t\/5/u)
})

test("the worker is started for a waiting save, never by a test run, and gives Git at least a minute", () => {
  const started = []
  retrySaves({ root: "/d", env: { NODE_TEST_CONTEXT: "child" }, schedule: () => assert.fail("not from a test run") })
  retrySaves({ root: "/d", env: {}, schedule: (options) => started.push(options.root) })
  assert.deepEqual(started, ["/d"])
  const limits = []
  const git = patientGit((command, args, options) => limits.push(options.timeout))
  git("git", [], { timeout: 10_000 })
  git("git", [], { timeout: 600_000 })
  assert.deepEqual(limits, [60_000, 600_000])
  assert.equal(patientGit(spawnSync).real, spawnSync)
  assert.equal(patientGit(patientGit(spawnSync)).real, spawnSync)
})
