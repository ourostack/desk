// The idle proxy (mcp/idle-proxy.cjs): the process a host talks to. It starts the real server as a child, passes the MCP stream through, ends the child when nothing has crossed for the idle time, and starts a new one (replaying the handshake) when the host speaks again.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { PassThrough } from "node:stream"
import * as path from "node:path"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { removeTreeSync } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import { bootstrapPath } from "./_mcp_handshake.js"
import lateAnswer from "../../../../../plugins/desk/mcp/src/runtime/late-answer.cjs"
import { startFrontDoor } from "../../../../../plugins/desk/mcp/src/runtime/front-door.js"

const require = createRequire(import.meta.url)
const bootstrap = require(bootstrapPath)
const { createIdleProxy, DEFAULT_IDLE_MS, idleMs, runIdleProxy } = require(bootstrapPath.replace("bootstrap.cjs", "idle-proxy.cjs"))

const IDLE = 1000
const GRACE = 5000
const HOUR = 3600000

function harness({ idleMs: idle = IDLE, failSpawnAt = [], watchesParent = true, ipc = false, front, onSpawnError } = {}) {
  const clock = { now: 0 }
  const timers = new Map()
  let nextTimer = 1
  const stdin = new PassThrough()
  const sent = []
  const stderr = []
  const exits = []
  const kills = []
  const compacted = []
  const signals = new EventEmitter()
  const children = []
  const cleared = []
  const stdout = Object.assign(new EventEmitter(), { write: (text) => sent.push(text) })
  let parentGone = null
  let spawns = 0

  const launchTokens = []
  function launchChild(token, binding, stalls, owed) {
    launchTokens.push(token)
    spawns += 1
    if (failSpawnAt.includes(spawns)) throw new Error(`spawn ${spawns} failed`)
    const child = new EventEmitter()
    child.binding = binding
    child.stalls = stalls
    child.owed = owed
    child.written = []
    child.ended = false
    child.killed = []
    child.stdin = Object.assign(new EventEmitter(), {
      write: (text) => child.written.push(...text.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return line } })),
      end: () => { child.ended = true },
    })
    child.stdout = new PassThrough()
    child.kill = (signal) => child.killed.push(signal)
    if (typeof ipc === "function" ? ipc(spawns) : ipc) {
      child.token = token
      child.ipcSent = []
      child.sendFails = false
      child.sendThrows = false
      child.deferred = null
      child.send = (message, callback) => {
        if (child.sendThrows) throw new Error("channel closed")
        if (child.deferred) {
          child.ipcSent.push(message)
          child.deferred.push(callback)
          return true
        }
        if (child.sendFails) {
          if (callback) callback(new Error("ipc closed"))
          return false
        }
        child.ipcSent.push(message)
        if (callback) callback(null)
        return true
      }
      child.ipc = (op, fields = {}, as = token) => child.emit("message", { desk: "focus-handoff", v: 1, token: as, op, ...fields })
      child.hello = () => child.ipc("hello")
    }
    child.say = (message) => child.stdout.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`)
    child.leave = (code = 0, signal = null) => child.emit("exit", code, signal)
    children.push(child)
    return child
  }

  const proxy = createIdleProxy({
    front,
    onSpawnError,
    launchChild,
    stdin,
    stdout,
    watchParent: watchesParent ? (gone) => { parentGone = gone } : undefined,
    stderr: { write: (text) => stderr.push(text) },
    idleMs: idle,
    now: () => clock.now,
    setTimer: (fn, ms) => { timers.set(nextTimer, { fn, at: clock.now + ms }); return nextTimer++ },
    clearTimer: (id) => { if (timers.has(id)) cleared.push(timers.get(id).fn); timers.delete(id) },
    exit: (code) => exits.push(code),
    signals,
    kill: (pid, signal) => kills.push(signal),
    compact: () => compacted.push(clock.now),
    makeToken: () => `token-${launchTokens.length + 1}`,
  })

  const tick = () => new Promise((resolve) => setImmediate(resolve))
  return {
    proxy, stdin, stdout, launchTokens, parentGone: () => parentGone(), sent, stderr, exits, kills, compacted, signals, children, timers, cleared,
    clock,
    last: () => children.at(-1),
    host: async (message) => { stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`); await tick() },
    sees: () => sent.filter(Boolean).map((line) => JSON.parse(line.trim())),
    flush: tick,
    advance: async (ms) => {
      clock.now += ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= clock.now).sort((a, b) => a[1].at - b[1].at)[0]
        if (due === undefined) break
        timers.delete(due[0])
        due[1].fn()
      }
      await tick()
    },
  }
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } }
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" }
const CALL = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "desk_status" } })

async function handshaken(h) {
  assert.equal(h.proxy.begin(), null)
  await h.host(INIT)
  h.last().say({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "desk" } } })
  await h.host(INITIALIZED)
  await h.flush()
}

test("DESK_MCP_IDLE_MS is a whole number of milliseconds, 0 for never, and 3 minutes when unset or unreadable", () => {
  assert.equal(DEFAULT_IDLE_MS, 180000)
  assert.equal(idleMs({}), DEFAULT_IDLE_MS)
  assert.equal(idleMs({ DESK_MCP_IDLE_MS: "  " }), DEFAULT_IDLE_MS)
  assert.equal(idleMs({ DESK_MCP_IDLE_MS: "soon" }), DEFAULT_IDLE_MS)
  assert.equal(idleMs({ DESK_MCP_IDLE_MS: "-5" }), DEFAULT_IDLE_MS)
  assert.equal(idleMs({ DESK_MCP_IDLE_MS: "0" }), 0)
  assert.equal(idleMs({ DESK_MCP_IDLE_MS: "1500.9" }), 1500)
})

test("the stream passes through both ways; blank lines are dropped and a line that is not a message is passed on as it is", async () => {
  const h = harness({ watchesParent: false })
  await handshaken(h)
  await h.host("")
  await h.host("not json")
  await h.host("[1]")
  await h.host(CALL(2))
  assert.equal(h.last().written.length, 5, "every non-blank line reached the server")
  assert.deepEqual(h.last().written.slice(2, 4), ["not json", [1]])
  h.last().say({ jsonrpc: "2.0", id: 2, result: { ok: true } })
  h.last().say("")
  h.last().say("server noise")
  h.last().say({ jsonrpc: "2.0", id: null, result: 1 })
  await h.flush()
  assert.deepEqual(h.sent.filter(Boolean).map((line) => line.trim()).slice(-3), [JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } }), "server noise", JSON.stringify({ jsonrpc: "2.0", id: null, result: 1 })])
})

test("after the idle time the server is ended by closing its stdin, and the host's next message starts a new one that replays the handshake before delivering it", async () => {
  const h = harness()
  await handshaken(h)
  await h.host({ jsonrpc: "2.0", method: "logging/setLevel", params: { level: "warning" }, id: 7 })
  h.last().say({ jsonrpc: "2.0", id: 7, result: {} })
  await h.advance(IDLE)
  const first = h.last()
  assert.equal(first.ended, true, "the server's stdin was closed")
  assert.equal(h.proxy.running(), true, "until it has left")
  // Said while the old server is leaving: held until the new one is up.
  await h.host(CALL(3))
  assert.equal(h.children.length, 1)
  first.leave(0)
  await h.flush()
  assert.equal(h.children.length, 2, "a new server started for the waiting message")
  const second = h.last()
  assert.deepEqual(second.written.map((message) => [message.method, message.id]), [["initialize", "desk-idle-proxy-resume"]])
  assert.deepEqual(second.written[0].params, INIT.params, "the handshake the host sent is replayed")
  second.say({ jsonrpc: "2.0", id: "desk-idle-proxy-resume", result: { serverInfo: { name: "desk" } } })
  await h.flush()
  assert.deepEqual(second.written.map((message) => message.method), ["initialize", "notifications/initialized", "logging/setLevel", "tools/call"])
  assert.equal(h.sees().some((message) => message.id === "desk-idle-proxy-resume"), false, "the host never sees a second handshake answer")
  second.say({ jsonrpc: "2.0", id: 3, result: { ok: true } })
  await h.flush()
  assert.deepEqual(h.sees().at(-1), { jsonrpc: "2.0", id: 3, result: { ok: true } })
})

test("a message that arrives while a resumed server is still answering the replay waits for it, and a replay with nothing to replay delivers at once", async () => {
  const h = harness()
  h.proxy.begin()
  await h.advance(IDLE)
  h.last().leave(0)
  await h.host(CALL(1))
  assert.equal(h.last().written.length, 1, "no handshake was ever sent, so the first message goes straight through")
  await h.host(INIT)
  const second = h.last()
  second.say({ jsonrpc: "2.0", id: 1, result: {} })
  await h.advance(IDLE)
  second.leave(0)
  await h.host(CALL(8))
  const third = h.last()
  assert.equal(third.written[0].id, "desk-idle-proxy-resume")
  await h.host(CALL(9))
  assert.equal(third.written.length, 1, "held until the replay is answered")
  third.say({ jsonrpc: "2.0", id: "desk-idle-proxy-resume", result: {} })
  await h.flush()
  assert.deepEqual(third.written.map((message) => message.method), ["initialize", "tools/call", "tools/call"])
  // Its own id is the host's when no replay is running.
  third.say({ jsonrpc: "2.0", id: "desk-idle-proxy-resume", result: {} })
  await h.flush()
  assert.equal(h.sees().at(-1).id, "desk-idle-proxy-resume")
})

test("a call waiting for its answer, or a request from the server waiting for the host's, keeps the server up; a cancelled call, or one stale for an hour, does not", async () => {
  const h = harness()
  await handshaken(h)
  await h.host(CALL(2))
  await h.advance(IDLE * 3)
  assert.equal(h.last().ended, false, "a call is waiting")
  h.last().say({ jsonrpc: "2.0", id: 2, result: {} })
  h.last().say({ jsonrpc: "2.0", id: "s1", method: "roots/list" })
  await h.advance(IDLE * 3)
  assert.equal(h.last().ended, false, "the server is waiting for the host")
  await h.host({ jsonrpc: "2.0", id: "s1", result: { roots: [] } })
  await h.host(CALL(3))
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } })
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} })
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled" })
  await h.advance(IDLE)
  assert.equal(h.last().ended, true, "nothing is waiting")

  const stale = harness()
  await handshaken(stale)
  await stale.host(CALL(4))
  await stale.advance(HOUR)
  assert.equal(stale.last().ended, true, "a call nobody answered or cancelled for an hour does not hold the server up")
})

test("traffic from the server alone also counts, so the idle time runs from the last message either way", async () => {
  const h = harness()
  await handshaken(h)
  await h.advance(IDLE - 100)
  h.last().say({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
  await h.flush()
  await h.advance(100)
  assert.equal(h.last().ended, false, "the timer fired but the last message was recent")
  await h.advance(IDLE)
  assert.equal(h.last().ended, true)
})

test("a server that does not leave after its stdin closes is killed", async () => {
  const h = harness()
  await handshaken(h)
  const server = h.last()
  await h.advance(IDLE)
  await h.advance(GRACE)
  assert.deepEqual(server.killed, ["SIGKILL"])
  server.leave(null, "SIGKILL")
  await h.flush()
  assert.equal(h.compacted.length, 1, "the proxy collects its garbage once the server has gone")
  assert.equal(h.proxy.running(), false)
  assert.deepEqual(h.exits, [], "the proxy lives on")
  // A server that leaves in time is not killed afterwards.
  const quick = harness()
  await handshaken(quick)
  await quick.advance(IDLE)
  quick.last().leave(0)
  await quick.advance(GRACE)
  assert.deepEqual(quick.children[0].killed, [])
  // A closed stdin that throws still ends the server.
  const broken = harness()
  await handshaken(broken)
  broken.last().stdin.end = () => { throw new Error("EPIPE") }
  await broken.advance(IDLE)
  broken.last().leave(0)
  await broken.flush()
  assert.equal(broken.proxy.running(), false)
})

test("a server that crashes keeps the host's tools: calls it never answered get a retryable error, and the next message starts a new server that replays the handshake", async () => {
  for (const [code, signal, said] of [[3, null, /exited with code 3/u], [null, "SIGKILL", /ended on SIGKILL/u]]) {
    const h = harness()
    await handshaken(h)
    await h.host(CALL(7))
    const crashed = h.last()
    crashed.leave(code, signal)
    await h.flush()
    assert.deepEqual(h.exits, [])
    assert.equal(h.proxy.running(), false)
    assert.match(h.stderr.join(""), said)
    const failed = h.sees().find((message) => message.id === 7)
    assert.equal(failed.error.code, -32603)
    assert.match(failed.error.message, /retry this call.*friction_add/su)
    // A second exit event from the dead server changes nothing.
    crashed.leave(9)
    await h.host(CALL(8))
    assert.equal(h.children.length, 2)
    assert.equal(h.last().written[0].method, "initialize")
    h.last().say({ jsonrpc: "2.0", id: "desk-idle-proxy-resume", result: {} })
    await h.flush()
    assert.deepEqual(h.last().written.map((message) => message.id ?? message.method), ["desk-idle-proxy-resume", "notifications/initialized", 8])
    assert.deepEqual(h.exits, [])
  }
})

test("a server that crashes again and again right after it starts ends the proxy with its exit code (1 when it gave none), as a server that never runs would", async () => {
  for (const [code, expected] of [[3, 3], [null, 1]]) {
    const h = harness()
    await handshaken(h)
    h.last().leave(code)
    await h.host(CALL(2))
    h.last().leave(code)
    await h.host(CALL(3))
    assert.deepEqual(h.exits, [])
    h.last().leave(code)
    await h.flush()
    assert.deepEqual(h.exits, [expected])
    assert.match(h.stderr.join(""), /3 times in a row; not restarting/u)
  }
})

test("a crash after a long run starts the count again, and a crash after the host has gone ends the proxy with the server's code", async () => {
  const h = harness()
  await handshaken(h)
  for (let round = 0; round < 4; round += 1) {
    await h.advance(60000)
    h.last().leave(1)
    await h.host(CALL(10 + round))
  }
  assert.deepEqual(h.exits, [])

  h.stdin.end()
  await h.flush()
  h.last().leave(4)
  await h.flush()
  assert.deepEqual(h.exits, [4])
})

test("a server that ends after the proxy was sent a signal ends the proxy and is not restarted", async () => {
  const h = harness()
  await handshaken(h)
  h.signals.emit("SIGTERM")
  h.last().leave(null)
  await h.flush()
  assert.deepEqual(h.exits, [1])
})

test("a stale exit from a server that was already replaced is ignored", async () => {
  const h = harness()
  await handshaken(h)
  const old = h.last()
  await h.advance(IDLE)
  old.leave(0)
  await h.flush()
  await h.host(CALL(5))
  old.leave(7)
  await h.flush()
  assert.deepEqual(h.exits, [])
})

test("when the host closes its stream the server is ended and the proxy leaves with the server's exit code; with no server running it leaves at once", async () => {
  const h = harness()
  await handshaken(h)
  h.stdin.write(JSON.stringify(CALL(2)))
  h.stdin.end()
  await h.flush()
  assert.equal(h.last().ended, true)
  assert.deepEqual(h.last().written.at(-1), CALL(2), "an unfinished last line is still delivered")
  h.last().leave(2)
  await h.flush()
  assert.deepEqual(h.exits, [2])
  assert.equal(h.timers.size, 0)

  const silent = harness()
  await handshaken(silent)
  await silent.advance(IDLE)
  silent.last().leave(0)
  await silent.flush()
  silent.stdin.end()
  await silent.flush()
  assert.deepEqual(silent.exits, [0])

  const failing = harness()
  await handshaken(failing)
  failing.stdin.destroy(new Error("EIO"))
  await failing.flush()
  assert.equal(failing.last().ended, true)
  failing.last().stdout.end()
  await failing.advance(GRACE)
  failing.last().leave(null, "SIGKILL")
  await failing.flush()
  assert.deepEqual(failing.exits, [0])
})

test("a host that is gone ends the server and the proxy: its output failing, or its process ending with its stdin still open", async () => {
  for (const goneHost of [(h) => h.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })), (h) => h.parentGone()]) {
    const h = harness()
    await handshaken(h)
    goneHost(h)
    assert.equal(h.last().ended, true)
    h.last().leave(0)
    assert.deepEqual(h.exits, [0])
  }
})

test("the host closing its stream while the server is being ended, ends the proxy once", async () => {
  const stopping = harness()
  await handshaken(stopping)
  await stopping.advance(IDLE)
  stopping.stdin.end()
  await stopping.flush()
  stopping.last().leave(0)
  await stopping.flush()
  stopping.stdin.emit("end")
  await stopping.flush()
  assert.deepEqual(stopping.exits, [0])
  assert.equal(stopping.timers.size, 0)
})

test("the idle time running out while a resumed server has not answered the replay yet does not end it", async () => {
  const h = harness()
  await handshaken(h)
  await h.advance(IDLE)
  h.last().leave(0)
  await h.host(CALL(5))
  await h.advance(IDLE)
  assert.equal(h.last().ended, false)
})

test("a server that cannot be started: the first failure is returned to bootstrap, a later one ends the proxy", async () => {
  const first = harness({ failSpawnAt: [1] })
  assert.match(first.proxy.begin().message, /spawn 1 failed/u)

  const later = harness({ failSpawnAt: [2] })
  await handshaken(later)
  await later.advance(IDLE)
  later.last().leave(0)
  await later.flush()
  await later.host(CALL(2))
  assert.match(later.stderr.join(""), /could not start the server: Error: spawn 2 failed/u)
  assert.deepEqual(later.exits, [1])

  const odd = harness({ failSpawnAt: [2] })
  await handshaken(odd)
  await odd.advance(IDLE)
  odd.last().leave(0)
  await odd.flush()
  await odd.host(CALL(2))
  assert.deepEqual(odd.exits, [1])
})

test("an error from the server's process or its stdin is reported, never thrown", async () => {
  const h = harness()
  await handshaken(h)
  h.last().emit("error", new Error("kill failed"))
  h.last().emit("error", "plain")
  h.last().stdin.emit("error", new Error("EPIPE"))
  assert.match(h.stderr.join(""), /idle proxy: Error: kill failed/u)
  assert.match(h.stderr.join(""), /idle proxy: plain/u)
  assert.deepEqual(h.exits, [])
})

test("SIGINT, SIGTERM and SIGHUP go to the running server; with none running the proxy takes the signal itself", async () => {
  const h = harness()
  await handshaken(h)
  h.signals.emit("SIGTERM")
  assert.deepEqual(h.last().killed, ["SIGTERM"])
  await h.advance(IDLE)
  h.last().leave(0)
  await h.flush()
  h.signals.emit("SIGHUP")
  assert.deepEqual(h.kills, ["SIGHUP"])
})

// The proxy re-raises a signal it takes itself so that the signal's default action ends it. While its own listener was
// still on the signal, the re-raised signal came straight back to that listener, which raised it again, forever: on
// 2026-11-24 six proxies whose servers had failed to start spun at ~70% of a core each for almost 4 hours after their
// host's SIGTERM, and never ended. The proxy stops listening before it re-raises.
test("a proxy with no server stops listening for signals before it takes one itself, so the signal ends it", async () => {
  const h = harness()
  await handshaken(h)
  await h.advance(IDLE)
  h.last().leave(0)
  await h.flush()
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) assert.equal(h.signals.listenerCount(signal), 1)
  h.signals.emit("SIGTERM")
  assert.deepEqual(h.kills, ["SIGTERM"])
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) assert.equal(h.signals.listenerCount(signal), 0, signal)
})

test("a proxy whose server is running keeps listening, so the next signal still reaches the server", async () => {
  const h = harness()
  await handshaken(h)
  h.signals.emit("SIGINT")
  assert.deepEqual(h.kills, [])
  assert.equal(h.signals.listenerCount("SIGTERM"), 1)
})

test("with the idle time 0 the server is never ended", async () => {
  const h = harness({ idleMs: 0 })
  await handshaken(h)
  await h.advance(HOUR * 5)
  assert.equal(h.last().ended, false)
  assert.equal(h.timers.size, 0)
})

test("a message with no id, or an initialize with none, does not count as a call", async () => {
  const h = harness()
  h.proxy.begin()
  await h.host({ jsonrpc: "2.0", id: null, method: "ping" })
  await h.host({ jsonrpc: "2.0", method: "initialize" })
  await h.advance(IDLE)
  assert.equal(h.last().ended, true)
})

test("runIdleProxy starts index.js under the chosen Node with the host's own pid for the session boot, and returns what stopped it from starting", async () => {
  const calls = []
  const stdin = new PassThrough()
  const common = (extra) => ({
    node: "/node", indexFile: "/mcp/index.js", args: ["--root", "/d"], idleMs: IDLE, stdin, stdout: { write() {} }, stderr: { write() {} },
    exit() {}, signals: new EventEmitter(), kill() {}, setTimer: () => 1, clearTimer() {},
    spawn: (...call) => { calls.push(call); return extra?.child ?? Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new PassThrough(), kill() {} }) },
    ...extra,
  })
  const started = runIdleProxy({ ...common(), env: { A: "1" } })
  assert.equal(started.error, null)
  assert.equal(started.proxy.running(), true)
  assert.deepEqual(calls[0].slice(0, 2), ["/node", ["--max-semi-space-size=4", "/mcp/index.js", "--root", "/d"]])
  assert.deepEqual(calls[0][2].stdio, ["pipe", "pipe", "inherit", "ipc"])
  assert.match(calls[0][2].env.DESK_FOCUS_HANDOFF_TOKEN, /^[0-9a-f]{32}$/u)
  assert.deepEqual([calls[0][2].env.MALLOC_ARENA_MAX, calls[0][2].env.MALLOC_TRIM_THRESHOLD_], ["1", "131072"], "#3876: the server gives freed memory back")
  runIdleProxy({ ...common(), env: { DESK_FOCUS_HANDOFF_TOKEN: "inherited", MALLOC_ARENA_MAX: "4", MALLOC_TRIM_THRESHOLD_: "65536" } })
  assert.deepEqual([calls[1][2].env.MALLOC_ARENA_MAX, calls[1][2].env.MALLOC_TRIM_THRESHOLD_], ["4", "65536"], "a person's own choice stays")
  assert.notEqual(calls[1][2].env.DESK_FOCUS_HANDOFF_TOKEN, "inherited")
  assert.notEqual(calls[1][2].env.DESK_FOCUS_HANDOFF_TOKEN, calls[0][2].env.DESK_FOCUS_HANDOFF_TOKEN)
  calls.pop()
  assert.equal(calls[0][2].env.A, "1")
  assert.equal(calls[0][2].env.DESK_SESSION_HOST_PID, String(process.ppid))
  runIdleProxy({ ...common(), env: { DESK_SESSION_HOST_PID: "42" }, now: undefined })
  assert.equal(calls[1][2].env.DESK_SESSION_HOST_PID, "42")
  const failed = runIdleProxy({ ...common({ spawn: () => { throw new Error("nope") } }), env: {} })
  assert.equal(failed.error.message, "nope")
})

test("bootstrap.cjs runs the proxy when its own Node is the right one, index.js in this process when the idle time is 0 or importIndex is given", async () => {
  // This process's own Node: a made-up one is not found on Windows, where the selection then picks the real installed Node and starts a real server nothing stops.
  const current = { path: process.execPath, version: process.version, abi: process.versions.modules }
  const base = { env: { PATH: "", HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" }, args: ["--root", "/d"], current, mcpRoot: path.dirname(bootstrapPath) }
  const spawns = []
  let directory = process.cwd()
  const stdin = new PassThrough()
  const proxied = bootstrap.run({
    ...base, stdin, stdout: new PassThrough(), stderr: { write() {} }, signals: new EventEmitter(),
    chdir: (next) => { directory = next },
    setTimer: () => 1, clearTimer() {}, exit() {}, kill() {},
    spawn: (...call) => { spawns.push(call); return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} }) },
  })
  stdin.write(`${JSON.stringify(INIT)}\n${JSON.stringify(CALL(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(spawns.length, 1)
  assert.notEqual(directory, process.cwd(), "the proxy must release the host's working folder")
  assert.equal(spawns[0][2].env.DESK_MCP_LAUNCH_CWD, process.cwd())
  assert.deepEqual(spawns[0][1], ["--max-semi-space-size=4", path.join(path.dirname(bootstrapPath), "index.js"), "--root", "/d"])
  void proxied

  const inProcess = []
  await bootstrap.run({ ...base, env: { ...base.env, DESK_MCP_IDLE_MS: "0" }, importIndex: (file) => { inProcess.push(file) } })
  await bootstrap.run({ ...base, importIndex: (file) => { inProcess.push(file) } })
  assert.equal(inProcess.length, 2)

  const errors = []
  const out = new PassThrough()
  const failingInput = new PassThrough()
  bootstrap.run({
    ...base, stdin: failingInput, stdout: out, stderr: { write: (text) => errors.push(text) },
    signals: new EventEmitter(), exit() {}, kill() {}, setTimer: () => 1, clearTimer() {},
    spawn: () => { throw new Error("EACCES") },
  })
  failingInput.write(`${JSON.stringify(INIT)}\n${JSON.stringify(CALL(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  failingInput.end()
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(errors.join(""), /could not start .*EACCES/u)
})

// ---- following the newest installed Desk ----

const NODE = { version: "22.12.0", abi: "127" }
const BASE_PACKAGE = { name: "@ourostack/desk-mcp", version: "1.4.0-alpha.6", toolProtocol: 1, engines: { node: ">=20" } }

function sessions(copies) {
  const scanRoot = mkdtempSync(path.join(tmpdir(), "desk-newest-"))
  for (const [id, copy] of Object.entries(copies)) {
    const pluginRoot = path.join(scanRoot, id, "root-5", "desk")
    mkdirSync(path.join(pluginRoot, "mcp"), { recursive: true })
    writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", repository: "https://github.com/ourostack/desk", version: copy.version, ...copy.plugin }))
    if (copy.package !== null) writeFileSync(path.join(pluginRoot, "mcp", "package.json"), JSON.stringify({ ...BASE_PACKAGE, ...copy.package }))
    if (copy.index !== false) writeFileSync(path.join(pluginRoot, "mcp", "index.js"), "")
    if (copy.abis) {
      const dir = path.join(pluginRoot, "mcp", "artifacts", "runtime-deps", BASE_PACKAGE.version)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "support-matrix.json"), JSON.stringify({
        targets: copy.abis.map((abi) => (
          abi === "any"
            ? { id: "any-any-node-any", platform: "any", arch: "any", node_abi: "any" }
            : { platform: process.platform, arch: process.arch, node_abi: abi }
        )),
      }))
    }
  }
  return { scanRoot, mcp: (id) => path.join(scanRoot, id, "root-5", "desk", "mcp") }
}

const newest = (s, own = "own") => bootstrap.newestDesk({ mcpRoot: s.mcp(own), current: NODE, platform: process.platform, arch: process.arch, scanRoot: s.scanRoot })

test("a new server runs the newest installed Desk that has the same tool protocol", () => {
  const s = sessions({ own: { version: "3.2.280" }, old: { version: "3.2.270" }, mid: { version: "3.2.281" }, top: { version: "3.2.283" } })
  const chosen = newest(s)
  assert.equal(chosen.version, "3.2.283")
  assert.equal(chosen.indexFile, path.join(s.mcp("top"), "index.js"))
  assert.equal(chosen.pluginRoot, path.dirname(s.mcp("top")))
})

test("a newer Desk is passed over when its tool protocol differs or is absent, it is another plugin, its index.js is missing, or its engines or runtime pack refuse this Node", () => {
  const s = sessions({
    own: { version: "3.2.280", abis: ["127"] },
    protocol: { version: "3.2.290", package: { toolProtocol: 2 } },
    undeclared: { version: "3.2.291", package: { toolProtocol: undefined } },
    nopackage: { version: "3.2.292", package: null },
    other: { version: "3.2.293", plugin: { repository: "https://example.com/fork" } },
    noindex: { version: "3.2.294", index: false },
    engines: { version: "3.2.295", package: { engines: { node: ">=24" } } },
    pack: { version: "3.2.296", abis: ["115"] },
    ok: { version: "3.2.281", abis: ["127"], package: { engines: undefined } },
    unreadable: { version: "3.2.282", plugin: { version: "not a version" } },
  })
  writeFileSync(path.join(s.scanRoot, "a-file"), "")
  mkdirSync(path.join(s.scanRoot, "own", "not-a-root", "desk"), { recursive: true })
  assert.equal(newest(s).version, "3.2.281")
  assert.equal(newest(sessions({ own: { version: "3.2.280", plugin: { name: "other" } } }), "missing"), null, "a copy with no manifest of its own")
  assert.equal(newest(sessions({ own: { version: "3.2.280" }, same: { version: "3.2.280" }, older: { version: "3.2.200" } })), null, "nothing newer keeps this copy")
  // Universal pure-JS pack upgrades: ABI-specific -> universal, universal -> universal, and universal refuses an ABI-specific copy missing the running ABI.
  assert.equal(newest(sessions({ own: { version: "3.2.280", abis: ["127"] }, uni: { version: "3.2.285", abis: ["any"] } })).version, "3.2.285")
  assert.equal(newest(sessions({ own: { version: "3.2.285", abis: ["any"] }, uni2: { version: "3.2.290", abis: ["any"] } })).version, "3.2.290")
  assert.equal(newest(sessions({ own: { version: "3.2.285", abis: ["any"] }, bad: { version: "3.2.290", abis: ["115"] } })), null)
})

test("this copy keeps running when it cannot tell: no protocol of its own, not in a sessions layout, or an unreadable scan folder", () => {
  const s = sessions({ own: { version: "3.2.280", package: { toolProtocol: undefined } }, top: { version: "3.2.299" } })
  assert.equal(newest(s), null)
  const t = sessions({ own: { version: "3.2.280" }, top: { version: "3.2.299" } })
  assert.equal(bootstrap.newestDesk({ mcpRoot: t.mcp("own"), current: NODE, platform: process.platform, arch: process.arch }), null, "default scan needs <sessions>/<session>/root-N/desk")
  assert.equal(bootstrap.newestDesk({ mcpRoot: t.mcp("own"), current: NODE, platform: process.platform, arch: process.arch, scanRoot: path.join(t.scanRoot, "missing") }), null)
})

test("without a scan folder, a copy that sits in <sessions>/<session>/root-N/desk scans its sibling sessions", () => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-layout-"))
  const s = sessions({ own: { version: "3.2.280" }, top: { version: "3.2.284" } })
  const sessionsDir = path.join(root, "sessions")
  renameSync(s.scanRoot, sessionsDir)
  const found = bootstrap.newestDesk({ mcpRoot: path.join(sessionsDir, "own", "root-5", "desk", "mcp"), current: NODE, platform: process.platform, arch: process.arch })
  assert.equal(found.version, "3.2.284")
})

test("the idle proxy starts each new server from the chosen Desk, keeps a plugin root the host set, and falls back to its own copy when there is no choice or the choice throws", () => {
  const calls = []
  const logs = []
  const stdin = new PassThrough()
  let choice = { indexFile: "/new/mcp/index.js", pluginRoot: "/new", version: "3.2.290" }
  const run = (env) => runIdleProxy({
    node: "/node", indexFile: "/own/mcp/index.js", args: ["--root", "/d"], idleMs: IDLE, stdin, stdout: { write() {} }, stderr: { write: (t) => logs.push(t) },
    exit() {}, signals: new EventEmitter(), kill() {}, setTimer: () => 1, clearTimer() {}, env,
    exists: () => true, chooseIndex: () => { if (choice instanceof Error) throw choice; return choice },
    spawn: (...call) => { calls.push(call); return Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new PassThrough(), kill() {} }) },
  })
  run({})
  assert.deepEqual(calls[0][1], ["--max-semi-space-size=4", "/new/mcp/index.js", "--root", "/d"])
  assert.equal(calls[0][2].env.DESK_PLUGIN_ROOT, "/new")
  assert.match(logs.join(""), /running Desk 3\.2\.290 from \/new/u)
  run({ DESK_PLUGIN_ROOT: "/own" })
  assert.equal(calls[1][2].env.DESK_PLUGIN_ROOT, "/new", "the root this copy would have used moves with it")
  run({ DESK_PLUGIN_ROOT: "/pinned" })
  assert.equal(calls[2][2].env.DESK_PLUGIN_ROOT, "/pinned", "a root the host set that exists stays")
  choice = null
  run({})
  assert.equal(calls[3][1][1], "/own/mcp/index.js")
  choice = new Error("scan failed")
  run({})
  assert.equal(calls[4][1][1], "/own/mcp/index.js")
})

test("a session whose own Desk folder was removed keeps working: the next server runs the newest installed copy of the same Desk", () => {
  const s = sessions({ own: { version: "3.2.390", abis: ["127"] }, a: { version: "3.2.480", abis: ["127"] }, b: { version: "3.2.495", abis: ["127"] }, other: { version: "3.2.499", plugin: { repository: "https://example.com/fork" } } })
  const own = bootstrap.readOwn(s.mcp("own"), process.platform, process.arch)
  removeTreeSync(path.dirname(s.mcp("own")))
  const ask = (extra) => bootstrap.newestDesk({ mcpRoot: s.mcp("own"), current: NODE, platform: process.platform, arch: process.arch, scanRoot: s.scanRoot, ...extra })
  assert.equal(ask({}), null, "with no record of what it was, it cannot tell which Desk to follow")
  assert.equal(ask({ own }).version, "3.2.495")
  removeTreeSync(path.dirname(s.mcp("b")))
  removeTreeSync(path.dirname(s.mcp("a")))
  assert.equal(ask({ own }), null, "nothing installed is left to follow")
})

test("a copy in a <plugin>/<version> folder, as a host's plugin cache keeps them, follows its sibling versions after its own is pruned", () => {
  const cache = mkdtempSync(path.join(tmpdir(), "desk-cache-"))
  const install = (version) => {
    const root = path.join(cache, version)
    mkdirSync(path.join(root, "mcp"), { recursive: true })
    writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "desk", repository: "https://github.com/ourostack/desk", version }))
    writeFileSync(path.join(root, "mcp", "package.json"), JSON.stringify(BASE_PACKAGE))
    writeFileSync(path.join(root, "mcp", "index.js"), "")
    return path.join(root, "mcp")
  }
  const old = install("3.2.390")
  install("3.2.480")
  install("3.2.495")
  mkdirSync(path.join(cache, "not-a-version"))
  const ask = (extra) => bootstrap.newestDesk({ mcpRoot: old, current: NODE, platform: process.platform, arch: process.arch, ...extra })
  assert.equal(ask({}).version, "3.2.495", "a live copy follows the newest sibling too")
  const own = bootstrap.readOwn(old, process.platform, process.arch)
  removeTreeSync(path.dirname(old))
  assert.equal(ask({ own }).pluginRoot, path.join(cache, "3.2.495"))
  assert.equal(bootstrap.newestDesk({ mcpRoot: path.join(cache, "plain", "mcp"), current: NODE, platform: process.platform, arch: process.arch, own }), null, "a folder that is neither layout is left alone")
})

test("the idle proxy replaces a plugin root the host set when that folder no longer exists", () => {
  const calls = []
  runIdleProxy({
    node: "/node", indexFile: "/own/mcp/index.js", args: [], idleMs: IDLE, stdin: new PassThrough(), stdout: { write() {} }, stderr: { write() {} },
    exit() {}, signals: new EventEmitter(), kill() {}, setTimer: () => 1, clearTimer() {}, env: { DESK_PLUGIN_ROOT: "/gone" }, exists: () => false,
    chooseIndex: () => ({ indexFile: "/new/mcp/index.js", pluginRoot: "/new", version: "3.2.495" }),
    spawn: (...call) => { calls.push(call); return Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new PassThrough(), kill() {} }) },
  })
  assert.equal(calls[0][2].env.DESK_PLUGIN_ROOT, "/new")
})

test("tool protocol 1 promises every tool the host may have cached: removing or renaming one needs a new protocol number in mcp/package.json", async () => {
  const { TOOL_NAMES } = await import("../../../../../plugins/desk/mcp/src/tool-names.js")
  const pkg = JSON.parse(readFileSync(path.join(path.dirname(bootstrapPath), "package.json"), "utf8"))
  const protocol1 = ["task_create", "task_update", "task_archive", "task_focus", "task_signoff", "track_create", "track_update", "friction_add", "lesson_add", "desk_save", "note", "desk_search", "desk_recall", "desk_status", "desk_doctor", "desk_skill", "improvement_open", "improvement_next", "improvement_update"]
  if (pkg.toolProtocol === 1) for (const name of protocol1) assert.ok(TOOL_NAMES.includes(name), `${name} is gone but toolProtocol is still 1`)
  assert.equal(typeof pkg.toolProtocol, "number")
})

// Focus handoff: the proxy keeps the server's focus in its own memory across an idle stop and gives it back to the next server over a private IPC channel, never over the host's stdio.
const RESUME = "desk-idle-proxy-resume"
const WINDOW = 2000
const TOTAL = 5000
// A restore waits longer than the hello: a slow machine needs more than 2 s to admit the next server (#4071).
const RESTORE = 10000
const RETIRED = 13000
const SNAPSHOT = { declared: true, task: { track: "t", slug: "s" }, scope: "scope-a" }
const PING = { jsonrpc: "2.0", method: "notifications/ping" }
const ipcOps = (child, op) => child.ipcSent.filter((message) => message.op === op)
const answer = (child, id) => child.say({ jsonrpc: "2.0", id, result: { ok: true } })

// A handshaken server that has served a call, is idle, snapshots `snapshot` and leaves. Returns the stopped server.
async function idleWithFocus(h, snapshot = SNAPSHOT) {
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  answer(first, 2)
  await h.flush()
  await h.advance(IDLE)
  const asked = ipcOps(first, "snapshot")
  assert.equal(asked.length, 1, "an idle stop asks a supporting server for its focus")
  if (snapshot !== null) first.ipc("snapshot-result", { id: asked[0].id, snapshot })
  await h.flush()
  return first
}

// The next server after an idle stop, once the host speaks and the server has answered the replayed initialize.
async function resumedAfter(h, first, message = PING) {
  first.leave(0)
  await h.flush()
  await h.host(message)
  const next = h.last()
  assert.notEqual(next, first)
  assert.equal(next.written[0].id, RESUME)
  next.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  await h.flush()
  return next
}

// A call that was held carries for how long, which is not the host's.
const asSent = (line) => JSON.stringify(line, (key, value) => key === "_meta" ? undefined : value)
const delivered = (child, message) => child.written.filter((line) => asSent(line) === JSON.stringify(message)).length

test("the next child gets only the authenticated desk binding, even with no declared focus", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h, { declared: false })
  first.ipc("binding", { binding: "original" })
  first.ipc("binding", { binding: "unrelated" }, "wrong-token")
  first.ipc("binding", { binding: null })
  const next = await resumedAfter(h, first)
  assert.equal(next.binding, "original")
  assert.ok(h.sent.every(line => !line.includes("original")))
})

test("a server stuck starting is replaced once its calls are answered, and a call sent meanwhile goes only to the next one (#4199)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  await h.host(CALL(3))
  first.ipc("stalled", {}, "wrong-token")
  first.ipc("stalled")
  answer(first, 2)
  await h.flush()
  assert.equal(ipcOps(first, "snapshot").length, 0, "a call is still waiting for its answer")
  answer(first, 3)
  await h.flush()
  const [asked] = ipcOps(first, "snapshot")
  first.ipc("snapshot-result", { id: asked.id, snapshot: SNAPSHOT })
  first.ipc("stalled")
  assert.equal(first.ended, true)
  await h.host(CALL(4))
  assert.equal(delivered(first, CALL(4)), 0)
  first.leave(0)
  await h.flush()
  const next = h.last()
  next.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  next.hello()
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "restored" })
  await h.flush()
  assert.equal(delivered(next, CALL(4)), 1)
  assert.deepEqual(h.children.map((child) => child.stalls), [0, 1])
  assert.equal(h.sees().filter((message) => message.error).length, 0)
})

const lists = (child) => child.written.filter((line) => line.method === "tools/list").length

test("a stuck server's replacement starts and is told what is owed, with no message waiting for it (#4474)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  const owed = { start: HOUR, calls: [["a-call", HOUR]] }
  first.ipc("stalled", { owed })
  answer(first, 2)
  await h.flush()
  first.ipc("snapshot-result", { id: ipcOps(first, "snapshot")[0].id, snapshot: { declared: false } })
  first.leave(0)
  await h.flush()
  assert.equal(h.children.length, 2, "an agent told to try again later finds a start under way")
  const next = h.last()
  assert.deepEqual([next.stalls, next.owed], [1, owed])
  next.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  next.hello()
  await h.flush()
  assert.equal(lists(next), 1, "the tool list is what makes a server start its admission")
  next.ipc("starting", { waiting: true, until: HOUR / 4, owed })
  next.say({ jsonrpc: "2.0", id: next.written.find((line) => line.method === "tools/list").id, result: { tools: [] } })
  await h.flush()
  await h.advance(HOUR / 4 - 1)
  assert.equal(ipcOps(next, "snapshot").length, 0)
  await h.advance(1)
  assert.equal(ipcOps(next, "snapshot").length, 1, "kept until the time the server gave")
})

test("a server that crashes while it is kept for a refused call is started again once by itself (#4474)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  const owed = { start: 0, calls: [["a-call", HOUR]] }
  first.ipc("starting", { waiting: true, until: HOUR / 4, owed })
  answer(first, 2)
  await h.flush()
  first.leave(null, "SIGKILL")
  await h.flush()
  assert.equal(h.children.length, 2)
  const second = h.last()
  assert.deepEqual(second.owed, owed)
  second.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  second.hello()
  await h.flush()
  second.ipc("restore-result", { id: ipcOps(second, "restore")[0].id, outcome: "unknown" })
  assert.equal(lists(second), 1)
  second.ipc("starting", { waiting: true, until: HOUR / 4, owed })
  second.say({ jsonrpc: "2.0", id: "desk-idle-proxy-list", result: { tools: [] } })
  await h.flush()
  second.leave(null, "SIGKILL")
  await h.flush()
  assert.equal(h.children.length, 2, "one that keeps crashing waits for the host")
  await h.host(CALL(3))
  assert.equal(h.children.length, 3)
  assert.deepEqual(h.exits, [])
})

test("a replacement that crashes before it says what it owes is started again (#4474)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  const owed = { start: 0, calls: [["a-call", HOUR]] }
  first.ipc("stalled", { owed })
  answer(first, 2)
  await h.flush()
  first.leave(0)
  await h.flush()
  assert.equal(h.children.length, 2)
  h.last().leave(null, "SIGKILL")
  await h.flush()
  assert.equal(h.children.length, 3)
  assert.deepEqual(h.last().owed, owed)
})

test("a stuck step that ends before its last call is answered keeps its server (#4474)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  h.last().hello()
  await h.host(CALL(2))
  h.last().ipc("stalled", { owed: { start: HOUR, calls: [] } })
  h.last().ipc("starting", { waiting: true, until: HOUR * 5, owed: { start: HOUR, calls: [] } })
  answer(h.last(), 2)
  await h.flush()
  assert.equal(ipcOps(h.last(), "snapshot").length, 0)
  await h.advance(HOUR / 2)
  assert.equal(ipcOps(h.last(), "snapshot").length, 1, "and never for more than 30 minutes")
  assert.equal(h.children.length, 1)
})

test("a server that turned a call away while starting is kept for a retry sent after the idle time, then goes idle as usual (#4199)", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  await h.host(CALL(2))
  first.ipc("starting", { waiting: true })
  answer(first, 2)
  await h.flush()
  await h.advance(IDLE * 5)
  assert.equal(ipcOps(first, "snapshot").length, 0, "the start it is waiting for is not thrown away")
  await h.host(CALL(3))
  assert.equal(delivered(first, CALL(3)), 1, "the retry goes to the server that kept starting")
  await h.advance(IDLE * 2)
  first.ipc("starting", { waiting: false })
  answer(first, 3)
  await h.flush()
  await h.advance(IDLE)
  assert.equal(ipcOps(first, "snapshot").length, 1, "once a call is served, the usual idle time applies")
  assert.equal(h.children.length, 1)

  const forgotten = harness({ ipc: true })
  await handshaken(forgotten)
  forgotten.last().hello()
  await forgotten.host(CALL(2))
  forgotten.last().ipc("starting", { waiting: true })
  answer(forgotten.last(), 2)
  await forgotten.flush()
  await forgotten.advance(HOUR / 2 - 1)
  assert.equal(ipcOps(forgotten.last(), "snapshot").length, 0)
  await forgotten.advance(1)
  assert.equal(ipcOps(forgotten.last(), "snapshot").length, 1, "a retry that never comes does not hold the memory for ever")

  const busy = harness({ ipc: true })
  await handshaken(busy)
  busy.last().hello()
  await busy.host(CALL(2))
  busy.last().ipc("starting", { waiting: true })
  answer(busy.last(), 2)
  await busy.flush()
  await busy.advance(HOUR / 2 - 1)
  await busy.host(CALL(3))
  answer(busy.last(), 3)
  await busy.flush()
  await busy.advance(IDLE)
  assert.equal(ipcOps(busy.last(), "snapshot").length, 1, "other calls don't make the hold any longer")
})

test("each server gets its own private token, and nothing of the handoff reaches the host's stream", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h)
  const next = await resumedAfter(h, first)
  next.hello()
  await h.flush()
  assert.equal(new Set(h.launchTokens).size, 2)
  assert.ok(h.launchTokens.every((token) => typeof token === "string" && token.length > 0))
  assert.equal(h.sent.filter((line) => /focus-handoff|snapshot/u.test(line)).length, 0)
  assert.ok(![...first.written, ...next.written].some((line) => /focus-handoff/u.test(JSON.stringify(line))), "stdio to the server carries no handoff")
})

test("an idle stop keeps the server's stdin open until its focus arrives, then ends it; a server that never answers is ended at 2000 ms and killed at the one 5000 ms deadline", async () => {
  const answered = harness({ ipc: true })
  await handshaken(answered)
  answered.last().hello()
  await answered.host(CALL(2))
  answer(answered.last(), 2)
  await answered.flush()
  await answered.advance(IDLE)
  assert.equal(answered.last().ended, false, "waits for the snapshot")
  const asked = ipcOps(answered.last(), "snapshot")[0]
  answered.last().ipc("snapshot-result", { id: asked.id + 99, snapshot: SNAPSHOT })
  answered.last().ipc("snapshot-result", { id: asked.id, snapshot: SNAPSHOT }, "wrong-token")
  assert.equal(answered.last().ended, false, "another id or token is ignored")
  answered.last().ipc("snapshot-result", { id: asked.id, snapshot: SNAPSHOT })
  assert.equal(answered.last().ended, true)

  const silent = harness({ ipc: true })
  await handshaken(silent)
  silent.last().hello()
  await silent.host(CALL(2))
  answer(silent.last(), 2)
  await silent.flush()
  await silent.advance(IDLE)
  await silent.advance(WINDOW - 1)
  assert.equal(silent.last().ended, false)
  await silent.advance(1)
  assert.equal(silent.last().ended, true, "ended at 2000 ms")
  await silent.advance(TOTAL - WINDOW - 1)
  assert.deepEqual(silent.last().killed, [])
  await silent.advance(1)
  assert.deepEqual(silent.last().killed, ["SIGKILL"], "killed 5000 ms after the stop began, not 5000 ms after the stdin closed")
  await resumedAfter(silent, silent.last())
  assert.match(silent.stderr.join(""), /snapshot_unavailable: no answer before the server left/u)
})

test("a focus that arrives after the server's stdin was closed, or just after its exit, still reaches the next server (#4115)", async () => {
  for (const when of ["before it leaves", "with its exit"]) {
    const h = harness({ ipc: true })
    const busy = await idleWithFocus(h, null)
    await h.advance(when === "before it leaves" ? TOTAL - 1 : WINDOW)
    assert.equal(busy.ended, true)
    if (when === "with its exit") busy.leave(0)
    busy.ipc("snapshot-result", { id: ipcOps(busy, "snapshot")[0].id, snapshot: SNAPSHOT })
    busy.emit("disconnect")
    const next = await resumedAfter(h, busy)
    next.hello()
    await h.flush()
    assert.deepEqual(ipcOps(next, "restore")[0].snapshot, SNAPSHOT, when)
    assert.doesNotMatch(h.stderr.join(""), /snapshot_unavailable/u, when)
  }
})

test("a host that leaves while the server is being asked for its focus ends both, and no lost focus is reported", async () => {
  for (const channel of ["closes before the exit", "closes after the exit", "is never seen to close"]) {
    const h = harness({ ipc: true })
    const asked = await idleWithFocus(h, null)
    h.stdin.end()
    await h.flush()
    assert.equal(asked.ended, true, channel)
    if (channel === "closes before the exit") asked.emit("disconnect")
    asked.leave(0)
    if (channel === "closes after the exit") asked.emit("disconnect")
    await h.flush()
    assert.deepEqual(h.exits, [0], channel)
    assert.doesNotMatch(h.stderr.join(""), /snapshot_unavailable/u, channel)
  }
})

test("a signal or the end of the host's stream just after an unanswered server left ends the proxy (#4115)", async () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const h = harness({ ipc: true })
    const gone = await idleWithFocus(h, null)
    gone.leave(0)
    h.signals.emit(signal)
    assert.deepEqual(h.kills, [signal])
    assert.deepEqual(gone.killed, [])
  }
  const asked = harness({ ipc: true })
  const running = await idleWithFocus(asked, null)
  asked.signals.emit("SIGTERM")
  assert.deepEqual(running.killed, ["SIGTERM"], "a server still running gets the signal")
  assert.deepEqual(asked.kills, [])

  const h = harness({ ipc: true })
  const gone = await idleWithFocus(h, null)
  gone.leave(1)
  h.stdin.emit("end")
  await h.flush()
  assert.deepEqual(h.exits, [0])
  assert.doesNotMatch(h.stderr.join(""), /snapshot_unavailable/u)
})

test("a signal during an idle stop reaches the server, then ends the proxy without starting another", async () => {
  for (const focus of ["answered", "unanswered"]) {
    for (const waiting of [false, true]) {
      for (const [code, signal, exit] of [[null, "SIGTERM", 1], [0, null, 0]]) {
        const h = harness({ ipc: true })
        const old = focus === "answered" ? await idleWithFocus(h) : await idleWithFocus(h, null)
        if (waiting) await h.host(CALL(3))
        h.signals.emit("SIGTERM")
        assert.deepEqual(old.killed, ["SIGTERM"])
        assert.deepEqual(h.exits, [])
        old.leave(code, signal)
        await h.flush()
        const name = `${focus}, ${waiting ? "a call waiting" : "nothing waiting"}, exit ${exit}`
        assert.deepEqual(h.exits, [exit], name)
        assert.equal(h.children.length, 1, name)
        assert.doesNotMatch(h.stderr.join(""), /snapshot_unavailable/u, name)
      }
    }
  }
})

test("a channel that closed before the idle stop is named in the log, and the next server is told the focus is unknown (#4115)", async () => {
  for (const [name, calls, hostLeft, reports] of [["served a call", true, false, true], ["served none", false, false, false], ["host left", true, true, false]]) {
    const h = harness({ ipc: true })
    await handshaken(h)
    const old = h.last()
    old.hello()
    if (calls) {
      await h.host(CALL(2))
      answer(old, 2)
      await h.flush()
    }
    old.emit("disconnect")
    if (hostLeft) {
      h.stdin.end()
      await h.flush()
    } else await h.advance(IDLE)
    assert.equal(old.ended, true, name)
    assert.equal(h.stderr.join("").includes("snapshot_unavailable: the channel closed\n"), reports, name)
    if (hostLeft) continue
    const next = await resumedAfter(h, old)
    next.hello()
    await h.flush()
    assert.deepEqual(ipcOps(next, "restore").map((message) => message.unknown), reports ? ["snapshot_unavailable"] : [], name)
  }
})

test("a supporting server's idle stop taken after the host's stream ended, or from a server with no private channel, keeps nothing and waits for nothing", async () => {
  const ended = harness({ ipc: true })
  await handshaken(ended)
  ended.last().hello()
  await ended.host(CALL(2))
  answer(ended.last(), 2)
  ended.stdin.emit("end")
  await ended.flush()
  assert.equal(ipcOps(ended.last(), "snapshot").length, 0)
  assert.equal(ended.last().ended, true)

  const plain = harness()
  await handshaken(plain)
  await plain.host(CALL(2))
  answer(plain.last(), 2)
  await plain.advance(IDLE)
  plain.last().leave(0)
  await plain.host(PING)
  plain.last().say({ jsonrpc: "2.0", id: RESUME, result: {} })
  assert.equal(delivered(plain.last(), PING), 1, "no retained focus: delivered at once")
})

test("no retained focus means no wait: a server that never had a task declared, or never used, resumes at once", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h, { declared: false })
  const next = await resumedAfter(h, first)
  assert.equal(delivered(next, PING), 1)
  assert.equal(ipcOps(next, "restore").length, 0)
})

test("a hello that arrives after the stdout reply still restores the focus; it is never taken as an unsupported server", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h)
  const next = await resumedAfter(h, first)
  assert.equal(delivered(next, PING), 0, "held while support is awaited")
  await h.advance(900)
  next.hello()
  await h.flush()
  const restore = ipcOps(next, "restore")
  assert.equal(restore.length, 1)
  assert.deepEqual(restore[0].snapshot, SNAPSHOT)
  assert.equal(restore[0].budgetMs, RESTORE - 900, "the wait for the hello counts towards the restore")
  assert.equal(delivered(next, PING), 0, "held until the restore is answered")
  next.ipc("restore-result", { id: restore[0].id + 1, outcome: "restored" })
  assert.equal(delivered(next, PING), 0, "another id is ignored")
  next.ipc("restore-result", { id: restore[0].id, outcome: "restored" })
  assert.equal(delivered(next, PING), 1)
  assert.match(h.stderr.join(""), /focus handoff restored/u)
})

test("a server that never says hello is released at 2000 ms from the replay reply, not before; a late hello then only notes that the focus is unknown", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h)
  const next = await resumedAfter(h, first)
  await h.advance(WINDOW - 1)
  assert.equal(delivered(next, PING), 0)
  await h.advance(1)
  assert.equal(delivered(next, PING), 1)
  assert.equal(next.ended, false, "nothing commit-capable was sent, so nothing is retired")
  assert.equal(ipcOps(next, "restore").length, 0)
  next.hello()
  await h.flush()
  const late = ipcOps(next, "restore")
  assert.equal(late.length, 1)
  assert.equal(late[0].unknown, "hello_late")
  assert.equal(late[0].snapshot, undefined, "a late hello never carries a focus value")
  assert.match(h.stderr.join(""), /focus handoff support_unconfirmed/u)
})

test("a server that gives up on a restore by itself is told the focus is unknown when the host's messages are released", async () => {
  const h = harness({ ipc: true })
  const next = await resumedAfter(h, await idleWithFocus(h))
  next.hello()
  await h.advance(WINDOW)
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "unknown" })
  const [, note] = ipcOps(next, "restore")
  assert.equal(note.unknown, "restore_unknown")
  assert.equal(note.snapshot, undefined)
  assert.equal(delivered(next, PING), 1)
  assert.equal(next.ended, false)
})

test("a restore not answered at 10000 ms leaves the server starting: it gets the host's messages once and a note that the focus is unknown (#4474)", async () => {
  const quick = harness({ ipc: true })
  const first = await idleWithFocus(quick)
  const next = await resumedAfter(quick, first)
  next.hello()
  await quick.advance(RESTORE - 1)
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "restored" })
  assert.equal(delivered(next, PING), 1)
  assert.equal(ipcOps(next, "restore").length, 1, "nothing is unknown")

  const h = harness({ ipc: true })
  const slow = await resumedAfter(h, await idleWithFocus(h), CALL(9))
  slow.hello()
  await h.advance(RESTORE - 1)
  assert.equal(delivered(slow, CALL(9)), 0)
  await h.advance(1)
  assert.equal(delivered(slow, CALL(9)), 1)
  assert.deepEqual(slow.written.find((line) => line.id === 9).params._meta, { "desk/heldMs": RESTORE }, "the server learns how much of the host's limit is gone")
  const [asked, note] = ipcOps(slow, "restore")
  assert.deepEqual([note.unknown, note.snapshot], ["restore_timeout", undefined])
  assert.match(h.stderr.join(""), /focus handoff restore_timeout/u)
  await h.advance(RESTORE)
  slow.ipc("restore-result", { id: asked.id, outcome: "restored" })
  slow.ipc("restore-result", { id: note.id, outcome: "unknown" })
  answer(slow, 9)
  await h.flush()
  assert.deepEqual([slow.ended, slow.killed, h.children.length, delivered(slow, CALL(9))], [false, [], 2, 1])
  assert.equal(h.sees().filter((message) => message.id === 9).length, 1)
})

test("a server retired for a failed channel is killed at 13000 ms, and its replacement gets the held messages once", async () => {
  const h = harness({ ipc: true })
  const retiring = await resumedAfter(h, await idleWithFocus(h), CALL(9))
  retiring.hello()
  await h.advance(1000)
  retiring.emit("disconnect")
  assert.equal(retiring.ended, true)
  await h.advance(RETIRED - 1000 - 1)
  assert.deepEqual(retiring.killed, [])
  await h.advance(1)
  assert.deepEqual(retiring.killed, ["SIGKILL"], "one deadline, from the replay reply")
  assert.equal(h.children.length, 2, "no replacement while the retired server is still there")
  retiring.leave(null, "SIGKILL")
  await h.flush()
  const replacement = h.last()
  assert.equal(h.children.length, 3)
  replacement.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  replacement.hello()
  await h.flush()
  const [note] = ipcOps(replacement, "restore")
  assert.equal(note.snapshot, undefined)
  assert.equal(delivered(replacement, CALL(9)), 0)
  replacement.ipc("restore-result", { id: note.id, outcome: "unknown" })
  assert.deepEqual([delivered(retiring, CALL(9)), delivered(replacement, CALL(9))], [0, 1])
  assert.equal(h.sees().some((message) => message.id === 9), false, "a held call gets no ended error")
})

test("a failed or closed private channel after a restore was sent retires the server at once; before one was sent it only ends the wait", async () => {
  const sendFails = harness({ ipc: true })
  const first = await idleWithFocus(sendFails)
  const next = await resumedAfter(sendFails, first)
  next.sendFails = true
  next.hello()
  await sendFails.flush()
  assert.equal(next.ended, true, "a restore that could not be sent leaves the server unproven")
  assert.equal(delivered(next, PING), 0)
  next.ipc("binding", { binding: "from-a-retired-server" })
  next.leave(0)
  await sendFails.flush()
  assert.notEqual(sendFails.last(), next)
  assert.notEqual(sendFails.last().binding, "from-a-retired-server", "nothing a retired server says still counts")

  const closed = harness({ ipc: true })
  const old = await idleWithFocus(closed)
  const second = await resumedAfter(closed, old)
  second.hello()
  second.emit("disconnect")
  await closed.flush()
  assert.equal(second.ended, true)

  const early = harness({ ipc: true })
  const before = await idleWithFocus(early)
  const third = await resumedAfter(early, before)
  third.emit("disconnect")
  await early.flush()
  assert.equal(third.ended, false)
  assert.equal(delivered(third, PING), 1, "no hello can come any more: released, not retired")
})

test("a queued call is delivered once, in order, after a crash during the hold; a forwarded call is answered with one error and never sent again", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const held = await resumedAfter(h, old, CALL(5))
  held.hello()
  await h.host(CALL(6))
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 6 } })
  held.leave(1)
  await h.flush()
  assert.equal(h.sent.filter(Boolean).some((line) => /"id":(5|6)\b/u.test(line)), false, "queued calls get no error")
  const crashed = h.last()
  assert.notEqual(crashed, held)
  crashed.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  crashed.hello()
  await h.flush()
  const request = ipcOps(crashed, "restore")[0]
  assert.equal(request.snapshot, undefined, "the snapshot was consumed by the restore that was sent")
  assert.equal(request.unknown, "server_crashed")
  crashed.ipc("restore-result", { id: request.id, outcome: "unknown" })
  assert.deepEqual(crashed.written.slice(2).map((line) => line.id ?? line.method), [5, 6, "notifications/cancelled"], "original order, once each")
  assert.equal(delivered(held, CALL(5)), 0)
  answer(crashed, 5)
  await h.flush()
  // 7 is forwarded; the server then crashes: it is answered once and never resent.
  await h.host(CALL(7))
  crashed.leave(1)
  await h.flush()
  const errors = h.sees().filter((message) => message.id === 7 && message.error)
  assert.equal(errors.length, 1)
  await h.host(PING)
  const third = h.last()
  assert.notEqual(third, crashed)
  assert.equal(delivered(third, CALL(7)), 0, "a forwarded call is never sent again")
})

test("a restore that was never sent keeps the focus for the server that follows a crash", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const crashing = await resumedAfter(h, old)
  crashing.leave(1)
  await h.flush()
  const next = h.last()
  next.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  next.hello()
  await h.flush()
  const request = ipcOps(next, "restore")[0]
  assert.deepEqual(request.snapshot, SNAPSHOT)
})

test("a crash after a call keeps nothing but the fact that the focus is unknown, and a server that crashes before any call keeps nothing", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  h.last().hello()
  await h.host(CALL(2))
  const crashing = h.last()
  crashing.leave(1)
  await h.flush()
  await h.host(PING)
  h.last().say({ jsonrpc: "2.0", id: RESUME, result: {} })
  h.last().hello()
  await h.flush()
  assert.equal(ipcOps(h.last(), "restore")[0].unknown, "server_crashed")

  const none = harness({ ipc: true })
  await handshaken(none)
  none.last().leave(1)
  await none.flush()
  await none.host(PING)
  none.last().say({ jsonrpc: "2.0", id: RESUME, result: {} })
  assert.equal(delivered(none.last(), PING), 1, "nothing to hand over: no wait")
})

test("the host's reply to a request the server made is delivered during the hold, and never to a replacement or a retired server", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const held = await resumedAfter(h, old)
  held.say({ jsonrpc: "2.0", id: "s1", method: "roots/list" })
  held.say({ jsonrpc: "2.0", id: "s2", method: "roots/list" })
  await h.flush()
  held.hello()
  await h.flush()
  await h.host({ jsonrpc: "2.0", id: "s1", result: { roots: [] } })
  assert.equal(delivered(held, { jsonrpc: "2.0", id: "s1", result: { roots: [] } }), 1, "not stranded behind the hold")
  held.emit("disconnect")
  assert.equal(held.ended, true)
  held.leave(0)
  await h.flush()
  await h.host({ jsonrpc: "2.0", id: "s2", result: { roots: [] } })
  const replacement = h.last()
  assert.equal(delivered(replacement, { jsonrpc: "2.0", id: "s2", result: { roots: [] } }), 0, "a reply for a retired server is not sent to its replacement")
  replacement.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  replacement.hello()
  await h.flush()
  replacement.ipc("restore-result", { id: ipcOps(replacement, "restore")[0].id, outcome: "unknown" })
  assert.equal(delivered(replacement, { jsonrpc: "2.0", id: "s2", result: { roots: [] } }), 0)
})

test("the idle check that ran out during the hold is armed again when the hold ends, so the server is not kept for ever", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const next = await resumedAfter(h, old)
  next.hello()
  await h.advance(IDLE + 500)
  assert.equal(delivered(next, PING), 0, "still held when the idle time ran out")
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "restored" })
  assert.equal(delivered(next, PING), 1)
  assert.equal(next.ended, false, "the idle time ran out during the hold, which does not end a server")
  assert.equal(ipcOps(next, "snapshot").length, 0)
  await h.advance(IDLE)
  assert.equal(ipcOps(next, "snapshot").length, 1, "idle checking resumed after the hold")
})

test("a restore that cannot commit anything, or an answer with an outcome it does not know, never retires the server", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  h.last().hello()
  await h.host(CALL(2))
  h.last().leave(1)
  await h.flush()
  await h.host(PING)
  const next = h.last()
  next.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  next.hello()
  await h.advance(RESTORE)
  assert.equal(next.ended, false)
  assert.equal(delivered(next, PING), 1, "a note-only restore is released at its window")
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "elsewhere" })
  assert.doesNotMatch(h.stderr.join(""), /elsewhere/u)
})

test("an idle stop where the focus is unknown to the server itself keeps that fact for the next server", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h, { declared: false, unknownPrior: true })
  const next = await resumedAfter(h, first)
  next.hello()
  await h.flush()
  assert.equal(ipcOps(next, "restore")[0].unknown, "prior_unknown")
})

test("the host's stream ending during the hold, or a signal, ends the server without waiting for the handoff", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const held = await resumedAfter(h, old)
  h.stdin.emit("end")
  await h.flush()
  assert.equal(held.ended, true)
  held.hello()
  assert.equal(ipcOps(held, "restore").length, 0, "a hello after the host has gone starts nothing")
  held.leave(0)
  await h.flush()
  assert.deepEqual(h.exits, [0])
  assert.equal(h.timers.size, 0)
})

test("a channel that closes after the host left during a restore does not move the server's kill deadline", async () => {
  const h = harness({ ipc: true })
  const held = await resumedAfter(h, await idleWithFocus(h))
  held.hello()
  h.stdin.emit("end")
  held.emit("disconnect")
  await h.advance(GRACE)
  assert.deepEqual(held.killed, ["SIGKILL"])
  assert.equal(h.timers.size, 0, "one deadline, and nothing left waiting after it")
  held.leave(null, "SIGKILL")
  await h.flush()
  assert.deepEqual(h.exits, [0])
})

// A generation that cannot hand its focus over still served calls: a capable successor learns the prior focus is unknown, never that there was none.
async function serveAndIdle(h, child) {
  await h.host(CALL(7))
  answer(child, 7)
  await h.flush()
  await h.advance(IDLE)
}

test("a server without the private channel that served a call leaves an unknown focus for a capable replacement", async () => {
  const h = harness({ ipc: (spawn) => spawn > 1 })
  await handshaken(h)
  const old = h.last()
  await serveAndIdle(h, old)
  assert.equal(old.ended, true)
  const next = await resumedAfter(h, old)
  next.hello()
  await h.flush()
  const restore = ipcOps(next, "restore")
  assert.equal(restore.length, 1)
  assert.equal(restore[0].unknown, "child_unsupported")
  assert.equal(restore[0].snapshot, undefined)
})

test("a focus carried across a generation that could not take it is unknown after that generation served calls, and unchanged when it served none", async () => {
  const served = harness({ ipc: (spawn) => spawn !== 2 })
  const first = await idleWithFocus(served)
  const second = await resumedAfter(served, first)
  assert.equal(delivered(second, PING), 1, "an unsupporting server is not waited for")
  await serveAndIdle(served, second)
  const third = await resumedAfter(served, second)
  third.hello()
  await served.flush()
  assert.equal(ipcOps(third, "restore")[0].unknown, "child_unsupported")
  assert.equal(ipcOps(third, "restore")[0].snapshot, undefined)

  const idle = harness({ ipc: (spawn) => spawn !== 2 })
  const one = await idleWithFocus(idle)
  const two = await resumedAfter(idle, one)
  await idle.advance(IDLE)
  const three = await resumedAfter(idle, two)
  three.hello()
  await idle.flush()
  assert.deepEqual(ipcOps(three, "restore")[0].snapshot, SNAPSHOT)
})

test("a server that never said hello leaves the focus unknown, not forgotten, for the next one", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h)
  const second = await resumedAfter(h, first)
  await h.advance(WINDOW)
  assert.equal(delivered(second, PING), 1)
  await h.advance(IDLE)
  const third = await resumedAfter(h, second)
  third.hello()
  await h.flush()
  const restore = ipcOps(third, "restore")
  assert.equal(restore[0].unknown, "support_unconfirmed")
  assert.equal(restore[0].snapshot, undefined)
})

test("a snapshot that cannot be asked for or read leaves the focus unknown after served calls, and nothing for a server that served none", async () => {
  for (const fail of ["sendFails", "sendThrows", "disconnect", "malformed"]) {
    const h = harness({ ipc: true })
    await handshaken(h)
    const first = h.last()
    first.hello()
    await h.host(CALL(2))
    answer(first, 2)
    await h.flush()
    if (fail === "sendFails" || fail === "sendThrows") first[fail] = true
    await h.advance(IDLE)
    if (fail === "disconnect") first.emit("disconnect")
    if (fail === "malformed") first.ipc("snapshot-result", { id: ipcOps(first, "snapshot")[0].id, snapshot: {} })
    await h.flush()
    const next = await resumedAfter(h, first)
    next.hello()
    await h.flush()
    assert.equal(ipcOps(next, "restore")[0].unknown, "snapshot_unavailable", fail)
    const why = { sendFails: "the request could not be sent", sendThrows: "the request could not be sent", disconnect: "the channel closed", malformed: "the answer could not be read" }
    assert.ok(h.stderr.join("").includes(`snapshot_unavailable: ${why[fail]}\n`), fail)
  }
  const h = harness({ ipc: true })
  await handshaken(h)
  const idle = h.last()
  idle.hello()
  await h.advance(IDLE)
  idle.ipc("snapshot-result", { id: ipcOps(idle, "snapshot")[0].id, snapshot: null })
  const next = await resumedAfter(h, idle)
  next.hello()
  await h.flush()
  assert.equal(ipcOps(next, "restore").length, 0)
})

test("a restore request that fails after the hold ended, a timer that fires late, and a disconnect from a replaced server change nothing", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const next = await resumedAfter(h, old)
  next.deferred = []
  next.hello()
  await h.flush()
  const before = h.cleared.length
  next.ipc("restore-result", { id: ipcOps(next, "restore")[0].id, outcome: "weather" })
  assert.equal(delivered(next, PING), 1)
  h.cleared.slice(before).forEach((fn) => fn())
  next.deferred[0](new Error("late"))
  old.emit("disconnect")
  await h.flush()
  assert.equal(next.ended, false)
  assert.equal(delivered(next, PING), 1)
})

test("a late window timer or an answer for an id nobody asked about is dealt with without error", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  h.last().hello()
  await h.host({ jsonrpc: "2.0", id: "nobody-asked", result: {} })
  assert.equal(delivered(h.last(), { jsonrpc: "2.0", id: "nobody-asked", result: {} }), 1)
})

test("the record of retired server requests is cleared once it grows past a thousand", async () => {
  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const held = await resumedAfter(h, old)
  for (let i = 0; i < 1001; i += 1) held.say({ jsonrpc: "2.0", id: `r${i}`, method: "roots/list" })
  await h.flush()
  held.hello()
  await h.flush()
  held.emit("disconnect")
  held.leave(0)
  await h.flush()
  const second = h.last()
  second.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  second.hello()
  second.say({ jsonrpc: "2.0", id: "x1", method: "roots/list" })
  await h.flush()
  second.emit("disconnect")
  second.leave(0)
  await h.flush()
  await h.host({ jsonrpc: "2.0", id: "r5", result: {} })
  const third = h.last()
  third.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  await h.flush()
  await h.advance(WINDOW)
  assert.equal(delivered(third, { jsonrpc: "2.0", id: "r5", result: {} }), 1)
})

test("a snapshot that never arrives times out, a late send failure after the answer changes nothing, and a declared-nothing focus is handed over", async () => {
  const silent = harness({ ipc: true })
  await handshaken(silent)
  const quiet = silent.last()
  quiet.hello()
  await silent.host(CALL(2))
  answer(quiet, 2)
  await silent.flush()
  await silent.advance(IDLE)
  await silent.advance(WINDOW)
  const afterTimeout = await resumedAfter(silent, quiet)
  afterTimeout.hello()
  await silent.flush()
  assert.equal(ipcOps(afterTimeout, "restore")[0].unknown, "snapshot_unavailable")

  const h = harness({ ipc: true })
  await handshaken(h)
  const first = h.last()
  first.hello()
  first.deferred = []
  await h.host(CALL(2))
  answer(first, 2)
  await h.flush()
  await h.advance(IDLE)
  first.ipc("snapshot-result", { id: ipcOps(first, "snapshot")[0].id, snapshot: { declared: true, task: null, scope: "scope-a" } })
  first.deferred.forEach((callback) => callback(new Error("late")))
  const next = await resumedAfter(h, first)
  next.hello()
  await h.flush()
  assert.deepEqual(ipcOps(next, "restore")[0].snapshot, { declared: true, task: null, scope: "scope-a" })
})

test("a server that only carried a focus and cannot give it back again leaves it unknown", async () => {
  const h = harness({ ipc: true })
  const first = await idleWithFocus(h)
  const second = await resumedAfter(h, first)
  second.hello()
  await h.flush()
  second.ipc("restore-result", { id: ipcOps(second, "restore")[0].id, outcome: "restored" })
  await h.flush()
  second.sendFails = true
  await h.advance(IDLE)
  const third = await resumedAfter(h, second)
  third.hello()
  await h.flush()
  assert.equal(ipcOps(third, "restore")[0].unknown, "snapshot_unavailable")
})

test("a server that served nothing and cannot be asked for its focus leaves nothing to carry", async () => {
  const h = harness({ ipc: true })
  await handshaken(h)
  const idle = h.last()
  idle.hello()
  idle.sendFails = true
  await h.advance(IDLE)
  const next = await resumedAfter(h, idle)
  next.hello()
  await h.flush()
  assert.equal(ipcOps(next, "restore").length, 0)
})

test("output that reaches the host from a server that already ended is dropped: after a crash and after an idle exit, and it cannot clear a replacement's call", async () => {
  const stale = (id) => ({ jsonrpc: "2.0", id, result: { stale: true } })
  const crash = harness()
  await handshaken(crash)
  await crash.host(CALL(7))
  const crashed = crash.last()
  crashed.leave(3)
  await crash.flush()
  crashed.say(stale(7))
  await crash.flush()
  assert.equal(crash.sees().filter((message) => message.id === 7).length, 1, "the failed call's terminal answer is not repeated by buffered output")
  await crash.host(CALL(8))
  const replacement = crash.last()
  replacement.say({ jsonrpc: "2.0", id: RESUME, result: {} })
  await crash.flush()
  crashed.say(stale(8))
  await crash.flush()
  assert.equal(crash.sees().some((message) => message.id === 8), false, "the replacement's call is not answered by the old server")
  await crash.advance(IDLE - 1)
  assert.equal(replacement.ended, false, "and the call stays pending, so the replacement is kept")
  replacement.leave(4)
  await crash.flush()
  assert.match(JSON.stringify(crash.sees().find((message) => message.id === 8)), /exited with code 4/u, "the replacement's call is still failed by its own crash")

  const idle = harness()
  await handshaken(idle)
  const first = idle.last()
  await idle.advance(IDLE)
  first.leave(0)
  await idle.flush()
  first.say(stale(5))
  first.say({ jsonrpc: "2.0", method: "notifications/message", params: {} })
  await idle.flush()
  assert.deepEqual(idle.sees().filter((message) => message.id === 5 || message.method === "notifications/message"), [], "nothing from an idle-stopped server arrives after it left")
})

test("a host that ends its stream while a server is being ended does not cancel the kill deadline, for an idle stop or a retired restore", async () => {
  const idle = harness()
  await handshaken(idle)
  const server = idle.last()
  await idle.advance(IDLE)
  idle.stdin.end()
  await idle.flush()
  idle.stdin.emit("error", new Error("again"))
  await idle.flush()
  await idle.advance(GRACE)
  assert.deepEqual(server.killed, ["SIGKILL"], "a server that ignores its closed stdin is still killed 5000 ms after the stop began")
  server.leave(null, "SIGKILL")
  await idle.flush()
  assert.deepEqual(idle.exits, [0], "the proxy then ends with the host")

  const h = harness({ ipc: true })
  const old = await idleWithFocus(h)
  const retiring = await resumedAfter(h, old)
  retiring.hello()
  await h.flush()
  retiring.emit("disconnect")
  assert.equal(retiring.ended, true)
  h.stdin.end()
  await h.flush()
  await h.advance(RETIRED - 1)
  assert.deepEqual(retiring.killed, [])
  await h.advance(1)
  assert.deepEqual(retiring.killed, ["SIGKILL"], "the total 13000 ms retirement deadline survives the host's end")
})

test("selecting a non-current Node runs under the idle proxy and checks newestDesk against the selected Node (#2311)", () => {
  const s = sessions({
    own: { version: "3.2.280", abis: ["127", "137"] },
    newer: { version: "3.2.290", abis: ["137"], package: { engines: { node: ">=24" } } },
  })
  const fakeBin = path.join(s.scanRoot, "bin")
  mkdirSync(fakeBin, { recursive: true })
  const fakeSelected = path.join(fakeBin, process.platform === "win32" ? "node.exe" : "node")
  writeFileSync(fakeSelected, "")
  if (process.platform !== "win32") chmodSync(fakeSelected, 0o755)
  const spawns = []
  const logs = []
  const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
  bootstrap.run({
    mcpRoot: s.mcp("own"),
    scanRoot: s.scanRoot,
    env: { PATH: fakeBin, HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" },
    platform: process.platform,
    arch: process.arch,
    current: { path: path.join(s.scanRoot, "old-current-node"), version: "v22.18.0", abi: "127" },
    probe: () => ({ version: "24.5.0", abi: "137" }),
    args: ["--root", "/d"],
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: { write: (t) => logs.push(t) },
    signals: new EventEmitter(),
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
    spawn: (...call) => { spawns.push(call); return child },
  })
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0][0], fakeSelected, "the proxy spawns the selected non-current Node")
  assert.equal(spawns[0][1][1], path.join(s.mcp("newer"), "index.js"), "newestDesk checks engines and ABI against the selected Node (24/137), not current (22/127)")
  assert.match(logs.join(""), /running Desk 3\.2\.290/u)
})

test("onSpawnError detaches listeners with a plain stdout object and ignores errors from later children", () => {
  const spawnErrors = []
  const child1 = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
  const stdin1 = new PassThrough()
  const signals1 = new EventEmitter()
  const p1 = runIdleProxy({
    node: "/node", indexFile: "/mcp/index.js", args: [], idleMs: IDLE, env: {},
    stdin: stdin1, stdout: { write() {} }, stderr: { write() {} },
    exit() {}, signals: signals1, kill() {}, setTimer: () => 1, clearTimer() {},
    spawn: () => child1,
    onSpawnError: (error, lines) => spawnErrors.push([error.message, lines]),
  })
  assert.equal(p1.error, null)
  stdin1.write('{"jsonrpc":')
  child1.emit("error", new Error("ENOENT"))
  assert.deepEqual(spawnErrors, [["ENOENT", []]])
  assert.equal(stdin1.read(), '{"jsonrpc":', "what was read but not yet handled is left for whoever answers next")
  assert.equal(signals1.listenerCount("SIGTERM"), 0)

  // A second child emitting error without pid does not trigger onSpawnError (only the initial spawn does).
  const laterErrors = []
  const logs = []
  const children = []
  const stdin2 = new PassThrough()
  const p2 = runIdleProxy({
    node: "/node", indexFile: "/mcp/index.js", args: [], idleMs: IDLE, env: {},
    stdin: stdin2, stdout: new PassThrough(), stderr: { write: (t) => logs.push(t) },
    exit() {}, signals: new EventEmitter(), kill() {}, now: () => 0, setTimer: () => 1, clearTimer() {},
    spawn: () => {
      const c = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
      if (children.length === 0) c.pid = 100
      children.push(c)
      return c
    },
    onSpawnError: (error) => laterErrors.push(error),
  })
  assert.equal(p2.error, null)
  children[0].emit("exit", 1, null)
  stdin2.write(`${JSON.stringify(CALL(1))}\n`)
  assert.equal(children.length, 2)
  children[1].emit("error", new Error("later EACCES"))
  assert.deepEqual(laterErrors, [])
  assert.match(logs.join(""), /later EACCES/u)
})

const TOOLS_LIST = (id = 2) => ({ jsonrpc: "2.0", id, method: "tools/list" })

test("a failing newer sibling copy falls back to the bundled Desk without failing initialize or tools/list (#2446)", async () => {
  const s = sessions({ own: { version: "3.2.1022", abis: ["any"] }, mid: { version: "3.2.1023", abis: ["any"] }, broken: { version: "3.2.1024", abis: ["any"] } })
  const brokenRoot = path.dirname(s.mcp("broken"))
  assert.equal(bootstrap.newestDesk({ mcpRoot: s.mcp("own"), current: NODE, platform: process.platform, arch: process.arch, scanRoot: s.scanRoot, skipRoots: { [brokenRoot]: true } }).version, "3.2.1023")

  const spawns = []
  const logs = []
  const sent = []
  const children = []
  const stdin = new PassThrough()
  const stdout = Object.assign(new EventEmitter(), { write: (text) => sent.push(text) })
  const run = runIdleProxy({
    node: process.execPath,
    indexFile: path.join(s.mcp("own"), "index.js"),
    args: [],
    idleMs: IDLE,
    env: {},
    exists: () => true,
    // Always returns the broken copy to prove runIdleProxy also ignores blacklisted pluginRoots itself.
    chooseIndex: () => ({ indexFile: path.join(s.mcp("broken"), "index.js"), pluginRoot: brokenRoot, version: "3.2.1024" }),
    stdin,
    stdout,
    stderr: { write: (text) => logs.push(text) },
    exit() {},
    signals: new EventEmitter(),
    kill() {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    spawn: (node, argv) => {
      spawns.push([node, argv[1]])
      const c = new EventEmitter()
      c.pid = 200 + children.length
      c.written = []
      c.stdin = Object.assign(new EventEmitter(), {
        write: (text) => c.written.push(...text.split("\n").filter(Boolean).map((line) => JSON.parse(line))),
        end() {},
      })
      c.stdout = new PassThrough()
      c.kill = () => {}
      children.push(c)
      return c
    },
  })
  assert.equal(run.error, null)
  stdin.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  // The broken sibling copy exits before answering initialize.
  children[0].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 0, "initialize must not receive a -32603 error on fallback")
  assert.equal(spawns.length, 2)
  assert.equal(spawns[0][1], path.join(s.mcp("broken"), "index.js"))
  assert.equal(spawns[1][1], path.join(s.mcp("own"), "index.js"))
  assert.deepEqual(children[1].written.map((m) => [m.method, m.id]), [["initialize", 1]], "fallback child receives initialize once with its original id")
  children[1].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "desk-mcp" } } })}\n`)
  stdin.write(`${JSON.stringify(INITIALIZED)}\n${JSON.stringify(TOOLS_LIST(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  children[1].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "desk_status" }] } })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  const replies = sent.map((line) => JSON.parse(line.trim()))
  assert.equal(replies[0].id, 1)
  assert.equal(replies[0].result.serverInfo.name, "desk-mcp")
  assert.equal(replies[1].id, 2)
  assert.equal(replies[1].result.tools[0].name, "desk_status")
  assert.match(logs.join(""), /falling back to bundled copy/u)
})

test("a newer sibling copy that crashes during tools/list or after an idle stop falls back cleanly without poisoning tools/list (#2446)", async () => {
  const spawns = []
  const logs = []
  const sent = []
  const children = []
  const stdin = new PassThrough()
  const stdout = Object.assign(new EventEmitter(), { write: (text) => sent.push(text) })
  let choice = { indexFile: "/broken/mcp/index.js", pluginRoot: "/broken", version: "3.2.1024" }
  const run = runIdleProxy({
    node: "/node",
    indexFile: "/own/mcp/index.js",
    args: [],
    idleMs: IDLE,
    env: {},
    exists: () => true,
    chooseIndex: (skipRoots) => (choice && !skipRoots[choice.pluginRoot] ? choice : null),
    stdin,
    stdout,
    stderr: { write: (text) => logs.push(text) },
    exit() {},
    signals: new EventEmitter(),
    kill() {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    spawn: (node, argv) => {
      spawns.push(argv[1])
      const c = new EventEmitter()
      c.pid = 300 + children.length
      c.written = []
      c.stdin = Object.assign(new EventEmitter(), {
        write: (text) => c.written.push(...text.split("\n").filter(Boolean).map((line) => JSON.parse(line))),
        end() {},
      })
      c.stdout = new PassThrough()
      c.kill = () => {}
      children.push(c)
      return c
    },
  })
  assert.equal(run.error, null)
  stdin.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  children[0].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "desk-mcp" } } })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  stdin.write(`${JSON.stringify(INITIALIZED)}\n${JSON.stringify(TOOLS_LIST(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  // Newer copy answered initialize, then crashed before answering tools/list.
  children[0].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(spawns.length, 2)
  assert.equal(spawns[1], "/own/mcp/index.js")
  assert.equal(sent.length, 1, "tools/list must not receive a -32603 error")
  children[1].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: RESUME, result: {} })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children[1].written.at(-1).method, "tools/list")
  children[1].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "desk_status" }] } })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(JSON.parse(sent[1]).result.tools[0].name, "desk_status")
})

test("a broken selected Node falls back to the compatible current Node on sync throw, async spawn error, and pre-handshake exit (#2446)", async () => {
  // 1. Sync throw on selected Node falls back immediately to fallbackNode.
  const syncNodes = []
  const syncLogs = []
  const syncRun = runIdleProxy({
    node: "/bad-node",
    fallbackNode: "/current-node",
    indexFile: "/own/mcp/index.js",
    args: [],
    idleMs: IDLE,
    env: {},
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: { write: (text) => syncLogs.push(text) },
    exit() {},
    signals: new EventEmitter(),
    kill() {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    spawn: (node) => {
      syncNodes.push(node)
      if (node === "/bad-node") throw new Error("spawn EACCES")
      return Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
    },
  })
  assert.equal(syncRun.error, null)
  assert.deepEqual(syncNodes, ["/bad-node", "/current-node"])
  assert.match(syncLogs.join(""), /falling back to \/current-node/u)

  // 2. Async spawn error on selected Node falls back to fallbackNode; if fallbackNode throws synchronously, onSpawnError receives it.
  const asyncNodes = []
  const asyncErrors = []
  const badChild = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
  const stdin2 = new PassThrough()
  const asyncRun = runIdleProxy({
    node: "/bad-node",
    fallbackNode: "/also-bad-node",
    indexFile: "/own/mcp/index.js",
    args: [],
    idleMs: IDLE,
    env: {},
    stdin: stdin2,
    stdout: new PassThrough(),
    stderr: { write() {} },
    exit() {},
    signals: new EventEmitter(),
    kill() {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    onSpawnError: (error, lines) => asyncErrors.push([error.message, lines]),
    spawn: (node) => {
      asyncNodes.push(node)
      if (node === "/bad-node") return badChild
      throw new Error("fallback EPERM")
    },
  })
  assert.equal(asyncRun.error, null)
  stdin2.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  badChild.emit("error", new Error("bad ENOENT"))
  assert.deepEqual(asyncNodes, ["/bad-node", "/also-bad-node"])
  assert.equal(asyncErrors.length, 1)
  assert.equal(asyncErrors[0][0], "fallback EPERM")
  assert.equal(asyncErrors[0][1].length, 1)

  // Async spawn fallback throwing synchronously without onSpawnError ends the proxy with exit(1).
  const noHandlerExits = []
  const badChild2 = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
  runIdleProxy({
    node: "/bad-node",
    fallbackNode: "/also-bad-node",
    indexFile: "/own/mcp/index.js",
    args: [],
    idleMs: IDLE,
    env: {},
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: { write() {} },
    exit: (code) => noHandlerExits.push(code),
    signals: new EventEmitter(),
    kill() {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    spawn: (node) => {
      if (node === "/bad-node") return badChild2
      throw new Error("fallback sync fail")
    },
  })
  badChild2.emit("error", new Error("bad ENOENT"))
  assert.deepEqual(noHandlerExits, [1])

  // 3. Through bootstrap.cjs: non-current Node crashes before initialize while current Node is compatible -> falls back to current Node and checks newestDesk against current.
  const s = sessions({ own: { version: "3.2.1022", abis: ["any"] }, newer: { version: "3.2.1023", abis: ["any"], package: { engines: { node: ">=24" } } } })
  const fakeBin = path.join(s.scanRoot, "bin")
  mkdirSync(fakeBin, { recursive: true })
  const fake24 = path.join(fakeBin, process.platform === "win32" ? "node.exe" : "node")
  writeFileSync(fake24, "")
  if (process.platform !== "win32") chmodSync(fake24, 0o755)
  const bootSpawns = []
  const bootChildren = []
  const bootIn = new PassThrough()
  const bootOut = new PassThrough()
  const bootReplies = []
  bootOut.on("data", (chunk) => bootReplies.push(chunk.toString("utf8")))
  bootstrap.run({
    mcpRoot: s.mcp("own"),
    scanRoot: s.scanRoot,
    env: { PATH: fakeBin, HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" },
    platform: process.platform,
    arch: process.arch,
    current: { path: "/current-22", version: "v22.18.0", abi: "127" },
    probe: () => ({ version: "24.5.0", abi: "137" }),
    args: [],
    stdin: bootIn,
    stdout: bootOut,
    stderr: { write() {} },
    signals: new EventEmitter(),
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
    spawn: (node, argv) => {
      bootSpawns.push([node, argv[1]])
      const c = new EventEmitter()
      c.pid = 400 + bootChildren.length
      c.written = []
      c.stdin = Object.assign(new EventEmitter(), { write: (t) => c.written.push(t), end() {} })
      c.stdout = new PassThrough()
      c.kill = () => {}
      bootChildren.push(c)
      return c
    },
  })
  bootIn.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  // Child 0 (Node 24 + newer copy) exits -> falls back to Node 24 + own copy.
  bootChildren[0].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  // Child 1 (Node 24 + own copy) exits -> falls back to current Node 22 + own copy (newer requires >=24).
  bootChildren[1].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(bootSpawns, [
    [fake24, path.join(s.mcp("newer"), "index.js")],
    [fake24, path.join(s.mcp("own"), "index.js")],
    ["/current-22", path.join(s.mcp("own"), "index.js")],
  ])
  bootChildren[2].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "desk-mcp" } } })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(JSON.parse(bootReplies.join("").trim()).result.serverInfo.name, "desk-mcp")
})

test("chosen.current async spawn error and repeated pre-handshake crashes degrade cleanly to bootstrap_failed instead of hanging or dropping tools (#2446)", async () => {
  const current = { path: process.execPath, version: process.version, abi: process.versions.modules }
  // A hosted Desk is the one whose first server still answers the handshake itself.
  const base = { env: { DESK_HOSTED: "1", PATH: "", HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" }, args: [], current, mcpRoot: path.dirname(bootstrapPath) }

  // 1. Async spawn error when chosen.current is true must hand off to degraded:bootstrap_failed with buffered lines.
  const spawnIn = new PassThrough()
  const spawnOut = new PassThrough()
  const spawnChunks = []
  spawnOut.on("data", (chunk) => spawnChunks.push(chunk.toString("utf8")))
  const failedChild = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
  const spawnDone = bootstrap.run({
    ...base,
    stdin: spawnIn,
    stdout: spawnOut,
    stderr: { write() {} },
    signals: new EventEmitter(),
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
    spawn: () => failedChild,
  })
  spawnIn.write(`${JSON.stringify(INIT)}\n${JSON.stringify(TOOLS_LIST(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  failedChild.emit("error", new Error("spawn EAGAIN"))
  spawnIn.end(`${JSON.stringify(CALL(3))}\n`)
  await spawnDone
  const [init1, list1, status1] = spawnChunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(init1.id, 1)
  assert.equal(init1.result.serverInfo.name, "desk-mcp-bootstrap")
  assert.ok(list1.result.tools.some((tool) => tool.name === "desk_status"))
  assert.equal(JSON.parse(status1.result.content[0].text).state, "degraded:bootstrap_failed")

  // 2. Repeated crashes before initialize answer hand off to degraded:bootstrap_failed (also skipping an already-answered pre-init ping).
  const crashIn = new PassThrough()
  const crashOut = new PassThrough()
  const crashChunks = []
  crashOut.on("data", (chunk) => crashChunks.push(chunk.toString("utf8")))
  const crashChildren = []
  const crashDone = bootstrap.run({
    ...base,
    stdin: crashIn,
    stdout: crashOut,
    stderr: { write() {} },
    signals: new EventEmitter(),
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
    spawn: () => {
      const c = new EventEmitter()
      c.pid = 500 + crashChildren.length
      c.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} })
      c.stdout = new PassThrough()
      c.kill = () => {}
      crashChildren.push(c)
      return c
    },
  })
  crashIn.write(`not json\n${JSON.stringify(INIT)}\n${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  crashChildren[0].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, result: {} })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  crashChildren[0].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  crashChildren[1].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  crashChildren[2].emit("exit", 1, null)
  crashIn.end(`${JSON.stringify(TOOLS_LIST(2))}\n${JSON.stringify(CALL(3))}\n`)
  await crashDone
  const replies2 = crashChunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(replies2.filter((r) => r.id === 0).length, 1, "already-answered pre-init ping is not replayed")
  assert.equal(replies2.find((r) => r.id === 1).result.serverInfo.name, "desk-mcp-bootstrap")
  assert.ok(replies2.find((r) => r.id === 2).result.tools.some((tool) => tool.name === "desk_status"))
  assert.equal(JSON.parse(replies2.find((r) => r.id === 3).result.content[0].text).state, "degraded:bootstrap_failed")

  // 3. Repeated crashes after initialize while tools/list is pending hand off tools/list cleanly to degraded:bootstrap_failed.
  const listIn = new PassThrough()
  const listOut = new PassThrough()
  const listChunks = []
  listOut.on("data", (chunk) => listChunks.push(chunk.toString("utf8")))
  const listChildren = []
  const listDone = bootstrap.run({
    ...base,
    stdin: listIn,
    stdout: listOut,
    stderr: { write() {} },
    signals: new EventEmitter(),
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
    spawn: () => {
      const c = new EventEmitter()
      c.pid = 600 + listChildren.length
      c.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} })
      c.stdout = new PassThrough()
      c.kill = () => {}
      listChildren.push(c)
      return c
    },
  })
  listIn.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  listChildren[0].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "desk-mcp" } } })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  listIn.write(`${JSON.stringify(INITIALIZED)}\n${JSON.stringify(TOOLS_LIST(2))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  listChildren[0].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  listChildren[1].emit("exit", 1, null)
  await new Promise((resolve) => setImmediate(resolve))
  listChildren[2].emit("exit", 1, null)
  listIn.end(`${JSON.stringify(CALL(3))}\n`)
  await listDone
  const replies3 = listChunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(replies3.filter((r) => r.id === 1).length, 1, "already-answered initialize is not repeated")
  assert.ok(replies3.find((r) => r.id === 2).result.tools.some((tool) => tool.name === "desk_status"), "tools/list succeeds with all Desk tools")
  assert.equal(JSON.parse(replies3.find((r) => r.id === 3).result.content[0].text).state, "degraded:bootstrap_failed")

  // 4. Repeated post-handshake crashes with only non-tools/list messages queued end the proxy normally even when onStartupFailure is wired.
  const postExits = []
  const postChildren = []
  const postIn = new PassThrough()
  bootstrap.run({
    ...base,
    stdin: postIn,
    stdout: new PassThrough(),
    stderr: { write() {} },
    signals: new EventEmitter(),
    now: () => 0,
    setTimer: () => 1,
    clearTimer() {},
    exit: (code) => postExits.push(code),
    kill() {},
    spawn: () => {
      const c = new EventEmitter()
      c.pid = 700 + postChildren.length
      c.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} })
      c.stdout = new PassThrough()
      c.kill = () => {}
      postChildren.push(c)
      return c
    },
  })
  postIn.write(`${JSON.stringify(INIT)}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  postChildren[0].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  postChildren[0].emit("exit", 3, null)
  await new Promise((resolve) => setImmediate(resolve))
  postIn.write(`not json\n${JSON.stringify(CALL(4))}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  postChildren[1].emit("exit", 3, null)
  await new Promise((resolve) => setImmediate(resolve))
  postChildren[2].emit("exit", 3, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(postExits, [3])
})

// ---- the host is answered before any server is up ----

const FRONT = { version: "3.2.1", tools: [{ name: "desk_status" }] }
const turn = () => new Promise((resolve) => setImmediate(resolve))
const RESUMED = { jsonrpc: "2.0", id: "desk-idle-proxy-resume", result: {} }
const LISTED = (tools) => ({ jsonrpc: "2.0", id: "desk-idle-proxy-list", result: { tools } })

test("the proxy answers the handshake and the tool list itself, then starts the first server through the replayed handshake and lists its tools so admission starts", async () => {
  const h = harness({ front: FRONT })
  h.proxy.begin()
  await h.host(INIT)
  await h.host(INITIALIZED)
  await h.host({ jsonrpc: "2.0", id: 9, method: "ping" })
  await h.host(TOOLS_LIST(2))
  assert.equal(h.children.length, 0, "the host is answered before a server is started")
  assert.deepEqual(h.sees().map((message) => [message.id, message.result.serverInfo?.version ?? message.result.tools]), [[1, "3.2.1"], [9, undefined], [2, FRONT.tools]])
  await h.advance(0)
  assert.equal(h.children.length, 1)
  await h.host(CALL(3))
  assert.deepEqual(h.last().written, [{ ...INIT, id: RESUMED.id }])
  h.last().say(RESUMED)
  await h.flush()
  assert.deepEqual(h.last().written.slice(1), [INITIALIZED, { jsonrpc: "2.0", id: "desk-idle-proxy-list", method: "tools/list" }, CALL(3)])
  h.last().say(LISTED([{ name: "desk_status" }, { name: "a_newer_tool" }]))
  h.last().say({ jsonrpc: "2.0", id: 3, result: {} })
  await h.flush()
  assert.deepEqual(h.sees().slice(3), [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }, { jsonrpc: "2.0", id: 3, result: {} }])
  await h.host(TOOLS_LIST(4))
  assert.deepEqual(h.last().written.at(-1), TOOLS_LIST(4), "a running server answers for itself")

  const quiet = harness({ front: FRONT })
  quiet.proxy.begin()
  await quiet.host(INIT)
  await quiet.advance(10000)
  assert.equal(quiet.children.length, 1, "a host that asks for nothing still gets its server")
  quiet.last().say(RESUMED)
  await quiet.flush()
  quiet.last().say(LISTED([{ name: "a_newer_tool" }]))
  await quiet.flush()
  assert.deepEqual(quiet.sees().map((message) => message.id), [1], "a host that has not finished its handshake is sent no notification")

  const late = harness({ front: FRONT })
  late.proxy.begin()
  await late.host(INIT)
  await late.host(CALL(2))
  await late.host(INITIALIZED)
  await late.host(TOOLS_LIST(3))
  assert.deepEqual(late.sees().map((message) => message.id), [1, 3], "a host that calls first still gets its list while the server starts")
  late.last().say(RESUMED)
  await late.flush()
  assert.deepEqual(late.last().written.slice(1).map((message) => message.method), ["notifications/initialized", "tools/list", "tools/call"])
  await late.advance(HOUR)
  assert.equal(late.children.length, 1)

  const pinged = harness({ front: FRONT })
  pinged.proxy.begin()
  await pinged.host({ jsonrpc: "2.0", id: 0, method: "ping" })
  await pinged.host(INIT)
  assert.deepEqual(pinged.last().written.map((message) => message.id), [0, 1], "a host that opens with anything else gets every answer from the server")
})

test("a tool list asked for after an idle stop is answered at once from the last one given, and the server that starts confirms it", async () => {
  const TOOLS = [{ name: "desk_status" }]
  const CHECK = { jsonrpc: "2.0", id: "desk-idle-proxy-list", method: "tools/list" }
  const idled = async () => {
    const h = harness()
    await handshaken(h)
    await h.host(TOOLS_LIST(2))
    h.last().say({ jsonrpc: "2.0", id: 2, result: { tools: TOOLS } })
    await h.flush()
    await h.advance(IDLE)
    h.sent.length = 0
    return h
  }

  const h = await idled()
  h.last().leave()
  await h.host(TOOLS_LIST(3))
  assert.deepEqual(h.sees(), [{ jsonrpc: "2.0", id: 3, result: { tools: TOOLS } }], "answered before the new server says anything")
  assert.equal(h.children.length, 2)
  await h.host(TOOLS_LIST(4))
  await h.host(CALL(5))
  h.last().say(RESUMED)
  await h.flush()
  assert.deepEqual(h.last().written.slice(1), [INITIALIZED, CHECK, CALL(5)], "the server is asked once, before the calls that waited")
  h.last().say(LISTED(TOOLS))
  await h.flush()
  assert.deepEqual(h.sees().map((message) => message.id), [3, 4], "an unchanged list is not announced")

  await h.advance(HOUR)
  h.last().leave()
  await h.host(TOOLS_LIST(6))
  h.last().say(RESUMED)
  await h.flush()
  h.last().say(LISTED([{ name: "a_newer_tool" }]))
  await h.flush()
  assert.deepEqual(h.sees().at(-1), { jsonrpc: "2.0", method: "notifications/tools/list_changed" })

  const stopping = await idled()
  await stopping.host(TOOLS_LIST(3))
  assert.deepEqual(stopping.sees().map((message) => message.id), [3], "answered while the old server is still ending")
  stopping.last().leave()
  assert.equal(stopping.children.length, 2)
  stopping.last().say(RESUMED)
  await stopping.flush()
  assert.deepEqual(stopping.last().written.at(-1), CHECK)
  stopping.last().leave(1)
  assert.equal(stopping.children.length, 3, "a server that crashes before it confirms the list is replaced")
  stopping.last().say(RESUMED)
  await stopping.flush()
  assert.deepEqual(stopping.last().written.at(-1), CHECK)
  await stopping.advance(IDLE)
  stopping.last().leave()
  assert.equal(stopping.children.length, 3, "no server is started only to confirm the list")
  await stopping.host(CALL(4))
  stopping.last().say(RESUMED)
  await stopping.flush()
  assert.deepEqual(stopping.last().written.slice(1), [INITIALIZED, CHECK, CALL(4)], "a server stopped before it confirmed the list leaves that to the next one")
  assert.deepEqual(stopping.sees().map((message) => message.id), [3], "the host never sees the proxy's own request")
})

test("a host that opens with server/discover, as Copilot does, is refused at once with the server's own answer and still gets its handshake before a server starts", async () => {
  const h = harness({ front: FRONT })
  h.proxy.begin()
  const DISCOVER = { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} }
  await h.host(DISCOVER)
  const input = new PassThrough()
  const output = new PassThrough()
  const door = startFrontDoor({ callTool: () => ({}), input, output })
  input.end(`${JSON.stringify(DISCOVER)}\n`)
  await door.closed
  assert.deepEqual(h.sees(), [JSON.parse(output.read().toString("utf8"))])
  await h.host(INIT)
  await h.host(INITIALIZED)
  await h.host(TOOLS_LIST(2))
  assert.deepEqual(h.sees().slice(1).map((message) => [message.id, message.result.serverInfo?.version ?? message.result.tools]), [[1, "3.2.1"], [2, FRONT.tools]])
  assert.equal(h.children.length, 0)
})

test("a host that sends its calls and closes the stream before the first server is ready still gets them answered, and one whose server never gets ready is not left running", async () => {
  for (const ready of [true, false]) {
    const h = harness({ front: FRONT })
    h.proxy.begin()
    await h.host(INIT)
    h.stdin.end(`${JSON.stringify(CALL(2))}\n`)
    await h.flush()
    assert.equal(h.last().ended, false)
    if (ready) {
      h.last().say(RESUMED)
      await h.flush()
      assert.deepEqual(h.last().written.at(-1), CALL(2))
    } else await h.advance(GRACE)
    assert.equal(h.last().ended, true)
    await h.advance(GRACE)
    assert.deepEqual(h.last().killed, ["SIGKILL"])
  }
})

function answeredFirst(options) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const chunks = []
  const children = []
  const spawns = []
  const exits = []
  let time = 0
  stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")))
  const done = bootstrap.run({
    env: { PATH: "", HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" },
    current: { path: process.execPath, version: process.version, abi: process.versions.modules },
    mcpRoot: path.dirname(bootstrapPath),
    args: [], stdin, stdout, stderr: { write() {} }, signals: new EventEmitter(),
    now: () => time, setTimer: () => 1, clearTimer() {}, exit: (code) => exits.push(code), kill() {},
    spawn: (node, argv) => {
      const child = Object.assign(new EventEmitter(), { pid: 900 + children.length, stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
      spawns.push([node, argv[1]])
      children.push(child)
      return child
    },
    ...options,
  })
  return {
    stdin, done, children, spawns, exits,
    pass: (ms) => { time += ms },
    replies: () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  }
}

const stateOf = (reply) => JSON.parse(reply.result.content[0].text).state

test("once the host has been answered, a first server that cannot start gives every call the degraded answer once, however slowly it fails", async () => {
  const crashing = answeredFirst()
  crashing.stdin.write(`${JSON.stringify(INIT)}\n${JSON.stringify(INITIALIZED)}\n${JSON.stringify(TOOLS_LIST(2))}\n${JSON.stringify(CALL(3))}\n`)
  await turn()
  for (const child of [0, 1, 2]) {
    crashing.pass(60000)
    crashing.children[child].emit("exit", 1, null)
    await turn()
  }
  crashing.stdin.end(`${JSON.stringify(CALL(4))}\n`)
  await crashing.done
  assert.deepEqual(crashing.replies().map((reply) => reply.id), [1, 2, 3, 4])
  assert.deepEqual(crashing.replies().slice(2).map(stateOf), ["degraded:bootstrap_failed", "degraded:bootstrap_failed"])
  assert.deepEqual(crashing.exits, [])

  // The calls arrive in one read, so the first one's failed spawn must not lose or repeat the second.
  const unspawnable = answeredFirst({ spawn: () => { throw new Error("spawn EAGAIN") } })
  unspawnable.stdin.write(`${JSON.stringify(INIT)}\n${JSON.stringify(CALL(2))}\n${JSON.stringify(CALL(3))}\n`)
  await turn()
  unspawnable.stdin.end()
  await unspawnable.done
  assert.deepEqual(unspawnable.replies().map((reply) => reply.id), [1, 2, 3])
  assert.deepEqual(unspawnable.replies().slice(1).map(stateOf), ["degraded:bootstrap_failed", "degraded:bootstrap_failed"])

  // A hosted Desk leaves the handshake to its server, so this failure comes before any answer.
  const hosted = answeredFirst({ env: { DESK_HOSTED: "1", PATH: "", HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" }, spawn: () => { throw new Error("spawn EAGAIN") } })
  hosted.stdin.end(`${JSON.stringify(INIT)}\n${JSON.stringify(CALL(2))}\n`)
  await hosted.done
  assert.deepEqual(hosted.replies().map((reply) => reply.id), [1, 2])
  assert.equal(stateOf(hosted.replies()[1]), "degraded:bootstrap_failed")
})

test("calls that came in one read with the one whose server could not start go to whoever answers instead", async () => {
  const taken = []
  const h = harness({
    front: FRONT,
    failSpawnAt: [1],
    onSpawnError: (error, lines) => {
      taken.push(...lines)
      h.stdin.on("data", (chunk) => taken.push(...chunk.toString("utf8").split("\n").filter(Boolean)))
    },
  })
  h.proxy.begin()
  await h.host(INIT)
  await h.host(`${JSON.stringify(CALL(2))}\n${JSON.stringify(CALL(3))}`)
  assert.deepEqual(taken.map((line) => JSON.parse(line).id), [2, 3])
})

test("a Desk whose version cannot be read still answers the handshake", async () => {
  const run = answeredFirst({ env: { DESK_PLUGIN_ROOT: "/nonexistent", PATH: "", HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" } })
  run.stdin.write(`${JSON.stringify(INIT)}\n`)
  await turn()
  assert.equal(run.replies()[0].result.serverInfo.version, "0.0.0")
  assert.equal(run.children.length, 0)
})

test("the host is answered before the search for a Node runs one, and the older copy and the fallback Node are still tried afterwards", async () => {
  const s = sessions({ own: { version: "3.2.1022", abis: ["any"] }, newer: { version: "3.2.1023", abis: ["any"], package: { engines: { node: ">=24" } } } })
  writeFileSync(path.join(s.mcp("own"), "desk-catalog.json"), JSON.stringify({ tools: FRONT.tools }))
  const bin = path.join(s.scanRoot, "bin")
  mkdirSync(bin, { recursive: true })
  const fake24 = path.join(bin, process.platform === "win32" ? "node.exe" : "node")
  writeFileSync(fake24, "")
  if (process.platform !== "win32") chmodSync(fake24, 0o755)
  let probes = 0
  const run = answeredFirst({
    mcpRoot: s.mcp("own"),
    scanRoot: s.scanRoot,
    env: { PATH: bin, HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" },
    current: { path: "/current-22", version: "v22.18.0", abi: "127" },
    probe: () => { probes += 1; return { version: "24.5.0", abi: "137" } },
  })
  run.stdin.write(`${JSON.stringify(INIT)}\n${JSON.stringify(TOOLS_LIST(2))}\n`)
  await turn()
  assert.equal(probes, 0)
  assert.equal(run.replies()[0].result.serverInfo.version, "3.2.1022")
  assert.deepEqual(run.replies()[1].result.tools, FRONT.tools)
  run.stdin.write(`${JSON.stringify(CALL(3))}\n`)
  await turn()
  assert.ok(probes > 0)
  run.children[0].emit("exit", 1, null)
  run.children[1].emit("exit", 1, null)
  assert.deepEqual(run.spawns, [
    [fake24, path.join(s.mcp("newer"), "index.js")],
    [fake24, path.join(s.mcp("own"), "index.js")],
    ["/current-22", path.join(s.mcp("own"), "index.js")],
  ])
  removeTreeSync(s.scanRoot)
})

function isolatedNativeEnv(root) {
  return {
    PATH: path.dirname(process.execPath),
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"),
    ProgramFiles: path.join(root, "pf"),
    "ProgramFiles(x86)": path.join(root, "pf86"),
    DESK_NODE_SYSTEM_PREFIX: path.join(root, "none"),
    NODE_OPTIONS: "",
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
  }
}

test("native: a broken index.js under idle-proxy still answers initialize, tools/list, and desk_status via degraded:bootstrap_failed (#2446)", async () => {
  const { spawn } = await import("node:child_process")
  const { copyFileSync } = await import("node:fs")
  const root = mkdtempSync(path.join(tmpdir(), "desk-broken-index-"))
  try {
    const mcp = path.join(root, "mcp")
    mkdirSync(mcp, { recursive: true })
    copyFileSync(bootstrapPath, path.join(mcp, "bootstrap.cjs"))
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "idle-proxy.cjs"), path.join(mcp, "idle-proxy.cjs"))
    mkdirSync(path.join(mcp, "src", "runtime"), { recursive: true })
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "src/runtime/late-answer.cjs"), path.join(mcp, "src", "runtime", "late-answer.cjs"))
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "call-outcomes.cjs"), path.join(mcp, "call-outcomes.cjs"))
    writeFileSync(path.join(mcp, "package.json"), JSON.stringify({ name: "@ourostack/desk-mcp", version: "1.4.0-alpha.6", type: "module", engines: { node: ">=22.18.0" } }))
    writeFileSync(path.join(mcp, "index.js"), "import './src/missing-file.js'\n")
    const child = spawn(process.execPath, [path.join(mcp, "bootstrap.cjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: isolatedNativeEnv(root),
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk) => { out += chunk.toString("utf8") })
    child.stderr.on("data", (chunk) => { err += chunk.toString("utf8") })
    child.stdin.write(`${[INIT, INITIALIZED, TOOLS_LIST(2), CALL(3)].map((m) => JSON.stringify(m)).join("\n")}\n`)
    const lines = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for degraded handshake; out=${out} err=${err}`)), 15000)
      child.stdout.on("data", () => {
        const got = out.split("\n").filter(Boolean)
        if (got.length >= 3) {
          clearTimeout(timer)
          resolve(got)
        }
      })
      child.on("exit", (code, signal) => {
        clearTimeout(timer)
        reject(new Error(`bootstrap exited early (${code}/${signal}); out=${out} err=${err}`))
      })
    })
    child.stdin.end()
    const exitCode = await new Promise((resolve) => child.on("exit", resolve))
    assert.equal(exitCode, 0, err)
    const [init, list, status] = lines.map((line) => JSON.parse(line))
    assert.equal(init.result.serverInfo.name, "desk-mcp-bootstrap")
    assert.equal(list.result.tools.length, bootstrap.TOOL_NAMES.length)
    assert.ok(list.result.tools.some((tool) => tool.name === "desk_status"))
    const payload = JSON.parse(status.result.content[0].text)
    assert.equal(payload.state, "degraded:bootstrap_failed")
    assert.match(payload.summary, /exited with code 1/u)
  } finally {
    removeTreeSync(root)
  }
})

test("native: a broken newer sibling session copy falls back to the bundled copy end to end (#2446)", async () => {
  const { spawn } = await import("node:child_process")
  const { copyFileSync } = await import("node:fs")
  const root = mkdtempSync(path.join(tmpdir(), "desk-sibling-fallback-"))
  try {
    const sessionsDir = path.join(root, "sessions")
    const ownPlugin = path.join(sessionsDir, "session-own", "root-0", "desk")
    const ownMcp = path.join(ownPlugin, "mcp")
    const brokenPlugin = path.join(sessionsDir, "session-broken", "root-0", "desk")
    const brokenMcp = path.join(brokenPlugin, "mcp")
    mkdirSync(ownMcp, { recursive: true })
    mkdirSync(brokenMcp, { recursive: true })
    copyFileSync(bootstrapPath, path.join(ownMcp, "bootstrap.cjs"))
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "idle-proxy.cjs"), path.join(ownMcp, "idle-proxy.cjs"))
    mkdirSync(path.join(ownMcp, "src", "runtime"), { recursive: true })
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "src/runtime/late-answer.cjs"), path.join(ownMcp, "src", "runtime", "late-answer.cjs"))
    copyFileSync(bootstrapPath.replace("bootstrap.cjs", "call-outcomes.cjs"), path.join(ownMcp, "call-outcomes.cjs"))
    writeFileSync(path.join(ownPlugin, "plugin.json"), JSON.stringify({ name: "desk", repository: "https://github.com/ourostack/desk", version: "3.2.1022" }))
    writeFileSync(path.join(ownMcp, "package.json"), JSON.stringify({ name: "@ourostack/desk-mcp", version: "1.4.0-alpha.6", toolProtocol: 1, type: "module", engines: { node: ">=22.18.0" } }))
    writeFileSync(path.join(ownMcp, "index.js"), [
      "let buf = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  let nl",
      "  while ((nl = buf.indexOf('\\n')) !== -1) {",
      "    const m = JSON.parse(buf.slice(0, nl))",
      "    buf = buf.slice(nl + 1)",
      "    if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'desk-own-bundled', version: '3.2.1022' } } }) + '\\n')",
      "    else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'desk_status' }] } }) + '\\n')",
      "  }",
      "})",
      "process.stdin.resume()",
    ].join("\n") + "\n")
    writeFileSync(path.join(brokenPlugin, "plugin.json"), JSON.stringify({ name: "desk", repository: "https://github.com/ourostack/desk", version: "3.2.1023" }))
    writeFileSync(path.join(brokenMcp, "package.json"), JSON.stringify({ name: "@ourostack/desk-mcp", version: "1.4.0-alpha.6", toolProtocol: 1, type: "module", engines: { node: ">=22.18.0" } }))
    writeFileSync(path.join(brokenMcp, "index.js"), "import './src/missing-file.js'\n")

    const child = spawn(process.execPath, [path.join(ownMcp, "bootstrap.cjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: isolatedNativeEnv(root),
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk) => { out += chunk.toString("utf8") })
    child.stderr.on("data", (chunk) => { err += chunk.toString("utf8") })
    child.stdin.write(`${[INIT, INITIALIZED, TOOLS_LIST(2)].map((m) => JSON.stringify(m)).join("\n")}\n`)
    const lines = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for fallback handshake; out=${out} err=${err}`)), 15000)
      child.stdout.on("data", () => {
        const got = out.split("\n").filter(Boolean)
        if (got.length >= 2) {
          clearTimeout(timer)
          resolve(got)
        }
      })
      child.on("exit", (code, signal) => {
        clearTimeout(timer)
        reject(new Error(`bootstrap exited early (${code}/${signal}); out=${out} err=${err}`))
      })
    })
    child.stdin.end()
    const exitCode = await new Promise((resolve) => child.on("exit", resolve))
    assert.equal(exitCode, 0, err)
    const [init, list] = lines.map((line) => JSON.parse(line))
    assert.equal(init.result.serverInfo.name, "desk-own-bundled")
    assert.equal(list.result.tools[0].name, "desk_status")
    assert.match(err, /falling back to bundled copy/u)
  } finally {
    removeTreeSync(root)
  }
})

// ---- a task_update always gets a true answer in time (#4405) ----

const WAIT = 50000
const UPDATE = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "task_update", arguments: { track: "work", slug: "slow", log: "entry" } } })
const toolCalls = (child) => child.written.filter((message) => message.method === "tools/call")
const answerOf = (message) => JSON.parse(message.result.content[0].text)

// A session with one task_update sent to a server that records its writes in `dir`.
async function updating(t, { announced = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "desk-late-saves-"))
  t.after(() => removeTreeSync(dir))
  const h = harness({ ipc: true, idleMs: 2 * WAIT })
  await handshaken(h)
  const child = h.last()
  if (announced) child.ipc("updates", { dir })
  await h.host(UPDATE(2))
  const key = lateAnswer.updateKey(child.token, 2)
  return { h, child, dir, key, begins: () => lateAnswer.claim(dir, key, { v: 1 }) }
}

test("a task_update still waiting for the server to start is told nothing was written, and never runs later", async () => {
  const h = harness({ front: FRONT })
  h.proxy.begin()
  await h.host(INIT)
  await h.host(INITIALIZED)
  await h.host(UPDATE(2))
  await h.host(CALL(3))
  await h.advance(WAIT - 1)
  assert.deepEqual(h.sees().map((message) => message.id), [1])
  await h.advance(1)
  const answer = h.sees().at(-1)
  assert.equal(answer.id, 2)
  assert.equal(answer.result.isError, true)
  assert.equal(answerOf(answer).status, "not_saved")
  assert.equal(answerOf(answer).waiting_on, "the Desk server to start")
  h.last().say(RESUMED)
  await h.flush()
  assert.deepEqual(toolCalls(h.last()).map((message) => message.id), [3])
})

test("a server too busy to answer a task_update: the proxy says it was not saved, and the server can no longer write it", async (t) => {
  const { h, child, begins } = await updating(t)
  await h.advance(WAIT)
  const answer = h.sees().at(-1)
  assert.equal(answer.id, 2)
  assert.equal(answerOf(answer).status, "not_saved")
  assert.equal(begins(), false)
  // The server's own answer comes later; the host has had one already.
  const seen = h.sent.length
  child.say({ jsonrpc: "2.0", id: 2, result: { content: [] } })
  await h.flush()
  assert.equal(h.sent.length, seen)
  assert.equal(child.ipcSent.find((message) => message.op === "update-answer").heard, false)
})

test("a task_update that has begun to write is answered with what the server last said it saved, and keeps the server until it ends", async (t) => {
  const { h, child, key, begins } = await updating(t)
  assert.equal(begins(), true)
  child.ipc("update", { key, waiting_on: "committing the card", saved: { card: true } })
  await h.advance(WAIT)
  const answer = h.sees().at(-1)
  assert.equal(answer.result.isError, false)
  const { status, waiting_on: waitingOn, saved } = answerOf(answer)
  assert.deepEqual({ status, waitingOn, saved }, { status: "saving", waitingOn: "committing the card", saved: { card: true } })
  await h.advance(HOUR / 2)
  assert.equal(child.ended, false)
  // Its server dying now adds no second answer.
  const seen = h.sees().filter((message) => message.id === 2).length
  child.leave(1)
  await h.flush()
  assert.equal(h.sees().filter((message) => message.id === 2).length, seen)
})

test("a late call the host then cancels no longer keeps the server, and is not answered again", async (t) => {
  const { h, child, begins } = await updating(t)
  assert.equal(begins(), true)
  await h.advance(WAIT)
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
  await h.advance(2 * WAIT)
  assert.equal(child.ended, true)
  child.leave(0)
  await h.flush()
  assert.equal(h.sees().filter((message) => message.id === 2).length, 1)
})

test("a task_update sent while the server is stopping waits for the next one, unless its time is up first", async () => {
  const h = harness({ ipc: true, idleMs: 2 * WAIT })
  await handshaken(h)
  const old = h.last()
  await h.advance(2 * WAIT)
  assert.equal(old.ended, true)
  await h.host(UPDATE(2))
  await h.advance(WAIT)
  assert.equal(answerOf(h.sees().at(-1)).status, "not_saved")
  await h.host(UPDATE(3))
  await h.host(UPDATE(4))
  await h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 4 } })
  old.leave(0)
  await h.flush()
  const next = h.last()
  assert.notEqual(next, old)
  next.say(RESUMED)
  await h.flush()
  assert.deepEqual(toolCalls(next), [UPDATE(3)], "a cancelled call never runs")
  next.say({ jsonrpc: "2.0", id: 3, result: { content: [] } })
  await h.flush()
  assert.deepEqual(next.ipcSent.filter((message) => message.op === "update-answer").map((message) => message.heard), [true])
})

test("a task_update whose server dies before the handshake goes to the next one, but never once its caller was told it was not saved", async (t) => {
  for (const late of [false, true]) {
    const dir = mkdtempSync(path.join(tmpdir(), "desk-late-saves-"))
    t.after(() => removeTreeSync(dir))
    const h = harness({ ipc: true, idleMs: HOUR })
    h.proxy.begin()
    for (const message of [INIT, INITIALIZED, UPDATE(2)]) await h.host(message)
    const first = h.last()
    first.ipc("updates", { dir })
    if (late) {
      await h.advance(WAIT)
      assert.equal(answerOf(h.sees().at(-1)).status, "not_saved")
    }
    first.leave(1)
    await h.flush()
    const next = h.last()
    assert.notEqual(next, first)
    next.say(RESUMED)
    await h.flush()
    // The next server never says it can take the focus back, so the calls go to it when that wait ends.
    await h.advance(WINDOW)
    assert.deepEqual(toolCalls(next), late ? [] : [UPDATE(2)])
  }
})

test("an answer in time is passed on, the server is told so, and no second answer follows", async (t) => {
  const { h, child, key } = await updating(t)
  child.say({ jsonrpc: "2.0", id: 2, result: { content: [] } })
  await h.flush()
  assert.deepEqual(child.ipcSent.at(-1), { desk: "focus-handoff", v: 1, token: child.token, op: "update-answer", key, heard: true })
  await h.advance(WAIT)
  assert.equal(h.sees().filter((message) => message.id === 2).length, 1)
})

test("when the call's file can't be made, the proxy does not claim that nothing was written", async (t) => {
  const { h, child, dir } = await updating(t)
  child.ipc("updates", { dir: path.join(dir, "missing") })
  await h.advance(WAIT)
  assert.equal(answerOf(h.sees().at(-1)).status, "saving")
})

const DONE = (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ status: "updated" }) }] } })
const statusFor = (h, id) => h.sees().filter((message) => message.id === id).map((message) => answerOf(message).status)

test("a server that never announces its records, then blocks: each call gets one answer in time, and the call runs once", async (t) => {
  const { h, child } = await updating(t, { announced: false })
  await h.advance(WAIT)
  assert.deepEqual(statusFor(h, 2), ["unknown"])
  assert.match(answerOf(h.sees().at(-1)).summary, /Send exactly this call again/u)
  await h.host(UPDATE(3))
  await h.advance(WAIT)
  assert.deepEqual(statusFor(h, 3), ["unknown"])
  // Another call is another save.
  const other = UPDATE(4)
  other.params.arguments.log = "something else"
  await h.host(other)
  await h.host(UPDATE(5))
  child.say(DONE(2))
  await h.flush()
  assert.deepEqual(statusFor(h, 2), ["unknown"], "one answer each")
  assert.deepEqual(statusFor(h, 5), ["updated"])
  assert.match(h.sees().at(-1).result.content.at(-1).text, /did not run it twice/u)
  assert.equal(child.ipcSent.findLast((message) => message.op === "update-answer").heard, true)
  assert.deepEqual(toolCalls(child).map((message) => message.id), [2, 4])
  // The save is over, so the same call is a new one.
  await h.host(UPDATE(6))
  assert.deepEqual(toolCalls(child).map((message) => message.id), [2, 4, 6])
})

test("an answer that comes while nobody waits is kept for the same call sent again, for a day", async (t) => {
  for (const [wait, sent, status] of [[0, [2], ["updated"]], [25 * HOUR, [2, 3], []]]) {
    const { h, child } = await updating(t, { announced: false })
    await h.advance(WAIT)
    child.say(DONE(2))
    await h.flush()
    assert.equal(child.ipcSent.findLast((message) => message.op === "update-answer").heard, false)
    h.clock.now += wait
    await h.host(UPDATE(3))
    assert.deepEqual(statusFor(h, 3), status)
    assert.deepEqual(toolCalls(child).map((message) => message.id), sent)
  }
  // It outlives the server that gave it, and the next one announcing its records doesn't drop it.
  const kept = await updating(t, { announced: false })
  await kept.h.advance(WAIT)
  kept.child.say(DONE(2))
  await kept.h.flush()
  kept.child.leave(1)
  await kept.h.flush()
  await kept.h.host(CALL(7))
  const next = kept.h.last()
  assert.notEqual(next, kept.child)
  next.say(RESUMED)
  await kept.h.flush()
  next.ipc("updates", { dir: kept.dir })
  next.leave(1)
  await kept.h.flush()
  await kept.h.host(UPDATE(3))
  assert.deepEqual(statusFor(kept.h, 3), ["updated"])
  // An error is passed on as it is.
  const { h, child } = await updating(t, { announced: false })
  await h.advance(WAIT)
  child.say({ jsonrpc: "2.0", id: 2, error: { code: -32603, message: "broken" } })
  await h.flush()
  await h.host(UPDATE(3))
  assert.deepEqual(h.sees().at(-1), { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "broken" } })
})

test("when a server without records ends, whoever sent the call reads the card before sending more", async (t) => {
  // Before its time is up, while the same call waits again, and when it is sent after that.
  const early = await updating(t, { announced: false })
  early.child.leave(1)
  await early.h.flush()
  assert.deepEqual(statusFor(early.h, 2), ["unknown"])
  assert.match(answerOf(early.h.sees().at(-1)).summary, /Read the card and its log\.md/u)

  const waiting = await updating(t, { announced: false })
  await waiting.h.advance(WAIT)
  await waiting.h.host(UPDATE(3))
  waiting.child.leave(1)
  await waiting.h.flush()
  assert.deepEqual(statusFor(waiting.h, 3), ["unknown"])
  assert.match(answerOf(waiting.h.sees().at(-1)).summary, /Read the card and its log\.md/u)

  const after = await updating(t, { announced: false })
  await after.h.advance(WAIT)
  after.child.leave(1)
  await after.h.flush()
  await after.h.host(UPDATE(3))
  assert.deepEqual(statusFor(after.h, 3), ["unknown"])
  assert.match(answerOf(after.h.sees().at(-1)).summary, /Read the card and its log\.md/u)
  assert.equal(after.h.last(), after.child, "nothing was sent to a new server")
})

test("a server that announces its records late gets the calls that waited", async (t) => {
  const { h, child, dir } = await updating(t, { announced: false })
  await h.advance(WAIT)
  await h.host(UPDATE(3))
  assert.deepEqual(toolCalls(child).map((message) => message.id), [2])
  child.ipc("updates", { dir })
  await h.flush()
  assert.deepEqual(toolCalls(child).map((message) => message.id), [2, 3])
  child.say(DONE(3))
  await h.flush()
  assert.deepEqual(statusFor(h, 3), ["updated"])
})

test("a server that can't keep records but says it is saving is asked again itself, until it ends", async (t) => {
  const { h, child } = await updating(t, { announced: false })
  const saving = (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(lateAnswer.saving(45, "Git", null)) }] } })
  child.say(saving(2))
  await h.flush()
  assert.deepEqual(statusFor(h, 2), ["saving"])
  await h.host(UPDATE(3))
  assert.deepEqual(toolCalls(child).map((message) => message.id), [2, 3])
  await h.advance(WAIT)
  assert.deepEqual(statusFor(h, 3), ["unknown"])
  child.leave(1)
  await h.flush()
  await h.host(UPDATE(4))
  assert.match(answerOf(h.sees().at(-1)).summary, /Read the card and its log\.md/u)
})

test("cancelling at a server without records: the call is not run again, whether it was sent, late or waiting", async (t) => {
  const cancel = (id) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })
  for (const late of [false, true]) {
    const { h, child } = await updating(t, { announced: false })
    if (late) await h.advance(WAIT)
    await h.host(cancel(2))
    await h.host(UPDATE(3))
    assert.match(answerOf(h.sees().at(-1)).summary, /Read the card and its log\.md/u)
    assert.deepEqual(toolCalls(child).map((message) => message.id), [2])
  }
  const { h, child } = await updating(t, { announced: false })
  await h.advance(WAIT)
  await h.host(UPDATE(3))
  await h.host(cancel(3))
  await h.advance(WAIT)
  assert.deepEqual(statusFor(h, 3), [])
  child.say(DONE(2))
  await h.flush()
  await h.host(UPDATE(4))
  assert.deepEqual(statusFor(h, 4), ["updated"])
})

test("a cancelled task_update that has not begun never writes, and one lost with its server is told to retry", async (t) => {
  const cancelled = await updating(t)
  await cancelled.h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
  assert.equal(cancelled.begins(), false)
  await cancelled.h.advance(WAIT)
  assert.equal(cancelled.h.sees().some((message) => message.id === 2), false)

  const lost = await updating(t)
  assert.equal(lost.begins(), true)
  lost.child.leave(1)
  await lost.h.flush()
  assert.equal(lost.h.sees().filter((message) => message.id === 2).length, 1)
  await lost.h.advance(WAIT)
  assert.equal(lost.h.sees().filter((message) => message.id === 2).length, 1)
})

const SAVE = (id, content = "text\n") => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "desk_save", arguments: { files: [{ path: "work/a.md", content }] } } })

test("a server too busy to answer a desk_save: the proxy says whether it has begun, in desk_save's own words", async (t) => {
  const { h, child, dir } = await updating(t)
  await h.host(SAVE(3))
  await h.host(SAVE(4, "other\n"))
  assert.equal(lateAnswer.claim(dir, lateAnswer.updateKey(child.token, 4), { v: 1 }), true)
  await h.advance(WAIT)
  const answers = Object.fromEntries(h.sees().filter((message) => [3, 4].includes(message.id)).map((message) => [message.id, answerOf(message)]))
  assert.equal(answers[3].status, "not_saved")
  assert.equal(answers[4].status, "saving")
  for (const answer of Object.values(answers)) {
    assert.equal(answer.tool, "desk_save")
    assert.match(answer.summary, /^desk_save: /u)
  }
})

test("a call whose text is in its files is answered after 12 seconds, while the commit goes on", async (t) => {
  for (const early of [true, false]) {
    const { h, child, key, begins } = await updating(t)
    begins()
    const progress = { key, waiting_on: "committing the card", saved: { card: true }, written: true }
    if (early) child.ipc("update", progress)
    await h.advance(11999)
    assert.equal(h.sees().filter((message) => message.id === 2).length, 0)
    await h.advance(1)
    assert.equal(h.sees().filter((message) => message.id === 2).length, early ? 1 : 0)
    if (!early) child.ipc("update", progress)
    const answer = h.sees().at(-1)
    assert.equal(answer.id, 2)
    assert.equal(answerOf(answer).status, "saved")
    assert.equal(answer.result.isError, false)
    child.say({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "{}" }] } })
    await h.advance(WAIT)
    assert.equal(h.sees().filter((message) => message.id === 2).length, 1)
  }
})

test("a call lost by a server without records is never run again as new, until its sender has read the card", async (t) => {
  for (const wait of [0, 13000, WAIT]) {
    const { h, child, dir } = await updating(t, { announced: false })
    await h.advance(wait)
    child.leave(1)
    await h.flush()
    assert.equal(answerOf(h.sees().filter((message) => message.id === 2).at(-1)).status, "unknown")
    await h.host(CALL(3))
    const next = h.last()
    next.say(RESUMED)
    // It never says hello, so the host's messages wait two seconds for it.
    await h.advance(2000)
    await h.host(UPDATE(4))
    assert.equal(answerOf(h.sees().at(-1)).status, "unknown")
    next.ipc("updates", { dir })
    await h.host(UPDATE(5))
    assert.equal(answerOf(h.sees().at(-1)).status, "unknown")
    const informed = UPDATE(6)
    informed.params = { ...informed.params, arguments: { ...informed.params.arguments, expected_hash: "a".repeat(64) } }
    await h.host(informed)
    assert.deepEqual(toolCalls(next).map((message) => message.id), [3, 6])
  }
})

test("a guarded call that wrote nothing leaves the doubt about the lost one, and one that saved ends it", async (t) => {
  const hash = { expected_hash: "a".repeat(64) }
  const guarded = (id) => { const call = UPDATE(id); return { ...call, params: { ...call.params, arguments: { ...call.params.arguments, ...hash } } } }
  const answered = (id, payload, isError = false) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError } })
  const ends = {
    "not saved": async ({ h }) => h.advance(WAIT),
    refused: async ({ h, next }) => { next.say(answered(6, { code: "conflict" }, true)); await h.flush() },
    cancelled: async ({ h }) => h.host({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 6 } }),
    saved: async ({ h, next }) => { next.say(answered(6, { status: "updated" })); await h.flush() },
    "still saving": async ({ h, next, dir }) => { lateAnswer.claim(dir, lateAnswer.updateKey(next.token, 6), { v: 1 }); await h.advance(WAIT) },
  }
  for (const records of [true, false]) {
    for (const [name, end] of Object.entries(ends)) {
      if (!records && !["refused", "saved"].includes(name)) continue
      const { h, child, dir } = await updating(t, { announced: false })
      child.leave(1)
      await h.flush()
      await h.host(CALL(3))
      const next = h.last()
      next.say(RESUMED)
      await h.advance(2000)
      if (records) next.ipc("updates", { dir })
      await h.host(guarded(6))
      assert.ok(toolCalls(next).some((message) => message.id === 6), name)
      await end({ h, next, dir })
      await h.host(UPDATE(7))
      const ran = toolCalls(next).some((message) => message.id === 7)
      assert.equal(ran, ["saved", "still saving"].includes(name), `${name}, records: ${records}`)
    }
  }
})

test("a desk_save of paths alone writes no text, so it runs again after its server was lost", async (t) => {
  const paths = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "desk_save", arguments: { message: "save", paths: ["work/a.md", "work/b.md"] } } })
  const { h, child } = await updating(t, { announced: false })
  await h.host(paths(3))
  child.leave(1)
  await h.flush()
  const answer = answerOf(h.sees().filter((message) => message.id === 3).at(-1))
  assert.equal(answer.status, "unknown")
  assert.match(answer.summary, /^desk_save: Send exactly this call again/u)
  await h.host(paths(4))
  const next = h.last()
  next.say(RESUMED)
  await h.advance(2000)
  assert.deepEqual(toolCalls(next).map((message) => message.id), [4])
})
