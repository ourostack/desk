// sync-worker.js — the background push worker (M4-6 "agents
// never fight the desk" Part 3, spec.md §2 "Background push, one retry").
//
// Real synthetic Git repos throughout (a bare origin plus one or more
// clones), per spec.md §7 — not mocked command shapes, except for the
// specific race windows and forced-rejection paths that real Git cannot be
// made to hit deterministically (a push still rejected after an
// already-clean rebase), which use a scripted `spawnGit` seam that falls through to the real command for
// everything it does not deliberately intercept.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import { spawn, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"
import { hookEntries, runHook } from "../../../../blackbox/lib/hooks.mjs"
import { personEnv } from "../../../../blackbox/lib/world.mjs"
import { waitForProcessesGone } from "./_controller_exit.js"
import { setPushHold } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { mkFakeRealRoot } from "../_fake_real_root.js"
import { lastStartRootKey, resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { DESK_TEST_REAL_STATE } from "../../../../../plugins/desk/mcp/src/runtime/test-state-guard.js"
import { deskProblemCard } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-template.js"
import { recordPendingIsolation } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { processLives, waitForTurn } from "../../../../../plugins/desk/mcp/src/runtime/push-turn.js"
import {
  DEFAULT_DEBOUNCE_MS,
  aheadBehindCounts,
  aheadBehindCountsAsync,
  defaultSpawnWorker,
  deskPushNote,
  finalUnpushedCheck,
  hasRemoteConfigured,
  hasRemoteConfiguredAsync,
  reportGitReadFailure,
  waitForStatusGitReads,
  hostFromEnv,
  queueDeskProblemFiling,
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  schedulePush,
  syncStatusPath,
  updateSyncStatus,
  upstreamAbsent,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const instantClock = { sleep: () => Promise.resolve() }

function git(root, args) {
  const location = existsSync(path.join(root, "HEAD")) ? ["--git-dir", root] : ["-C", root]
  const result = spawnSync("git", [...location, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function mkPlainRepo() {
  const root = await mkTempRoot("desk-sync-worker-plain-")
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  return root
}

async function mkBareOrigin() {
  const root = await mkTempRoot("desk-sync-worker-origin-")
  git(root, ["init", "--bare", "-q"])
  return root
}

async function mkClone(originDir, label, { trackMain = false } = {}) {
  const root = await mkTempRoot(`desk-sync-worker-${label}-`)
  git(root, ["clone", "-q", originDir, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  // Never rely on the ambient `init.defaultBranch`: name the branch directly, the same way for every fixture.
  if (trackMain) git(root, ["checkout", "-q", "-B", "main", "origin/main"])
  else git(root, ["symbolic-ref", "HEAD", "refs/heads/main"])
  return root
}

async function writeAndCommit(root, name, content, message) {
  await fs.writeFile(path.join(root, name), content)
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", message])
}

async function mkOriginWithClone() {
  const origin = await mkBareOrigin()
  const cloneA = await mkClone(origin, "a")
  await writeAndCommit(cloneA, "seed.md", "seed\n", "seed")
  git(cloneA, ["push", "-q", "-u", "origin", "main"])
  return { origin, cloneA }
}

function originCommitCount(origin) {
  return git(origin, ["log", "--oneline", "main"]).trim().split("\n").filter(Boolean).length
}

// ---------------------------------------------------------------------------
// Path resolution.
// ---------------------------------------------------------------------------

test("syncStatusPath lives under the desk state directory, keyed by the root", async () => {
  const root = await mkTempRoot("desk-sync-worker-paths-")
  const env = process.env
  assert.equal(syncStatusPath({ root, env }), path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.status.json`))
})

// ---------------------------------------------------------------------------
// Local reads: remote/upstream and ahead/behind.
// ---------------------------------------------------------------------------

test("hasRemoteConfigured and aheadBehindCounts reflect real remote/upstream state, never a network call", async () => {
  const plain = await mkPlainRepo()
  assert.equal(hasRemoteConfigured(plain, spawnSync), false)
  assert.equal(aheadBehindCounts({ root: plain, spawnGit: spawnSync }), null)

  const { cloneA } = await mkOriginWithClone()
  assert.equal(hasRemoteConfigured(cloneA, spawnSync), true)
  assert.deepEqual(aheadBehindCounts({ root: cloneA, spawnGit: spawnSync }), { ahead: 0, behind: 0 })

  await writeAndCommit(cloneA, "x.md", "x\n", "x")
  assert.deepEqual(aheadBehindCounts({ root: cloneA, spawnGit: spawnSync }), { ahead: 1, behind: 0 })
})

test("the asynchronous remote and upstream reads give the same answers as the synchronous ones, and a missing folder reads as no remote", async () => {
  const plain = await mkPlainRepo()
  assert.equal(await hasRemoteConfiguredAsync(plain), false)
  assert.equal(await aheadBehindCountsAsync({ root: plain }), null)

  const { cloneA } = await mkOriginWithClone()
  assert.equal(await hasRemoteConfiguredAsync(cloneA), true)
  assert.deepEqual(await aheadBehindCountsAsync({ root: cloneA }), { ahead: 0, behind: 0 })
  await writeAndCommit(cloneA, "y.md", "y\n", "y")
  assert.deepEqual(await aheadBehindCountsAsync({ root: cloneA }), { ahead: 1, behind: 0 })

  assert.equal(await hasRemoteConfiguredAsync(path.join(plain, "no-such-folder")), false)
})

test("a Git read worker that cannot run is reported on stderr with what desk_status will then show", (t) => {
  const written = t.mock.method(process.stderr, "write", () => true)
  reportGitReadFailure("the Git read worker exited (code 1)")
  assert.deepEqual(written.mock.calls.map((call) => call.arguments[0]), ['[desk-mcp] sync status: the Git read worker exited (code 1). desk_status treats a Git read that cannot run as failed, so it may report "no remote configured" for a desk that has a remote.\n'])
})

test("a status run that aborts gets its abort reason from a Git read, never a false \"no remote\", and its wait ends with its reads", async () => {
  const { cloneA } = await mkOriginWithClone()
  const live = new AbortController()
  assert.equal(await hasRemoteConfiguredAsync(cloneA, { signal: live.signal }), true)
  assert.deepEqual(await aheadBehindCountsAsync({ root: cloneA, signal: live.signal }), { ahead: 0, behind: 0 })
  await waitForStatusGitReads(live.signal)

  // Aborted while the read runs: the read is cancelled, and the caller hears the reason.
  const reason = new Error("runtime status context ended")
  const during = hasRemoteConfiguredAsync(cloneA, { signal: live.signal })
  live.abort(reason)
  await assert.rejects(during, reason)
  await waitForStatusGitReads(live.signal)
  // Aborted before the read: nothing starts.
  await assert.rejects(hasRemoteConfiguredAsync(cloneA, { signal: live.signal }), reason)
  await assert.rejects(aheadBehindCountsAsync({ root: cloneA, signal: live.signal }), reason)
})

test("aheadBehindCounts falls back to 0 for any count it cannot parse as a number", () => {
  const stub = () => ({ status: 0, stdout: "not-a-number\tnope\n" })
  assert.deepEqual(aheadBehindCounts({ root: "/x", spawnGit: stub }), { ahead: 0, behind: 0 })
})

// ---------------------------------------------------------------------------
// hostFromEnv.
// ---------------------------------------------------------------------------

test("hostFromEnv names claude only when CLAUDE_PLUGIN_ROOT is a real value, else unknown", () => {
  assert.equal(hostFromEnv({}), "unknown")
  assert.equal(hostFromEnv({ CLAUDE_PLUGIN_ROOT: "   " }), "unknown")
  assert.equal(hostFromEnv({ CLAUDE_PLUGIN_ROOT: "/x" }), "claude")
})

// ---------------------------------------------------------------------------
// queueDeskProblemFiling.
// ---------------------------------------------------------------------------

// A fresh, throwaway HOME per test -- never `process.env` itself, whose own
// `XDG_STATE_HOME` is one shared directory for this whole test-file run (set
// once by `_isolated_env.mjs`), which would let one test's throttle stamp
// leak into a sibling test using the same mechanism+reason pair. Matches
// `filer_throttle.test.js`'s own `fixtureEnv` exactly.
function fixtureFilerEnv(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-sync-worker-filer-"))
  t.after(() => removeTree(root))
  return { HOME: root }
}

test("queueDeskProblemFiling spawns the detached filer with mechanism desk-sync and the given reason/host", (t) => {
  let captured = null
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts }
    return { on: (event, handler) => { if (event === "error") handler(new Error("unused")) }, unref: () => {} }
  }
  const env = fixtureFilerEnv(t)
  queueDeskProblemFiling({ root: "/some/root", env, reason: "pull_rebase_failed", host: "claude", spawnImpl })
  assert.equal(captured.cmd, process.execPath)
  assert.ok(captured.args.includes("--mechanism"))
  assert.ok(captured.args.includes("desk-sync"))
  assert.ok(captured.args.includes("--reason"))
  assert.ok(captured.args.includes("pull_rebase_failed"))
  assert.ok(captured.args.includes("--host"))
  assert.ok(captured.args.includes("claude"))
  assert.ok(captured.args.includes("--fix-attempt"))
  assert.equal(captured.opts.detached, true)
  assert.equal(captured.opts.stdio, "ignore")
  assert.equal(captured.opts.cwd, "/some/root")
  assert.equal(captured.opts.env, env)
})

test("queueDeskProblemFiling never throws, even when the spawn implementation itself throws", (t) => {
  assert.doesNotThrow(() => queueDeskProblemFiling({ root: "/x", env: fixtureFilerEnv(t), reason: "x", host: "unknown", spawnImpl: () => { throw new Error("boom") } }))
})

// Fix round, spec.md §1 Part 5: `reason`'s raw text must never reach the
// spawned filer's own argv unredacted -- `ps` shows a process's argv to every
// account on the machine. A path-shaped reason here mirrors `boot-checks.cjs`'s
// own filer-argv redaction test (`boot_checks_error_skip.test.js`).
test("queueDeskProblemFiling redacts a path-shaped reason out of the spawned filer's own argv", (t) => {
  let captured = null
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts }
    return { on: (event, handler) => { if (event === "error") handler(new Error("unused")) }, unref: () => {} }
  }
  const rawReason = "boom: failed to read /Users/ari/personal-desk/track/task/notes.md"
  queueDeskProblemFiling({ root: "/some/root", env: fixtureFilerEnv(t), reason: rawReason, host: "claude", spawnImpl })
  const reasonIndex = captured.args.indexOf("--reason")
  assert.ok(reasonIndex >= 0)
  const safeReason = captured.args[reasonIndex + 1]
  assert.doesNotMatch(safeReason, /\/Users\//u)
  assert.doesNotMatch(safeReason, /personal-desk/u)
  assert.ok(!captured.args.some((arg) => typeof arg === "string" && arg.includes("/Users/ari/personal-desk/")))
})

// Fix round, spec.md §1 Part 5: `shouldLaunchFiler` throttles the actual spawn
// to once per hour per mechanism+reason pair -- the caller still reports a
// `file` field either way.
test("queueDeskProblemFiling does not launch a second filer for the same reason within the cooldown", (t) => {
  const env = fixtureFilerEnv(t)
  let spawnCalls = 0
  const spawnImpl = () => {
    spawnCalls += 1
    return { on: (event, handler) => { if (event === "error") handler(new Error("unused")) }, unref: () => {} }
  }
  const first = queueDeskProblemFiling({ root: "/some/root", env, reason: "pull_rebase_failed", host: "claude", spawnImpl })
  const second = queueDeskProblemFiling({ root: "/some/root", env, reason: "pull_rebase_failed", host: "claude", spawnImpl })
  assert.equal(spawnCalls, 1, "only the first call actually spawns")
  assert.deepEqual(first, { file: "filing in background" })
  assert.deepEqual(second, { file: "filing already queued (within the last hour)" })
})

// ---------------------------------------------------------------------------
// defaultSpawnWorker and schedulePush.
// ---------------------------------------------------------------------------

test("defaultSpawnWorker starts sync-push.js detached, with ignored stdio, and unrefs it", () => {
  let captured = null
  let unrefed = false
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts }
    return { on: (event, handler) => { if (event === "error") handler(new Error("unused")) }, unref: () => { unrefed = true } }
  }
  defaultSpawnWorker({ root: "/some/root", env: { A: "1" }, debounceMs: 1234, spawnImpl })
  assert.equal(captured.cmd, process.execPath)
  assert.ok(captured.args.includes("--root"))
  assert.ok(captured.args.includes("/some/root"))
  assert.ok(captured.args.includes("--debounce-ms"))
  assert.ok(captured.args.includes("1234"))
  assert.equal(captured.opts.detached, true)
  assert.equal(captured.opts.stdio, "ignore")
  assert.equal(unrefed, true, "detached + unref is what lets the child outlive this process")
})

test("schedulePush hands off to spawnWorker synchronously, and never throws even if it throws", () => {
  let called = null
  schedulePush({ root: "/r", env: { A: "1" }, debounceMs: 99, spawnWorker: (args) => { called = args } })
  assert.deepEqual(called, { root: "/r", env: { A: "1" }, debounceMs: 99 })
  assert.doesNotThrow(() => schedulePush({ root: "/r", spawnWorker: () => { throw new Error("boom") } }))
})

test("twenty rapid saves share only the first detached worker's original debounce, including spawn time", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const children = []
  let time = 0
  const spawnImpl = () => {
    time += 100
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {} })
    children.push(child)
    return child
  }
  const save = (at = root, debounceMs = DEFAULT_DEBOUNCE_MS) =>
    defaultSpawnWorker({ root: at, env: process.env, debounceMs, spawnImpl, findNewerScript: () => null, now: () => time })
  save()
  for (let i = 1; i < 20; i++) { time = i * 100; save() }
  assert.equal(children.length, 1)
  time = DEFAULT_DEBOUNCE_MS
  save()
  assert.equal(children.length, 2, "a stalled child or a worker past its final read cannot hold a later save")
  children[0].emit("exit", 0)
  save()
  assert.equal(children.length, 2, "an older exit cannot clear the newer window or start another push")
  children[1].signalCode = "SIGTERM"
  save()
  assert.equal(children.length, 3, "a signalled child no longer owns a debounce")
  children[2].exitCode = 1
  save()
  assert.equal(children.length, 4, "a failed child cannot absorb a save before its exit callback runs")
  children[3].killed = true
  save()
  assert.equal(children.length, 5)
  save(path.join(root, "another-desk"))
  save(root, 0)
  assert.equal(children.length, 7, "another desk and an immediate push start independently")
  for (const child of children) child.emit("exit", 0)
  assert.equal(children.length, 7, "no automatic retry")
})

test("two rapid saves get independent workers when Git redirects or the checkout cannot be trusted", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const dir = path.join(root, ".git")
  const other = await mkTempRoot("desk-push-redirect-")
  const launches = (at = root, env = process.env) => {
    const children = []
    const spawnImpl = () => {
      const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {} })
      children.push(child)
      return child
    }
    const options = { root: at, env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, now: () => 1 }
    defaultSpawnWorker(options)
    defaultSpawnWorker(options)
    for (const child of children) child.emit("exit", 0)
    return children.length
  }
  assert.equal(launches(), 1, "the ordinary checkout can share")
  for (const override of [
    { GIT_DIR: origin }, { GIT_WORK_TREE: other }, { GIT_COMMON_DIR: origin },
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "branch.main.remote", GIT_CONFIG_VALUE_0: "other" },
    { GIT_CONFIG_PARAMETERS: "'branch.main.remote'='other'" },
  ]) assert.equal(launches(root, { ...process.env, ...override }), 2, Object.keys(override)[0])

  await fs.symlink(dir, path.join(other, ".git"), "junction")
  assert.equal(launches(other), 2, "redirected .git directory")
  const link = path.join(root, "shared-head")
  await fs.link(path.join(dir, "HEAD"), link)
  assert.equal(launches(), 2, "hard-linked HEAD")
  await fs.unlink(link)
  assert.equal(launches(), 1, "an ordinary HEAD can share again")
  const config = path.join(dir, "config")
  await fs.rename(config, `${config}.saved`)
  assert.equal(launches(), 2, "missing config")
  if (process.platform !== "win32") {
    await fs.symlink(`${config}.saved`, config)
    assert.equal(launches(), 2, "the same config through a file symlink")
  }
})

test("a branch switch cannot redirect a queued follow-up, and an uncertain or different launch gets its own worker", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const started = []
  const spawnImpl = (cmd, args) => {
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {}, args })
    started.push(child)
    return child
  }
  let newer = null
  const save = (env = process.env) => defaultSpawnWorker({
    root, env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => newer, now: () => 1,
  })
  save()
  save()
  assert.equal(started.length, 1)
  git(root, ["checkout", "-q", "-b", "private", "--track", "origin/main"])
  await writeAndCommit(root, "private.md", "local only", "private")
  started[0].emit("exit", 0)
  assert.equal(started.length, 1, "exiting on another branch must never launch a push")
  save()
  git(root, ["checkout", "-q", "main"])
  save()
  assert.equal(started.length, 3, "both tracked branches get an independent handoff")
  save({ ...process.env })
  newer = { version: "9.0.0", script: "newer.js", pluginRoot: root }
  save()
  assert.ok(started[4].args.includes("newer.js"))
  git(root, ["branch", "--unset-upstream"])
  newer = null
  save()
  assert.equal(started.length, 6)
  for (const child of started) child.emit("exit", 0)
  assert.equal(started.length, 6)
})

test("a worker that saw detached HEAD cannot absorb a save after the same branch returns", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const children = []
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {} })
    children.push(child)
    return child
  }
  const save = () => defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, now: () => 1 })
  await writeAndCommit(root, "one.md", "one\n", "one")
  save()
  await writeAndCommit(root, "two.md", "two\n", "two")
  save()
  assert.equal(children.length, 1, "a new commit on the same branch shares the wait")
  git(root, ["checkout", "-q", "--detach"])
  const skipped = await runPushWorker({ root, clock: { sleep: async () => {
    git(root, ["checkout", "-q", "main"])
    await writeAndCommit(root, "three.md", "three\n", "three")
    save()
  } } })
  assert.equal(skipped.result, "skipped")
  assert.equal(originCommitCount(origin), 1, "the detached worker must not adopt the reattached branch")
  assert.equal(children.length, 2, "a fresh worker owns the last save before the first exits")
  children[0].emit("exit", 0)
  const delivered = await runPushWorker({ root, clock: instantClock })
  children[1].emit("exit", 0)
  assert.equal(delivered.result, "ok")
  assert.equal(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]))
})

test("a late save already has its own detached worker when the server is killed before the old exit callback", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const launches = path.join(await mkTempRoot("desk-push-parent-"), "launches")
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/sync-worker.js", import.meta.url)
  const script = `
    import { defaultSpawnWorker, DEFAULT_DEBOUNCE_MS } from ${JSON.stringify(module.href)}
    import { appendFileSync, writeFileSync } from "node:fs"
    import { execFileSync, spawn } from "node:child_process"
    const root = ${JSON.stringify(root)}
    let first = true
    const spawnImpl = (cmd, args, options) => {
      const child = spawn(cmd, args, { ...options, windowsHide: true, timeout: 60000 })
      appendFileSync(${JSON.stringify(launches)}, child.pid + "\\n")
      if (first) {
        first = false
        child.once("spawn", () => child.ref())
        child.once("exit", () => {
          writeFileSync(${JSON.stringify(path.join(root, "last.md"))}, "last")
          for (const argv of [["add", "last.md"], ["commit", "-qm", "last"]])
            execFileSync("git", argv, { cwd: root, timeout: 10000, windowsHide: true })
          save()
          process.kill(process.pid, "SIGKILL")
        })
      }
      return child
    }
    const save = () => defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl })
    save()
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 90000, windowsHide: true })
  const pids = readFileSync(launches, "utf8").trim().split("\n").map(Number)
  await waitForProcessesGone(pids, { timeoutMs: 60000 })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.equal(pids.length, 2)
  assert.equal(git(origin, ["log", "-1", "--format=%s", "main"]).trim(), "last")
})

test("one server has one push worker at work: a save made while it runs waits for it in a small shell, and later saves look for that wait instead of sharing it", { skip: process.platform === "win32" }, async () => {
  const { cloneA: repo } = await mkOriginWithClone()
  // An Ouro agent's desk is a folder inside its repository.
  const root = path.join(repo, "desk")
  await fs.mkdir(root)
  const children = []
  let time = 0
  const spawnImpl = (cmd, args) => {
    const child = Object.assign(new EventEmitter(), { pid: 1000 + children.length, exitCode: null, signalCode: null, killed: false, unref() {}, cmd, args })
    children.push(child)
    return child
  }
  const save = () => defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null, now: () => time, platform: "linux" })
  // What the shell is told: how long to sleep, whom to wait for, for how long at most (while that one waits for checks, then ever), where that is recorded, how long to wait for how much memory, and where a container's own limit is.
  const wait = (child) => child.args.slice(6, 15)
  const limits = ["30", "3600", syncStatusPath({ root, env: process.env }), "/proc/meminfo", "196608", "120", "/sys/fs/cgroup"]
  save()
  assert.equal(children[0].cmd, "/bin/sh")
  assert.deepEqual(wait(children[0]), ["2", "0", ...limits], "nothing runs yet, so only the debounce is waited out")
  assert.deepEqual(children[0].args.slice(15), [process.execPath, children[0].args[16], "--root", root, "--branch", "main", "--debounce-ms", "0"])
  time = 4000
  save()
  assert.deepEqual(wait(children[1]), ["2", "1000", ...limits], "the first worker is at work, so the next one waits for it")
  time = 5999
  save()
  assert.equal(children.length, 2, "a save shares a worker that is still in its own debounce")
  time = 6000
  save()
  assert.equal(children.length, 3, "after that the worker may have ended because another one waits, so it cannot take another save")
  assert.deepEqual(wait(children[2]), ["2", "1001", ...limits])
})

test("#4112: on Windows a save made while a worker runs waits for it too, and later saves share that wait only until that worker has ended", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const children = []
  const ended = new Set()
  let time = 0
  const spawnImpl = (cmd, args) => {
    const child = Object.assign(new EventEmitter(), { pid: 1000 + children.length, exitCode: null, signalCode: null, killed: false, unref() {}, cmd, args })
    children.push(child)
    return child
  }
  const save = () => defaultSpawnWorker({
    root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null, now: () => time, platform: "win32", lives: (pid) => !ended.has(pid),
  })
  save()
  time = 4000
  save()
  assert.equal(children[1].cmd, process.execPath)
  assert.equal(path.basename(children[1].args[0]), "sync-push-turn.js")
  assert.deepEqual(children[1].args.slice(1, 6), ["2", "1000", "30", "3600", syncStatusPath({ root, env: process.env })])
  assert.equal(path.basename(children[1].args[6]), "sync-push.js")
  assert.deepEqual(children[1].args.slice(7), ["--root", root, "--branch", "main", "--debounce-ms", "0"])
  time = 20_000
  save()
  assert.equal(children.length, 2, "a save shares a worker that is still waiting for its turn")
  ended.add(1000)
  save()
  assert.equal(children.length, 3, "the first worker has ended, so the next may have started before this server saw the exit")
})

test("#4112: the Windows wait holds a save's push until the worker before it ends, then pushes it", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "late.md", "late\n", "late")
  const children = []
  const spawnImpl = (cmd, args, options) => {
    const child = children.length === 0
      ? spawn(process.execPath, ["-e", "process.stdin.resume().once('end', () => process.exit())"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
      : spawn(cmd, args, { ...options, timeout: 300_000 })
    children.push(child)
    return child
  }
  let time = 0
  const save = () => defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null, now: () => time, platform: "win32" })
  save()
  time = 4000
  save()
  const pushed = new Promise((resolve) => children[1].once("exit", resolve))
  try {
    await new Promise((resolve) => setTimeout(resolve, 5000))
    assert.equal(children[1].exitCode, null, "it waits while the worker before it runs")
    assert.equal(originCommitCount(origin), 1)
  } finally {
    children[0].stdin.end()
  }
  assert.equal(await pushed, 0)
  assert.equal(git(origin, ["log", "-1", "--format=%s", "main"]).trim(), "late")
})

test("#4112: a Windows push whose Desk files went away while it waited is recorded as not started", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "saved.md", "saved", "saved")
  let child
  const spawnImpl = (cmd, args, options) => {
    const gone = args.map((arg) => path.basename(arg) === "sync-push.js" ? path.join(root, "gone", "sync-push.js") : arg)
    return child = spawn(cmd, gone, { ...options, timeout: 300_000 })
  }
  defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null, platform: "win32" })
  assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 127)
  const status = readSyncStatus({ root })
  assert.equal(status.reason, "push_not_started")
  assert.match(JSON.stringify(status), /Desk's files were moved or removed/u)
})

test("#4112: the Windows wait stops for a worker that waits for a pull request's checks, and at its longest", async () => {
  const statusFile = path.join(await mkTempRoot("desk-push-turn-"), "status.json")
  const slept = async (pending, limits) => {
    writeFileSync(statusFile, pending === null ? "{" : JSON.stringify({ publication: { pending_checks: pending } }))
    const sleeps = []
    await waitForTurn({ debounceS: 2, before: process.pid, statusFile, sleep: async (seconds) => { sleeps.push(seconds) }, ...limits })
    return sleeps
  }
  assert.deepEqual(await slept(true, { turnS: 3, longestS: 9 }), [2, 1, 1, 1])
  assert.equal((await slept(false, { turnS: 3, longestS: 9 })).length, 10)
  assert.equal((await slept(null, { turnS: 3, longestS: 9 })).length, 10)
  assert.deepEqual(await slept(false, { turnS: 3, longestS: 9, before: 0 }), [2], "nothing runs yet, so only the debounce is waited out")
})

test("#4112: whether a process is there is never asked with a number that names a group of processes", () => {
  const asked = []
  const answer = (code) => (pid, signal) => { asked.push([pid, signal]); if (code) throw Object.assign(new Error(code), { code }) }
  for (const pid of [-1, 0, 1, Number.NaN]) assert.equal(processLives(pid, answer()), false)
  assert.deepEqual(asked, [])
  assert.equal(processLives(4000, answer()), true)
  assert.equal(processLives(4000, answer("EPERM")), true)
  assert.equal(processLives(4000, answer("ESRCH")), false)
  assert.deepEqual(asked, Array(3).fill([4000, 0]))
})

test("a checkout whose HEAD cannot be read gets a worker of its own, which checks before it waits", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  await fs.rm(path.join(root, ".git", "HEAD"))
  let started
  const spawnImpl = (cmd, args) => { started = { cmd, args }; return Object.assign(new EventEmitter(), { pid: 1000, exitCode: null, signalCode: null, killed: false, unref() {} }) }
  defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null })
  assert.equal(started.cmd, process.execPath)
  assert.deepEqual(started.args.slice(1), ["--root", root, "--debounce-ms", String(DEFAULT_DEBOUNCE_MS)])
})

test("the waiting shell waits for a slow worker however long it takes, but not for one that waits for a pull request's checks", { skip: process.platform === "win32" }, async () => {
  const { cloneA: root } = await mkOriginWithClone()
  let shell
  const spawnImpl = (cmd, args) => { shell = { cmd, args }; return Object.assign(new EventEmitter(), { pid: process.pid, exitCode: 0, signalCode: null, killed: false, unref() {} }) }
  defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null })
  const script = shell.args[5]
  const timed = (...args) => {
    const from = performance.now()
    const run = spawnSync(shell.cmd, ["-c", script, "desk-push", ...args, path.join(root, "no-meminfo"), "1", "0", path.join(root, "no-cgroup"), process.execPath, "-p", "'its turn'"], { encoding: "utf8", timeout: 30_000 })
    return { said: run.stdout.trim(), ms: performance.now() - from }
  }
  const before = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { stdio: "ignore" })
  const ended = new Promise((resolve) => before.once("exit", resolve))
  const child = spawn(shell.cmd, ["-c", script, "desk-push", "0", String(before.pid), "1", "60", path.join(root, "no-status"), path.join(root, "no-meminfo"), "1", "0", path.join(root, "no-cgroup"), process.execPath, "-p", "'its turn'"], { stdio: ["ignore", "pipe", "inherit"] })
  let said = ""
  child.stdout.on("data", (chunk) => { said += chunk })
  const closed = new Promise((resolve) => child.once("close", resolve))
  await ended
  assert.equal(said, "", "it waited while the worker before it ran")
  await closed
  assert.equal(said.trim(), "its turn")
  const statusFile = path.join(root, "status.json")
  for (const [pending, longest, least] of [[true, "60", 900], [false, "3", 2900]]) {
    writeFileSync(statusFile, JSON.stringify({ publication: { pending_checks: pending } }, null, 2))
    const gaveUp = timed("0", String(process.pid), "1", longest, statusFile)
    assert.equal(gaveUp.said, "its turn")
    assert.ok(gaveUp.ms >= least && gaveUp.ms < 20_000, `it waited ${gaveUp.ms} ms for a worker that never ended`)
  }
  assert.equal(timed("0", "0", "30", "60", statusFile).said, "its turn")
})

test("#3876: on a machine short of memory the push waits for room, but not for ever, and a server killed meanwhile loses no save", { skip: process.platform === "win32" }, async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "saved.md", "saved", "saved")
  const meminfo = path.join(await mkTempRoot("desk-push-memory-"), "meminfo")
  const available = (kb) => writeFileSync(meminfo, `MemTotal:         987000 kB\nMemFree:            9000 kB\nMemAvailable:     ${kb} kB\nBuffers:            1000 kB\n`)
  available(90_000)
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/sync-worker.js", import.meta.url)
  const script = `
    import { defaultSpawnWorker, DEFAULT_DEBOUNCE_MS } from ${JSON.stringify(module.href)}
    import { spawn } from "node:child_process"
    import { writeSync } from "node:fs"
    const spawnImpl = (cmd, args, options) => { const child = spawn(cmd, args, options); writeSync(1, JSON.stringify([child.pid, cmd, args])); return child }
    defaultSpawnWorker({ root: ${JSON.stringify(root)}, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, meminfo: ${JSON.stringify(meminfo)} })
    process.kill(process.pid, "SIGKILL")
  `
  const server = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 90_000 })
  assert.equal(server.signal, "SIGKILL")
  const [pid, shell, args] = JSON.parse(server.stdout)
  await new Promise((resolve) => setTimeout(resolve, 5000))
  assert.doesNotThrow(() => process.kill(pid, 0), "it is still waiting well after the debounce")
  assert.notEqual(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]))
  available(400_000)
  await waitForProcessesGone([pid], { timeoutMs: 60_000 })
  assert.equal(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]), "pushed once there was room")
  // Room that never comes: it goes on after the time it was given.
  available(90_000)
  const from = performance.now()
  const run = spawnSync(shell, ["-c", args[5], "desk-push", "0", "0", "30", "60", "no-status", meminfo, "196608", "2", path.join(root, "no-cgroup"), process.execPath, "-p", "'its turn'"], { encoding: "utf8", timeout: 30_000 })
  assert.equal(run.stdout.trim(), "its turn")
  assert.ok(performance.now() - from >= 1900)
})

test("#3876: in a container short of memory the push waits for room, though the host has plenty", { skip: process.platform === "win32" }, async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const cgroup = await mkTempRoot("desk-push-cgroup-")
  const MB = 1024 * 1024
  const meminfo = path.join(cgroup, "meminfo")
  writeFileSync(meminfo, "MemTotal: 16000000 kB\nMemAvailable: 14000000 kB\n")
  let shell
  const spawnImpl = (cmd, args) => { shell = { cmd, args }; return Object.assign(new EventEmitter(), { pid: process.pid, exitCode: 0, signalCode: null, killed: false, unref() {} }) }
  defaultSpawnWorker({ root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, spawnImpl, findNewerScript: () => null, meminfo, cgroup })
  assert.deepEqual([shell.args[11], shell.args[14]], [meminfo, cgroup])
  // A `sleep` that only counts how often the shell slept: once for the debounce, then once for each second it waits for room.
  const slept = path.join(cgroup, "slept")
  writeFileSync(path.join(cgroup, "sleep"), `#!/bin/sh\necho "$1" >> '${slept}'\n`, { mode: 0o755 })
  const waits = ({ max, used, cache = 0 }) => {
    writeFileSync(path.join(cgroup, "memory.max"), `${max}\n`)
    writeFileSync(path.join(cgroup, "memory.current"), `${used * MB}\n`)
    writeFileSync(path.join(cgroup, "memory.stat"), `anon ${(used - cache) * MB}\nfile ${cache * MB}\ninactive_anon 0\ninactive_file ${cache * MB / 2}\nactive_file ${cache * MB / 2}\nslab_reclaimable 0\n`)
    writeFileSync(slept, "")
    const run = spawnSync(shell.cmd, ["-c", shell.args[5], "desk-push", "0", "0", "30", "60", "no-status", meminfo, "196608", "3", cgroup, process.execPath, "-p", "'its turn'"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${cgroup}:${process.env.PATH}` } })
    assert.deepEqual([run.stdout.trim(), run.stderr], ["its turn", ""])
    return readFileSync(slept, "utf8").trim().split("\n").length - 1
  }
  assert.equal(waits({ max: 1024 * MB, used: 870 }), 3, "154 MB left: it waits as long as it may")
  assert.equal(waits({ max: 1024 * MB, used: 300 }), 0, "724 MB left")
  assert.equal(waits({ max: 1024 * MB, used: 1000, cache: 600 }), 0, "file cache is room")
  assert.equal(waits({ max: 512 * MB, used: 340 }), 0, "a small container with a third of it left")
  assert.equal(waits({ max: 512 * MB, used: 400 }), 3, "a small container with 112 MB left")
  assert.equal(waits({ max: "max", used: 870 }), 0, "no limit")
})

test("a worker that waited for its turn pushes nothing once the checkout is on another branch", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const at = git(origin, ["rev-parse", "main"])
  git(root, ["checkout", "-q", "-b", "private", "--track", "origin/main"])
  await writeAndCommit(root, "private.md", "local only", "private")
  assert.deepEqual(await runPushWorker({ root, branch: "main", debounceMs: 0, clock: instantClock }), { result: "skipped", reason: "upstream_gone" })
  assert.equal(git(origin, ["rev-parse", "main"]), at)
  let passed
  await runSyncPushCli({ argv: ["--root", root, "--branch", "main"], runWorker: async (options) => { passed = options; return { result: "skipped" } }, io: { stdout: { write() {} }, stderr: { write() {} } } })
  assert.equal(passed.branch, "main")
})

test("a save left behind on another branch is recorded, and one that already went up is not", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const env = { ...process.env }
  git(root, ["checkout", "-q", "-b", "other"])
  assert.equal((await runPushWorker({ root, env, branch: "main", debounceMs: 0, clock: instantClock })).result, "skipped")
  assert.notEqual(readSyncStatus({ root, env })?.blocked, true, "main has nothing waiting")
  git(root, ["checkout", "-q", "main"])
  await writeAndCommit(root, "saved.md", "saved", "saved")
  git(root, ["checkout", "-q", "--detach"])
  assert.equal((await runPushWorker({ root, env, branch: "main", debounceMs: 0, clock: instantClock })).result, "skipped")
  const status = readSyncStatus({ root, env })
  assert.equal(status.blocked, true)
  assert.equal(status.reason, "push_not_started")
  assert.match(status.error, /left branch main/)
  // Commits Desk already delivered another way, such as through a squash merge, are not left behind.
  updateSyncStatus(root, env, () => ({ blocked: false, delivered: [git(root, ["rev-parse", "main"]).trim()] }))
  await runPushWorker({ root, env, branch: "main", debounceMs: 0, clock: instantClock })
  assert.equal(readSyncStatus({ root, env }).blocked, false)
})

test("a Git read that fails while the worker checks its branch does not drop the push", async () => {
  for (const failed of [
    { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) },
    { status: null, stdout: null, stderr: null, error: Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }) },
  ]) {
    const { origin, cloneA: root } = await mkOriginWithClone()
    await writeAndCommit(root, "saved.md", "saved", "saved")
    let first = true
    const spawnGit = (cmd, args, options) => {
      if (first && args.includes("symbolic-ref")) { first = false; return failed }
      return spawnSync(cmd, args, options)
    }
    assert.equal((await runPushWorker({ root, branch: "main", debounceMs: 0, clock: instantClock, spawnGit })).result, "ok")
    assert.equal(first, false)
    assert.equal(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]))
  }
})

test("a push whose Node is gone is recorded as not started, before the shell and inside it", { skip: process.platform === "win32" }, async (t) => {
  const { cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "saved.md", "saved", "saved")
  const options = { root, env: process.env, debounceMs: DEFAULT_DEBOUNCE_MS, findNewerScript: () => null }
  let command
  let child
  const spawnImpl = (cmd) => { command = cmd; return child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {} }) }
  defaultSpawnWorker({ ...options, spawnImpl })
  assert.equal(command, "/bin/sh")
  child.emit("exit", 1)
  assert.notEqual(readSyncStatus({ root })?.reason, "push_not_started", "a worker that ran records its own result")
  defaultSpawnWorker({ ...options, spawnImpl })
  child.emit("exit", 127)
  assert.equal(readSyncStatus({ root }).reason, "push_not_started")
  const node = process.execPath
  t.after(() => { process.execPath = node })
  process.execPath = path.join(root, "no-node-here")
  defaultSpawnWorker({ ...options, spawnImpl })
  assert.equal(command, process.execPath, "started directly, so the failure is seen at once")
})

test("the real freshness command stays inside its deadline while a burst reaches the remote", async t => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "one.md", "one\n", "one")
  const exits = []
  const spawnImpl = (cmd, args, options) => {
    const child = spawn(cmd, args, { ...options, windowsHide: true, timeout: 60000 })
    // Keep the test alive until our detached children close.
    child.once("spawn", () => child.ref())
    exits.push(new Promise(resolve => child.once("close", resolve)))
    return child
  }
  const save = () => schedulePush({ root: cloneA, spawnWorker: options => defaultSpawnWorker({ ...options, spawnImpl }) })
  const start = performance.now()
  try {
    for (let i = 0; i < 20; i++) save()
    assert.ok(exits.length <= 1 + Math.floor((performance.now() - start) / DEFAULT_DEBOUNCE_MS))
    const pluginRoot = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))
    const [, command] = hookEntries({ host: "copilot", event: "postToolUse", pluginRoot,
      manifestPath: path.join(pluginRoot, "hooks", "copilot-hooks.json") })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const result = await runHook(command, {
      cwd: cloneA, env: { ...personEnv(process.env.HOME), PLUGIN_ROOT: pluginRoot, COPILOT_AGENT_SESSION_ID: sessionId },
      payload: { sessionId, timestamp: Date.now(), cwd: cloneA, toolName: "skill", toolArgs: JSON.stringify({ skill: "brainstorming" }),
        toolResult: { resultType: "success", textResultForLlm: 'Skill "brainstorming" loaded successfully. Follow the instructions in the skill context.' } },
    })
    assert.equal(result.code, 0)
    assert.deepEqual(JSON.parse(result.stdout), {})
    t.diagnostic(`20 schedules, ${exits.length} worker(s) started at hook close, ${Math.round(result.ms)} ms from shell launch to close`)
    assert.ok(!result.timedOut && !result.overBudget && result.ms <= 5000, `freshness hook took ${result.ms} ms`)
  } finally {
    for (const exit of exits) await exit
  }
  for (const code of await Promise.all(exits)) assert.equal(code, 0)
  assert.equal(git(origin, ["rev-parse", "main"]), git(cloneA, ["rev-parse", "HEAD"]))
  assert.equal(originCommitCount(origin), 2)
})

test("Review Focus: schedulePush returns immediately, and the real detached worker pushes on its own afterward", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")

  const startedAt = Date.now()
  schedulePush({ root: cloneA, env: process.env, debounceMs: 50 })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1000, `schedulePush must not wait on the worker it starts (took ${elapsed}ms)`)

  const deadline = Date.now() + 15_000
  let pushed = false
  while (Date.now() < deadline) {
    if (originCommitCount(origin) === 2) { pushed = true; break }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  assert.ok(pushed, "the detached worker eventually pushed the commit to origin, entirely on its own")
})

// ---------------------------------------------------------------------------
// runPushWorker.
// ---------------------------------------------------------------------------

test("under a node:test run, runPushWorker treats a refused state folder as a non-throwing 'could not run' result, and logs it to stderr rather than staying silent", async (t) => {
  // Fix round for PR #101 (review: CHANGES NEEDED). Ruling (a) and (b) together: a refusal is a third outcome
  // distinct from a normal push -- runPushWorker must resolve, not
  // reject, and the refusal must be visible on stderr rather than silently swallowed, even though the CLI's own
  // stdio is ignored in production (defaultSpawnWorker's real spawn uses `stdio: "ignore"`; this only matters to a
  // caller -- a test, a manual invocation -- that inspects this process's stderr directly).
  const fakeReal = mkFakeRealRoot("desk-sync-worker-runworker-fake-real-")
  t.after(() => removeTree(fakeReal))
  const written = []
  const stderr = { write: (chunk) => { written.push(chunk) } }
  const result = await runPushWorker({ root: "/some/desk-root", env: { HOME: fakeReal }, clock: instantClock, stderr })
  assert.deepEqual(result, { result: "test_isolation_refused" })
  assert.equal(written.length, 1)
  assert.match(written[0], /test_isolation_refused|DESK_TEST_REAL_STATE/u)
  assert.match(written[0], new RegExp(DESK_TEST_REAL_STATE, "u"))
  assert.equal(existsSync(path.join(fakeReal, ".local")), false, "the guard refuses before creating anything under the fake real home")
})

test("runPushWorker skips (no error) when there is no remote configured", async () => {
  const root = await mkPlainRepo()
  await writeAndCommit(root, "a.md", "a\n", "a")
  const result = await runPushWorker({ root, env: process.env, clock: instantClock })
  assert.deepEqual(result, { result: "skipped" })
  assert.equal(readSyncStatus({ root, env: process.env }), null)
})

test("runPushWorker skips (no error) when a remote exists but there is no upstream", async () => {
  const root = await mkPlainRepo()
  const origin = await mkBareOrigin()
  git(root, ["remote", "add", "origin", origin])
  await writeAndCommit(root, "a.md", "a\n", "a")
  const result = await runPushWorker({ root, env: process.env, clock: instantClock })
  assert.deepEqual(result, { result: "skipped" })
})

test("runPushWorker records blocked:false and does nothing when nothing is ahead of the upstream", async () => {
  const { cloneA } = await mkOriginWithClone()
  // Deliberately omits `env` (exercises its own default, `process.env`) and `clock` (exercises the real
  // clock); debounceMs is overridden to 0 to keep the real sleep negligible.
  const result = await runPushWorker({ root: cloneA, debounceMs: 0 })
  assert.deepEqual(result, { result: "ok" })
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, false)
  assert.equal(Object.hasOwn(status, "last_push_at"), false)
})

test("runPushWorker pushes a real ahead commit, records last_push_at, and preserves it across a later no-op", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const before = Date.now()

  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock })
  assert.deepEqual(result, { result: "ok" })
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, false)
  assert.equal(typeof status.last_push_at, "string")
  assert.ok(Date.parse(status.last_push_at) >= before)
  assert.equal(originCommitCount(origin), 2, "the commit really reached origin")

  const again = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock })
  assert.deepEqual(again, { result: "ok" })
  const status2 = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status2.last_push_at, status.last_push_at, "a later no-op must not erase the last recorded push")
})

test("runPushWorker merges diverged commits and the checkout follows", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneB, "from-b.md", "b\n", "from b")
  git(cloneB, ["push", "-q", "origin", "main"])

  await writeAndCommit(cloneA, "from-a.md", "a\n", "from a") // diverges from origin, but touches a different file
  const tips = [cloneB, cloneA].map(root => git(root, ["rev-parse", "HEAD"]).trim())

  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(originCommitCount(origin), 4, "seed, both edits and one merge")
  assert.equal(git(origin, ["log", "-1", "--format=%P", "main"]).trim(), tips.join(" "))
  assert.equal(git(cloneA, ["rev-parse", "HEAD"]), git(origin, ["rev-parse", "main"]), "the checkout moved to what was pushed")
  assert.equal(existsSync(path.join(cloneA, ".git", "rebase-merge")), false)
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).checkout.state, "caught_up")
})

test("runPushWorker keeps both sides of a conflicting Desk card, pushes, and never force-pushes", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await fs.writeFile(path.join(cloneB, "seed.md"), "seed\nfrom b\n")
  git(cloneB, ["commit", "-q", "-am", "b edits seed"])
  git(cloneB, ["push", "-q", "origin", "main"])

  await fs.writeFile(path.join(cloneA, "seed.md"), "seed\nfrom a\n")
  git(cloneA, ["commit", "-q", "-am", "a edits seed"])

  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, fileProblem: () => assert.fail("nothing to file") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["show", "main:seed.md"]), "seed\nfrom b\nfrom a\n")
  assert.equal(originCommitCount(origin), 4, "both edits and their resolution are in the history")
  assert.equal(spawnSync("git", ["-C", cloneA, "status", "--porcelain"], { encoding: "utf8" }).stdout, "")
})

test("a conflict on a file Desk cannot merge leaves that commit local, names it, files it, and still delivers the rest", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneB, "state.json", "{\"from\":\"b\"}\n", "b state")
  git(cloneB, ["push", "-q", "origin", "main"])

  await writeAndCommit(cloneA, "state.json", "{\"from\":\"a\"}\n", "a state")
  await writeAndCommit(cloneA, "card.md", "card\n", "a card")

  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") })
  assert.deepEqual(result, { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.equal(git(origin, ["log", "-1", "--format=%s", "main"]).trim(), "a card", "the commit that could be delivered was")
  assert.equal(git(origin, ["show", "main:state.json"]), "{\"from\":\"b\"}\n", "the remote's side of the real conflict is untouched")
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.reason, "conflict")
  assert.deepEqual(status.paths, ["state.json"])
  assert.equal(status.unpushed, 1, "only the conflicting commit is still local; the other is recorded as delivered")
  assert.equal(status.checkout.state, "behind")
  assert.equal(git(cloneA, ["log", "-1", "--format=%s"]).trim(), "a card", "the shared checkout's branch is not moved past an undelivered commit")
})

// GIT_SSH_COMMAND (fix round, controller ruling 4): every git call disables
// interactive SSH prompts too, the same way GIT_TERMINAL_PROMPT=0 already
// disables the HTTPS one, extending rather than replacing any value the
// caller's own environment already set.
test("every git call extends an already-set GIT_SSH_COMMAND with -o BatchMode=yes, rather than replacing it", async () => {
  const root = await mkPlainRepo()
  const originalSsh = process.env.GIT_SSH_COMMAND
  process.env.GIT_SSH_COMMAND = "ssh -i /custom/identity"
  try {
    let captured = null
    const spawnGit = (cmd, args, opts) => {
      if (captured === null) captured = opts.env.GIT_SSH_COMMAND
      return spawnSync(cmd, args, opts)
    }
    hasRemoteConfigured(root, spawnGit)
    assert.equal(captured, "ssh -i /custom/identity -o BatchMode=yes")
  } finally {
    if (originalSsh === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = originalSsh
  }
})

test("GIT_SSH_COMMAND defaults to -o BatchMode=yes alone when nothing was already set", async () => {
  const root = await mkPlainRepo()
  const originalSsh = process.env.GIT_SSH_COMMAND
  delete process.env.GIT_SSH_COMMAND
  try {
    let captured = null
    const spawnGit = (cmd, args, opts) => {
      if (captured === null) captured = opts.env.GIT_SSH_COMMAND
      return spawnSync(cmd, args, opts)
    }
    hasRemoteConfigured(root, spawnGit)
    assert.equal(captured, "ssh -o BatchMode=yes")
  } finally {
    if (originalSsh !== undefined) process.env.GIT_SSH_COMMAND = originalSsh
  }
})

test("a push the remote keeps rejecting is retried a bounded number of times, then reported blocked, never forced", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")

  let pushCalls = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) {
      pushCalls += 1
      assert.equal(args.includes("--force"), false)
      return { status: 1, stdout: "", stderr: " ! [rejected]        main -> main (fetch first)\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, retryDelaysMs: [], spawnGit, fileProblem: () => assert.fail("not a Desk defect") })
  assert.deepEqual(result, { result: "blocked", reason: "push_rejected", unpushed: 1 })
  assert.equal(pushCalls, 3)
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.reason, "push_rejected")
  assert.equal(status.unpushed, 1)
})

test("refused credentials are reported blocked with the unpushed count, and are not filed as a Desk problem", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const spawnGit = (cmd, args, opts) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "fatal: Authentication failed for 'https://example.invalid/desk.git/'\n" } : spawnSync(cmd, args, opts))
  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, spawnGit, fileProblem: () => assert.fail("not a Desk defect") })
  assert.deepEqual(result, { result: "blocked", reason: "auth_failed", unpushed: 1 })
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).error, "fatal: Authentication failed for 'https://example.invalid/desk.git/'")
})

test("the loop re-checks for new commits before releasing the lock, so a commit made mid-push is not left behind", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")

  let pushCalls = 0
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0) {
      pushCalls += 1
      if (pushCalls === 1) {
        // Simulate a second commit landing in the window between this push finishing and the loop's own re-check.
        writeFileSync(path.join(cloneA, "second.md"), "second\n")
        git(cloneA, ["add", "--", "second.md"])
        git(cloneA, ["commit", "-q", "-m", "second"])
      }
    }
    return result
  }
  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, spawnGit })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(pushCalls, 2, "the loop pushed again for the commit that landed mid-push")
  assert.equal(originCommitCount(origin), 3, "seed + first + second all reached origin in one worker run")
})

// A clone whose task card is pushed, with an entry in its log that no commit holds yet.
// What `task_update`'s `log` does: record the entry, then append it.
function deskWrites(root, text) {
  recordLogEntry(root, "track/work/log.md", [text])
  writeFileSync(path.join(root, "track", "work", "log.md"), text, { flag: "a" })
}

async function cloneWithWaitingLog() {
  const { origin, cloneA } = await mkOriginWithClone()
  mkdirSync(path.join(cloneA, "track", "work"), { recursive: true })
  await writeAndCommit(cloneA, "track/work/task.md", "card\n", "card")
  git(cloneA, ["push", "-q", "origin", "main"])
  deskWrites(cloneA, "## first\n")
  return { origin, cloneA }
}

test("the worker commits a task's waiting log entries and pushes them, and goes round again for an entry written while it held the lock", async () => {
  const { origin, cloneA } = await cloneWithWaitingLog()
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0 && ++pushes === 1) deskWrites(cloneA, "## second\n")
    return result
  }
  const result = await runPushWorker({ root: cloneA, env: process.env, clock: instantClock, spawnGit, quietMs: 0 })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["log", "-2", "--format=%s", "main"]), "task_update: log track/work\ntask_update: log track/work\n")
  assert.equal(git(origin, ["show", "main:track/work/log.md"]), "## first\n## second\n")
  assert.equal(git(cloneA, ["status", "--porcelain"]), "")
})

test("with no remote the worker still commits a waiting log, and a log Git will not commit waits for the next worker", async () => {
  const root = await mkPlainRepo()
  mkdirSync(path.join(root, "track", "work"), { recursive: true })
  await writeAndCommit(root, "track/work/task.md", "card\n", "card")
  deskWrites(root, "## first\n")
  const refused = (cmd, args, opts) => (args.includes("commit-tree") ? { status: 1, stdout: "", stderr: "hook refused" } : spawnSync(cmd, args, opts))
  assert.deepEqual(await runPushWorker({ root, env: process.env, clock: instantClock, spawnGit: refused, quietMs: 0 }), { result: "skipped" })
  assert.match(git(root, ["status", "--porcelain"]), /track\/work\/log\.md/u)
  assert.deepEqual(await runPushWorker({ root, env: process.env, clock: instantClock, quietMs: 0 }), { result: "skipped" })
  assert.equal(git(root, ["log", "-1", "--format=%s"]).trim(), "task_update: log track/work")
})

// A clock that records each wait and runs `onWait` with its index first, so a test can change the checkout between steps.
function recordingClock(onWait) {
  const waits = []
  return { waits, sleep: (ms) => { onWait(waits.length); waits.push(ms); return Promise.resolve() } }
}

// Fakes the branch's upstream going missing from its config and tracking ref while `gone()` is true, as a detached
// HEAD does mid-rebase. Everything else runs real Git.
function upstreamGoneSpawn(isGone) {
  return (cmd, args, opts) => {
    if (isGone() && args.includes("config")) return { status: 1, stdout: "", stderr: "" }
    if (isGone() && args.includes("--left-right")) return { status: 128, stdout: "", stderr: "fatal: no upstream configured" }
    return spawnSync(cmd, args, opts)
  }
}

test("a push round whose upstream vanishes mid-run is skipped, not blocked or filed, when no upstream comes back", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  let gone = false
  // The upstream is there at the pre-debounce check and goes missing during the debounce wait.
  const clock = recordingClock((index) => { if (index === 0) gone = true })
  let filed = false
  const result = await runPushWorker({ root: cloneA, env: process.env, debounceMs: 0, clock, spawnGit: upstreamGoneSpawn(() => gone), fileProblem: () => { filed = true } })
  assert.deepEqual(result, { result: "skipped", reason: "upstream_gone" })
  assert.deepEqual(clock.waits, [0, 2000, 2000, 2000], "the debounce, then three re-checks two seconds apart")
  assert.equal(filed, false)
  assert.notEqual(readSyncStatus({ root: cloneA, env: process.env })?.blocked, true, "a vanished upstream does not block sync")
  assert.equal(originCommitCount(origin), 1, "nothing was pushed")
})

test("a push round whose upstream vanishes once delivers after a re-check finds it back", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  let gone = false
  // Gone during the debounce wait, back by the first re-check.
  const clock = recordingClock((index) => {
    if (index === 0) gone = true
    if (index === 1) gone = false
  })
  let filed = false
  const result = await runPushWorker({ root: cloneA, env: process.env, debounceMs: 0, clock, spawnGit: upstreamGoneSpawn(() => gone), fileProblem: () => { filed = true } })
  assert.deepEqual(result, { result: "ok" })
  assert.deepEqual(clock.waits, [0, 2000], "one re-check was enough")
  assert.equal(filed, false)
  assert.equal(originCommitCount(origin), 2, "the commit reached origin once the upstream was back")
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).blocked, false)
})

test("a hold started after a save keeps the worker already waiting from pushing, until it ends", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-held-push-"), COPILOT_AGENT_SESSION_ID: "held" }
  await writeAndCommit(root, "card.md", "card\n", "card")
  const held = await runPushWorker({ root, env, clock: { ...instantClock, sleep: async () => setPushHold(env, true) } })
  assert.deepEqual(held, { result: "skipped", reason: "pushes_held" })
  let said = ""
  const out = { write: (text) => { said += text } }
  await runSyncPushCli({ argv: ["--root", root], env, io: { stdout: out, stderr: out }, runWorker: async () => held })
  assert.match(said, /skipped: this session holds Desk's pushes until desk_doctor is called with `hold_pushes: false`; nothing was pushed/u)
  assert.equal(originCommitCount(origin), 1)
  setPushHold(env, false)
  assert.equal((await runPushWorker({ root, env, clock: instantClock })).result, "ok")
  assert.equal(originCommitCount(origin), 2)
})
