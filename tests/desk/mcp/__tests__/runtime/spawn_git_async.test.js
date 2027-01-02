// A stopped fetch leaves nothing running (#4471): real Git, `ssh` and HTTP against a local server that accepts the connection and never answers.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { mkdtempSync } from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"

import { runGit } from "../../../../../plugins/desk/mcp/src/runtime/state-branch.js"
import { liveInspectionChildren } from "../../../../../plugins/desk/mcp/src/runtime/git-inspection.js"
import { spawnGitAsync, stopTree } from "../../../../../plugins/desk/mcp/src/runtime/spawn-git-async.js"
import { removeFixtureAfter } from "../_process_hygiene.js"

const MODULE = new URL("../../../../../plugins/desk/mcp/src/runtime/spawn-git-async.js", import.meta.url).href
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
    connected({ closed: new Promise((resolve) => socket.once("close", resolve)) })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  // Ends whatever a failing test left connected.
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { port: server.address().port, connection }
}

function emptyRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-stopped-fetch-"))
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
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, "late") })
  try {
    return await Promise.race([promise.then(() => "done"), late])
  } finally {
    clearTimeout(timer)
  }
}

for (const scheme of ["ssh", "http"]) {
  test(`a fetch stopped at its limit closes its ${scheme} connection`, async (t) => {
    const { root, env } = emptyRepo(t)
    const { port, connection } = await silentServer(t)
    // On a busy machine Git and `ssh` can take longer than the short limit to start, so a fetch that never connected gets a longer one.
    let result
    let connected
    for (const timeoutMs of [8_000, 60_000]) {
      const fetching = runGit({ cwd: root, args: ["fetch", "--quiet", `${scheme}://127.0.0.1:${port}/desk.git`], env, timeoutMs, includeExitCode: true })
      connected = await Promise.race([connection, fetching.then(() => null)])
      result = await fetching
      if (connected) break
    }
    assert.ok(connected, `the fetch never connected: ${JSON.stringify(result)}`)
    const { closed } = connected
    assert.equal(result.ok, false)
    assert.equal(result.timedOut, true)
    assert.equal(await within(10_000, closed), "done", "the connection's process is still running")
  })
}

test("a fetch is stopped when the process that started it ends first", { skip: process.platform === "win32" && "Windows ends only Git here" }, async (t) => {
  const { root, env } = emptyRepo(t)
  const { port, connection } = await silentServer(t)
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    const { spawnGitAsync } = await import(${JSON.stringify(MODULE)})
    process.stdin.once("data", () => process.exit(0))
    await spawnGitAsync("git", ["-C", ${JSON.stringify(root)}, "fetch", "--quiet", "ssh://127.0.0.1:${port}/desk.git"], { timeout: 60_000 })
  `], { env, stdio: ["pipe", "ignore", "inherit"], windowsHide: true })
  const { closed } = await Promise.race([connection, once(parent, "exit").then(() => assert.fail("the fetch never connected"))])
  parent.stdin.write("end\n")
  assert.equal(await within(10_000, closed), "done", "the connection's process is still running")
})

test("runGit's fetch reports what Git said and how it exited", async (t) => {
  const { root, env } = emptyRepo(t)
  execFileSync("git", ["init", "-q", "--bare", path.join(root, "empty.git")], { env })
  assert.deepEqual(await runGit({ cwd: root, args: ["fetch", "--quiet", path.join(root, "empty.git"), "+refs/heads/*:refs/remotes/empty/*"], env, includeExitCode: true }), { ok: true, stdout: "", stderr: "", exitCode: 0 })
  const missing = await runGit({ cwd: root, args: ["fetch", "--quiet", path.join(root, "missing.git")], env, includeExitCode: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.exitCode, 128)
  assert.match(missing.stderr, /missing\.git/u)
  assert.equal(missing.timedOut, undefined)
})

test("spawnGitAsync: spawnSync's result shape for an exit, a timeout and a spawn failure", async () => {
  const done = await spawnGitAsync(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { timeout: 10000 })
  assert.deepEqual(done, { status: 3, signal: null, stdout: "out", stderr: "err" })
  const slow = await spawnGitAsync(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { timeout: 50 })
  assert.equal(slow.status, null)
  assert.equal(slow.signal, "SIGTERM")
  assert.equal(slow.error.code, "ETIMEDOUT")
  const missing = await spawnGitAsync(path.join(os.tmpdir(), "no-such-git-binary"), [], { timeout: 1000 })
  assert.equal(missing.status, null)
  assert.equal(missing.error.code, "ENOENT")
  // Out of file descriptors, `spawn` gives a child with no streams.
  const full = await spawnGitAsync("git", [], {
    timeout: 1000,
    spawnImpl: () => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit("error", Object.assign(new Error("spawn git EMFILE"), { code: "EMFILE" })))
      return child
    },
  })
  assert.equal(full.error.code, "EMFILE")
})

test("something that ignores SIGTERM is stopped for certain once the grace is over", { skip: process.platform === "win32" && "Windows has no SIGTERM to ignore" }, async (t) => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"], { detached: true, windowsHide: true })
  await once(child.stdout, "data")
  const closed = once(child, "close")
  let closing
  await new Promise((resolve) => { closing = stopTree(child, resolve, { graceMs: 200 }) })
  assert.deepEqual(await closed, [null, "SIGKILL"])
  const signalled = t.mock.method(process, "kill", () => true)
  closing()
  assert.equal(signalled.mock.callCount(), 0, "the group's number may be somebody else's by now")
})

test("the caller has its answer when the grace is over, even if Git has not closed yet", async () => {
  let child
  const result = await spawnGitAsync(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    timeout: 1,
    stop: (started, onGrace) => {
      child = started
      onGrace()
      return () => {}
    },
  })
  assert.equal(child.exitCode, null)
  assert.equal(result.error.code, "ETIMEDOUT")
  assert.equal(liveInspectionChildren(), 0)
  child.kill("SIGKILL")
  await once(child, "close")
})

test("on Windows taskkill ends the whole tree, and Git alone is ended when that fails", async () => {
  for (const failure of [null, new Error("Access is denied.")]) {
    const signals = []
    const child = Object.assign(new EventEmitter(), { pid: 42, kill: (signal) => signals.push(signal) })
    let call
    let closed
    await new Promise((resolve) => {
      closed = stopTree(child, resolve, {
        platform: "win32",
        graceMs: 1,
        execFileImpl: (file, args, options, callback) => {
          call = { file, args, options }
          callback(failure)
        },
      })
    })
    closed()
    assert.match(call.file, /\\System32\\taskkill\.exe$/iu)
    assert.deepEqual(call.args, ["/PID", "42", "/T", "/F"])
    assert.equal(call.options.windowsHide, true)
    assert.deepEqual(signals, failure === null ? [] : ["SIGKILL"])
  }
})
