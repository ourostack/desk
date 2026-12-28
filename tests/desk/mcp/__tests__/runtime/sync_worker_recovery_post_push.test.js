// Background push recovery when the checkout, a tracking ref or a Git read changes after a push or a retry. Split from sync_worker_recovery.test.js to keep both within the Windows shard target.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { recordPendingIsolation } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const instantClock = { sleep: () => Promise.resolve() }

function git(root, args) {
  const location = existsSync(path.join(root, "HEAD")) ? ["--git-dir", root] : ["-C", root]
  const result = spawnSync("git", [...location, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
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

const cliIo = () => {
  const out = { stdout: "", stderr: "" }
  return { out, io: { stdout: { write: (text) => { out.stdout += text } }, stderr: { write: (text) => { out.stderr += text } } } }
}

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
