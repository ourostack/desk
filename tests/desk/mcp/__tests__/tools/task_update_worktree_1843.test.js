// #1843: in a desk bound to a worktree, task_update's `into_task` merge and a task_update that follows a queued log entry
// must both reach the remote's default branch, and must not fail on the index lock the queued log commit holds.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { stagePaths } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { mkTrack } from "./_move_fixture.js"

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, DESK_TOOL_COMMIT: "1" } })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stdout}${result.stderr}`)
  return result.stdout.trim()
}

// A main checkout on `main` holding two duplicate tasks, pushed to a bare origin, and a worktree on `feature-card` made from origin/main.
async function deskWithWorktree() {
  const root = await mkTempDeskRoot()
  const origin = `${root}-origin.git`
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await mkTrack(root, "main-track", { rows: ["keep-task", "dup-task"] })
  await mkTrack(root, "other-track", { rows: [] })
  await task_create({ deskRoot: root, input: { track: "main-track", slug: "keep-task", title: "Keep" } })
  await task_create({ deskRoot: root, input: { track: "main-track", slug: "dup-task", title: "Dup" } })
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "--allow-empty", "-m", "seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  const worktree = `${root}-feature`
  git(root, ["worktree", "add", "-q", "-b", "feature-card", worktree, "origin/main"])
  return { root, origin, worktree }
}

const onOrigin = (origin, rel) => spawnSync("git", ["--git-dir", origin, "show", `main:${rel}`], { encoding: "utf8" })

test("into_task from a worktree publishes the merge to origin/main, not only to the worktree's branch", async () => {
  const { origin, worktree } = await deskWithWorktree()
  const featureBefore = git(worktree, ["rev-parse", "HEAD"])

  await moveTask({ deskRoot: worktree, input: { track: "main-track", slug: "dup-task", into_task: "keep-task" }, schedulePush: () => {} })

  assert.equal(onOrigin(origin, "main-track/dup-task/task.md").status, 128, "the duplicate is gone from origin/main")
  const tree = spawnSync("git", ["--git-dir", origin, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" }).stdout
  assert.match(tree, /^main-track\/keep-task\/_iterations\/[^/]*dup-task\/merged-task\.md$/mu, "origin/main holds the merged task")
  assert.equal(git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["rev-parse", "origin/main"]), "the worktree caught up to what was published")
  assert.notEqual(git(worktree, ["rev-parse", "HEAD"]), featureBefore)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("a to_track move from a worktree publishes to origin/main too", async () => {
  const { origin, worktree } = await deskWithWorktree()
  await moveTask({ deskRoot: worktree, input: { track: "main-track", slug: "dup-task", to_track: "other-track" }, schedulePush: () => {} })
  assert.equal(onOrigin(origin, "other-track/dup-task/task.md").status, 0)
})

// Child script run via `process.execPath` so lock release never cold-starts MSYS `sh`/`sleep`/`rm` inside `stagePaths`'s lock-wait
// deadline on Windows. Signals `READY` before `stagePaths` starts, waits for the parent's synchronous trigger file after the first
// `git add` hits the lock, holds for `holdMs`, unlinks the lock itself (throwing ENOENT if anything else removed the foreign lock),
// and writes a JSON lifecycle receipt before exiting.
const LOCK_RELEASER_SCRIPT = `
const { existsSync, unlinkSync } = require("node:fs");
const [lock, trigger, holdMsRaw, maxWaitMsRaw] = process.argv.slice(1);
const holdMs = Number(holdMsRaw);
const maxWaitMs = Number(maxWaitMsRaw);
const startedAt = Date.now();
process.stdout.write("READY\\n");
const deadline = startedAt + maxWaitMs;
const poll = () => {
  if (existsSync(trigger)) {
    const triggeredAt = Date.now();
    setTimeout(() => {
      const releasedAt = Date.now();
      unlinkSync(lock);
      process.stdout.write("RELEASED " + JSON.stringify({
        waitForTriggerMs: triggeredAt - startedAt,
        heldMs: releasedAt - triggeredAt,
        totalMs: releasedAt - startedAt,
        unlinked: true,
      }) + "\\n");
    }, holdMs);
    return;
  }
  if (Date.now() >= deadline) {
    process.stderr.write("lock releaser timed out waiting for trigger after " + (Date.now() - startedAt) + "ms\\n");
    process.exitCode = 2;
    return;
  }
  setTimeout(poll, 10);
};
poll();
`

function parseReleaserReceipt(stdout) {
  const line = stdout.split(/\r?\n/u).find((entry) => entry.startsWith("RELEASED "))
  if (!line) return null
  try {
    return JSON.parse(line.slice("RELEASED ".length))
  } catch {
    return null
  }
}

// Takes the worktree's index lock the instant the first `git add` is about to run (the window between the lock check and the add),
// as a live writer would. `holdMs` null never lets go; otherwise an already-ready Node child process releases it after `holdMs`,
// keeping helper startup outside `stagePaths`'s deadline and proving Desk never removes a foreign lock.
async function lockAtFirstAdd(worktree, holdMs) {
  const lock = path.resolve(worktree, git(worktree, ["rev-parse", "--git-path", "index.lock"]))
  const trigger = holdMs === null ? null : `${worktree}-lock-release-trigger`
  let adds = 0
  let firstAddStatus = null
  let firstAddStderr = ""
  let firstAddMs = null
  let triggered = false
  let readyMs = null
  let helper = null
  let stdout = ""
  let stderr = ""
  let spawnError = null
  let closed = Promise.resolve({ code: 0, signal: null, error: null, stdout: "", stderr: "", receipt: null, timedOut: false })

  const killHelper = () => {
    if (helper && helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL")
  }

  if (holdMs !== null) {
    rmSync(trigger, { force: true })
    const spawnStartedAt = Date.now()
    helper = spawn(process.execPath, ["-e", LOCK_RELEASER_SCRIPT, lock, trigger, String(holdMs), "30000"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    let resolveClosed
    let closedSettled = false
    closed = new Promise((resolve) => { resolveClosed = resolve })
    const finishClosed = (outcome) => {
      if (closedSettled) return
      closedSettled = true
      resolveClosed(outcome)
    }

    let resolveReady
    let rejectReady
    let readySettled = false
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    const readyTimer = setTimeout(() => {
      if (readySettled) return
      readySettled = true
      killHelper()
      rejectReady(new Error(`lock releaser did not report READY within 15000ms (stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`))
    }, 15_000)
    const settleReady = (err) => {
      if (readySettled) return
      readySettled = true
      clearTimeout(readyTimer)
      if (err) rejectReady(err)
      else resolveReady()
    }

    helper.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8")
      if (!readySettled && /(?:^|\r?\n)READY\r?\n/u.test(stdout)) {
        readyMs = Date.now() - spawnStartedAt
        settleReady()
      }
    })
    helper.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    helper.once("error", (err) => {
      spawnError = err.message
      const outcome = { code: null, signal: null, error: spawnError, stdout, stderr, receipt: parseReleaserReceipt(stdout), timedOut: false }
      settleReady(new Error(`lock releaser failed to spawn: ${JSON.stringify(outcome)}`))
      finishClosed(outcome)
    })
    helper.once("close", (code, signal) => {
      const outcome = { code, signal, error: spawnError, stdout, stderr, receipt: parseReleaserReceipt(stdout), timedOut: false }
      settleReady(new Error(`lock releaser exited before READY: ${JSON.stringify(outcome)}`))
      finishClosed(outcome)
    })

    try {
      await ready
    } catch (err) {
      killHelper()
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))])
      rmSync(trigger, { force: true })
      throw err
    }
  }

  const spawnGit = (cmd, args, options) => {
    if (args[2] === "add" && adds++ === 0) {
      writeFileSync(lock, "")
      const startedAt = Date.now()
      const first = spawnSync(cmd, args, options)
      firstAddMs = Date.now() - startedAt
      firstAddStatus = first.status
      firstAddStderr = String(first.stderr ?? "")
      if (trigger !== null) {
        triggered = true
        writeFileSync(trigger, "")
      }
      return first
    }
    return spawnSync(cmd, args, options)
  }

  const released = async () => {
    if (helper === null) return closed
    if (!triggered) {
      killHelper()
      const outcome = await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000, { code: null, signal: "SIGKILL", error: spawnError, stdout, stderr, receipt: parseReleaserReceipt(stdout), timedOut: true }))])
      return { ...outcome, triggered: false }
    }
    let releaseTimer
    const timedOut = new Promise((resolve) => {
      releaseTimer = setTimeout(() => {
        killHelper()
        resolve({ code: null, signal: "SIGKILL", error: spawnError, stdout, stderr, receipt: parseReleaserReceipt(stdout), timedOut: true })
      }, 10_000)
    })
    try {
      const outcome = await Promise.race([closed, timedOut])
      return { ...outcome, triggered: true }
    } finally {
      clearTimeout(releaseTimer)
    }
  }

  const cleanup = async () => {
    if (helper !== null) {
      killHelper()
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))])
    }
    if (trigger !== null) rmSync(trigger, { force: true })
  }

  return {
    spawnGit,
    lock,
    readyMs,
    adds: () => adds,
    firstAddStatus: () => firstAddStatus,
    firstAddStderr: () => firstAddStderr,
    firstAddMs: () => firstAddMs,
    released,
    cleanup,
  }
}

test("staging waits out an index lock that appears just before its git add, instead of failing on it", async () => {
  const { worktree } = await deskWithWorktree()
  writeFileSync(path.join(worktree, "main-track", "track.md"), "changed\n", { flag: "a" })
  const held = await lockAtFirstAdd(worktree, 300)
  try {
    const stageStartedAt = Date.now()
    const staged = stagePaths(worktree, ["main-track/track.md"], held.spawnGit)
    const stageMs = Date.now() - stageStartedAt
    const helper = await held.released()
    const details = JSON.stringify({
      readyMs: held.readyMs,
      stageMs,
      firstAddMs: held.firstAddMs(),
      firstAddStatus: held.firstAddStatus(),
      adds: held.adds(),
      lockExists: existsSync(held.lock),
      helper,
      stderr: staged.stderr,
    })
    assert.equal(staged.ok, true, details)
    assert.equal(held.firstAddStatus(), 128, `first git add must hit the real index lock: ${details}`)
    assert.match(held.firstAddStderr(), /index\.lock/u, details)
    assert.ok(held.adds() >= 2, `stagePaths must retry after the lock refusal: ${details}`)
    assert.match(git(worktree, ["diff", "--cached", "--name-only"]), /main-track\/track\.md/u)
    assert.deepEqual(
      { code: helper.code, signal: helper.signal, error: helper.error, stderr: helper.stderr, timedOut: helper.timedOut },
      { code: 0, signal: null, error: null, stderr: "", timedOut: false },
      `the helper exited cleanly on its own: ${details}`,
    )
    assert.equal(helper.receipt?.unlinked, true, details)
    assert.equal(existsSync(held.lock), false, details)
  } finally {
    await held.cleanup()
  }
})

test("a lock that never clears gives up on the wait and is left in place", async () => {
  const { worktree } = await deskWithWorktree()
  writeFileSync(path.join(worktree, "main-track", "track.md"), "changed\n", { flag: "a" })
  const held = await lockAtFirstAdd(worktree, null)
  try {
    const staged = stagePaths(worktree, ["main-track/track.md"], held.spawnGit)
    assert.equal(staged.ok, false)
    assert.match(staged.stderr, /index\.lock/u)
    assert.equal(existsSync(held.lock), true, "the lock is not Desk's to remove")
  } finally {
    await held.cleanup()
  }
})

test("a worktree move whose publication fails says so and leaves the move on disk", async () => {
  const { origin, worktree } = await deskWithWorktree()
  renameSync(origin, `${origin}.gone`)
  const result = await moveTask({ deskRoot: worktree, input: { track: "main-track", slug: "dup-task", to_track: "other-track" }, schedulePush: () => {} })
  assert.ok(result.commit, `a failed publication is reported: ${JSON.stringify(result)}`)
  assert.equal(existsSync(path.join(worktree, "other-track", "dup-task", "task.md")), true)
})

// The supported route: task_update's `log` leaves the entry queued, the push worker's commit (a real separate process, as the
// detached worker is, yielding the lock) takes the worktree's index lock for as long as a real `git add` runs, and a following
// task_update in the same worktree commits meanwhile. A clean filter on log.md, named only in the common git dir's info/attributes,
// is what makes the worker's own `git add` hold the lock for about a second.
test("task_update right after a queued log entry, while the worker's commit holds the index lock, loses nothing and publishes both", { skip: process.platform === "win32" && "the lock-holding clean filter is a POSIX sh script" }, async () => {
  const { root, origin, worktree } = await deskWithWorktree()
  const marker = `${root}-filter-ran`
  const filter = `${root}-filter.sh`
  writeFileSync(filter, `#!/bin/sh\nif [ ! -e '${marker}' ]; then touch '${marker}'; sleep 1; fi\ncat\n`)
  chmodSync(filter, 0o755)
  git(worktree, ["config", "filter.slowlog.clean", filter])
  writeFileSync(path.join(root, ".git", "info", "attributes"), "log.md filter=slowlog\n", { flag: "a" })

  writeFileSync(path.join(worktree, "unrelated-staged.txt"), "staged bytes\n")
  git(worktree, ["add", "unrelated-staged.txt"])
  writeFileSync(path.join(worktree, "main-track", "track.md"), "unrelated working bytes\n", { flag: "a" })

  const logged = await task_update({ deskRoot: worktree, input: { track: "main-track", slug: "keep-task", log: "Ruling: queued entry." }, schedulePush: () => {} })
  assert.equal(logged.commit, "queued")

  const workerCode = `import { commitWaitingLogs } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/src/runtime/append-lane.js", import.meta.url).href)}
    process.stdout.write(commitWaitingLogs(${JSON.stringify(worktree)}))`
  const worker = spawn(process.execPath, ["--input-type=module", "-e", workerCode], { env: { ...process.env, DESK_GIT_YIELD: "1", DESK_TOOL_COMMIT: "" }, stdio: ["ignore", "pipe", "pipe"] })
  let out = ""
  worker.stdout.on("data", (chunk) => { out += chunk })
  const exited = new Promise((resolve) => worker.once("exit", (code, signal) => resolve({ code, signal })))
  const guard = setTimeout(() => worker.kill("SIGKILL"), 60_000)
  try {
    const lock = path.resolve(worktree, git(worktree, ["rev-parse", "--git-path", "index.lock"]))
    for (let waited = 0; !(existsSync(marker) && existsSync(lock)) && waited < 600; waited += 1) await new Promise((r) => setTimeout(r, 50))
    assert.equal(existsSync(lock), true, "the worker's real git add holds the index lock")

    let metLock = false
    const watching = (cmd, args, options) => {
      if (existsSync(lock)) metLock = true
      return spawnSync(cmd, args, options)
    }
    const updated = await task_update({ deskRoot: worktree, input: { track: "main-track", slug: "keep-task", note: "second update" }, schedulePush: () => {}, spawnGit: watching })
    assert.equal(metLock, true, "the second task_update ran its git while the worker held the lock")
    assert.equal(updated.status, "updated", JSON.stringify(updated))
    assert.deepEqual(await exited, { code: 0, signal: null })
  } finally {
    clearTimeout(guard)
    if (worker.exitCode === null) {
      worker.kill("SIGKILL")
      await exited
    }
    rmSync(filter, { force: true })
    rmSync(marker, { force: true })
  }
  assert.equal(out, "committed")

  const show = (rel) => spawnSync("git", ["--git-dir", origin, "show", `main:${rel}`], { encoding: "utf8" })
  assert.match(show("main-track/keep-task/log.md").stdout, /Ruling: queued entry\./u, "the queued log entry is on origin/main")
  assert.match(show("main-track/keep-task/task.md").stdout, /second update/u, "the second update is on origin/main")
  assert.equal(show("unrelated-staged.txt").status, 128, "unrelated staged bytes were not published")
  assert.doesNotMatch(show("main-track/track.md").stdout, /unrelated working bytes/u)
  assert.equal(git(worktree, ["show", ":unrelated-staged.txt"]), "staged bytes", "the unrelated staged entry is still staged")
  assert.match(readFileSync(path.join(worktree, "main-track", "track.md"), "utf8"), /unrelated working bytes/u)
  assert.equal(existsSync(path.resolve(worktree, git(worktree, ["rev-parse", "--git-path", "index.lock"]))), false)
})
