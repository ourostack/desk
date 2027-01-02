// A save or log entry whose commit was cut off is tried again until it lands, never holds the checkout behind, and is named while it waits (#3731).

import { strict as assert } from "node:assert"
import childProcess, { spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commit, git, instantClock, mkShared, write } from "./_sync_delivery.js"
import { hookOn } from "./_hook_refused.js"
import { removeTreeSync } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { sessionClosed } from "./_session_closed.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { logHeader, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { blockDeliveredAsync, markLogsPending, readSyncStatus, retrySaves, runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { finishWaitingSaves, hasWaitingSaves, patientGit, savesStillWaiting } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { callTool, logConflictFields, savesStillWaiting as savesFromServer, waitForStatusInspection } from "../../../../../plugins/desk/mcp/src/server.js"
import { createSaveReceipt } from "../../../../../plugins/desk/mcp/src/runtime/save-receipt.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitFailure } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { finishCommit } from "../../../../../plugins/desk/mcp/src/util/finish-commit.js"
import { grownLogs } from "../../../../../plugins/desk/mcp/src/util/log-growth.js"
import { CAPTURE_DIR, waitingCaptures } from "../../../../../plugins/desk/mcp/src/util/capture-record.js"

// The tests, given to `test` one by one: a Windows machine needs them in several files (waiting_saves_part1.test.js and on).
export function tests(test) {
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

const writes = {
  desk_save: { message: "Save notes", files: [{ path: "notes/shared.md", content: "new text\n" }] },
  task_update: { track: "tasks", slug: "ship", note: "new text" },
}

async function writeThroughMcp(root, name, input = writes[name], extra = {}) {
  const reply = await callTool({ deskRoot: root, name, input, ...extra })
  assert.ok(!reply.isError, reply.content[0].text)
  return JSON.parse(reply.content[0].text)
}

// Use the production private-index path. Supplying a different spawnGit to the tool selects ordinary `git commit`.
async function interrupted(t, root, name, verb, input, times = 1, extra = {}) {
  const real = spawnSync
  let cuts = 0
  let built
  const previous = process.env.GIT_ICASE_PATHSPECS
  process.env.GIT_ICASE_PATHSPECS = "0" // Make Git itself read the new tree instead of Desk's loose-object reader.
  const spy = t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (cmd === "git" && args[2] === verb && (verb !== "ls-tree" || args.includes(built)) && cuts < times) {
      cuts++
      return cutOff()
    }
    const result = real(cmd, args, opts)
    if (cmd === "git" && args[2] === "mktree") built = result.stdout.trim()
    return result
  })
  syncBuiltinESMExports()
  try {
    const reply = await writeThroughMcp(root, name, input, extra)
    assert.equal(cuts, times, JSON.stringify(reply))
    return reply
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    if (previous === undefined) delete process.env.GIT_ICASE_PATHSPECS
    else process.env.GIT_ICASE_PATHSPECS = previous
  }
}

for (const name of Object.keys(writes)) {
  for (const verb of ["ls-tree", "commit-tree"]) test(`#4811: ${name} queues a single ${verb} timeout and the change lands once`, async t => {
    const { root } = await desk()
    const before = git(root, ["rev-parse", "HEAD"]).trim()
    const file = name === "task_update" ? CARD : "notes/shared.md"
    const reply = await interrupted(t, root, name, verb)
    assert.equal(reply.status, "commit_queued", JSON.stringify(reply))
    assert.equal(reply.commit.status, "queued")
    assert.match(reply.next, /local.*commit.*desk_status/iu)
    assert.doesNotMatch(JSON.stringify(reply), /route_around|commit_failed|does not match|desk_commit|desk_pushed/u)
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), before)
    assert.deepEqual(named(root), [file])
    const status = await desk_status({ deskRoot: root })
    assert.doesNotMatch(compactStatus({ state: "ready", ...status }).notes.join(" "), /call desk_save/iu)
    await worker(root)
    await worker(root)
    assert.equal(git(root, ["rev-list", "--count", `${before}..HEAD`]).trim(), "1")
    assert.equal(onMain(root, file).split("new text").length, 2)
    assert.deepEqual(named(root), [])
  })

  for (const retried of [false, true]) test(`${name} sent again after its commit was queued ${retried ? "and landed" : "and still waits"} writes its text once`, async t => {
    const { root } = await desk()
    const before = git(root, ["rev-parse", "HEAD"]).trim()
    const file = name === "task_update" ? CARD : "notes/shared.md"
    const stateDir = await mkTempRoot("desk-queued-receipt-")
    // One send of the same call through its save record, as a session makes it.
    const sent = async (write) => {
      const saveReceipt = createSaveReceipt({ tool: name, stateDir, input: writes[name] })
      await saveReceipt.find({ deskRoot: root, person: null })
      const reply = await write({ saveReceipt })
      // The session ends a desk_save's record; a task_update ends its own.
      if (name === "desk_save") saveReceipt.ended({ complete: !reply.status.startsWith("commit_") })
      saveReceipt.heard(true)
      return reply
    }
    assert.equal((await sent((extra) => interrupted(t, root, name, "commit-tree", undefined, 1, extra))).status, "commit_queued")
    if (retried) await worker(root)
    const again = await sent((extra) => writeThroughMcp(root, name, undefined, extra))
    assert.doesNotMatch(again.status, /^(?:commit_|unfinished)/u, JSON.stringify(again))
    await worker(root)
    assert.equal(git(root, ["rev-list", "--count", `${before}..HEAD`]).trim(), "1")
    assert.equal(onMain(root, file).split("new text").length, 2)
    assert.deepEqual(named(root), [])
  })

  test(`#4811: ${name} reports a permanent Git refusal even if its text says timeout`, async () => {
    const { root } = await desk()
    const before = git(root, ["rev-parse", "HEAD"])
    mkdirSync(path.join(root, ".git/hooks"), { recursive: true })
    writeFileSync(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\necho 'ETIMEDOUT: timeout policy refused' >&2\nexit 1\n", { mode: 0o755 })
    const reply = await writeThroughMcp(root, name)
    assert.equal(reply.status, "commit_failed", JSON.stringify(reply))
    assert.match(reply.commit.reason, /timeout policy refused/u)
    assert.ok(reply.commit.route_around.steps.length)
    await worker(root)
    assert.equal(git(root, ["rev-parse", "HEAD"]), before)
  })
}

test("#4811: a queued status change keeps the track row in the same commit", async t => {
  const { root } = await desk()
  await commit(root, "tasks/track.md", "## Tasks\n\n| Slug | State |\n|---|---|\n| ship | drafting |\n", "track")
  await commit(root, CARD, "---\ntitle: Ship\nstatus: drafting\n---\n\n# Ship\n", "card")
  const input = { track: "tasks", slug: "ship", status: "processing" }
  const reply = await interrupted(t, root, "task_update", "commit", input, 2)
  assert.equal(reply.status, "commit_queued", JSON.stringify(reply))
  assert.deepEqual(named(root), [CARD, "tasks/track.md"])
  await worker(root)
  assert.match(onMain(root, CARD), /status: processing/u)
  assert.match(onMain(root, "tasks/track.md"), /ship \| processing/u)
  assert.equal(git(root, ["log", "-1", "--format=%H", "--", CARD]), git(root, ["log", "-1", "--format=%H", "--", "tasks/track.md"]))
})

test("#4811: a queued mixed save names the files left out", async t => {
  const { root } = await desk()
  appendFileSync(path.join(root, ".git/info/exclude"), "\nignored.log\n")
  await write(root, "ignored.log", "ignore\n")
  await write(root, "notes/shared.md", "save\n")
  const input = { paths: ["notes/shared.md", CARD, "ignored.log", "missing.md"], message: "mixed" }
  const reply = await interrupted(t, root, "desk_save", "commit-tree", input)
  assert.equal(reply.status, "commit_queued")
  assert.deepEqual(reply.unchanged_paths, [CARD])
  assert.deepEqual(reply.unsaved_paths, [{ path: "ignored.log", reason: "ignored" }, { path: "missing.md", reason: "not_in_git" }])
  assert.deepEqual(named(root), ["notes/shared.md"])
})

test("#4811: a pre-commit timeout leaves a queued retry, unlike a refusal", async t => {
  const { root } = await desk()
  mkdirSync(path.join(root, ".git/hooks"), { recursive: true })
  writeFileSync(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const reply = await interrupted(t, root, "task_update", "hook")
  assert.equal(reply.status, "commit_queued", JSON.stringify(reply))
  await worker(root)
  assert.equal(onMain(root, CARD).split("new text").length, 2)
})

test("#4811: timed-out pushes get longer and only a confirmed push clears the block", async () => {
  const { root } = await desk()
  await commit(root, "notes/shared.md", "waiting\n", "local")
  const limits = []
  const pushTimeout = (cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    limits.push(opts.timeout)
    return { ...cutOff(), status: 0, signal: null }
  }
  const result = await worker(root, { spawnGit: pushTimeout, retryDelaysMs: [1, 1] })
  assert.equal(result.reason, "deadline")
  const status = await desk_status({ deskRoot: root })
  assert.equal(status.sync.unpushed, 1)
  assert.equal(limits.length, 3)
  assert.ok(limits[1] > limits[0] && limits[2] === limits[1], JSON.stringify(limits))
  assert.equal(status.sync.reason, "deadline")
  assert.notEqual(onMain(root, "notes/shared.md"), "waiting\n")
  git(root, ["remote", "set-head", "origin", "-d"])
  const switchDuringPush = (cmd, args, opts) => {
    if (args.includes("push")) {
      git(root, ["switch", "-q", "-c", "another", "origin/main"])
      git(root, ["branch", "--set-upstream-to=origin/main"])
    }
    return pushTimeout(cmd, args, opts)
  }
  await worker(root, { spawnGit: switchDuringPush, retryDelaysMs: [] })
  assert.equal(readSyncStatus({ root, env: process.env }).unpushed, null, "the other branch's zero is not a count of this push")
  assert.equal((await desk_status({ deskRoot: root })).sync.blocked, true, "a level branch does not prove the original push")
  git(root, ["switch", "-q", "main"])
  const accepted = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    return args.includes("push") ? { ...result, error: cutOff().error } : result
  }
  const delivered = await worker(root, { spawnGit: accepted, retryDelaysMs: [] })
  assert.notEqual(delivered.result, "blocked")
  assert.equal(onMain(root, "notes/shared.md"), "waiting\n")
  assert.equal((await desk_status({ deskRoot: root })).sync.blocked, false)
})

test("#4811: a push from the private copy inherits the longer retry limit", async () => {
  const { desk: root } = await mkShared()
  await commit(root, "notes/whole.md", "publish\n", "local")
  await write(root, "notes/shared.md", "half-written\n")
  const hook = await hookOn(root, "grep -q half-written notes/shared.md && exit 1\nexit 0")
  const limits = []
  const pushes = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) pushes.push([args[1] === root, args.includes("--dry-run")])
    if (!args.includes("push") || args.includes("--dry-run") || args[1] === root) return spawnSync(cmd, args, opts)
    limits.push(opts.timeout)
    return cutOff()
  }
  const result = await worker(root, { spawnGit, retryDelaysMs: [1] })
  assert.equal(limits.length, 2, JSON.stringify({ result, pushes, runs: hook.runs() }))
  assert.ok(limits[1] > limits[0], JSON.stringify(limits))
})

test("#4811: the worker extends fetch retries on a custom tracking ref too", async () => {
  const { root } = await desk()
  git(root, ["config", "core.logAllRefUpdates", "always"])
  git(root, ["config", "remote.origin.fetch", "+refs/heads/*:refs/custom/origin/*"])
  git(root, ["fetch", "-q", "origin"])
  git(root, ["update-ref", "-d", "refs/remotes/origin/main"])
  await commit(root, "notes/shared.md", "waiting\n", "custom target")
  const limits = []
  const spawnGit = (cmd, args, opts) => {
    if (!args.includes("fetch")) return spawnSync(cmd, args, opts)
    limits.push(opts.timeout)
    return cutOff()
  }
  const result = await worker(root, { spawnGit, retryDelaysMs: [1, 1] })
  assert.equal(result.reason, "deadline")
  assert.ok(limits[1] > limits[0], JSON.stringify(limits))
  const switchDuringPush = (cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    git(root, ["switch", "--no-track", "-qc", "other", "refs/custom/origin/main"])
    return cutOff()
  }
  await worker(root, { spawnGit: switchDuringPush, retryDelaysMs: [] })
  assert.equal(readSyncStatus({ root, env: process.env }).unpushed, null)
  assert.equal(await blockDeliveredAsync({ root, recorded: readSyncStatus({ root, env: process.env }) }), false, "no upstream on this branch")
  git(root, ["switch", "-q", "main"])
  assert.equal((await desk_status({ deskRoot: root })).sync.blocked, true)
  git(root, ["push", "-q", "origin", "main"])
  assert.equal((await desk_status({ deskRoot: root })).sync.blocked, false)
  await commit(root, "notes/later.md", "later\n", "new save")
  const recorded = { ...readSyncStatus({ root, env: process.env }), at: "2020-01-01T00:00:00Z" }
  assert.equal(await blockDeliveredAsync({ root, recorded }), true, "only the custom tracking ref's push explains the new local save")
})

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

// A session on `root` with the real tools. While `slow.on` is set, its status detail never arrives, as on a busy machine.
async function sessionOn(t, root, slow, { worktree, verified = () => {} } = {}) {
  const base = await mkTempRoot("desk-waiting-session-")
  const slowCall = (request) => (slow.on && request.name === "desk_status" ? new Promise(() => {}) : callTool(request))
  const session = createDeskSession({
    args: { person: null }, env: process.env, deskStateDir: path.join(base, "state"), readinessStateHome: path.join(base, "readiness"),
    resolveInputs: async () => (await verified(), { root: { root, source: "explicit-root", ...(worktree ? { worktree } : {}) }, activation: { activationStatus: null,
      readinessPolicy: { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }, stateBranch: null } }),
    loadRuntime: async () => ({ runtimeServer: { callTool: slowCall, logConflictFields, savesStillWaiting: savesFromServer, waitForStatusInspection, createSearchEngine: () => ({ warm() {}, searchStatus: () => ({ state: "idle" }), async close() {} }) }, runtimeStatus: { state: "ready" } }),
  })
  const keepAlive = setInterval(() => {}, 1000)
  t.after(async () => {
    clearInterval(keepAlive)
    await sessionClosed({ session })
  })
  await session.admission.refresh()
  return async (detail = true) => JSON.parse((await session.callTool({ name: "desk_status", input: { detail } })).content[0].text)
}

test("the first desk_status after a cut-off save names it, though the rest of the detail is still being read", async (t) => {
  const { root } = await desk()
  const status = await sessionOn(t, root, { on: true })
  await savedCutOff(root)
  const first = await status()
  assert.equal(first.detail_pending, true)
  assert.deepEqual(first.waiting_saves?.map((save) => save.path), [CARD])
  assert.ok((await status(false)).notes.some((note) => note.includes(CARD)), "the short answer says it too")
})

test("a session in a linked worktree names no waiting saves, in its first answer either", async (t) => {
  const { root } = await desk()
  const status = await sessionOn(t, root, { on: true }, { worktree: { path: root, branch: "topic", detached: false } })
  await savedCutOff(root)
  const first = await status()
  assert.equal(first.detail_pending, true)
  assert.equal(first.waiting_saves, undefined)
})

test("a desk_status that answers from an earlier detail names a save made since, and drops it once it lands", async (t) => {
  const shared = await desk()
  const slow = { on: false }
  const status = await sessionOn(t, shared.root, slow)
  // Read a detail in full before anything waits, so there is an earlier one to answer from.
  await t.waitFor(async () => assert.equal((await status()).detail_pending, undefined), { timeout: 60_000, interval: 50 })
  slow.on = true
  await savedCutOff(shared.root)
  const cached = await t.waitFor(async () => {
    const answer = await status()
    assert.match(answer.status_detail ?? "", /still running|did not answer/u)
    return answer
  }, { timeout: 60_000, interval: 50 })
  assert.equal(typeof cached.status_detail_from, "string")
  assert.deepEqual(cached.waiting_saves?.map((save) => save.path), [CARD])

  await worker(shared.root)
  assert.equal((await status()).waiting_saves, undefined)
})

test("a detail that named a save is not repeated once the save has landed", async (t) => {
  const shared = await desk()
  const slow = { on: false }
  await savedCutOff(shared.root)
  const status = await sessionOn(t, shared.root, slow)
  await t.waitFor(async () => {
    const answer = await status()
    assert.equal(answer.detail_pending, undefined)
    assert.deepEqual(answer.waiting_saves?.map((save) => save.path), [CARD])
  }, { timeout: 60_000, interval: 50 })
  slow.on = true
  await worker(shared.root)
  const later = await status()
  assert.equal(typeof later.status_detail_from, "string")
  assert.equal(later.waiting_saves, undefined)
})

test("while the desk is verified again, desk_status names a save made since its earlier detail, and drops it once it lands", async (t) => {
  const shared = await desk()
  const slow = { on: false }
  const verifying = Promise.withResolvers()
  let held = false
  const status = await sessionOn(t, shared.root, slow, { verified: () => (held ? verifying.promise : undefined) })
  await t.waitFor(async () => assert.equal((await status()).detail_pending, undefined), { timeout: 60_000, interval: 50 })
  slow.on = true
  held = true
  await savedCutOff(shared.root)
  const first = await status()
  assert.match(first.status_detail, /Destination verification is pending/u)
  assert.deepEqual(first.waiting_saves?.map((save) => save.path), [CARD])
  await worker(shared.root)
  const landed = await status()
  assert.match(landed.status_detail, /Destination verification is pending/u)
  assert.equal(landed.waiting_saves, undefined)
  verifying.resolve()
})

test("running out of time in the middle of a check hides no log entry and keeps Desk's record of it", async () => {
  const { root } = await desk()
  const fresh = "tasks/new/log.md"
  const entry = "\n## 2026-12-27 18:21\n\nours\n"
  mkdirSync(path.join(root, "tasks/new"), { recursive: true })
  assert.ok(recordLogEntry(root, fresh, [entry]))
  writeFileSync(path.join(root, fresh), entry)
  const folder = path.join(root, ".git/desk-log-entries")
  const [name] = readdirSync(folder)
  const record = JSON.parse(readFileSync(path.join(folder, name), "utf8"))
  writeFileSync(path.join(folder, name), JSON.stringify({ ...record, at: Date.now() - 25 * 60 * 60_000 }))
  const asked = []
  const spawnGit = (command, args, options) => {
    asked.push(args)
    const answer = spawnSync(command, args, options)
    // The log isn't in HEAD, and the time runs out just before Git is asked whether it is ignored.
    if (args.includes("ls-tree") && args.at(-1) === fresh) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
    return answer
  }
  assert.deepEqual(savesStillWaiting({ root, env: process.env, spawnGit, budgetMs: 2000 }).map((save) => save.path), [fresh])
  assert.equal(asked.some((args) => args.includes("check-ignore")), false)
  assert.deepEqual(readdirSync(folder), [name])
})

test("with a time limit, a Git that has used it up is not asked again, and the saves it was not asked about are named", async () => {
  const { root } = await desk()
  await savedCutOff(root)
  const limits = []
  const spawnGit = (command, args, options) => {
    limits.push(options.timeout)
    return cutOff()
  }
  assert.deepEqual(savesStillWaiting({ root, env: process.env, spawnGit, budgetMs: 2000 }).map((save) => save.path), [CARD])
  assert.equal(limits.length, 1)
  assert.ok(limits[0] >= 1 && limits[0] <= 2000, `${limits[0]}`)
  assert.deepEqual(savesStillWaiting({ root, env: process.env, spawnGit: () => assert.fail("no time left to ask Git"), budgetMs: 0 }).map((save) => save.path), [CARD])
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

test("a save that cannot be read is tried again, and one whose files somebody staged again is theirs", async () => {
  const { root } = await desk()
  const env = process.env
  await savedCutOff(root)
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: cutAt("symbolic-ref") }), true)

  assert.deepEqual(savesStillWaiting({ root, env, spawnGit: cutOff }).map((save) => save.path), [CARD], "a Git that cannot answer hides nothing")

  await write(root, CARD, "somebody else\n")
  git(root, ["add", CARD])
  assert.deepEqual(savesStillWaiting({ root, env }), [])
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: spawnSync }), false)
  assert.equal(git(root, ["show", `:${CARD}`]), "somebody else\n")
  assert.equal(hasWaitingSaves({ root }), false)
})

const NEW = "tasks/ship/new.md"
const saveCutOff = (root, paths) => desk_save({ deskRoot: root, input: { paths, message: "Save them" }, spawnGit: cutAt("commit"), schedulePush: () => {} })
const onMain = (root, file) => {
  git(root, ["fetch", "-q", "origin"])
  return spawnSync("git", ["-C", root, "show", `origin/main:${file}`], { encoding: "utf8" }).stdout
}

for (const [change, take] of [
  ["put back as it was", (root) => write(root, CARD, "card\n")],
  ["deleted", (root) => rmSync(path.join(root, NEW))],
  ["ignored since", (root) => appendFileSync(path.join(root, ".git/info/exclude"), `${NEW}\n`)],
]) test(`text taken back after its save was cut off is never published: ${change}`, async () => {
  const { root } = await desk()
  const file = change.startsWith("put") ? CARD : NEW
  await write(root, file, "password=synthetic\n")
  assert.ok((await saveCutOff(root, [file])).commit.meanwhile)
  await take(root)
  await worker(root, { retryDelaysMs: [1] })
  assert.doesNotMatch(onMain(root, file), /password/u)
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [file], "Git still has it staged, so it is still named")
})

test("a Git cut off while it compares the files on disk is asked again", async () => {
  const { root } = await desk()
  await write(root, NEW, "new\n")
  await saveCutOff(root, [NEW])
  for (const verb of ["status", "--ignored"]) assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: cutAt(verb) }), true, verb)
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync }), false)
  assert.equal(git(root, ["show", `HEAD:${NEW}`]), "new\n")
})

test("a cut-off save lands though it also named an unchanged file, or the whole desk", async () => {
  const { root } = await desk()
  for (const [paths, text] of [[[CARD, LOG], "one\n"], [["."], "two\n"]]) {
    await write(root, CARD, text)
    const result = await saveCutOff(root, paths)
    assert.ok(result.commit.meanwhile, JSON.stringify(result))
    assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [CARD])
    // The steps for doing it by hand name the same files, so they agree.
    const [check] = result.commit.route_around.steps
    assert.equal(JSON.parse(spawnSync(check.argv[0], check.argv.slice(1), { encoding: "utf8" }).stdout).state, "ready")
    await worker(root)
    assert.equal(onMain(root, CARD), text)
    assert.equal(hasWaitingSaves({ root }), false)
  }
})

test("when one of a cut-off save's files is saved again, the others still land, a deletion among them", async () => {
  const { root } = await desk()
  const gone = "tasks/ship/gone.md"
  await commit(root, gone, "gone\n", "seed another file")
  await write(root, CARD, "old\n")
  await write(root, NEW, "new\n")
  rmSync(path.join(root, gone))
  await saveCutOff(root, [CARD, NEW, gone])
  await write(root, CARD, "newer\n")
  assert.equal((await desk_save({ deskRoot: root, input: { paths: [CARD], message: "Again" }, schedulePush: () => {} })).status, "committed")
  await write(root, CARD, "a draft\n")
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path).sort(), [gone, NEW], "a later draft is not a waiting save")
  await worker(root)
  assert.equal(onMain(root, NEW), "new\n")
  assert.equal(onMain(root, CARD), "newer\n")
  assert.equal(onMain(root, gone), "")
  assert.equal(hasWaitingSaves({ root }), false)
})

// A log and, with `withCard`, a card, saved with text of the operator's own and cut off, while an entry of Desk's waits in the same log.
async function logSaveCutOff(root, { entry, withCard = false }) {
  if (entry === "before") deskWrites(root, "ours")
  appendFileSync(path.join(root, LOG), "\n## 2026-12-27 18:30\n\nmine\n")
  if (withCard) await write(root, CARD, "saved\n")
  const result = await saveCutOff(root, withCard ? [CARD, LOG] : [LOG])
  assert.ok(result.commit.meanwhile, JSON.stringify(result))
  if (entry === "after") deskWrites(root, "ours")
  return result
}
const NEWLOG = "tasks/fresh/log.md"
const NEWCARD = "tasks/fresh/task.md"
const named = (root) => savesStillWaiting({ root, env: process.env }).map((save) => save.path).sort()

for (const entry of ["before", "after"]) for (const withCard of [false, true]) for (const remote of [false, true]) {
  test(`a cut-off save of a ${withCard ? "card and its log" : "log"} stays named and lands once, with Desk's entry written ${entry} it${remote ? " and another machine's on main" : ""}`, async () => {
    const shared = await desk()
    const { root } = shared
    const result = await logSaveCutOff(root, { entry, withCard })
    if (remote) await entryFromElsewhere(shared, "theirs")
    const saved = withCard ? [LOG, CARD] : [LOG]
    assert.deepEqual(named(root), saved.toSorted())
    // Desk's own entry lands first, as it does when the save is cut off again.
    assert.equal(commitWaitingLogs(root), "committed")
    assert.match(git(root, ["show", `HEAD:${LOG}`]), /ours/u)
    assert.doesNotMatch(git(root, ["show", `HEAD:${LOG}`]), /mine/u)
    assert.deepEqual(named(root), saved.toSorted(), "still named, because its text is not committed")
    const [check] = result.commit.route_around.steps
    const readBack = () => JSON.parse(spawnSync(check.argv[0], check.argv.slice(1), { encoding: "utf8" }).stdout).state
    assert.equal(readBack(), "ready", "the steps for doing it by hand agree")
    await worker(root)
    level(shared, "first", "ours", "mine", ...(remote ? ["theirs"] : []))
    if (withCard) assert.equal(onMain(root, CARD), "saved\n")
    assert.deepEqual(named(root), [])
    assert.equal(hasWaitingSaves({ root }), false)
    if (!remote) assert.equal(readBack(), "committed")
  })
}

test("a log saved without a final newline lands once when Desk adds an entry", async () => {
  const shared = await desk()
  const { root } = shared
  appendFileSync(path.join(root, LOG), "\n## 2026-12-27 18:30\n\nmine")
  assert.ok((await saveCutOff(root, [LOG])).commit.meanwhile)
  deskWrites(root, "ours")
  await worker(root, { retryDelaysMs: [] })
  level(shared, "first", "mine", "ours")
  assert.deepEqual(named(root), [])
})

test("one worker lands a log's cut-off save and the entry written after it", async () => {
  const shared = await desk()
  await logSaveCutOff(shared.root, { entry: "after" })
  await worker(shared.root, { retryDelaysMs: [] })
  level(shared, "ours", "mine")
})

for (const [what, change, staged] of [
  ["text taken back", (root) => writeFileSync(path.join(root, LOG), readFileSync(path.join(root, LOG), "utf8").replace("\n## 2026-12-27 18:30\n\nmine\n", "")), /mine/u],
  ["a later draft", (root) => appendFileSync(path.join(root, LOG), "\na draft\n"), /mine/u],
  ["somebody's own staged text", (root) => { appendFileSync(path.join(root, LOG), "\na draft\n"); git(root, ["add", LOG]) }, /mine[^]*a draft/u],
]) test(`a log's cut-off save is held and still named beside ${what}`, async () => {
  const { root } = await desk()
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  change(root)
  const onDisk = readFileSync(path.join(root, LOG), "utf8")
  await worker(root, { retryDelaysMs: [1] })
  assert.doesNotMatch(git(root, ["show", `HEAD:${LOG}`]), /mine|a draft/u)
  assert.doesNotMatch(onMain(root, LOG), /mine|a draft/u)
  assert.equal(readFileSync(path.join(root, LOG), "utf8"), onDisk)
  assert.match(git(root, ["show", `:${LOG}`]), staged)
  assert.deepEqual(named(root), [LOG])
})

// Commits `text` as the log with an index of its own, as another tool would, so the shared index and the file on disk stay as they were.
function logCommittedElsewhere(root, text, message, mode = "100644") {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "other-index") }
  const own = (args, input) => {
    const result = spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8", input })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  own(["read-tree", "HEAD"])
  own(["update-index", "--cacheinfo", `${mode},${own(["hash-object", "-w", "--stdin"], text)},${LOG}`])
  own(["commit", "-q", "--no-verify", "-m", message])
}

for (const [what, change, corrected, entry = "after"] of [
  ["a later draft on disk", (root) => appendFileSync(path.join(root, LOG), "\na draft\n")],
  ["somebody's staged draft", (root) => { appendFileSync(path.join(root, LOG), "\na draft\n"); git(root, ["add", LOG]) }],
  ["a line the save corrected", () => {}, true],
  ["a line the save corrected beside Desk's own entry", () => {}, true, "before"],
]) test(`a card lands although the log saved with it is held for ${what}`, async () => {
  const { root } = await desk()
  if (corrected) writeFileSync(path.join(root, LOG), readFileSync(path.join(root, LOG), "utf8").replace("\nfirst\n", "\nfirst, corrected\n"))
  await logSaveCutOff(root, { entry, withCard: true })
  assert.equal(commitWaitingLogs(root), "committed")
  change(root)
  await worker(root, { retryDelaysMs: [] })
  assert.equal(onMain(root, CARD), "saved\n")
  assert.doesNotMatch(onMain(root, LOG), /mine|a draft|corrected/u)
  assert.deepEqual(named(root), [LOG])
})

test("one worker lands a card and its log when the log was saved again and both saves were cut off", async () => {
  const shared = await desk()
  const { root } = shared
  await logSaveCutOff(root, { withCard: true })
  appendFileSync(path.join(root, LOG), "\n## 2026-12-27 18:40\n\nagain\n")
  await saveCutOff(root, [LOG])
  await worker(root, { retryDelaysMs: [] })
  level(shared, "first", "mine", "again")
  assert.equal(onMain(root, CARD), "saved\n")
  assert.deepEqual(named(root), [])
})

test("a cut-off save of a log doesn't bring back a line taken out of HEAD since", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, {})
  logCommittedElsewhere(root, git(root, ["show", `HEAD:${LOG}`]).replace("\nfirst\n", "\n"), "Take it out")
  await worker(root, { retryDelaysMs: [] })
  assert.doesNotMatch(onMain(root, LOG), /\nfirst\n|mine/u)
})

for (const entry of [undefined, "before"]) {
  test(`a mode somebody staged over a log's cut-off save${entry ? " beside Desk's own entry" : ""} isn't published with it`, async () => {
    const { root } = await desk()
    await logSaveCutOff(root, { entry })
    if (entry) assert.equal(commitWaitingLogs(root), "committed")
    if (process.platform !== "win32") chmodSync(path.join(root, LOG), 0o755)
    git(root, ["update-index", "--chmod=+x", LOG])
    await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
    assert.match(git(root, ["ls-tree", "HEAD", "--", LOG]), /^100644 /u)
    assert.doesNotMatch(git(root, ["show", `HEAD:${LOG}`]), /mine/u)
    assert.match(git(root, ["ls-files", "-s", "--", LOG]), /^100755 /u)
    assert.deepEqual(named(root), [LOG])
  })
}

for (const [what, text] of [["words that end Desk's entry", "ours\n"], ["a blank line", "\n"]]) {
  test(`${what}, staged over a cut-off save, stay unpublished when Desk adds another entry`, async () => {
    const { root } = await desk()
    await logSaveCutOff(root, { entry: "before" })
    assert.equal(commitWaitingLogs(root), "committed")
    appendFileSync(path.join(root, LOG), text)
    git(root, ["add", LOG])
    deskWrites(root, "next")
    await worker(root, { retryDelaysMs: [] })
    assert.match(onMain(root, LOG), /next/u)
    assert.doesNotMatch(onMain(root, LOG), /mine/u)
    assert.deepEqual(named(root), [LOG])
  })
}

test("Desk's own entry, taken out of HEAD, isn't brought back by a save that held it", async () => {
  const { root } = await desk()
  const start = git(root, ["show", `HEAD:${LOG}`])
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  logCommittedElsewhere(root, start, "Take it out")
  const head = git(root, ["rev-parse", "HEAD"])
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.deepEqual(named(root), [LOG])
})

test("an entry that only a merge held, and HEAD has lost since, isn't brought back when Git's log settings hide merges", async () => {
  const { root } = await desk()
  git(root, ["config", "log.diffMerges", "off"])
  const start = git(root, ["show", `HEAD:${LOG}`])
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  const side = git(root, ["commit-tree", "HEAD^^{tree}", "-p", "HEAD^", "-m", "side"]).trim()
  const merge = git(root, ["commit-tree", "HEAD^{tree}", "-p", "HEAD^", "-p", side, "-m", "merge"]).trim()
  git(root, ["update-ref", "refs/heads/main", merge])
  logCommittedElsewhere(root, start, "Take it out")
  const head = git(root, ["rev-parse", "HEAD"])
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.deepEqual(named(root), [LOG])
})

for (const [when, deskCutToo] of [["", false], [" and Desk's own commit is cut off as well", true]]) {
  test(`a new log's cut-off save stays named and lands once with its card when Desk adds an entry${when}`, async () => {
    const shared = await mkShared()
    const root = shared.desk
    await write(root, NEWLOG, `${logHeader("tasks", "fresh")}\n## 2026-12-27 18:30\n\nmine\n`)
    await write(root, NEWCARD, "new\n")
    assert.ok((await saveCutOff(root, [NEWCARD, NEWLOG])).commit.meanwhile)
    const entry = "\n## 2026-12-27 18:31\n\nours\n"
    recordLogEntry(root, NEWLOG, [entry])
    appendFileSync(path.join(root, NEWLOG), entry)
    markLogsPending({ root, env: process.env })
    if (deskCutToo) {
      assert.equal(commitWaitingLogs(root, cutAt("commit-tree")), "commit_failed")
      assert.match(git(root, ["show", `:${NEWLOG}`]), /mine[^]*ours/u)
    }
    assert.deepEqual(named(root), [NEWLOG, NEWCARD])
    await worker(root, { retryDelaysMs: [] })
    const log = onMain(root, NEWLOG)
    for (const text of ["mine", "ours"]) assert.equal(log.split(`\n${text}\n`).length, 2, `${text} is there once`)
    assert.equal(onMain(root, NEWCARD), "new\n")
    assert.deepEqual(named(root), [])
  })
}

test("a second copy of Desk's own entry, staged over a cut-off save that held it, isn't published with it", async () => {
  const { root } = await desk()
  const start = readFileSync(path.join(root, LOG), "utf8")
  deskWrites(root, "ours")
  const entry = readFileSync(path.join(root, LOG), "utf8").slice(start.length)
  await logSaveCutOff(root, {})
  assert.equal(commitWaitingLogs(root), "committed")
  appendFileSync(path.join(root, LOG), entry)
  git(root, ["add", LOG])
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.doesNotMatch(git(root, ["show", `HEAD:${LOG}`]), /mine/u)
  assert.deepEqual(named(root), [LOG])
})

test("a mode somebody committed since isn't undone by a log's cut-off save", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, {})
  logCommittedElsewhere(root, git(root, ["show", `HEAD:${LOG}`]), "Make it executable", "100755")
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.match(git(root, ["ls-tree", "HEAD", "--", LOG]), /^100755 /u)
  assert.deepEqual(named(root), [LOG])
})

test("an entry Desk commits while a log's cut-off save is being committed is kept, and both land once", async () => {
  const shared = await desk()
  const { root } = shared
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  let grew = false
  const growing = (command, args, options) => {
    if (args.includes("commit-tree") && !grew) {
      grew = true
      deskWrites(root, "meanwhile")
      assert.equal(commitWaitingLogs(root), "committed")
    }
    return spawnSync(command, args, options)
  }
  await finishWaitingSaves({ root, env: process.env, spawnGit: growing })
  assert.equal(grew, true)
  assert.match(git(root, ["show", `HEAD:${LOG}`]), /meanwhile/u)
  await worker(root)
  level(shared, "first", "ours", "mine", "meanwhile")
  assert.deepEqual(named(root), [])
})

test("a save that landed under a message a hook changed is not made again once its text was taken out", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, {})
  const before = git(root, ["show", `HEAD:${LOG}`])
  logCommittedElsewhere(root, git(root, ["show", `:${LOG}`]), "Save them\n\nChange-Id: I1")
  logCommittedElsewhere(root, before, "Take it out")
  await worker(root, { retryDelaysMs: [] })
  assert.doesNotMatch(onMain(root, LOG), /mine/u)
})

for (const [what, text] of [["words an older entry has", "first\n"], ["a blank line", "\n"]]) for (const entry of [undefined, "before"]) {
  test(`${what}, staged over a cut-off save${entry ? " beside Desk's own entry" : ""}, isn't published with it`, async () => {
    const { root } = await desk()
    await logSaveCutOff(root, { entry })
    if (entry) assert.equal(commitWaitingLogs(root), "committed")
    appendFileSync(path.join(root, LOG), text)
    git(root, ["add", LOG])
    const staged = git(root, ["rev-parse", `:${LOG}`])
    await worker(root, { retryDelaysMs: [] })
    assert.doesNotMatch(onMain(root, LOG), /mine/u)
    assert.equal(git(root, ["rev-parse", `:${LOG}`]), staged)
    assert.deepEqual(named(root), [LOG])
  })
}

test("a log somebody else changed in HEAD is not replaced by the version a cut-off save staged", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  const staged = git(root, ["rev-parse", `:${LOG}`]).trim()
  const text = readFileSync(path.join(root, LOG), "utf8")
  await commit(root, LOG, `${git(root, ["show", `HEAD:${LOG}`])}\nsomebody's line\n`, "Another commit")
  git(root, ["update-index", "--cacheinfo", `100644,${staged},${LOG}`])
  writeFileSync(path.join(root, LOG), text)
  const head = git(root, ["rev-parse", "HEAD"])
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.deepEqual(named(root), [LOG])
})

test("a cut-off save of a log is not made again when a new commit could be that save, changed on its way in", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, { entry: "before" })
  const [record] = waitingCaptures({ stateDir: resolveDeskStateDir({ env: process.env }), deskRoot: root })
  assert.equal(commitWaitingLogs(root), "committed")
  git(root, ["commit", "-q", "--amend", "--only", "--no-verify", "-m", record.message])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync }), true)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.deepEqual(named(root), [LOG])
})

test("a log Git can't read is tried again and still named", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: cutAt("blob") }), true)
  assert.deepEqual(savesStillWaiting({ root, env: process.env, spawnGit: cutAt("blob") }).map((save) => save.path), [LOG])
})

test("whichever Git command fails while Desk reads a grown log, nothing is said to be ready", async () => {
  const { root } = await desk()
  await logSaveCutOff(root, { entry: "before" })
  assert.equal(commitWaitingLogs(root), "committed")
  const [record] = waitingCaptures({ stateDir: resolveDeskStateDir({ env: process.env }), deskRoot: root })
  const asked = new Set()
  const noting = (cmd, args, opts) => { asked.add(args.join("\0")); return spawnSync(cmd, args, opts) }
  assert.equal(grownLogs({ ...record, root }, noting).length, 1)
  assert.ok(asked.size >= 9, `${asked.size} Git commands`)
  // Each fails every time, because some are asked again after a time-out.
  const failing = (one) => (cmd, args, opts) => (args.join("\0") === one ? cutOff() : spawnSync(cmd, args, opts))
  for (const one of asked) assert.equal(grownLogs({ ...record, root }, failing(one)), null, one)
  const head = git(root, ["rev-parse", "HEAD"])
  const answer = finishCommit({ ...record, root, commit: true, env: process.env, spawnGit: failing([...asked][0]) })
  assert.equal(answer.state, "unknown")
  assert.match(answer.reason, /committed nothing/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

for (const [what, change] of [
  ["taken out of the index", (root) => git(root, ["rm", "-q", "--cached", "--", LOG])],
  ["staged again without the save's text", (root) => {
    writeFileSync(path.join(root, LOG), "somebody's own log\n")
    git(root, ["add", LOG])
  }],
]) test(`a cut-off save of a log ${what} isn't published`, async () => {
  const { root } = await desk()
  await logSaveCutOff(root, {})
  change(root)
  const head = git(root, ["rev-parse", "HEAD"])
  const index = git(root, ["ls-files", "-s"])
  await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.equal(git(root, ["ls-files", "-s"]), index)
})

test("a deletion taken back after its save was cut off is never published", async () => {
  const { root } = await desk()
  rmSync(path.join(root, CARD))
  await saveCutOff(root, [CARD])
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: cutAt("--others") }), true, "tried again when Git can't say whether it is back")
  await write(root, CARD, "card\n")
  await worker(root, { retryDelaysMs: [1] })
  assert.equal(onMain(root, CARD), "card\n")
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [CARD])
})

test("a save that can't be looked at stops neither the next one nor the worker", async () => {
  const { root } = await desk()
  await write(root, CARD, "first\n")
  await saveCutOff(root, [CARD])
  await write(root, NEW, "second\n")
  await saveCutOff(root, [NEW])
  const throwing = (command, args, options) => {
    if (args.includes("diff-index") && args.includes(CARD)) throw new Error("spawn failed")
    return spawnSync(command, args, options)
  }
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: throwing }), true)
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [CARD])
})

test("a folder's save is left alone while Git can't say what of it still waits", async () => {
  const { root } = await desk()
  await write(root, NEW, "new\n")
  rmSync(path.join(root, CARD))
  await saveCutOff(root, ["tasks/ship"])
  await write(root, CARD, "card\n")
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: cutAt("diff-index") }), true)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

for (const [what, change, there] of [
  ["a folder replaced by a file", (root) => { rmSync(path.join(root, CARD)); removeTreeSync(path.join(root, "tasks/ship")); writeFileSync(path.join(root, "tasks/ship"), "a file\n") }, "tasks/ship"],
  ["a rename that changes only the case", (root) => git(root, ["mv", CARD, "tasks/ship/TASK.md"]), "tasks/ship/TASK.md"],
]) test(`${what} lands after its save was cut off`, async () => {
  const { root } = await desk()
  change(root)
  await saveCutOff(root, there === "tasks/ship" ? ["."] : [CARD, there])
  await worker(root)
  const names = git(root, ["ls-tree", "-r", "--name-only", "origin/main", "tasks/ship"]).trim().split("\n")
  assert.deepEqual([names.includes(there), names.includes(CARD)], [true, false])
  assert.equal(hasWaitingSaves({ root }), false)
})

test("a cut-off move over another file isn't half published when that file was unstaged", async () => {
  const { root } = await desk()
  await commit(root, NEW, "old\n", "seed another file")
  renameSync(path.join(root, CARD), path.join(root, NEW))
  await saveCutOff(root, [CARD, NEW])
  git(root, ["reset", "-q", "--", NEW])
  await worker(root, { retryDelaysMs: [1] })
  assert.deepEqual([CARD, NEW].map((file) => onMain(root, file)), ["card\n", "old\n"])
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [CARD])
  await commit(root, NEW, "changed elsewhere\n", "another machine's change")
  await worker(root, { retryDelaysMs: [1] })
  assert.deepEqual([CARD, NEW].map((file) => onMain(root, file)), ["card\n", "changed elsewhere\n"], "a later version of the other file doesn't hold the moved text")
})

test("a cut-off move never publishes the deletion without the new file", async () => {
  const { root } = await desk()
  const moved = "tasks/ship/moved.md"
  renameSync(path.join(root, CARD), path.join(root, moved))
  await write(root, NEW, "new\n")
  await saveCutOff(root, [CARD, moved, NEW])
  await write(root, moved, "edited\n")
  git(root, ["add", moved])
  await worker(root, { retryDelaysMs: [1] })
  assert.equal(onMain(root, CARD), "card\n")
  assert.equal(onMain(root, NEW), "new\n", "a file that is no part of the move still lands")
  assert.deepEqual(savesStillWaiting({ root, env: process.env }).map((save) => save.path), [CARD])
  await desk_save({ deskRoot: root, input: { paths: [moved], message: "Again" }, schedulePush: () => {} })
  await finishWaitingSaves({ root, env: process.env, spawnGit: cutAt("--name-only") })
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", CARD]).trim(), CARD, "held while Git can't say that the new file landed")
  await worker(root)
  assert.deepEqual([CARD, moved].map((file) => onMain(root, file)), ["", "edited\n"])
  assert.equal(hasWaitingSaves({ root }), false)
})

test("a save is no longer waiting once its card's folder was archived", async () => {
  const { root } = await desk()
  const env = process.env
  await write(root, CARD, "cancelled\n")
  git(root, ["add", CARD])
  const folder = path.join(root, path.dirname(CARD))
  const capture = { before: git(root, ["rev-parse", "HEAD"]).trim(), branch: "main", expected: [`100644 ${git(root, ["rev-parse", `:${CARD}`]).trim()}\ttask.md`] }
  commitFailure({ root: folder, paths: ["task.md"], message: "Cancel", committed: { ok: false, stderr: "timeout", readback: "absent", capture }, deskRoot: root })
  assert.deepEqual(savesStillWaiting({ root, env }).map((save) => save.path), [CARD])
  removeTreeSync(folder)
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: spawnSync }), false, "nothing to try again while the folder is gone")
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "Archive"])
  assert.deepEqual(savesStillWaiting({ root, env }), [])
  assert.equal(await finishWaitingSaves({ root, env, spawnGit: spawnSync }), false)
  assert.equal(hasWaitingSaves({ root }), false)
})

for (const [hook, body] of [["refuses", "exit 1"], ["changes the commit", "echo x > extra && git add extra"]]) test(`a hook that ${hook} is run once by each worker`, async () => {
  const { root } = await desk()
  await savedCutOff(root)
  mkdirSync(path.join(root, ".git/hooks"), { recursive: true })
  writeFileSync(path.join(root, ".git/hooks/pre-commit"), `#!/bin/sh\necho ran >> "${path.join(root, ".git/ran")}"\n${body}\n`, { mode: 0o755 })
  await worker(root, { retryDelaysMs: [1, 1, 1] })
  assert.equal(readFileSync(path.join(root, ".git/ran"), "utf8"), "ran\n")
  assert.equal(hasWaitingSaves({ root }), true)
})

test("a save in a repository with no commit yet is finished too", async () => {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-waiting-state-")
  const root = await mkTempRoot("desk-waiting-unborn-")
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"]]) git(root, args)
  await write(root, CARD, "first\n")
  const result = await saveCutOff(root, [CARD])
  assert.ok(result.commit.meanwhile, JSON.stringify(result))
  assert.equal(await finishWaitingSaves({ root, env: process.env, spawnGit: spawnSync }), false)
  assert.equal(git(root, ["show", `HEAD:${CARD}`]), "first\n")
  assert.equal(hasWaitingSaves({ root }), false)
})

test("a state folder that cannot be written does not stop the push", { skip: process.platform === "win32" || process.getuid() === 0 }, async () => {
  const { root } = await desk()
  await savedCutOff(root)
  const folder = path.join(resolveDeskStateDir({ env: process.env }), CAPTURE_DIR)
  chmodSync(folder, 0o500)
  try {
    await worker(root)
  } finally {
    chmodSync(folder, 0o700)
  }
  assert.equal(onMain(root, CARD), "saved\n")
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

test("a cut-off save still finishes after the worker committed its log entry and the entry's place", async () => {
  const { root } = await desk()
  const name = `.desk-place-log-${"b".repeat(64)}-00000000-0000-4000-8000-000000000000.json`
  const place = `tasks/ship/${name}`
  const entry = "\n## 2026-12-27 18:21\n\nours\n"
  assert.ok(recordLogEntry(root, LOG, [entry], { place: { name, text: "{}\n" }, occurrence: 1 }))
  appendFileSync(path.join(root, LOG), entry)
  writeFileSync(path.join(root, place), "{}\n")
  appendFileSync(path.join(root, LOG), "\nmy draft\n")
  const before = git(root, ["rev-parse", "HEAD"]).trim()
  git(root, ["add", LOG, place])
  const captured = (...paths) => ({ root, paths, before, branch: "main", message: "save", expected: git(root, ["ls-files", "-s", "--", ...paths]).trim().split("\n").map((line) => line.replace(/ 0\t/u, "\t")).sort() })
  const save = captured(LOG, place)
  assert.equal(finishCommit(save).state, "ready")
  const waits = commitWaitingLogs(root)
  assert.equal(waits, "committed")
  assert.match(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), new RegExp(name.replaceAll(".", "\\."), "u"))
  assert.equal(finishCommit(save).state, "ready")
  await commit(root, place, "changed\n", "somebody changes the place")
  assert.equal(finishCommit(save).state, "held")
})
}
