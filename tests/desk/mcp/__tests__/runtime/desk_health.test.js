// The desk-health boot check (A5): one agent line from the bound root's last
// Desk start, and a detached fast-forward of a clean state branch that never
// touches a dirty or diverged branch. Git repositories here are throwaway
// fixtures with a local bare upstream; nothing reaches the network.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { existsSync, promises as fs, readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { mkTempRoot } from "../_temp_roots.js"
import { lastStartPath, resolveDeskStateDir, writeLastStart } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { runGit } from "../../../../../plugins/desk/mcp/src/runtime/state-branch.js"
import { lesson_add } from "../../../../../plugins/desk/mcp/src/tools/lesson.js"

const moduleUrl = new URL("../../../../../plugins/desk/mcp/src/runtime/desk-health.js", import.meta.url)
async function load() {
  assert.ok(existsSync(moduleUrl), "the desk-health check must exist")
  return import(moduleUrl)
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

async function fixture() {
  const base = await mkTempRoot("desk-health-")
  const env = { ...process.env, HOME: base, XDG_STATE_HOME: path.join(base, "state") }
  delete env.DESK_ACTIVATION_CONFIG
  return { base, env, stateDir: resolveDeskStateDir({ env }) }
}

async function repository(base, name = "desk") {
  const upstream = path.join(base, `${name}-upstream.git`)
  const root = path.join(base, name)
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream])
  execFileSync("git", ["clone", "-q", upstream, root], { stdio: "ignore" })
  git(root, "checkout", "-q", "-b", "main")
  await fs.writeFile(path.join(root, "README.md"), "desk\n")
  git(root, "add", "README.md")
  git(root, "commit", "-q", "-m", "init")
  git(root, "push", "-q", "-u", "origin", "main")
  return { root: await fs.realpath(root), upstream }
}

async function advanceUpstream(base, upstream, count = 1) {
  const other = path.join(base, `other-${Math.random().toString(16).slice(2)}`)
  execFileSync("git", ["clone", "-q", upstream, other], { stdio: "ignore" })
  for (let n = 0; n < count; n += 1) {
    await fs.writeFile(path.join(other, `file-${path.basename(other)}-${n}.md`), `${n}\n`)
    git(other, "add", ".")
    git(other, "commit", "-q", "-m", `upstream ${n}`)
  }
  git(other, "push", "-q", "origin", "main")
}

const record = (stateDir, root, snapshot) => writeLastStart({ stateDir, root, snapshot: { repair: null, fix: null, code: null, ...snapshot } })

// ---------------------------------------------------------------------------
// The boot line.
// ---------------------------------------------------------------------------

test("no last-start record for the root says nothing and starts nothing", async () => {
  const { deskHealthCheck } = await load()
  const { base, env } = await fixture()
  const { root } = await repository(base)
  assert.deepEqual(deskHealthCheck({ env, root }), {})
  assert.deepEqual(deskHealthCheck({ env, root: "relative" }), {})
  assert.deepEqual(deskHealthCheck({ env, root: null }), {})
})

test("a degraded state-branch record becomes one agent line naming the checkout and desk_doctor", async () => {
  const { deskHealthCheck } = await load()
  const { base, env, stateDir } = await fixture()
  const { root } = await repository(base)
  git(root, "checkout", "-q", "-b", "feature-x")
  await record(stateDir, root, { state: "degraded:state_branch_mismatch", code: "state_branch_mismatch" })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (desk checkout on feature-x; writes paused); run desk_doctor" })
  await fs.mkdir(path.join(root, "desks"))
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (crew checkout on feature-x; writes paused); run desk_doctor" })
  git(root, "checkout", "-q", "--detach")
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (crew checkout on another branch; writes paused); run desk_doctor" })
  await record(stateDir, root, { state: "degraded:state_branch_detached", code: "state_branch_detached" })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (crew checkout detached; writes paused); run desk_doctor" })
})

test("other degraded codes point at desk_status, say when writes are paused, and never echo a malformed code", async () => {
  const { deskHealthCheck } = await load()
  const { base, env, stateDir } = await fixture()
  const root = await fs.realpath(await fs.mkdir(path.join(base, "plain"), { recursive: true }).then(() => path.join(base, "plain")))
  await record(stateDir, root, { state: "degraded:crew_state_not_main", code: "crew_state_not_main" })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (crew_state_not_main; writes paused); run desk_status for the fix" })
  await record(stateDir, root, { state: "degraded:runtime_pack_missing", code: "runtime_pack_missing" })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (runtime_pack_missing); run desk_status for the fix" })
  await record(stateDir, root, { state: "degraded:x", code: "Bad Code; rm -rf /" })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (unknown); run desk_status for the fix" })
  await record(stateDir, root, { state: "degraded:x", code: null })
  assert.deepEqual(deskHealthCheck({ env, root }), { line: "Desk: degraded (unknown); run desk_status for the fix" })
})

test("a ready or admitting root with a branch checked out asks for the detached fast-forward; a detached HEAD does not", async () => {
  const { deskHealthCheck, checkedOutBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root } = await repository(base)
  await record(stateDir, root, { state: "ready" })
  assert.deepEqual(deskHealthCheck({ env, root }), { fastForward: true })
  await record(stateDir, root, { state: "admitting" })
  assert.deepEqual(deskHealthCheck({ env, root }), { fastForward: true })
  git(root, "checkout", "-q", "--detach")
  assert.deepEqual(deskHealthCheck({ env, root }), {})
  assert.equal(checkedOutBranch(path.join(base, "nowhere")), null)
})

test("the record is found under the root's real path, and torn or foreign records say nothing", async () => {
  const { deskHealthCheck } = await load()
  const { base, env, stateDir } = await fixture()
  const { root } = await repository(base)
  const alias = path.join(base, "alias")
  await fs.symlink(root, alias)
  await record(stateDir, root, { state: "degraded:runtime_pack_missing", code: "runtime_pack_missing" })
  assert.match(deskHealthCheck({ env, root: alias }).line, /runtime_pack_missing/u)
  const file = lastStartPath({ stateDir, root })
  await fs.writeFile(file, "{ torn")
  assert.deepEqual(deskHealthCheck({ env, root }), {})
  await fs.writeFile(file, JSON.stringify({ state: 7 }))
  assert.deepEqual(deskHealthCheck({ env, root }), {})
  await fs.writeFile(file, "x".repeat(17 * 1024))
  assert.deepEqual(deskHealthCheck({ env, root }), {})
  await fs.rm(file)
  await fs.symlink(path.join(base, "elsewhere.json"), file)
  await fs.writeFile(path.join(base, "elsewhere.json"), JSON.stringify({ state: "degraded:x", code: "x" }))
  assert.deepEqual(deskHealthCheck({ env, root }), {}, "a symlinked record is never followed")
  assert.deepEqual(deskHealthCheck({ env, root: path.join(base, "missing-root") }), {})
})

test("a linked worktree's branch is read through its .git file", async () => {
  const { checkedOutBranch } = await load()
  const { base } = await fixture()
  const { root } = await repository(base)
  const worktree = path.join(base, "worktree")
  git(root, "worktree", "add", "-q", "-b", "topic", worktree)
  assert.equal(checkedOutBranch(worktree), "topic")
  const broken = path.join(base, "broken")
  await fs.mkdir(broken)
  await fs.writeFile(path.join(broken, ".git"), "not a pointer\n")
  assert.equal(checkedOutBranch(broken), null)
})

// ---------------------------------------------------------------------------
// The detached fast-forward.
// ---------------------------------------------------------------------------

for (const withUpstream of [false, true]) test(`an unborn desk ${withUpstream ? "with" : "without"} an upstream is left alone and logged nowhere`, async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const root = path.join(base, "empty")
  execFileSync("git", ["init", "-q", "-b", "main", root])
  await fs.writeFile(path.join(root, "AGENTS.md"), "# Notes\n")
  if (withUpstream) {
    const { upstream } = await repository(base, "source")
    git(root, "remote", "add", "origin", upstream)
    git(root, "fetch", "-q", "origin")
    git(root, "config", "branch.main.remote", "origin")
    git(root, "config", "branch.main.merge", "refs/heads/main")
  }
  const calls = []
  const result = await fastForwardStateBranch({
    env, root, background: true,
    git: (options) => { calls.push(options.args); return runGit(options) },
  })
  assert.deepEqual(result, { result: "skipped", reason: "no_upstream" })
  assert.equal(calls.some((args) => args[0] === "fetch"), withUpstream)
  assert.equal(calls.some((args) => args[0] === "merge"), false)
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), "# Notes\n")
  assert.equal(existsSync(path.join(stateDir, "repairs.log")), false)
  assert.equal(git(root, "status", "--porcelain"), "?? AGENTS.md")
})

test("an unborn desk without an upstream replaces an older personal lesson", async () => {
  const { base, env, stateDir } = await fixture()
  const root = path.join(base, "empty")
  execFileSync("git", ["init", "-q", "-b", "main", root])
  await fs.writeFile(path.join(root, "AGENTS.md"), "# Notes\n\n## Lessons\n\n- **Example.** Old wording. (2026-01-01)\n")
  await lesson_add({
    deskRoot: root, env, input: { scope: "personal", topic: "Example", body: "New wording." },
    personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {},
  })
  assert.doesNotMatch(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), /Old wording/u)
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /New wording/u)
  assert.equal(existsSync(path.join(stateDir, "repairs.log")), false)
})

test("a desk cloned from an empty repository replaces an older personal lesson", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const upstream = path.join(base, "empty.git")
  const root = path.join(base, "empty")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream])
  execFileSync("git", ["clone", "-q", upstream, root], { stdio: "ignore" })
  const agents = "# Notes\n\n## Lessons\n\n- **Example.** Old wording. (2026-01-01)\n"
  await fs.writeFile(path.join(root, "AGENTS.md"), agents)
  const calls = []
  const result = await fastForwardStateBranch({
    env, root, background: true,
    git: (options) => { calls.push(options.args); return runGit(options) },
  })
  await lesson_add({
    deskRoot: root, env, input: { scope: "personal", topic: "Example", body: "New wording." },
    personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {},
  })
  assert.doesNotMatch(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), /Old wording/u)
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /New wording/u)
  assert.deepEqual(result, { result: "skipped", reason: "no_upstream" })
  assert.equal(calls.some((args) => args[0] === "fetch" || args[0] === "merge"), false)
  assert.equal(existsSync(path.join(stateDir, "repairs.log")), false)
})

test("an unborn desk that cannot reach its fetched upstream keeps an older personal lesson", async () => {
  const { base, env } = await fixture()
  const { upstream } = await repository(base, "source")
  const root = path.join(base, "empty")
  execFileSync("git", ["init", "-q", "-b", "main", root])
  git(root, "remote", "add", "origin", upstream)
  git(root, "fetch", "-q", "origin")
  git(root, "config", "branch.main.remote", "origin")
  git(root, "config", "branch.main.merge", "refs/heads/main")
  git(root, "remote", "set-url", "origin", path.join(base, "missing.git"))
  const agents = "# Notes\n\n## Lessons\n\n- **Example.** Old wording. (2026-01-01)\n"
  await fs.writeFile(path.join(root, "AGENTS.md"), agents)
  await lesson_add({
    deskRoot: root, env, input: { scope: "personal", topic: "Example", body: "New wording." },
    personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {},
  })
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), agents)
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /New wording/u)
})

test("a background update records a desk Git cannot open and an upstream lookup that never ran", async () => {
  const { fastForwardStateBranch } = await load()
  const unreadable = await fixture()
  const broken = await repository(unreadable.base)
  await fs.appendFile(path.join(broken.root, ".git", "config"), "[broken\n")
  assert.deepEqual(await fastForwardStateBranch({ env: unreadable.env, root: broken.root, background: true }), { result: "skipped", reason: "not_a_checkout" })
  assert.match(readFileSync(path.join(unreadable.stateDir, "repairs.log"), "utf8"), /git rev-parse failed/u)

  const { base, env, stateDir } = await fixture()
  const { root } = await repository(base)
  const lostLookup = (options) => options.args.includes("@{upstream}") ? Promise.resolve({ ok: false, stdout: "", stderr: "" }) : runGit(options)
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: lostLookup }), { result: "skipped", reason: "no_upstream" })
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /git rev-parse failed/u)
})

test("an unborn desk with a failed or timed-out ref probe stays unchanged and records the failure", async () => {
  const { fastForwardStateBranch } = await load()
  for (const timedOut of [false, true]) {
    const { base, env, stateDir } = await fixture()
    const root = path.join(base, "empty")
    execFileSync("git", ["init", "-q", "-b", "main", root])
    const failingRef = (options) => options.args[0] === "show-ref"
      ? Promise.resolve({ ok: false, timedOut, exitCode: timedOut ? undefined : 128, stdout: "", stderr: "" })
      : runGit(options)
    assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: failingRef }), { result: "skipped", reason: "head_unavailable" })
    assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), new RegExp(`git show-ref ${timedOut ? "timed out" : "failed"}`, "u"))
    assert.equal(git(root, "status", "--porcelain"), "")
  }
})

test("a failed or timed-out HEAD read on an initialized desk stops and is recorded", async () => {
  const { fastForwardStateBranch } = await load()
  for (const timedOut of [false, true]) {
    const { base, env, stateDir } = await fixture()
    const { root } = await repository(base)
    const before = git(root, "rev-parse", "HEAD")
    const readFailure = (options) => options.args[0] === "rev-parse" && options.args.includes("--verify")
      ? Promise.resolve({ ok: false, timedOut, stdout: "", stderr: "" })
      : runGit(options)
    assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: readFailure }), { result: "skipped", reason: "head_unavailable" })
    assert.equal(git(root, "rev-parse", "HEAD"), before)
    assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), new RegExp(`git rev-parse ${timedOut ? "timed out" : "failed"}`, "u"))
  }
})

test("a background fetch taking 60 seconds still fast-forwards the desk", async () => {
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const preload = path.join(base, "slow-fetch.cjs")
  const timeoutsFile = path.join(base, "timeouts")
  await fs.writeFile(preload, `
    const child = require("node:child_process")
    const { execFile, spawn } = child
    const record = (ms) => require("node:fs").appendFileSync(process.env.TEST_TIMEOUTS, ms + "\\n")
    child.execFile = (command, args, options, callback) => {
      record(options.timeout)
      return execFile(command, args, options, callback)
    }
    // The fetch's limit is the first timer set after it starts. A limit under 60 seconds ends it at once.
    child.spawn = (command, args, options) => {
      const real = globalThis.setTimeout
      const fetching = spawn(command, args, options)
      if (args[2] === "fetch") globalThis.setTimeout = (callback, ms, ...rest) => {
        globalThis.setTimeout = real
        record("fetch " + ms)
        return real(callback, ms < 60_000 ? 0 : ms, ...rest)
      }
      return fetching
    }
    require("node:module").syncBuiltinESMExports()
  `)
  const script = new URL("../../../../../plugins/desk/hooks/boot-checks.cjs", import.meta.url)
  const output = execFileSync(process.execPath, ["--require", preload, fileURLToPath(script), "--fast-forward", root], {
    env: { ...env, TEST_TIMEOUTS: timeoutsFile }, encoding: "utf8",
  })
  assert.deepEqual(JSON.parse(output), { result: "fast_forwarded", commits: 1 })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const timeouts = (await fs.readFile(timeoutsFile, "utf8")).trim().split("\n")
  assert.ok(timeouts.includes("fetch 300000"), timeouts.join())
  assert.ok(timeouts.every((timeout) => /^(?:fetch )?300000$/u.test(timeout)), timeouts.join())
})

test("a hung background fetch is stopped and recorded without updating the desk", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const before = git(root, "rev-parse", "HEAD")
  let child
  let killed = false
  const hangFetch = (command, args, options, callback) => {
    if (!args.includes("fetch")) return execFile(command, args, options, callback)
    child = execFile(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options, (error, stdout, stderr) => {
      killed = error?.killed === true
      callback(error, stdout, stderr)
    })
    return child
  }
  const result = await fastForwardStateBranch({
    env, root, background: true, timeoutMs: 500,
    git: (options) => runGit({ ...options, execFileImpl: hangFetch }),
  })
  assert.deepEqual(result, { result: "skipped", reason: "fetch_failed" })
  assert.equal(killed, true)
  assert.notEqual(child.signalCode, null)
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /background state-branch update: git fetch timed out/u)
})

test("a background update records a check for files in the way that Git could not answer", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const before = git(root, "rev-parse", "HEAD")
  const loseUpstream = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "rev-list") git(root, "update-ref", "-d", "refs/remotes/origin/main")
    return result
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: loseUpstream }), { result: "skipped", reason: "files_in_way" })
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /the check for files in the way failed/u)
})

test("background skips expected missing upstreams but records timed-out probes and failed HEAD reads", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root } = await repository(base)
  git(root, "branch", "--unset-upstream")
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true }), { result: "skipped", reason: "no_upstream" })
  const log = path.join(stateDir, "repairs.log")
  git(root, "checkout", "-q", "--detach")
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true }), { result: "skipped", reason: "not_on_state_branch" })
  git(root, "checkout", "-q", "main")
  assert.equal(existsSync(log), false)
  const timedOut = (options) => options.args[0] === "symbolic-ref"
    ? Promise.resolve({ ok: false, timedOut: true, stdout: "", stderr: "private detail" })
    : runGit(options)
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: timedOut }), { result: "skipped", reason: "not_on_state_branch" })
  assert.match(readFileSync(log, "utf8"), /git symbolic-ref timed out/u)
  assert.doesNotMatch(readFileSync(log, "utf8"), /private detail/u)
  const failHead = (options) => options.args.includes("--verify")
    ? Promise.resolve({ ok: false, stdout: "", stderr: "" })
    : runGit(options)
  assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: failHead }), { result: "skipped", reason: "head_unavailable" })
  assert.match(readFileSync(log, "utf8"), /git rev-parse failed/u)
})

test("personal lesson keeps the short Git limit while waiting for a fresh desk", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const before = git(root, "rev-parse", "HEAD")
  const timeouts = []
  const limitedGit = (options) => runGit({
    ...options,
    execFileImpl: (command, args, opts, callback) => {
      timeouts.push(opts.timeout)
      if (args.includes("fetch") && opts.timeout < 60_000) return callback(new Error("timed out"), "", "")
      return execFile(command, args, opts, callback)
    },
  })
  await lesson_add({
    deskRoot: root, env, input: { scope: "personal", topic: "Example", body: "A lesson." },
    personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {},
    fastForward: (options) => fastForwardStateBranch({ ...options, git: limitedGit }),
  })
  assert.ok(timeouts.length > 0)
  assert.ok(timeouts.every((timeout) => timeout === 15_000))
  assert.equal(git(root, "rev-parse", "HEAD"), before)
})

test("a clean state branch behind its upstream is fetched and fast-forwarded, and the repair is logged", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream, 2)
  const before = git(root, "rev-parse", "HEAD")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "fast_forwarded", commits: 2 })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  assert.notEqual(git(root, "rev-parse", "HEAD"), before)
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /fast-forwarded main to origin\/main \(2 commits\)/u)
  await advanceUpstream(base, upstream, 1)
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "fast_forwarded", commits: 1 })
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /\(1 commit\)/u)
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "up_to_date" })
})

test("the boot repair advances HEAD instead of leaving incoming files staged on a branch that defaults to squash", async () => {
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  git(root, "config", "branch.main.mergeOptions", "--squash")
  const script = new URL("../../../../../plugins/desk/hooks/boot-checks.cjs", import.meta.url)
  const repair = extra => JSON.parse(execFileSync(process.execPath, [fileURLToPath(script), "--fast-forward", root], { env: { ...env, ...extra }, encoding: "utf8" }))
  const foreign = path.join(base, "other-index")
  assert.deepEqual(repair({ GIT_INDEX_FILE: foreign }), { result: "skipped", reason: "not_a_checkout" })
  assert.equal(existsSync(foreign), false)
  assert.deepEqual(repair(), { result: "fast_forwarded", commits: 1 })
  assert.equal(git(root, "rev-parse", "HEAD"), git(upstream, "rev-parse", "main"))
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(git(root, "config", "branch.main.mergeOptions"), "--squash")
})

test("a boot update leaves partial staging alone, even with automatic stashing enabled", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  git(root, "config", "merge.autoStash", "true")
  git(root, "config", "branch.main.mergeOptions", "--squash")
  const before = git(root, "rev-parse", "HEAD")
  const file = path.join(root, "README.md")
  const stageBeforeCheckout = async (options) => {
    if (options.args[0] === "rev-list") {
      await fs.writeFile(file, "staged\n")
      git(root, "add", "README.md")
      await fs.writeFile(file, "later edit\n")
    }
    return runGit(options)
  }
  const updated = await fastForwardStateBranch({ env, root, git: stageBeforeCheckout })
  assert.deepEqual(updated, { result: "skipped", reason: "tracked_changes" })
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "show", ":README.md"), "staged")
  assert.equal(await fs.readFile(file, "utf8"), "later edit\n")
  assert.equal(git(root, "stash", "list"), "")
})

test("a clean file with a stale timestamp updates under the index lock, without admitting a concurrent merge", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  const other = path.join(base, "other")
  execFileSync("git", ["clone", "-q", upstream, other])
  await fs.writeFile(path.join(other, "README.md"), "incoming\n")
  git(other, "commit", "-qam", "edit")
  git(other, "push", "-q")
  const file = path.join(root, "README.md")
  await fs.utimes(file, 100, 100)
  let protectedCheckout = false
  const whileUpdating = async (options) => {
    if (options.args[0] === "read-tree") {
      assert.throws(() => git(root, "merge", "--no-ff", "--no-commit", "origin/main"))
      protectedCheckout = true
    }
    return runGit(options)
  }
  // A caller's fetch environment need not have the checkout's Git configuration.
  const fetchEnv = { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "true" }
  assert.deepEqual(await fastForwardStateBranch({ env: fetchEnv, root, git: whileUpdating }), { result: "fast_forwarded", commits: 1 })
  assert.ok(protectedCheckout)
  assert.equal(await fs.readFile(file, "utf8"), "incoming\n")
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(existsSync(path.join(root, ".git", "MERGE_HEAD")), false)
})

test("a replacement commit cannot make a clean boot install a different tree than Git sees", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  git(root, "fetch", "-q")
  const before = git(root, "rev-parse", "HEAD")
  git(root, "replace", "origin/main", before)
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "merge_refused" })
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "status", "--porcelain"), "")
  git(root, "replace", "-d", "origin/main")
  let tried = false
  const lateReplacement = async (options) => {
    if (options.args[0] === "read-tree") {
      tried = true
      assert.throws(() => git(root, "replace", "origin/main", before))
    }
    return runGit(options)
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: lateReplacement }), { result: "fast_forwarded", commits: 1 })
  assert.ok(tried)
  assert.equal(git(root, "replace", "--list"), "")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a branch lock in the shared Git directory leaves a clean worktree for the next boot", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root: primary, upstream } = await repository(base)
  const root = path.join(base, "linked")
  git(primary, "worktree", "add", "-q", "-b", "state", "--track", root, "origin/main")
  await advanceUpstream(base, upstream)
  const before = git(root, "rev-parse", "HEAD")
  const lock = path.join(primary, ".git", "refs", "heads", "state.lock")
  const lockAfterInspection = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "rev-list") await fs.writeFile(lock, "busy\n", { flag: "wx" })
    return result
  }
  const result = await fastForwardStateBranch({ env, root, stateBranch: "state", git: lockAfterInspection })
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(await fs.readFile(lock, "utf8"), "busy\n")
  assert.deepEqual(result, { result: "skipped", reason: "operation_in_progress" })
  git(root, "config", "core.filesRefLockTimeout", "60000")
  const { updateUnderHeadLock } = await import("../../../../../plugins/desk/mcp/src/runtime/deliver.js")
  let started = false
  assert.equal(await updateUnderHeadLock({
    root, head: before, target: git(root, "rev-parse", "origin/main"), timeoutMs: 250,
    reflog: "fixture: blocked checkout", install() { started = true; return true },
  }), false)
  assert.equal(started, false)
  await fs.unlink(lock)
  assert.deepEqual(await fastForwardStateBranch({ env, root, stateBranch: "state" }), { result: "fast_forwarded", commits: 1 })
  assert.equal(git(root, "rev-parse", "HEAD"), git(upstream, "rev-parse", "main"))
})

test("a switch to another branch at the same commit after inspection cannot move that branch", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  const before = git(root, "rev-parse", "HEAD")
  await advanceUpstream(base, upstream)
  const switchAfterInspection = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "rev-list") {
      git(root, "switch", "-q", "-c", "other")
      git(root, "branch", "--set-upstream-to=origin/main")
    }
    return result
  }
  const result = await fastForwardStateBranch({ env, root, git: switchAfterInspection })
  assert.deepEqual(result, { result: "skipped", reason: "not_on_state_branch" })
  assert.equal(git(root, "rev-parse", "main"), before)
  assert.equal(git(root, "rev-parse", "other"), before)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a dirty, diverged, busy or off-branch checkout is never touched", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const head = () => git(root, "rev-parse", "HEAD")
  const start = head()

  await fs.writeFile(path.join(root, "README.md"), "changed\n")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "tracked_changes" })
  git(root, "checkout", "-q", "--", "README.md")

  await fs.writeFile(path.join(root, ".git", "MERGE_HEAD"), `${start}\n`)
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "operation_in_progress" })
  await fs.rm(path.join(root, ".git", "MERGE_HEAD"))

  git(root, "checkout", "-q", "-b", "side")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "not_on_state_branch" })
  git(root, "checkout", "-q", "main")

  await fs.writeFile(path.join(root, "local.md"), "local\n")
  git(root, "add", "local.md")
  git(root, "commit", "-q", "-m", "local only")
  const local = head()
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "diverged" })
  assert.equal(head(), local, "a diverged branch keeps its commits")
  assert.notEqual(local, start)
})

test("#4284: an ignored file in the way stops the fast-forward unless it already is the incoming one", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  git(root, "fetch", "-q")
  const incoming = git(root, "diff", "--name-only", "HEAD", "origin/main")
  const start = git(root, "rev-parse", "HEAD")
  await fs.writeFile(path.join(root, ".git", "info", "exclude"), `/${incoming}\n`)
  await fs.writeFile(path.join(root, incoming), "personal\n")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "files_in_way" })
  assert.equal(readFileSync(path.join(root, incoming), "utf8"), "personal\n")
  assert.equal(git(root, "rev-parse", "HEAD"), start)
  await fs.writeFile(path.join(root, incoming), "0\n")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "fast_forwarded", commits: 1 })
})

test("#4611: moving the upstream after the file check installs only the checked commit and preserves ignored bytes", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  git(root, "fetch", "-q", "origin")
  const checked = git(root, "rev-parse", "origin/main")
  const other = path.join(base, "later-upstream")
  execFileSync("git", ["clone", "-q", upstream, other], { stdio: "ignore" })
  await fs.writeFile(path.join(other, "personal.txt"), "upstream bytes\n")
  git(other, "add", "personal.txt")
  git(other, "commit", "-q", "-m", "track personal file")
  const later = git(other, "rev-parse", "HEAD")
  await fs.writeFile(path.join(root, ".git", "info", "exclude"), "/personal.txt\n")
  const personal = Buffer.from("ignored personal bytes\0\n")
  await fs.writeFile(path.join(root, "personal.txt"), personal)
  let moved = false
  const moveBeforeCheckout = async (options) => {
    if (options.args[0] === "read-tree") {
      git(other, "push", "-q", "origin", "main")
      git(root, "fetch", "-q", "origin")
      moved = true
    }
    return runGit(options)
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: moveBeforeCheckout }), { result: "fast_forwarded", commits: 1 })
  assert.equal(moved, true, "the upstream moves between the file check and the real checkout")
  assert.deepEqual(readFileSync(path.join(root, "personal.txt")), personal)
  assert.equal(git(root, "rev-parse", "HEAD"), checked)
  assert.equal(git(root, "rev-parse", "origin/main"), later)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("an upstream commit that cannot be resolved after fetching leaves the checkout alone", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env, stateDir } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const before = git(root, "rev-parse", "HEAD")
  for (const timedOut of [false, true]) {
    let checkedOut = false
    const unreadableTarget = (options) => {
      if (options.args[0] === "read-tree") checkedOut = true
      return options.args[0] === "rev-parse" && options.args.includes("--verify") && options.args.includes("@{upstream}^{commit}")
        ? Promise.resolve({ ok: false, timedOut, exitCode: timedOut ? undefined : 128, stdout: "", stderr: "" })
        : runGit(options)
    }
    assert.deepEqual(await fastForwardStateBranch({ env, root, background: true, git: unreadableTarget }), { result: "skipped", reason: "no_upstream" })
    assert.equal(checkedOut, false)
    assert.equal(git(root, "rev-parse", "HEAD"), before)
  }
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /git rev-parse timed out/u)
})

test("no upstream, a failed fetch, another state branch, a subfolder and a non-checkout are skipped with a reason", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root } = await repository(base)
  assert.deepEqual(await fastForwardStateBranch({ env, root, stateBranch: "trunk" }), { result: "skipped", reason: "not_on_state_branch" })
  assert.deepEqual(await fastForwardStateBranch({ env, root, stateBranch: "bad..name" }), { result: "skipped", reason: "no_state_branch" })
  await fs.mkdir(path.join(root, "sub"))
  assert.deepEqual(await fastForwardStateBranch({ env, root: path.join(root, "sub") }), { result: "skipped", reason: "not_a_checkout" })
  const plain = path.join(base, "plain")
  await fs.mkdir(plain)
  assert.deepEqual(await fastForwardStateBranch({ env, root: plain }), { result: "skipped", reason: "not_a_checkout" })
  git(root, "remote", "set-url", "origin", path.join(base, "missing.git"))
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "fetch_failed" })
  git(root, "branch", "--unset-upstream")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "no_upstream" })
  git(root, "config", "branch.main.remote", ".")
  git(root, "config", "branch.main.merge", "refs/heads/main")
  assert.deepEqual(await fastForwardStateBranch({ env, root }), { result: "skipped", reason: "no_upstream" })
})

test("a HEAD that moves during the fetch, a refused merge and unreadable counts leave the branch alone", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root, upstream } = await repository(base)
  await advanceUpstream(base, upstream)
  const moving = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "fetch") {
      await fs.writeFile(path.join(root, "during.md"), "x\n")
      git(root, "add", "during.md")
      git(root, "commit", "-q", "-m", "during fetch")
    }
    return result
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: moving }), { result: "skipped", reason: "head_moved" })
  git(root, "reset", "-q", "--hard", "HEAD~1")
  const dirtying = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "fetch") await fs.writeFile(path.join(root, "README.md"), "edited during fetch\n")
    return result
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: dirtying }), { result: "skipped", reason: "tracked_changes" })
  git(root, "checkout", "-q", "--", "README.md")
  const refuse = (verb, answer) => async (options) => (options.args[0] === verb ? answer : runGit(options))
  const indexLock = path.join(root, ".git", "index.lock")
  const busy = async (options) => {
    const result = await runGit(options)
    if (options.args[0] === "rev-list") await fs.writeFile(indexLock, "busy\n", { flag: "wx" })
    return result
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: busy }), { result: "skipped", reason: "operation_in_progress" })
  assert.equal(await fs.readFile(indexLock, "utf8"), "busy\n")
  await fs.unlink(indexLock)
  const missingTip = (options) => options.args.includes("@{upstream}^{commit}") ? { ok: false, stdout: "" } : runGit(options)
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: missingTip }), { result: "skipped", reason: "no_upstream" })
  let prepared = false
  const unexpectedHead = (options) => {
    if (options.args[0] === "rev-list") prepared = true
    if (prepared && options.args.includes("--verify") && options.args.includes("HEAD")) return { ok: true, stdout: "f".repeat(40) }
    return runGit(options)
  }
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: unexpectedHead }), { result: "skipped", reason: "head_moved" })
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: refuse("update-index", { ok: false, stdout: "", stderr: "no" }) }), { result: "skipped", reason: "merge_refused" })
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: refuse("read-tree", { ok: false, stdout: "", stderr: "no" }) }), { result: "skipped", reason: "merge_refused" })
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: refuse("rev-list", { ok: true, stdout: "x y", stderr: "" }) }), { result: "skipped", reason: "no_upstream" })
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: refuse("rev-list", { ok: false, stdout: "", stderr: "" }) }), { result: "skipped", reason: "no_upstream" })
  assert.deepEqual(await fastForwardStateBranch({ env, root, git: async () => { throw new Error("git exploded") } }), { result: "skipped", reason: "unexpected" })
  const blocked = { ...env, XDG_STATE_HOME: path.join(root, "README.md", "state") }
  assert.deepEqual(await fastForwardStateBranch({ env: blocked, root }), { result: "fast_forwarded", commits: 1 }, "an unwritable repair log never undoes the fast-forward")
})

test("the state branch comes from the activation config when one is set", async () => {
  const { fastForwardStateBranch } = await load()
  const { base, env } = await fixture()
  const { root } = await repository(base)
  const config = path.join(base, "activation.json")
  await fs.writeFile(config, JSON.stringify({ schema_version: 1, desk: { root, state_branch: "trunk" } }))
  assert.deepEqual(await fastForwardStateBranch({ env: { ...env, DESK_ACTIVATION_CONFIG: config }, root }), { result: "skipped", reason: "not_on_state_branch" })
})

test("both entry points default to this process's environment", async () => {
  const { deskHealthCheck, fastForwardStateBranch } = await load()
  const { base } = await fixture()
  assert.deepEqual(deskHealthCheck({ root: path.join(base, "none") }), {})
  const plain = path.join(base, "plain-default")
  await fs.mkdir(plain)
  assert.deepEqual(await fastForwardStateBranch({ root: plain }), { result: "skipped", reason: "not_a_checkout" })
})
