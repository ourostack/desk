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
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { mkFakeRealRoot } from "../_fake_real_root.js"
import { lastStartRootKey, resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { DESK_TEST_REAL_STATE } from "../../../../../plugins/desk/mcp/src/runtime/test-state-guard.js"
import { deskProblemCard } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-template.js"
import { recordPendingIsolation } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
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
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, killed: false, unref() {}, script: args[0] })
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
  assert.equal(started[4].script, "newer.js")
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

test("one server has one push worker at work: a save made while it runs waits for it in a small shell, and later saves share that wait", { skip: process.platform === "win32" }, async () => {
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
  // What the shell is told: how long to sleep, whom to wait for, for how long at most (while that one waits for checks, then ever), where that is recorded, and how long to wait for how much memory.
  const wait = (child) => child.args.slice(3, 11)
  const limits = ["30", "3600", syncStatusPath({ root, env: process.env }), "/proc/meminfo", "196608", "120"]
  save()
  assert.equal(children[0].cmd, "/bin/sh")
  assert.deepEqual(wait(children[0]), ["2", "0", ...limits], "nothing runs yet, so only the debounce is waited out")
  assert.deepEqual(children[0].args.slice(11), [process.execPath, children[0].args[12], "--root", root, "--branch", "main", "--debounce-ms", "0"])
  time = 4000
  save()
  assert.deepEqual(wait(children[1]), ["2", "1000", ...limits], "the first worker is at work, so the next one waits for it")
  time = 35_999
  save()
  assert.equal(children.length, 2, "a save shares a worker that is still waiting for its turn")
  time = 36_000
  save()
  assert.equal(children.length, 3, "after 30 seconds it may have started, so it cannot take another save")
  children[1].exitCode = 0
  time = 38_000
  save()
  assert.equal(children.length, 4, "the worker before it ended and its own debounce is over")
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
  const script = shell.args[1]
  const timed = (...args) => {
    const from = performance.now()
    const run = spawnSync(shell.cmd, ["-c", script, "desk-push", ...args, path.join(root, "no-meminfo"), "1", "0", process.execPath, "-p", "'its turn'"], { encoding: "utf8", timeout: 30_000 })
    return { said: run.stdout.trim(), ms: performance.now() - from }
  }
  const before = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { stdio: "ignore" })
  const ended = new Promise((resolve) => before.once("exit", resolve))
  const child = spawn(shell.cmd, ["-c", script, "desk-push", "0", String(before.pid), "1", "60", path.join(root, "no-status"), path.join(root, "no-meminfo"), "1", "0", process.execPath, "-p", "'its turn'"], { stdio: ["ignore", "pipe", "inherit"] })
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
  const run = spawnSync(shell, ["-c", args[1], "desk-push", "0", "0", "30", "60", "no-status", meminfo, "196608", "2", process.execPath, "-p", "'its turn'"], { encoding: "utf8", timeout: 30_000 })
  assert.equal(run.stdout.trim(), "its turn")
  assert.ok(performance.now() - from >= 1900)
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

// ---------------------------------------------------------------------------
// runSyncPushCli.
// ---------------------------------------------------------------------------

const cliIo = () => {
  const out = { stdout: "", stderr: "" }
  return { out, io: { stdout: { write: (text) => { out.stdout += text } }, stderr: { write: (text) => { out.stderr += text } } } }
}

test("runSyncPushCli answers a missing --root or an unknown flag with one usage line and exit 2", async () => {
  for (const argv of [[], ["--root", "/x", "--bogus", "y"]]) {
    const { out, io } = cliIo()
    assert.equal(await runSyncPushCli({ argv, env: {}, io, runWorker: async () => assert.fail("must not run") }), 2)
    assert.equal(out.stdout, "")
    assert.match(out.stderr, /^sync-push\.js: .*--(root|bogus).*Fix: .*\n$/u)
  }
})

test("runSyncPushCli --help prints the usage on stdout", async () => {
  const { out, io } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--help"], env: {}, io, runWorker: async () => assert.fail("must not run") }), 0)
  assert.match(out.stdout, /--root/u)
})

test("runSyncPushCli parses --root and --debounce-ms and passes them to runWorker", async () => {
  let called = null
  const exitCode = await runSyncPushCli({
    argv: ["--root", "/x", "--debounce-ms", "500"],
    env: { A: "1" },
    runWorker: async (args) => { called = args },
  })
  assert.equal(exitCode, 0)
  assert.deepEqual(called, { root: "/x", env: { A: "1" }, debounceMs: 500 })
})

test("runSyncPushCli falls back to DEFAULT_DEBOUNCE_MS when --debounce-ms is omitted", async () => {
  let called = null
  await runSyncPushCli({ argv: ["--root", "/x"], env: {}, runWorker: async (args) => { called = args } })
  assert.equal(called.debounceMs, DEFAULT_DEBOUNCE_MS)
})

test("the recovery CLI fails a blocked publication instead of returning success", async () => {
  const root = await mkTempRoot("desk-publication-cli-")
  const env = { XDG_STATE_HOME: await mkTempRoot("desk-publication-cli-state-") }
  const statusFile = syncStatusPath({ root, env })
  for (const diagnostic of [null, "PR check workspace-policy failed. Fix: gh pr checks https://github.example/example/workspace/pull/42; token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"]) {
    if (diagnostic !== null) {
      await fs.mkdir(path.dirname(statusFile), { recursive: true })
      await fs.writeFile(statusFile, JSON.stringify({ error: diagnostic }))
    }
    const { out, io } = cliIo()
    assert.equal(await runSyncPushCli({
      argv: ["--root", root], env, io,
      runWorker: async () => ({ result: "blocked", reason: "publication_blocked", unpushed: 1 }),
    }), 1)
    assert.match(out.stderr, /publication.*blocked/iu)
    assert.match(out.stderr, /local commits.*preserved/iu)
    assert.match(out.stderr, /Fix:.*sync-push\.js/u)
    assert.match(out.stderr, /friction_add with \{"error_code":"sync_push_publication_blocked"\}/u)
    assert.doesNotMatch(out.stderr, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/u)
    if (diagnostic !== null) assert.match(out.stderr, /workspace-policy failed/u)
  }
})

test("the recovery CLI exits 0 for a skipped and a finished run", async () => {
  for (const result of ["skipped", "ok"]) {
    assert.equal(await runSyncPushCli({
      argv: ["--root", "/made-up/workspace"], env: {},
      runWorker: async () => ({ result }),
    }), 0)
  }
})

test("runSyncPushCli warns when a completed publication exceeds the 60 s SLO and stays quiet within SLO (#2683)", async () => {
  const root = await mkTempRoot("desk-publication-slo-cli-")
  const env = { XDG_STATE_HOME: await mkTempRoot("desk-publication-slo-cli-state-") }
  let pushSeq = 0
  const runCase = async (publication) => {
    pushSeq += 1
    const { out, io } = cliIo()
    const code = await runSyncPushCli({
      argv: ["--root", root], env, io,
      runWorker: async () => {
        updateSyncStatus(root, env, {
          blocked: false, last_push_at: new Date(Date.UTC(2026, 0, 1, 0, 0, pushSeq)).toISOString(),
          last_delivered_count: 1, publication,
        })
        return { result: "ok" }
      },
    })
    assert.equal(code, 0)
    return out.stdout
  }
  const fast = await runCase({ url: "https://github.example/o/r/pull/1", duration_ms: 40_000 })
  assert.match(fast, /delivered 1 local commit\(s\)/u)
  assert.doesNotMatch(fast, /Warning:/u)
  const slowNamed = await runCase({ url: "https://github.example/o/r/pull/2", duration_ms: 92_000, slo_ms: 60_000, slo_exceeded: true, slow_checks: ["no-tandem-source", "cit-check"] })
  assert.match(slowNamed, /Warning: publication took 92s \(over the 60s SLO; waited on no-tandem-source, cit-check\)\./u)
  const slowDefault = await runCase({ url: "https://github.example/o/r/pull/3", duration_ms: 65_000, slo_exceeded: true })
  assert.match(slowDefault, /Warning: publication took 65s \(over the 60s SLO\)\./u)

  // A reconciled block whose settlement merged a slow PR also surfaces the SLO warning.
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", last_push_at: "2026-01-01T00:01:00.000Z" })
  const { out: recOut, io: recIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", root], env, io: recIo,
    runWorker: async () => {
      updateSyncStatus(root, env, {
        blocked: false, last_push_at: "2026-01-01T00:02:00.000Z", last_delivered_count: 0,
        publication: { url: "https://github.example/o/r/pull/4", duration_ms: 70_000, slo_exceeded: true },
      })
      return { result: "ok" }
    },
  }), 0)
  assert.match(recOut.stdout, /earlier block cleared\. Warning: publication took 70s \(over the 60s SLO\)\./u)
})

// ---------------------------------------------------------------------------
// finalUnpushedCheck (sync-end.cjs's own SessionEnd/sessionEnd safety net).
// ---------------------------------------------------------------------------

test("finalUnpushedCheck reports clean with no remote configured", async () => {
  const root = await mkPlainRepo()
  await writeAndCommit(root, "a.md", "a\n", "a")
  assert.deepEqual(finalUnpushedCheck({ root, env: process.env }), { state: "clean" })
})

test("finalUnpushedCheck reports clean when a remote exists but there is no upstream", async () => {
  const root = await mkPlainRepo()
  const origin = await mkBareOrigin()
  git(root, ["remote", "add", "origin", origin])
  await writeAndCommit(root, "a.md", "a\n", "a")
  assert.deepEqual(finalUnpushedCheck({ root, env: process.env }), { state: "clean" })
})

test("finalUnpushedCheck reports clean when nothing is ahead of the upstream", async () => {
  const { cloneA } = await mkOriginWithClone()
  assert.deepEqual(finalUnpushedCheck({ root: cloneA, env: process.env }), { state: "clean" })
})

test("finalUnpushedCheck reports unpushed and records a fresh blocked status when nothing was recorded yet", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }), null)

  const result = finalUnpushedCheck({ root: cloneA, env: process.env })
  assert.equal(result.state, "unpushed")
  assert.match(result.diagnostic, /Desk problem: desk-sync/)
  assert.match(result.diagnostic, /unpushed_at_session_end/)
  assert.match(result.diagnostic, /file: not filed:/)

  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.reason, "unpushed_at_session_end")
  assert.deepEqual(status.paths, [])
})

test("finalUnpushedCheck preserves a more specific reason and paths the worker already recorded, without overwriting them", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const recordedAt = new Date(0).toISOString()
  const seeded = { blocked: true, reason: "pull_rebase_failed", paths: ["conflict.md"], at: recordedAt }
  const statusFile = syncStatusPath({ root: cloneA, env: process.env })
  mkdirSync(path.dirname(statusFile), { recursive: true, mode: 0o700 })
  writeFileSync(statusFile, `${JSON.stringify(seeded)}\n`)

  const result = finalUnpushedCheck({ root: cloneA, env: process.env })
  assert.equal(result.state, "unpushed")
  assert.match(result.diagnostic, /pull_rebase_failed/)
  assert.deepEqual(readSyncStatus({ root: cloneA, env: process.env }), seeded, "an already-blocked status is left exactly as the worker recorded it")
})

test("a fetch stamp cannot keep a stale pending count when session end cannot read it (#3498)", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const env = process.env
  await writeAndCommit(root, "local.md", "local\n", "local save")
  const block = { blocked: true, reason: "conflict", paths: ["local.md"], unpushed: 1 }
  for (const patch of [{ fetchedAt: 1 }, { fetchedAt: 2, ffReady: null }, { fetchedAt: 3, reason: "admission_blocked", unpushed: 2 }]) {
    updateSyncStatus(root, env, block)
    let concurrent
    const spawnGit = (cmd, args, opts) => {
      if (!args.includes("--cherry-pick")) return spawnSync(cmd, args, opts)
      concurrent = updateSyncStatus(root, env, patch)
      return { status: 128, stdout: "", stderr: "fatal: unable to read object" }
    }
    const result = finalUnpushedCheck({ root, env, spawnGit })
    assert.equal(result.state, "unpushed")
    assert.deepEqual(readSyncStatus({ root, env }), { ...concurrent, unpushed: patch.unpushed ?? null })
  }
})

test("a delayed unreadable session-end count cannot restore a block cleared by delivery (#3498)", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const env = process.env
  await writeAndCommit(root, "local.md", "local\n", "local save")
  updateSyncStatus(root, env, { blocked: true, reason: "conflict", paths: ["local.md"], unpushed: 1 })
  let delivered
  const spawnGit = (cmd, args, opts) => {
    if (!args.includes("--cherry-pick")) return spawnSync(cmd, args, opts)
    git(root, ["push", "-q", "origin", "main"])
    delivered = updateSyncStatus(root, env, { blocked: false, reason: null, paths: [], unpushed: 0, last_push_at: new Date().toISOString() })
    return { status: 128, stdout: "", stderr: "fatal: unable to read object" }
  }
  const result = finalUnpushedCheck({ root, env, spawnGit })
  assert.ok(delivered)
  assert.deepEqual(readSyncStatus({ root, env }), delivered)
  assert.deepEqual(result, { state: "clean" })
})

test("session end counts the save made after a concurrent delivery instead of trusting its zero (#3498)", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const env = process.env
  await writeAndCommit(root, "old.md", "older\n", "earlier save")
  updateSyncStatus(root, env, { blocked: true, reason: "conflict", paths: ["old.md"], unpushed: 1 })
  let delivered
  const spawnGit = (cmd, args, opts) => {
    if (!delivered && args.includes("--cherry-pick")) {
      git(root, ["push", "-q", "origin", "main"])
      delivered = updateSyncStatus(root, env, { blocked: false, reason: null, paths: [], unpushed: 0, last_push_at: new Date().toISOString() })
      writeFileSync(path.join(root, "new.md"), "newer\n")
      git(root, ["add", "new.md"])
      git(root, ["commit", "-qm", "new save"])
    }
    return spawnSync(cmd, args, opts)
  }
  const result = finalUnpushedCheck({ root, env, spawnGit })
  assert.equal(result.state, "unpushed")
  assert.match(result.diagnostic, /1 local commit.*unpushed_at_session_end/u)
  const status = readSyncStatus({ root, env })
  assert.equal(status.reason, "unpushed_at_session_end")
  assert.equal(status.unpushed, 1)
  assert.deepEqual(status.paths, [])
  assert.equal(status.last_push_at, delivered.last_push_at)
})

test("finalUnpushedCheck falls back to its own reason when an existing blocked status has none", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const statusFile = syncStatusPath({ root: cloneA, env: process.env })
  mkdirSync(path.dirname(statusFile), { recursive: true, mode: 0o700 })
  writeFileSync(statusFile, `${JSON.stringify({ blocked: true })}\n`)

  const result = finalUnpushedCheck({ root: cloneA, env: process.env })
  assert.match(result.diagnostic, /unpushed_at_session_end/)
  assert.deepEqual(readSyncStatus({ root: cloneA, env: process.env }), { blocked: true }, "an already-blocked status is never rewritten, even with no reason of its own")
})

test("under a node:test run, finalUnpushedCheck still reports unpushed even though its own status write is refused", async (t) => {
  // Fix round for PR #101 (review: CHANGES NEEDED). Ruling (b): finalUnpushedCheck computes "unpushed" straight from
  // Git, independent of whether it manages to record that in the status file; a status write that cannot be
  // persisted -- an unwritable folder, or here, the state guard refusing a real, non-temp state home under what
  // looks like a node:test run -- must never be reported as "unavailable" just because the write failed. It used to
  // reject with DESK_TEST_REAL_STATE here (the same uncaught-crash shape, since updateSyncStatus
  // had the identical unguarded throw); now the write degrades to a no-op and finalUnpushedCheck's own git-derived
  // answer is untouched. Only the state directory is faked; the Git root stays a real, temp-based fixture.
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  const fakeReal = mkFakeRealRoot("desk-sync-worker-status-fake-real-")
  t.after(() => removeTree(fakeReal))
  const env = { HOME: fakeReal }
  const result = finalUnpushedCheck({ root: cloneA, env })
  assert.equal(result.state, "unpushed")
  assert.match(result.diagnostic, /Desk problem: desk-sync/)
  assert.match(result.diagnostic, /unpushed_at_session_end/)
  assert.equal(existsSync(path.join(fakeReal, ".local")), false, "the guard refuses before creating anything under the fake real home; the status write is best-effort only")
})

test("a non-Git folder has no upstream, skips the push worker cleanly, and never spawns the detached filer", async () => {
  const root = await mkTempRoot("desk-sync-worker-nongit-")
  let filed = null
  const result = await runPushWorker({
    root,
    env: process.env,
    debounceMs: 0,
    clock: instantClock,
    fileProblem: (args) => { filed = args },
  })
  assert.deepEqual(result, { result: "skipped" })
  assert.equal(filed, null)
  assert.equal(readSyncStatus({ root, env: process.env }), null)
  assert.equal(upstreamAbsent(root, spawnSync), true)
  // Another status 128 error (not "not a git repository") is still treated as unreadable, not absent.
  const unreadable = () => ({ status: 128, stdout: "", stderr: "fatal: unreadable config" })
  assert.equal(upstreamAbsent(root, unreadable), false)
})

test("queueDeskProblemFiling defaults --fix-attempt to not recorded and scrubs explicit fixAttempt text (#2206)", (t) => {
  const captured = []
  const spawnImpl = (cmd, args) => {
    captured.push({ cmd, args })
    return { on: () => {}, unref: () => {} }
  }
  const env = fixtureFilerEnv(t)
  queueDeskProblemFiling({ root: "/some/root", env, reason: "pending_unreadable: exit 128", host: "claude", spawnImpl })
  const firstIdx = captured[0].args.indexOf("--fix-attempt")
  assert.equal(captured[0].args[firstIdx + 1], "not recorded")

  queueDeskProblemFiling({ root: "/some/root", env, reason: "pending_unreadable: blank fix", host: "claude", fixAttempt: "   ", spawnImpl })
  const secondIdx = captured[1].args.indexOf("--fix-attempt")
  assert.equal(captured[1].args[secondIdx + 1], "not recorded")

  queueDeskProblemFiling({
    root: "/some/root", env, reason: "pending_unreadable: explicit", host: "claude",
    fixAttempt: "checked /Users/alice/secret-desk; no replay or push ran", spawnImpl,
  })
  const thirdIdx = captured[2].args.indexOf("--fix-attempt")
  assert.doesNotMatch(captured[2].args[thirdIdx + 1], /\/Users\/alice|secret-desk/u)
  assert.match(captured[2].args[thirdIdx + 1], /no replay or push ran/u)
})

test("pending_unreadable retains bounded scrubbed Git detail and truthfully reports no replay or push ran (#2206)", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  let filed = null
  const failRead = (cmd, args, opts) => (args.includes("--cherry-pick")
    ? { status: 128, stdout: "", stderr: "fatal: unable to open '/Users/alice/secret-desk/.git/refs/remotes/origin/secret-branch': Permission denied\n" }
    : spawnSync(cmd, args, opts))

  const result = await runPushWorker({
    root: cloneA, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failRead,
    fileProblem: (args) => { filed = args },
  })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.reason, "pending_unreadable")
  assert.equal(status.unpushed, null)
  assert.match(status.error, /^git rev-list exited 128: fatal: unable to open '<redacted path>': Permission denied$/u)
  assert.doesNotMatch(status.error, /alice|secret-desk|secret-branch/u)
  assert.equal(filed.reason, `pending_unreadable: ${status.error}`)
  assert.equal(filed.fixAttempt, "checked whether the upstream was absent; no replay or push ran")
  assert.doesNotMatch(filed.fixAttempt, /replayed the local commits|retried a rejected push/u)

  const card = deskProblemCard({ mechanism: "desk-sync", deskVersion: "3.2.0", host: filed.host, rawText: filed.reason, fixAttempt: filed.fixAttempt })
  assert.match(card.body, /Error: pending_unreadable: git rev-list exited 128:/u)
  assert.match(card.body, /Fix attempted: checked whether the upstream was absent; no replay or push ran/u)
  assert.doesNotMatch(card.body, /error text withheld|alice|secret-desk|secret-branch/u)

  const withErrorNote = deskPushNote({ root: cloneA, env: process.env, spawnGit: failRead, note: "pushing" })
  assert.match(withErrorNote.desk_note, /git rev-list exited 128/u)
  updateSyncStatus(cloneA, process.env, { error: null })
  const legacyNote = deskPushNote({ root: cloneA, env: process.env, spawnGit: failRead, note: "pushing" })
  assert.doesNotMatch(legacyNote.desk_note, /\(\)/u)
  // A subsequent unreadable read fills in missing detail on a legacy pending_unreadable block without changing its reason.
  await runPushWorker({ root: cloneA, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failRead, fileProblem: () => assert.fail("held block does not refile") })
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).error, status.error)
})

test("a partial clone keeps the save local until Git can compare the fetched patch (#3498)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  git(origin, ["config", "uploadpack.allowFilter", "true"])
  const root = await mkTempRoot("desk-sync-worker-partial-")
  git(root, ["clone", "-q", "--no-local", "--filter=blob:none", "-b", "main", origin, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await writeAndCommit(root, "seed.md", "seed\nlocal\n", "local edit")
  const local = git(root, ["rev-parse", "HEAD"])
  await writeAndCommit(cloneA, "seed.md", "incoming\nseed\n", "incoming edit")
  git(cloneA, ["push", "-q", "origin", "main"])
  const incoming = git(origin, ["rev-parse", "main:seed.md"]).trim()
  const missing = () => git(root, ["rev-list", "--objects", "--all", "--missing=print"]).split("\n").includes(`?${incoming}`)
  const reports = []
  const limits = []
  let fetched = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push") || args.includes("cherry-pick") || args.includes("worktree")) assert.fail("no delivery from an unreadable list")
    if (fetched && args.includes("--cherry-pick")) {
      assert.ok(missing(), "the branch fetch left the incoming blob on the promisor")
      limits.push(opts.timeout)
      if (limits.length === 1) return { status: 0, error: { code: "ETIMEDOUT" }, stdout: local, stderr: "" }
      // Only the implicit fetch inside rev-list is unavailable.
      return spawnSync(cmd, args, { ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: "" } })
    }
    const out = spawnSync(cmd, args, opts)
    if (args.includes("fetch") && out.status === 0) fetched = true
    return out
  }
  const options = { root, clock: instantClock, fileProblem: report => reports.push(report) }
  assert.deepEqual(await runPushWorker({ ...options, spawnGit }), { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.deepEqual(limits, [10_000, 30_000])
  assert.equal(reports.length, 1)
  assert.match(reports[0].reason, /^pending_unreadable: git rev-list exited 128 \(retried once\)/u)
  assert.doesNotMatch(reports[0].reason, /desk-sync-worker-|[0-9a-f]{40}/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), local)
  assert.equal(originCommitCount(origin), 2)

  const note = deskPushNote({ root, note: "pushing" })
  assert.equal(note.desk_push_blocked, "pending_unreadable")
  assert.equal(note.desk_unpushed, undefined)
  const end = finalUnpushedCheck({ root, env: process.env })
  assert.equal(end.state, "unpushed")
  assert.match(end.diagnostic, /push status unknown at session end/u)
  assert.equal(readSyncStatus({ root, env: process.env }).unpushed, null)
  assert.ok(missing(), "save replies and session end do not fetch objects")

  assert.deepEqual(await runPushWorker(options), { result: "ok" })
  assert.equal(missing(), false)
  assert.equal(git(origin, ["show", "main:seed.md"]), "incoming\nseed\nlocal\n")
  assert.equal(readSyncStatus({ root, env: process.env }).unpushed, 0)
})

test("a signal without a timeout cannot clear the queue or claim a timeout retry (#3498)", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  const env = process.env
  for (const [status, reason] of [[null, "pending_unreadable"], [0, "conflict"]]) {
    if (reason === "conflict") updateSyncStatus(root, env, { blocked: true, reason, unpushed: 1 })
    let reads = 0
    const spawnGit = (cmd, args, opts) => {
      if (!args.includes("--cherry-pick")) return spawnSync(cmd, args, opts)
      reads++
      return { status, signal: "SIGTERM", stdout: "", stderr: "" }
    }
    const end = finalUnpushedCheck({ root, env, spawnGit })
    assert.equal(reads, 1)
    assert.equal(end.state, "unpushed")
    const recorded = readSyncStatus({ root, env })
    assert.equal(recorded.reason, reason)
    assert.equal(recorded.unpushed, null)
  }
})

test("a zero-exit timeout gets a fresh pending list before and after fetch (#3024)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const first = git(cloneA, ["rev-parse", "HEAD"]).trim()
  await writeAndCommit(cloneA, "second.md", "second\n", "second")
  const reads = { before: 0, after: 0 }
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("--cherry-pick")) {
      const phase = args.at(-1).includes("@{u}") ? "before" : "after"
      reads[phase] += 1
      if (reads[phase] === 1) {
        return { status: 0, error: { code: "ETIMEDOUT" }, stdout: phase === "before" ? "" : `${first}\n`, stderr: "" }
      }
    }
    if (args.includes("fetch")) assert.equal(reads.before, 2, "read the pending list again before fetching")
    if (args.includes("push")) assert.equal(reads.after, 2, "read the fetched range again before pushing")
    return spawnSync(cmd, args, opts)
  }
  const reports = []
  const result = await runPushWorker({
    root: cloneA, clock: instantClock, spawnGit, retryDelaysMs: [], fileProblem: (args) => reports.push(args.reason),
  })
  assert.deepEqual(reports, [])
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), "seed\nfirst\nsecond\n")
})

test("two zero-exit timeouts keep the pending count unknown and report the retry once (#3024)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "local.md", "local\n", "local")
  const local = git(cloneA, ["rev-parse", "HEAD"]).trim()
  let reads = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("--cherry-pick")) {
      reads += 1
      return { status: 0, error: { code: "ETIMEDOUT" }, stdout: reads === 1 ? `${local}\n` : "", stderr: "" }
    }
    if (args.includes("fetch") || args.includes("push") || args.includes("cherry-pick")) assert.fail("no delivery from an incomplete list")
    return spawnSync(cmd, args, opts)
  }
  const reports = []
  const result = await runPushWorker({
    root: cloneA, clock: instantClock, spawnGit, fileProblem: (args) => reports.push(args),
  })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(reads, 2)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].reason, "pending_unreadable: git rev-list exited 0 (ETIMEDOUT, retried once) (no stderr)")
  assert.match(reports[0].fixAttempt, /retried .* once after timeout .*; no replay or push ran/u)
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).unpushed, null)
  assert.equal(originCommitCount(origin), 1)
})

for (const command of ["rev-list", "rev-parse"]) test(`after both post-fetch ${command} reads time out, the worker backs off and rechecks both tips before replay (#2989, #3786)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const elsewhere = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const first = git(cloneA, ["rev-parse", "HEAD"]).trim()
  await writeAndCommit(cloneA, "second.md", "second\n", "second")
  const files = []
  const limits = []
  let fetches = 0
  let recovered = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetches++
    const reading = command === "rev-list" ? args.includes("--cherry-pick") : args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main"
    if (fetches && !recovered && reading) {
      limits.push(opts.timeout)
      return { status: null, signal: "SIGTERM", stdout: `${first}\n`, stderr: "", error: { code: "ETIMEDOUT" } }
    }
    if (args.includes("push") || args.includes("cherry-pick")) assert.ok(recovered && fetches > 1, "no delivery from partial output")
    return spawnSync(cmd, args, opts)
  }
  const clock = { sleep: async (ms) => {
    if (!ms) return
    const status = readSyncStatus({ root: cloneA, env: process.env })
    assert.equal(status.blocked, true)
    assert.equal(status.reason, "pending_unreadable")
    assert.equal(status.unpushed, null)
    assert.equal(status.error, `git ${command} failed (ETIMEDOUT, signal SIGTERM, retried once)`)
    assert.equal(originCommitCount(origin), 1)
    recovered = true
    await writeAndCommit(elsewhere, "first.md", "first\n", "first already delivered elsewhere")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await writeAndCommit(cloneA, "third.md", "third\n", "third")
  } }
  const result = await runPushWorker({
    root: cloneA, debounceMs: 0, clock, spawnGit, retryDelaysMs: [5], findNewerScript: () => null,
    fileProblem: (args) => files.push(args),
  })
  assert.deepEqual(result, { result: "ok" })
  assert.deepEqual(limits, [10_000, 30_000])
  assert.deepEqual(files, [])
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), "seed\nfirst already delivered elsewhere\nsecond\nthird\n")
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).unpushed, 0)
})

test("an exhausted fetched-tip timeout cannot pass off a local commit as published even on exit zero (#3786)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "local.md", "local\n", "local")
  const local = git(cloneA, ["rev-parse", "HEAD"])
  const reports = []
  let fetches = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetches++
    assert.ok(fetches <= 2, "a timed-out tip must not restart delivery outside the retry budget")
    if (fetches && args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main") {
      return { status: 0, stdout: local, error: { code: "ETIMEDOUT" } }
    }
    if (args.includes("push") || args.includes("cherry-pick")) assert.fail("cannot deliver without the fetched tip")
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({
    root: cloneA, clock: instantClock, spawnGit, retryDelaysMs: [5], findNewerScript: () => null,
    fileProblem: ({ reason }) => reports.push(reason),
  })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(fetches, 2)
  assert.deepEqual(reports, ["pending_unreadable: git rev-parse exited 0 (ETIMEDOUT, retried once) (no stderr)"])
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).unpushed, null)
  assert.equal(git(cloneA, ["rev-parse", "HEAD"]), local)
  assert.equal(originCommitCount(origin), 1)
})

test("a post-fetch timeout cannot hide a failed pre-fetch read after a worker handoff (#2989)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "local.md", "local\n", "local")
  let fetched = false
  const reports = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetched = true
    if (fetched && args.includes("--cherry-pick")) {
      if (args.at(-1).includes("@{u}")) return { status: 128, stderr: "fatal: bad revision '@{u}...HEAD'\n" }
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const options = {
    root: cloneA, clock: instantClock, spawnGit, retryDelaysMs: [5],
    fileProblem: (args) => reports.push(args.reason),
  }
  const handoff = await runPushWorker({
    ...options,
    findNewerScript: () => ({ version: "3.2.2000", pluginRoot: cloneA, script: "synthetic-worker.js" }),
    spawnHandoff: () => ({ on() {}, unref() {} }),
  })
  assert.equal(handoff.result, "handed_off")
  assert.deepEqual(reports, [])
  const result = await runPushWorker(options)
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(reports.length, 1)
  assert.match(reports[0], /^pending_unreadable: git rev-list exited 128/u)
  assert.equal(originCommitCount(origin), 1)
})

test("a failed post-fetch read cannot publish a partial list or roll back a newer checkpoint (#2989)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const remote = git(cloneA, ["rev-parse", "HEAD"]).trim()
  await writeAndCommit(cloneA, "held.md", "local only\n", "held")
  const base = git(cloneA, ["rev-parse", "HEAD"]).trim()
  await writeAndCommit(cloneA, "new.md", "still local\n", "new")
  const quarantine = {
    base_head: base, remote_tip: remote, paths: [{ path: "held.md", onto_entry: null }],
    withheld_commits: [base], skipped_commits: [],
  }
  updateSyncStatus(cloneA, process.env, { quarantine, partial_delivery: true })
  const newer = { ...quarantine, base_head: git(cloneA, ["rev-parse", "HEAD"]).trim() }
  const failRead = (patch) => (cmd, args, opts) => {
    if (args.includes("rev-list") && args.at(-1).startsWith(`${base}..`)) {
      updateSyncStatus(cloneA, process.env, patch)
      return { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: { code: "ETIMEDOUT" } }
    }
    if (args.includes("push") || args.includes("cherry-pick")) assert.fail("cannot publish without a complete list")
    return spawnSync(cmd, args, opts)
  }
  const options = { root: cloneA, clock: instantClock, retryDelaysMs: [], fileProblem() {} }
  const result = await runPushWorker({ ...options, spawnGit: failRead({ quarantine: newer, paths: ["held.md"], last_delivered_count: 1 }) })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.deepEqual(status.quarantine, newer)
  assert.deepEqual(status.paths, ["held.md"])
  assert.equal(status.last_delivered_count, 1)
  assert.equal(status.partial_delivery, true)
  // Both workers can start and finish with no quarantine, while one has retired a receipt the other just read.
  const receipt = {
    candidate: remote, base_head: base, quarantine_paths: quarantine.paths, withheld_commits: [base],
    skipped_commits: [], delivered: [], delivered_paths: [], paths: ["held.md"], blocking: [],
  }
  updateSyncStatus(cloneA, process.env, { quarantine: null, pending_isolations: [receipt] })
  const cleared = { quarantine: null, pending_isolations: [], paths: [], partial_delivery: false }
  const again = await runPushWorker({ ...options, spawnGit: failRead(cleared) })
  assert.deepEqual(again, result)
  const after = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(after.quarantine, null)
  assert.equal(after.partial_delivery, false)
  assert.deepEqual(after.pending_isolations, [])
  assert.equal(originCommitCount(origin), 1)
})

// Let another writer queue a commit and change the checkout just as the worker looks for more work.
function duringPostPushRead(root, changeCheckout, readNumber = 1, spawnGit = spawnSync) {
  let pushed = false
  let reads = 0
  return (cmd, args, opts) => {
    if (pushed && args.includes("--cherry-pick") && ++reads === readNumber) {
      writeFileSync(path.join(root, "queued.md"), "queued\n")
      git(root, ["add", "queued.md"])
      git(root, ["commit", "-qm", "queued"])
      const restore = changeCheckout()
      const read = spawnGit(cmd, args, opts)
      restore?.()
      return read
    }
    const result = spawnGit(cmd, args, opts)
    if (args.includes("push") && result.status === 0) pushed = true
    return result
  }
}

for (const [when, ...steps] of [
  ["between the post-push list and both counts are delivered without filing a problem (#3684)", "--cherry-pick", "--count"],
  ["during the post-push check and again during its recheck are delivered without filing a problem (#3935)", "--cherry-pick", "--cherry-pick"],
]) test(`saves arriving ${when}`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  let pushed = false
  const names = ["later", "last"]
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0) pushed = true
    if (pushed && args.includes("rev-list") && args.includes(steps[0])) {
      steps.shift()
      const name = names.shift()
      writeFileSync(path.join(cloneA, `${name}.md`), `${name}\n`)
      git(cloneA, ["add", `${name}.md`])
      git(cloneA, ["commit", "-qm", name])
    }
    return result
  }
  const reports = []
  const result = await runPushWorker({ root: cloneA, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(reports, [])
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), "seed\nfirst\nlater\nlast\n")
})

for (const [fault, detail] of [
  ["missing row", /pending commit list and count disagree/u],
  ["inconsistent total", /counts disagree with the local count/u],
  ["invalid count", /invalid local commit count/u],
  ["invalid tip", /git rev-parse.*invalid commit ID/u],
]) test(`post-push ${fault}: the count stays unknown and the report names the failed check (#3684)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  let queued = false
  const spawnGit = duringPostPushRead(cloneA, () => { queued = true }, 1, (cmd, args, opts) => {
    if (queued && args.includes("rev-list")) {
      if (["missing row", "invalid tip"].includes(fault) && args.includes("--cherry-pick")) return { status: 0, stdout: "", stderr: "" }
      if (fault === "inconsistent total" && args.includes("--count") && !args.includes("--cherry-mark")) return { status: 0, stdout: "2\n", stderr: "" }
      if (fault === "invalid count" && args.includes("--count")) return { status: 0, stdout: "private-data\n", stderr: "warning: unrelated Git setting\n" }
    }
    if (queued && fault === "invalid tip" && args.includes("rev-parse") && args.at(-1).endsWith("^{commit}")) return { status: 0, stdout: "private-data\n", stderr: "" }
    return spawnSync(cmd, args, opts)
  })
  const reports = []
  const result = await runPushWorker({ root: cloneA, clock: instantClock, spawnGit, fileProblem: report => reports.push(report) })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(originCommitCount(origin), 2)
  assert.equal(git(cloneA, ["log", "-1", "--format=%s"]), "queued\n")
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.unpushed, null)
  assert.ok(status.last_push_at)
  assert.equal(reports.length, 1)
  assert.match(reports[0].fixAttempt, /completed an earlier delivery round/u)
  assert.equal(reports[0].reason, `pending_unreadable: ${status.error}`)
  assert.match(status.error, detail)
  assert.equal(reports[0].fixAttempt.includes("rechecked"), !fault.startsWith("invalid"))
  assert.doesNotMatch(reports[0].fixAttempt, /timeout/u)
  assert.doesNotMatch(status.error, /private-data|unrelated Git setting|no stderr|refs\/|[0-9a-f]{40}/u)
})

test("a brief detach while checking for more work delivers the queued commit without filing a problem (#3419)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  git(cloneA, ["remote", "rename", "origin", "shared"])
  git(cloneA, ["checkout", "-qb", "work"])
  git(cloneA, ["push", "-qu", "shared", "work"])
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const spawnGit = duringPostPushRead(cloneA, () => {
    git(cloneA, ["checkout", "-q", "--detach", "HEAD^"])
    return () => git(cloneA, ["checkout", "-q", "work"])
  })
  const reports = []
  const result = await runPushWorker({ root: cloneA, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(reports, [])
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "work"]), "seed\nfirst\nqueued\n")
  assert.equal(originCommitCount(origin), 1)
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).last_delivered_count, 2)
})

async function addOtherBranch(root, privateCommit) {
  git(root, ["checkout", "-qb", "other"])
  git(root, ["push", "-qu", "origin", "other"])
  if (privateCommit) await writeAndCommit(root, "private.md", "private\n", "private")
  git(root, ["checkout", "-q", "main"])
}

for (const change of ["detach", "switch branches", "unset upstream", "switch at final check"]) test(`post-push ${change}: resume on the original branch (#3419)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const switched = change.startsWith("switch")
  const final = change === "switch at final check"
  if (switched) await addOtherBranch(cloneA, !final)
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const spawnGit = duringPostPushRead(cloneA, () => {
    updateSyncStatus(cloneA, process.env, { blocked: true, reason: "auth_failed", unpushed: 1 })
    if (change === "detach") git(cloneA, ["checkout", "-q", "--detach", "HEAD^"])
    if (switched) git(cloneA, ["checkout", "-q", "other"])
    if (final) {
      mkdirSync(path.join(cloneA, "demo"))
      writeFileSync(path.join(cloneA, "demo/task.md"), "task\n")
      writeFileSync(path.join(cloneA, "demo/log.md"), "waiting\n")
    }
    if (change === "unset upstream") git(cloneA, ["branch", "--unset-upstream"])
  }, final ? 2 : 1)
  const options = { root: cloneA, clock: instantClock, quietMs: 0, fileProblem: () => assert.fail("not a Desk defect") }
  assert.deepEqual(await runPushWorker({ ...options, spawnGit }), { result: "skipped", reason: "upstream_gone" })
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).reason, "auth_failed")
  assert.equal(git(origin, ["log", "-1", "--format=%s", "main"]), "first\n")
  assert.equal(git(cloneA, ["log", "-1", "--format=%s", "main"]), "queued\n")
  if (switched) assert.equal(git(origin, ["log", "-1", "--format=%s", "other"]), "seed\n")
  if (final) {
    assert.equal(git(cloneA, ["log", "-1", "--format=%s", "other"]), "seed\n")
    assert.equal(git(cloneA, ["status", "--porcelain", "--", "demo/log.md"]), "?? demo/log.md\n")
    await removeTree(path.join(cloneA, "demo"))
  }
  if (change === "detach") assert.equal(git(cloneA, ["branch", "--show-current"]), "")
  if (change === "unset upstream") git(cloneA, ["branch", "--set-upstream-to=origin/main"])
  else git(cloneA, ["checkout", "-q", "main"])
  assert.deepEqual(await runPushWorker(options), { result: "ok" })
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), "seed\nfirst\nqueued\n")
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).blocked, false)
})

for (const privateCommit of [false, true]) test(`a retry after a second fetch fails cannot switch to another ${privateCommit ? "ahead" : "clean"} branch (#3419)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await addOtherBranch(cloneA, privateCommit)
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  let fetches = 0
  const spawnGit = duringPostPushRead(cloneA, () => {}, 1, (cmd, args, opts) =>
    args.includes("fetch") && ++fetches === 2 ? { status: 128, stderr: "fatal: could not fetch" } : spawnSync(cmd, args, opts))
  const clock = { sleep: async ms => { if (ms === 5) git(cloneA, ["checkout", "-q", "other"]) } }
  const result = await runPushWorker({
    root: cloneA, spawnGit, clock, debounceMs: 0, retryDelaysMs: [5], findNewerScript: () => null, fileProblem: () => assert.fail("not a Desk defect"),
  })
  assert.equal(git(origin, ["log", "-1", "--format=%s", "other"]), "seed\n")
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).reason, "fetch_failed")
  assert.equal(result.result, "skipped")
  assert.equal(git(cloneA, ["log", "-1", "--format=%s", "main"]), "queued\n")
})

for (const change of ["switch during backoff", "switch at launch", "remap upstream", "new save"]) test(`a fetched-tip timeout keeps its target across a release handoff: ${change} (#3786)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await addOtherBranch(cloneA, true)
  await writeAndCommit(cloneA, "waiting.md", "waiting\n", "waiting")
  let fetched = false
  let handoff
  const result = await runPushWorker({
    root: cloneA, debounceMs: 0, retryDelaysMs: [5],
    clock: { sleep: async ms => {
      if (ms === 5 && change === "switch during backoff") git(cloneA, ["checkout", "-q", "other"])
    } },
    spawnGit: (cmd, args, opts) => {
      if (args.includes("fetch")) fetched = true
      if (fetched && args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main") {
        return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
      }
      return spawnSync(cmd, args, opts)
    },
    findNewerScript: () => ({ version: "3.2.2000", pluginRoot: cloneA, script: "synthetic-worker.js" }),
    spawnHandoff: (cmd, args, opts) => {
      handoff = { argv: args.slice(1), env: opts.env }
      return { on() {}, unref() {} }
    },
    fileProblem: () => assert.fail("retry still pending"),
  })
  const blocked = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(blocked.reason, "pending_unreadable")
  assert.equal(blocked.unpushed, null)
  if (change === "switch during backoff") {
    assert.ok(!handoff, "a changed checkout needs its own worker")
    assert.deepEqual(result, { result: "skipped", reason: "upstream_gone" })
  } else {
    assert.equal(result.result, "handed_off")
    if (change === "switch at launch") git(cloneA, ["checkout", "-q", "other"])
    if (change === "remap upstream") git(cloneA, ["branch", "--set-upstream-to=origin/other", "main"])
    if (change === "new save") await writeAndCommit(cloneA, "later.md", "later\n", "later")
    const { io, out } = cliIo()
    assert.equal(await runSyncPushCli({ ...handoff, io }), 0, out.stderr)
    if (change !== "new save") assert.match(out.stdout, /original branch and upstream/u)
  }
  assert.equal(git(origin, ["log", "--format=%s", "other"]), "seed\n")
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), change === "new save" ? "seed\nwaiting\nlater\n" : "seed\n")
  if (change !== "new save") assert.deepEqual(readSyncStatus({ root: cloneA, env: process.env }), blocked)
})

test("a switch after the worker accepts the branch cannot supply another branch's tip to the push (#3419)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  await addOtherBranch(cloneA, true)
  git(cloneA, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mapped/*"])
  git(cloneA, ["fetch", "-q", "origin"])
  git(cloneA, ["update-ref", "-d", "refs/remotes/origin/main"])
  let queued = false
  const spawnGit = duringPostPushRead(cloneA, () => { queued = true }, 1, (cmd, args, opts) => {
    if (queued && args.includes("--absolute-git-dir")) {
      queued = false
      git(cloneA, ["checkout", "-q", "other"])
    }
    return spawnSync(cmd, args, opts)
  })
  await runPushWorker({ root: cloneA, spawnGit, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") })
  assert.equal(git(cloneA, ["branch", "--show-current"]), "other\n")
  assert.equal(git(cloneA, ["log", "-1", "--format=%s"]), "private\n")
  assert.doesNotMatch(git(origin, ["log", "--format=%s", "main"]), /private/u)
})

test("a receipt merged only on another branch survives a switch during ancestry checks (#3419)", async () => {
  const { cloneA } = await mkOriginWithClone()
  const base = git(cloneA, ["rev-parse", "HEAD"]).trim()
  git(cloneA, ["checkout", "-qb", "other"])
  await writeAndCommit(cloneA, "other.md", "other\n", "other")
  git(cloneA, ["push", "-qu", "origin", "other"])
  const candidate = git(cloneA, ["rev-parse", "HEAD"]).trim()
  git(cloneA, ["checkout", "-q", "main"])
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const entry = { candidate, base_head: base, quarantine_paths: [{ path: "held.md", onto_entry: null }], withheld_commits: [base], delivered: [], skipped_commits: [] }
  let switched = false
  const spawnGit = (cmd, args, opts) => {
    // The inner delivery already checked a captured commit. Switch during the worker's later check of the live ref.
    if (args.includes("--is-ancestor") && args.at(-2) === candidate && !/^[a-f0-9]{40,64}$/u.test(args.at(-1))) {
      git(cloneA, ["checkout", "-q", "other"])
      switched = true
      const result = spawnSync(cmd, args, opts)
      git(cloneA, ["checkout", "-q", "main"])
      return result
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0) assert.ok(recordPendingIsolation({ root: cloneA, env: process.env, entry }).ok)
    return result
  }
  await runPushWorker({ root: cloneA, spawnGit, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") })
  assert.ok(switched)
  assert.deepEqual(readSyncStatus({ root: cloneA, env: process.env }).pending_isolations, [entry])
})

const mappedMain = "+refs/heads/main:refs/remotes/mapped/main"
const conventional = "+refs/heads/*:refs/remotes/origin/*"
for (const [order, rules] of [
  ["custom only", ["+refs/heads/*:refs/remotes/mapped/*"]],
  ["custom first", [mappedMain, conventional]],
  ["custom last", [conventional, mappedMain]],
]) test(`sync follows Git's tracking ref despite a conventional ref on disk (${order}, #3419)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  git(cloneA, ["config", "--unset-all", "remote.origin.fetch"])
  for (const rule of rules) git(cloneA, ["config", "--add", "remote.origin.fetch", rule])
  git(cloneA, ["fetch", "-q", "origin"])
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const result = await runPushWorker({ root: cloneA, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(git(origin, ["rev-parse", "main"]), git(cloneA, ["rev-parse", "@{u}"]))
  assert.equal(originCommitCount(origin), 2)
})

for (const [read, held, unpushed] of [
  [1, false, 1],
  [2, false, 1],
  [1, true, 1],
  [1, true, null],
]) test(`a newer warning survives failure of post-push read ${read} with ${held ? "a prior block" : "no block"} and ${unpushed === null ? "an unknown" : "a known"} count (#3419)`, async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  if (held) updateSyncStatus(cloneA, process.env, { blocked: true, reason: "fetch_failed", unpushed: 2 })
  const spawnGit = duringPostPushRead(cloneA, () => {
    updateSyncStatus(cloneA, process.env, { blocked: true, reason: "auth_failed", error: "newer warning", unpushed })
    git(cloneA, ["update-ref", "-d", "refs/remotes/origin/main"])
  }, read)
  const reports = []
  const result = await runPushWorker({ root: cloneA, spawnGit, clock: instantClock, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "auth_failed", unpushed, preserved: true })
  assert.deepEqual(reports, [])
  const status = readSyncStatus({ root: cloneA, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.reason, "auth_failed")
  assert.equal(status.error, "newer warning")
  assert.equal(status.unpushed, unpushed)
})

for (const [change, read] of [["detach", 1], ["unset upstream", 1], ["unset upstream", 2]]) test(`sync-push does not deny an earlier delivery after ${change} on post-push read ${read} (#3419)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const spawnGit = duringPostPushRead(cloneA, () => {
    git(cloneA, change === "detach" ? ["checkout", "-q", "--detach"] : ["branch", "--unset-upstream"])
  }, read)
  const { out, io } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", cloneA], io, env: process.env,
    runWorker: options => runPushWorker({ ...options, spawnGit, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") }),
  }), 0)
  assert.equal(originCommitCount(origin), 2)
  assert.equal(git(cloneA, ["log", "-1", "--format=%s", "main"]), "queued\n")
  assert.match(out.stdout, /skipped:.*upstream/u)
  assert.doesNotMatch(out.stdout, /nothing was pushed|up to date/iu)
})

for (const read of [1, 2]) test(`a tracking ref lost during post-push read ${read} leaves the count unknown and the queued commit local (#3419)`, async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "first.md", "first\n", "first")
  const spawnGit = duringPostPushRead(cloneA, () => {
    if (read === 2) updateSyncStatus(cloneA, process.env, { fetchedAt: 123 })
    git(cloneA, ["update-ref", "-d", "refs/remotes/origin/main"])
  }, read)
  const reports = []
  const result = await runPushWorker({ root: cloneA, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(reports.length, 1)
  assert.match(reports[0], /^pending_unreadable: git rev-list exited 128/u)
  assert.doesNotMatch(reports[0], /refs\/|origin\/main/u)
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).unpushed, null)
  assert.equal(originCommitCount(origin), 2)
  assert.equal(git(cloneA, ["log", "-1", "--format=%s", "main"]), "queued\n")
})

test("pending_unreadable records timeout errno, signal, and retry truthfully on round 0 and post-delivery rounds (#2206)", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  let filed = null
  const timedOutRead = (cmd, args, opts) => (args.includes("--cherry-pick")
    ? { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }
    : spawnSync(cmd, args, opts))
  const first = await runPushWorker({
    root: cloneA, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: timedOutRead,
    fileProblem: (args) => { filed = args },
  })
  assert.deepEqual(first, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(readSyncStatus({ root: cloneA, env: process.env }).error, "git rev-list failed (ETIMEDOUT, signal SIGTERM, retried once)")
  assert.equal(filed.fixAttempt, "retried the git rev-list read once after timeout and checked whether the upstream was absent; no replay or push ran")

  // Round > 0: an earlier delivery round completed, then re-reading remaining commits failed.
  const { cloneA: secondClone } = await mkOriginWithClone()
  await writeAndCommit(secondClone, "round0.md", "r0\n", "r0")
  updateSyncStatus(secondClone, process.env, { last_pull: { state: "failed", reason: "unreachable" } })
  let listCalls = 0
  let secondFiled = null
  const failAfterRound0 = (cmd, args, opts) => {
    if (args.includes("--cherry-pick")) {
      listCalls += 1
      // Call 1: deliverUntilDone round 0; Call 2: deliver() inner check; Call 3: deliverUntilDone round 1 -> fails.
      if (listCalls >= 3) return { status: 128, stdout: "", stderr: "fatal: bad revision '@{u}...HEAD'\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  const second = await runPushWorker({
    root: secondClone, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failAfterRound0,
    fileProblem: (args) => { secondFiled = args },
  })
  assert.deepEqual(second, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(secondFiled.fixAttempt, "completed an earlier delivery round, then checked whether the upstream was absent when re-reading remaining local commits")
  const afterPush = readSyncStatus({ root: secondClone, env: process.env })
  assert.ok(afterPush.last_push_at)
  assert.equal(afterPush.last_pull, null)

  // Post-fetch pending_unreadable returned from deliver(): retains scrubbed exit status/stderr and truthful fetch-only fixAttempt (#2674).
  const { cloneA: thirdClone } = await mkOriginWithClone()
  await writeAndCommit(thirdClone, "postfetch.md", "pf\n", "pf")
  let fetched = false
  let postFetchFiled = null
  const failPostFetch = (cmd, args, opts) => {
    if (args.includes("fetch")) fetched = true
    if (fetched && args.includes("--cherry-pick")) return { status: 128, stdout: "", stderr: "fatal: bad revision '0123456789abcdef0123456789abcdef01234567...fedcba9876543210fedcba9876543210fedcba98'\n" }
    return spawnSync(cmd, args, opts)
  }
  const third = await runPushWorker({
    root: thirdClone, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failPostFetch,
    fileProblem: (args) => { postFetchFiled = args },
  })
  assert.deepEqual(third, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(readSyncStatus({ root: thirdClone, env: process.env }).error, "git rev-list exited 128: fatal: bad revision '<redacted ref>'")
  assert.equal(postFetchFiled.reason, "pending_unreadable: git rev-list exited 128: fatal: bad revision '<redacted ref>'")
  assert.equal(postFetchFiled.fixAttempt, "fetched upstream, then failed to list remaining local commits before replay or push")
  const postFetchCard = deskProblemCard({ mechanism: "desk-sync", deskVersion: "3.2.0", host: postFetchFiled.host, rawText: postFetchFiled.reason, fixAttempt: postFetchFiled.fixAttempt })
  assert.match(postFetchCard.body, /Error: pending_unreadable: git rev-list exited 128: fatal: bad revision '<redacted ref>'/u)

  // Post-fetch timeout in deliver(): records ETIMEDOUT/SIGTERM/retried once and truthful retry fixAttempt (#2674).
  const { cloneA: fourthClone } = await mkOriginWithClone()
  await writeAndCommit(fourthClone, "postfetch-to.md", "pft\n", "pft")
  let fetches = 0
  const timeoutReports = []
  const timeoutPostFetch = (cmd, args, opts) => {
    if (args.includes("fetch")) fetches += 1
    if (fetches && args.includes("--cherry-pick") && /^[0-9a-f]{40,64}\.\.\./u.test(args.at(-1))) {
      return { status: null, signal: "SIGTERM", stdout: "partial\n", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }
    }
    if (args.includes("push") || args.includes("cherry-pick")) assert.fail("the pending list is still unknown")
    return spawnSync(cmd, args, opts)
  }
  const fourth = await runPushWorker({
    root: fourthClone, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: timeoutPostFetch,
    retryDelaysMs: [5], findNewerScript: () => null, fileProblem: (args) => timeoutReports.push(args),
  })
  assert.deepEqual(fourth, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(fetches, 2)
  assert.equal(timeoutReports.length, 1)
  const [postFetchTimeoutFiled] = timeoutReports
  assert.equal(postFetchTimeoutFiled.reason, "pending_unreadable: git rev-list failed (ETIMEDOUT, signal SIGTERM, retried once)")
  assert.equal(postFetchTimeoutFiled.fixAttempt, "fetched upstream, then retried the git read once after timeout while listing remaining local commits before replay or push")

  // Pre-fetch HEAD read failure in deliver(): never claims upstream was fetched (#2674).
  for (const [label, headFailure, expectedFix] of [
    [
      "exit 128",
      { status: 128, stdout: "", stderr: "fatal: unable to read HEAD\n" },
      "attempted to read HEAD before fetching upstream; no fetch, replay, or push ran",
    ],
    [
      "timeout",
      { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) },
      "retried the local git rev-parse read once after timeout while reading HEAD before fetching upstream; no fetch, replay, or push ran",
    ],
  ]) {
    const { cloneA: headClone } = await mkOriginWithClone()
    await writeAndCommit(headClone, "head.md", `${label}\n`, label)
    let headFiled = null
    const failDeliverHead = (cmd, args, opts) => {
      if (args[2] === "rev-parse" && args[3] === "refs/heads/main") return headFailure
      return spawnSync(cmd, args, opts)
    }
    const res = await runPushWorker({
      root: headClone, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failDeliverHead,
      fileProblem: (args) => { headFiled = args },
    })
    assert.deepEqual(res, { result: "blocked", reason: "pending_unreadable", unpushed: null }, label)
    assert.equal(headFiled.fixAttempt, expectedFix, label)
  }

  // End-to-end: detaching HEAD during fetch inside runPushWorker delivers the captured commit and never files pending_unreadable (#2674).
  const { origin: detachOrigin, cloneA: detachClone } = await mkOriginWithClone()
  await writeAndCommit(detachClone, "detached-during-fetch.md", "delivered\n", "commit before detach")
  let detached = false
  const detachDuringFetch = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (!detached && args.includes("fetch")) {
      detached = true
      git(detachClone, ["checkout", "-q", "--detach", "HEAD"])
    }
    return out
  }
  const detachResult = await runPushWorker({
    root: detachClone, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: detachDuringFetch,
    fileProblem: (args) => assert.fail(`must not file desk-problem: ${JSON.stringify(args)}`),
  })
  assert.deepEqual(detachResult, { result: "skipped", reason: "upstream_gone" })
  assert.equal(git(detachOrigin, ["show", "main:detached-during-fetch.md"]), "delivered\n")
  assert.notEqual(readSyncStatus({ root: detachClone, env: process.env })?.blocked, true)
})

test("replay_failed reports truthful replay-only fixAttempt and scrubbed detail (#2206)", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkTempRoot("desk-sync-worker-replay-b-")
  git(cloneB, ["clone", "-q", origin, "."])
  git(cloneB, ["config", "user.email", "b@example.com"])
  git(cloneB, ["config", "user.name", "B"])
  await writeAndCommit(cloneB, "remote.md", "remote\n", "remote")
  git(cloneB, ["push", "-q", "origin", "main"])
  await writeAndCommit(cloneA, "local.md", "local\n", "local")
  let filed = null
  const failWorktree = (cmd, args, opts) => (args.includes("worktree") && args.includes("add")
    ? { status: 128, stdout: "", stderr: "fatal: could not create '/Users/alice/secret-desk/wt': no space left on device\n" }
    : spawnSync(cmd, args, opts))
  const result = await runPushWorker({
    root: cloneA, env: process.env, debounceMs: 0, clock: instantClock, spawnGit: failWorktree,
    fileProblem: (args) => { filed = args },
  })
  assert.equal(result.result, "blocked")
  assert.equal(result.reason, "replay_failed")
  assert.match(filed.reason, /^replay_failed: fatal: could not create '<redacted path>': no space left on device$/u)
  assert.doesNotMatch(filed.reason, /alice|secret-desk/u)
  assert.equal(filed.fixAttempt, "fetched upstream and attempted to replay local commits onto upstream in a private worktree; push did not run")
})

test("upstreamAbsent treats missing branch.<name>.remote as absent and unreadable branch.<name>.merge config as unreadable (#2206)", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  git(cloneA, ["config", "--unset", "branch.main.remote"])
  assert.equal(upstreamAbsent(cloneA, spawnSync), true)
  let filed = null
  const skipped = await runPushWorker({
    root: cloneA, env: process.env, debounceMs: 0, clock: instantClock,
    fileProblem: (args) => { filed = args },
  })
  assert.deepEqual(skipped, { result: "skipped" })
  assert.equal(filed, null)

  const badMergeConfig = (cmd, args, opts) => (args.includes("config") && args.includes("--get") && args.some((a) => a.endsWith(".merge"))
    ? { status: 128, stdout: "", stderr: "fatal: bad config line" }
    : spawnSync(cmd, args, opts))
  assert.equal(upstreamAbsent(cloneA, badMergeConfig), false)
})

// ---------------------------------------------------------------------------
// Newer verified release handoff (#2683).
// ---------------------------------------------------------------------------

async function mkPendingPublicationRepo() {
  const origin = await mkBareOrigin()
  const cloneA = await mkClone(origin, "pub-handoff")
  mkdirSync(path.join(cloneA, ".desk"), { recursive: true })
  writeFileSync(path.join(cloneA, ".desk", "publication.json"), JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }))
  git(cloneA, ["add", ".desk/publication.json"])
  git(cloneA, ["commit", "-q", "-m", "seed policy"])
  git(cloneA, ["push", "-q", "-u", "origin", "main"])
  await writeAndCommit(cloneA, "change.md", "hello\n", "local save")
  return { origin, cloneA }
}

function pendingPublicationSpawnGit(origin, { pendingUntilRound = Number.POSITIVE_INFINITY } = {}) {
  const prs = new Map()
  let checkPass = 0
  const mainTip = () => git(origin, ["rev-parse", "refs/heads/main"]).trim()
  const view = (pr) => ({
    number: pr.number, url: pr.url, state: pr.state, isDraft: false, headRefOid: pr.head,
    baseRefName: "main", baseRefOid: pr.base,
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
    mergeable: "MERGEABLE",
  })
  return (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/team/workspace.git\n", stderr: "" }
      return spawnSync(cmd, args, opts)
    }
    const ok = (value) => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" })
    const byBranch = (branch) => [...prs.values()].find((pr) => pr.branch === branch)
    const byRef = (ref) => [...prs.values()].find((pr) => pr.url === ref || String(pr.number) === ref)
    if (args[0] === "label") return ok("")
    if (args[0] === "pr" && args[1] === "list" && !args.includes("--head")) {
      return ok([...prs.values()].filter((pr) => pr.state === "OPEN").map((pr) => ({ ...view(pr), headRefName: pr.branch, createdAt: new Date().toISOString() })))
    }
    if (args[0] === "pr" && args[1] === "list") return ok(byBranch(args[args.indexOf("--head") + 1]) ? [view(byBranch(args[args.indexOf("--head") + 1]))] : [])
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      const number = prs.size + 1
      prs.set(number, { number, branch, url: `https://github.example/team/workspace/pull/${number}`, state: "OPEN", head: git(origin, ["rev-parse", `refs/heads/${branch}`]).trim(), base: mainTip(), mergeCommit: null })
      return ok(prs.get(number).url)
    }
    if (args[0] === "pr" && args[1] === "view") return ok(view(byRef(args[2])))
    if (args[0] === "api" && args.some((arg) => /\/issues\/\d+\/labels$/u.test(arg))) return ok([{ name: "merge-when-green" }])
    if (args[0] === "api" && args.some((arg) => arg.includes("/rules/branches/"))) return ok([[]])
    if (args[0] === "api" && args.some((arg) => /\/branches\/[^/]+$/u.test(arg))) return ok({ protected: false })
    if (args[0] === "api" && args.some((arg) => arg.includes("/status?"))) return ok([{ statuses: [] }])
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) {
      checkPass += 1
      const green = checkPass >= pendingUntilRound
      return ok([{ check_runs: [{ id: 1, name: "workspace-policy", status: green ? "completed" : "in_progress", conclusion: green ? "success" : null }] }])
    }
    if (args[0] === "api" && args.includes("PUT")) {
      const pr = byRef(args[args.findIndex((arg) => /\/pulls\/\d+\/merge$/u.test(arg))].match(/pulls\/(\d+)/u)[1])
      git(origin, ["update-ref", "refs/heads/main", pr.head])
      pr.state = "MERGED"
      pr.mergeCommit = pr.head
      return ok({ sha: pr.head, merged: true })
    }
    if (args[0] === "api" && args.includes("DELETE")) return ok("")
    return ok("")
  }
}

const fastPublicationClock = () => { let now = 0; return { now: () => (now += 400_000), sleep: () => {} } }

test("runPushWorker sleeps, then hands off to a strictly newer verified release copy during pending_checks retries (#2683)", async () => {
  const { origin, cloneA } = await mkPendingPublicationRepo()
  const state = await mkTempRoot("desk-sync-handoff-state-")
  const env = { ...process.env, XDG_STATE_HOME: state }
  const waits = []
  let spawned = null
  let unrefed = false
  let errorListenerRan = false

  const newerRoot = "/fake/release-copies/3.2.1188"
  const newerScript = path.join(newerRoot, "mcp", "scripts", "sync-push.js")
  const options = {
    root: cloneA,
    env,
    debounceMs: 0,
    clock: { sleep: (ms) => { waits.push(ms); return Promise.resolve() } },
    publicationClock: fastPublicationClock(),
    spawnGit: pendingPublicationSpawnGit(origin, { pendingUntilRound: 5 }),
    findNewerScript: () => ({ version: "3.2.1188", pluginRoot: newerRoot, script: newerScript }),
    spawnHandoff: (cmd, args, opts) => {
      spawned = { cmd, args, opts }
      return {
        on: (event, handler) => { if (event === "error") { handler(new Error("unused")); errorListenerRan = true } },
        unref: () => { unrefed = true },
      }
    },
  }

  assert.deepEqual(await runPushWorker(options), { result: "handed_off", to: "3.2.1188" })
  assert.deepEqual(waits, [0, 2000], "waits the retry delay before handing off so retries never tight-loop")
  assert.equal(spawned.cmd, process.execPath)
  assert.deepEqual(spawned.args, [newerScript, "--root", cloneA, "--debounce-ms", "0"])
  assert.equal(spawned.opts.detached, true)
  assert.equal(spawned.opts.stdio, "ignore")
  assert.equal(spawned.opts.windowsHide, true)
  assert.equal(spawned.opts.env.DESK_PLUGIN_ROOT, newerRoot)
  assert.equal(unrefed, true)
  assert.equal(errorListenerRan, true)

  // A fresh worker can hand off while settling the existing PR, before starting any delivery of its own.
  spawned = null
  assert.equal((await runPushWorker(options)).result, "handed_off")
  assert.deepEqual(await runPushWorker({ ...options, env: spawned.opts.env, findNewerScript: () => null }), { result: "ok" })
  assert.equal(git(origin, ["log", "--reverse", "--format=%s", "main"]), "seed policy\nlocal save\n")
  assert.equal(readSyncStatus({ root: cloneA, env }).blocked, false)
})

test("runPushWorker spawns a real detached newer sync-push.js end-to-end on handoff (#2683)", async () => {
  const { cloneA } = await mkOriginWithClone()
  await writeAndCommit(cloneA, "handoff-e2e.md", "e2e\n", "e2e commit")
  const state = await mkTempRoot("desk-sync-handoff-e2e-state-")
  const fakeRelease = await mkTempRoot("desk-sync-handoff-e2e-release-")
  const marker = path.join(fakeRelease, "handed-off.json")
  const newerScript = path.join(fakeRelease, "mcp", "scripts", "sync-push.js")
  mkdirSync(path.dirname(newerScript), { recursive: true })
  writeFileSync(
    newerScript,
    `const { writeFileSync } = require("node:fs");\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), pluginRoot: process.env.DESK_PLUGIN_ROOT }));\n`,
  )
  const env = { ...process.env, XDG_STATE_HOME: state }
  const offlineOnce = (cmd, args, opts) => (args.includes("fetch")
    ? { status: 128, stdout: "", stderr: "fatal: unable to access 'https://example.invalid/desk.git/': Could not resolve host: example.invalid\n" }
    : spawnSync(cmd, args, opts))

  const result = await runPushWorker({
    root: cloneA,
    env,
    debounceMs: 0,
    retryDelaysMs: [0],
    clock: instantClock,
    spawnGit: offlineOnce,
    fileProblem: () => assert.fail("unreachable is not filed as a Desk defect"),
    findNewerScript: () => ({ version: "3.2.1188", pluginRoot: fakeRelease, script: newerScript }),
  })
  assert.deepEqual(result, { result: "handed_off", to: "3.2.1188" })

  const deadline = Date.now() + 15_000
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(existsSync(marker), true, "the detached newer release script ran on its own")
  const receipt = JSON.parse(readFileSync(marker, "utf8"))
  assert.deepEqual(receipt.argv, ["--root", cloneA, "--debounce-ms", "0"])
  assert.equal(receipt.pluginRoot, fakeRelease)
})

test("runPushWorker keeps retrying in the current process when no newer release exists, lookup throws, or handoff spawn throws (#2683)", async () => {
  const { origin, cloneA } = await mkPendingPublicationRepo()
  const state = await mkTempRoot("desk-sync-handoff-fallback-")
  const env = { ...process.env, XDG_STATE_HOME: state }
  let handoffChecks = 0
  let spawnAttempts = 0
  const result = await runPushWorker({
    root: cloneA,
    env,
    debounceMs: 0,
    clock: instantClock,
    publicationClock: fastPublicationClock(),
    // Each pending round checks /check-runs twice (initial + pass 0); round 4 (checkPass >= 7) turns green.
    spawnGit: pendingPublicationSpawnGit(origin, { pendingUntilRound: 7 }),
    findNewerScript: () => {
      handoffChecks += 1
      if (handoffChecks === 1) return null
      if (handoffChecks === 2) throw new Error("disk unreadable")
      return { version: "3.2.1188", pluginRoot: "/fake/3.2.1188", script: "/fake/3.2.1188/mcp/scripts/sync-push.js" }
    },
    spawnHandoff: () => {
      spawnAttempts += 1
      throw new Error("EACCES")
    },
  })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(handoffChecks, 3, "checked after all three pending rounds (null, lookup throw, spawn throw)")
  assert.equal(spawnAttempts, 1, "attempted handoff spawn once and continued retrying when it threw")
  assert.equal(readSyncStatus({ root: cloneA, env }).blocked, false)
})

test("defaultSpawnWorker launches a strictly newer verified release copy when present and falls back cleanly otherwise (#2683)", () => {
  const captured = []
  const spawnImpl = (cmd, args, opts) => {
    captured.push({ cmd, args, opts })
    return { on: () => {}, unref: () => {} }
  }
  const newerRoot = "/fake/release-copies/3.2.1188"
  const newerScript = path.join(newerRoot, "mcp", "scripts", "sync-push.js")
  defaultSpawnWorker({
    root: "/some/root",
    env: { A: "1", DESK_PLUGIN_ROOT: "/old/3.2.1185" },
    debounceMs: 500,
    spawnImpl,
    findNewerScript: () => ({ version: "3.2.1188", pluginRoot: newerRoot, script: newerScript }),
  })
  assert.equal(captured[0].args[0], newerScript)
  assert.equal(captured[0].opts.env.DESK_PLUGIN_ROOT, newerRoot)
  assert.equal(captured[0].opts.windowsHide, true)

  defaultSpawnWorker({
    root: "/some/root",
    env: { A: "1" },
    debounceMs: 500,
    spawnImpl,
    findNewerScript: () => { throw new Error("lookup failed") },
  })
  assert.match(captured[1].args[0], /sync-push\.js$/u)
  assert.notEqual(captured[1].args[0], newerScript)
})

test("runSyncPushCli treats handed_off cleanly as exit code 0 with a descriptive line (#2683)", async () => {
  const { out: withVersion, io: io1 } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", "/made-up/workspace"],
    env: {},
    io: io1,
    runWorker: async () => ({ result: "handed_off", to: "3.2.1188" }),
  }), 0)
  assert.match(withVersion.stdout, /^sync-push\.js: handed off: started newer Desk 3\.2\.1188 push worker for \/made-up\/workspace; exiting this older worker\.\n$/u)
  assert.equal(withVersion.stderr, "")

  const { out: withoutVersion, io: io2 } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", "/made-up/workspace"],
    env: {},
    io: io2,
    runWorker: async () => ({ result: "handed_off" }),
  }), 0)
  assert.match(withoutVersion.stdout, /^sync-push\.js: handed off: started newer Desk push worker for \/made-up\/workspace; exiting this older worker\.\n$/u)
})
