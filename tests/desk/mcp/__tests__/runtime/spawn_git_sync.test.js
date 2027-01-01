// Git commands that can wait on a server leave no connection behind when they are stopped (#4496): real Git, `ssh` and HTTP
// against a local server that accepts the connection and never answers.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, writeFileSync } from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"

import { makeGit } from "../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs"
import { cutOffPush, pushLanded } from "../../../../../plugins/desk/mcp/src/runtime/push-landed.js"
import { spawnGitAsync } from "../../../../../plugins/desk/mcp/src/runtime/spawn-git-async.js"
import { reachesRemote, spawnGitSync, stoppable } from "../../../../../plugins/desk/mcp/src/runtime/spawn-git-sync.js"
import { removeFixtureAfter } from "../_process_hygiene.js"

const SRC = new URL("../../../../../plugins/desk/mcp/src/", import.meta.url).href
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null"

// The connection closes when the last process holding it ends, so the server alone can tell whether one was left behind.
async function silentServer(t) {
  const sockets = new Set()
  let connected
  const connection = new Promise((resolve) => { connected = resolve })
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.resume()
    connected({ closed: new Promise((resolve) => socket.once("close", () => resolve("closed"))) })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { port: server.address().port, connection }
}

function emptyRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-stopped-git-"))
  removeFixtureAfter(t, root)
  const env = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -F none -o BatchMode=yes",
  }
  execFileSync("git", ["init", "-q", root], { env })
  return { root, env }
}

async function within(ms, promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, "still open") })])
  } finally {
    clearTimeout(timer)
  }
}

// Each caller runs in a process of its own, because one that waits for Git would keep the server here from seeing anything.
const CALLERS = [
  ["spawnSync's stand-in over ssh", "ssh", `
    const { stoppable } = await import(SRC + "runtime/spawn-git-sync.js")
    const { spawnSync } = await import("node:child_process")
    const result = stoppable(spawnSync)("git", ["-C", root, "ls-remote", url], { timeout: 8000 })
    say(result.status === null && result.error.code === "ETIMEDOUT")`],
  ["spawnSync's stand-in over http", "http", `
    const { stoppable } = await import(SRC + "runtime/spawn-git-sync.js")
    const { spawnSync } = await import("node:child_process")
    const result = stoppable(spawnSync)("git", ["-C", root, "push", url, "HEAD:refs/heads/main"], { env: process.env, timeout: 8000 })
    say(result.status === null && result.error.code === "ETIMEDOUT")`],
  ["spawnSync's stand-in for Windows", "http", `
    const { spawnGitSync } = await import(SRC + "runtime/spawn-git-sync.js")
    const result = spawnGitSync("git", ["-C", root, "ls-remote", url], { timeout: 8000 }, { platform: "win32" })
    say(result.status === null && result.error.code === "ETIMEDOUT")`],
  ["runGit's ls-remote", "http", `
    const { runGit } = await import(SRC + "runtime/state-branch.js")
    say((await runGit({ cwd: root, args: ["ls-remote", url], timeoutMs: 8000 })).timedOut === true)`],
  ["the lanes plan", "http", `
    const { hostLanes } = await import(SRC + "runtime/lanes.js")
    say((await hostLanes(process.env).git(root, ["fetch", "--quiet", url], { timeoutMs: 8000 })).ok === false)`],
  ["the drains launcher", "http", `
    const { makeGit } = await import(new URL("../scripts/drains-launcher.mjs", SRC).href)
    const { status, stderr, error } = makeGit()(["ls-remote", url], 8000)
    say(status === null && stderr === "" && error.message === "spawnSync git ETIMEDOUT")`],
  ["the work journal", "http", `
    const { runWorkCommand } = await import(SRC + "factory/work-journal.js")
    say((await runWorkCommand("git", ["-C", root, "fetch", url], { env: process.env, timeout: 8000 })).error.code === "ETIMEDOUT")`],
]

test("a command stopped at its limit closes its connection", { concurrency: true }, async (t) => {
  await Promise.all(CALLERS.map(([name, scheme, code]) => t.test(name, async (t) => {
    const { root, env } = emptyRepo(t)
    execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one"], { env })
    const { port, connection } = await silentServer(t)
    const caller = spawn(process.execPath, ["--input-type=module", "-e", `
      const [SRC, root, url] = ${JSON.stringify([SRC, root, `${scheme}://127.0.0.1:${port}/desk.git`])}
      const say = (stopped) => process.stdout.write(stopped ? "stopped" : "not stopped")
      ${code}
    `], { env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
    let said = ""
    caller.stdout.on("data", (chunk) => { said += chunk })
    const ended = once(caller, "close")
    const { closed } = await Promise.race([connection, ended.then(() => assert.fail(`it never connected: ${said}`))])
    await ended
    assert.equal(said, "stopped")
    assert.equal(await within(10_000, closed), "closed", "the connection's process is still running")
  })))
})

test("an aborted command closes its connection", async (t) => {
  const { root, env } = emptyRepo(t)
  const { port, connection } = await silentServer(t)
  const abort = new AbortController()
  const running = spawnGitAsync("git", ["-C", root, "ls-remote", `http://127.0.0.1:${port}/desk.git`], { env, timeout: 60_000, signal: abort.signal })
  const { closed } = await Promise.race([connection, running.then((result) => assert.fail(`it never connected: ${JSON.stringify(result)}`))])
  abort.abort()
  const result = await running
  assert.deepEqual([result.status, result.error.code], [null, "spawn_git_stopped"])
  assert.equal(await within(10_000, closed), "closed", "the connection's process is still running")
  const never = await spawnGitAsync("git", ["--version"], { timeout: 1000, signal: abort.signal, spawnImpl: () => assert.fail("it started") })
  assert.deepEqual([never.status, never.error.code], [null, "spawn_git_stopped"])
})

test("spawnGitAsync writes `input` and runs in `cwd`", async (t) => {
  const { root, env } = emptyRepo(t)
  const hashed = await spawnGitAsync("git", ["hash-object", "-w", "--stdin"], { cwd: root, env, timeout: 30_000, input: "hello\n" })
  assert.deepEqual([hashed.status, hashed.stdout.trim()], [0, "ce013625030ba8dba906f756967f9e9ca394464a"])
  assert.equal(execFileSync("git", ["-C", root, "cat-file", "-p", hashed.stdout.trim()], { env, encoding: "utf8" }), "hello\n")
  const early = await spawnGitAsync(process.execPath, ["-e", "process.exit(4)"], { timeout: 30_000, input: "x".repeat(4 * 1024 * 1024) })
  assert.equal(early.status, 4)
})

test("spawnGitSync answers as spawnSync does", (t) => {
  const { root, env } = emptyRepo(t)
  for (const platform of new Set([process.platform, "win32"])) {
    const missing = spawnGitSync("git", ["ls-remote", path.join(root, "missing.git")], { cwd: root, env, timeout: 30_000 }, { platform })
    assert.deepEqual([missing.status, missing.signal, missing.error], [128, null, undefined])
    assert.match(missing.stderr, /missing\.git/u)
    const { status, signal, stdout, stderr } = spawnGitSync("git", ["ls-remote", "."], { cwd: root, env, timeout: 30_000 }, { platform })
    assert.deepEqual([status, signal, stdout, stderr], [0, null, "", ""])
    const absent = spawnGitSync(path.join(root, "no-such-git"), [], { timeout: 30_000 }, { platform })
    assert.deepEqual([absent.status, absent.error.code], [null, "ENOENT"])
    assert.doesNotMatch(absent.error.message, /\/bin\/sh/u)
    const nowhere = spawnGitSync("git", ["ls-remote", "."], { cwd: path.join(root, "gone"), env, timeout: 30_000 }, { platform })
    assert.deepEqual([nowhere.status, nowhere.error.code], [null, "ENOENT"])
  }
})

const NO_GROUPS = process.platform === "win32" && "Windows has no process groups"

test("what outlives Git or ignores being asked to stop is ended too", { skip: NO_GROUPS }, async () => {
  const stubborn = `(trap "" TERM; sh -c 'echo $PPID'; while :; do sleep 1; done) &`
  for (const [then, status] of [["wait", null], ["exit 3", 3]]) {
    const stopped = spawnGitSync("sh", ["-c", `${stubborn} ${then}`], { timeout: 5000 })
    assert.deepEqual([stopped.status, stopped.error.code, stopped.error.message], [status, "ETIMEDOUT", "spawnSync sh ETIMEDOUT"])
    const left = Number(stopped.stdout)
    assert.ok(left > 0, "it never started")
    const gone = async () => { for (;;) { try { process.kill(left, 0) } catch { return "gone" } await new Promise((resolve) => setTimeout(resolve, 20)) } }
    assert.equal(await within(10_000, gone()), "gone")
  }
})

test("nothing outlives a caller that is ended while it waits", { skip: NO_GROUPS }, async (t) => {
  // The second has ended by itself and left its connection open.
  for (const code of ["connect()", `require("node:child_process").spawn(process.execPath, ["-e", connect.toString() + "connect()"], { stdio: "inherit" }); setTimeout(() => process.exit(3), 1000)`]) {
    const { port, connection } = await silentServer(t)
    const command = `function connect() { require("node:net").connect(${port}, "127.0.0.1") }; ${code}`
    const caller = spawn(process.execPath, ["--input-type=module", "-e", `
      const { spawnGitSync } = await import(${JSON.stringify(`${SRC}runtime/spawn-git-sync.js`)})
      spawnGitSync(process.execPath, ["-e", ${JSON.stringify(command)}], { timeout: 120_000 })
    `], { stdio: "ignore" })
    const ended = once(caller, "close")
    const { closed } = await Promise.race([connection, ended.then(() => assert.fail("it never connected"))])
    await new Promise((resolve) => setTimeout(resolve, 3000))
    // The coverage run catches SIGINT in every Node process, and cannot act on it while `spawnSync` waits.
    caller.kill("SIGKILL")
    await ended
    assert.equal(await within(20_000, closed), "closed", "the connection's process is still running")
  }
})

test("the watcher leaves once Git has answered", { skip: NO_GROUPS }, async () => {
  const { status, pid } = spawnGitSync(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { timeout: 120_000 })
  assert.equal(status, 0)
  const gone = async () => { for (;;) { try { process.kill(-pid, 0) } catch { return "gone" } await new Promise((resolve) => setTimeout(resolve, 20)) } }
  assert.equal(await within(20_000, gone()), "gone")
})

test("an answer that is lost is never an exit code, because Git may have done its work", (t) => {
  const { root } = emptyRepo(t)
  const child = path.join(root, "child.mjs")
  writeFileSync(child, "process.stderr.write('broken'); process.exit(1)")
  const broken = spawnGitSync("git", ["ls-remote"], { timeout: 30_000 }, { platform: "win32", child })
  assert.deepEqual([broken.status, broken.stderr, broken.error.code], [null, "broken", "spawn_git_sync_answer_lost"])
  writeFileSync(child, "setInterval(() => {}, 1000)")
  const stuck = spawnGitSync("git", ["ls-remote"], { timeout: 50 }, { platform: "win32", child, allowanceMs: 50 })
  assert.deepEqual([stuck.status, stuck.error.code], [null, "ETIMEDOUT"])
})

test("the drains launcher's own runner answers as Git does", (t) => {
  const { root, env } = emptyRepo(t)
  const git = makeGit(undefined, env)
  const good = git(["-C", root, "ls-remote", "."], 30_000)
  assert.deepEqual([good.status, good.stdout, good.stderr], [0, "", ""])
  const missing = git(["ls-remote", path.join(root, "missing.git")], 30_000)
  assert.equal(missing.status, 128)
  assert.match(missing.stderr, /missing\.git/u)
  const absent = makeGit(undefined, { ...env, PATH: root, Path: root })(["--version"], 30_000)
  assert.equal(absent.status, null)
  assert.match(absent.stderr, /ENOENT/u)
})

test("only real Git reaching a remote is replaced", () => {
  for (const args of [["fetch"], ["-C", "/r", "push", "origin"], ["-c", "a=b", "-C", "/r", "ls-remote", "origin"], ["--git-dir", "/r", "clone", "u"], ["pull"]]) assert.equal(reachesRemote(args), true, args.join(" "))
  for (const args of [["status"], [], ["-C", "/fetch", "log", "fetch"], ["ls-remote", "--get-url", "origin"], ["remote", "get-url", "push"]]) assert.equal(reachesRemote(args), false, args.join(" "))
  const calls = []
  const standIn = (...call) => { calls.push(call); return "answer" }
  assert.equal(stoppable(standIn)("git", ["fetch"], { timeout: 1 }), "answer")
  assert.deepEqual(calls, [["git", ["fetch"], { timeout: 1 }]])
  assert.equal(stoppable(spawnSync)(process.execPath, ["-e", "process.exit(5)"], { windowsHide: true }).status, 5)
})

test("pushLanded: only the server says whether a push that was cut off arrived", () => {
  const ref = "refs/heads/main"
  const answer = (result) => pushLanded((args) => { assert.deepEqual(args, ["ls-remote", "--refs", "origin", ref]); return result }, "origin", ref, "abc")
  assert.equal(answer({ status: 0, stdout: `abc\t${ref}\n` }), "landed")
  assert.equal(answer({ status: 0, stdout: `abc\t${ref}` }), "landed")
  assert.equal(answer({ status: 0, stdout: `abc\t${ref}`, error: { code: "ETIMEDOUT" } }), "unknown")
  assert.equal(answer({ status: 0, stdout: "" }), "absent")
  assert.equal(answer({ status: null }), "unknown")
  assert.equal(pushLanded(args => args[0] === "ls-remote" ? { status: 0, stdout: `def\t${ref}` }
    : { status: 0, signal: args[0] === "merge-base" ? "SIGTERM" : null }, "origin", ref, "abc"), "unknown")
  // Somebody else pushed since: the commit counts when it is under the new tip.
  const moved = (fetched, ancestor) => pushLanded((args) => (args[0] === "ls-remote" ? { status: 0, stdout: `def\t${ref}\n` } : { status: args[0] === "fetch" ? fetched : ancestor }), "origin", ref, "abc")
  assert.deepEqual([moved(0, 0), moved(0, 1), moved(0, 128), moved(null, 0)], ["landed", "absent", "unknown", "unknown"])
  assert.match(cutOffPush("absent"), /did not have it when asked$/u)
  assert.match(cutOffPush("unknown"), /could not be asked whether it arrived$/u)
})
