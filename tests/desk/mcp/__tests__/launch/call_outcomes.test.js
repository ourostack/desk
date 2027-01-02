// How Desk's calls end, counted by the idle proxy, and the one public issue a run of failures files by itself (mcp/call-outcomes.cjs, #4647).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { PassThrough } from "node:stream"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { osEnv } from "../_os_env.js"
import { removeTreeSync } from "../_remove_tree.js"
import { bootstrapPath } from "./_mcp_handshake.js"
import { fileDeskProblem } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-file.js"
import { launchStampKey } from "../../../../../plugins/desk/mcp/src/factory/filer-launch.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { pushesHeld, setPushHold } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"

const require = createRequire(import.meta.url)
const mcpRoot = path.dirname(bootstrapPath)
const { runIdleProxy } = require(path.join(mcpRoot, "idle-proxy.cjs"))
const { MECHANISM, REASON } = require(path.join(mcpRoot, "call-outcomes.cjs"))
const START = Date.parse("2026-12-31T12:00:00Z")
const SESSION = "11111111-2222-4333-8444-555555555555"

const TURNED_AWAY = (state) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ status: "degraded", state, code: "admitting" }) }] })
const TIMED_OUT = "McpError: MCP error -32001: Request timed out"

/** A session on a computer whose Desk state is `base`: `call(tool, end)` sends one call and ends it. */
function session(base, { clock = { now: START }, env = {}, index = path.join(mcpRoot, "index.js"), spawnFails = false } = {}) {
  const stdin = new PassThrough()
  const launches = []
  const children = []
  let id = 0
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const fullEnv = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state"), COPILOT_AGENT_SESSION_ID: SESSION, ...env })
  const proxied = runIdleProxy({
    node: "/node", indexFile: index, args: [], idleMs: 0, env: fullEnv, stdin, stdout: { write() {} }, stderr: { write() {} },
    exit() {}, signals: new EventEmitter(), kill() {}, compact() {}, watchParent() {}, now: () => clock.now, setTimer: () => 1, clearTimer() {},
    onSpawnError() {},
    launchFiler: (...launch) => launches.push(launch),
    spawn: () => {
      if (spawnFails) throw new Error("no server")
      const child = Object.assign(new EventEmitter(), { pid: 1, stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new PassThrough(), kill() {} })
      children.push(child)
      return child
    },
  })
  const write = async (message) => { stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); await tick() }
  const say = async (message) => { children.at(-1).stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); await tick() }
  return {
    env: fullEnv, clock, launches, proxied, children, tick, write,
    async open() {
      await write({ id: "init", method: "initialize", params: {} })
      await say({ id: "init", result: {} })
    },
    async call(tool, end, waited = 10) {
      id += 1
      await write({ id, method: "tools/call", params: { name: tool, arguments: { query: "private words" } } })
      clock.now += waited
      if (end === "crash") {
        children.at(-1).emit("exit", 1, null)
        await tick()
      } else if (typeof end === "string") await write({ method: "notifications/cancelled", params: { requestId: id, reason: end } })
      else if (end !== undefined) await say({ id, result: end })
    },
    log: () => {
      const dir = path.join(resolveDeskStateDir({ env: fullEnv }), "call-outcomes")
      return existsSync(dir) ? readdirSync(dir).sort().flatMap((name) => readFileSync(path.join(dir, name), "utf8").trim().split("\n").map((line) => line.split(" ").slice(1, 3).join(" "))) : []
    },
  }
}

async function scratch(run) {
  const base = mkdtempSync(path.join(tmpdir(), "desk-calls-"))
  try {
    await run(base)
  } finally {
    removeTreeSync(base)
  }
}

const OK = { content: [{ type: "text", text: "{}" }] }

test("each call is counted once by how it ended, and losses to the start are told from ones after it", () => scratch(async (base) => {
  const s = session(base)
  await s.open()
  await s.call("desk_recall", TIMED_OUT)
  await s.call("desk_recall", TURNED_AWAY("admitting"))
  await s.call("desk_recall", TURNED_AWAY("ready"))
  await s.call("desk_recall", OK)
  await s.call("desk_recall", TIMED_OUT)
  await s.call("task_update", { isError: true, content: [{ type: "text", text: "not JSON" }] })
  await s.call("/Users/someone/secret", OK)
  await s.call("desk_save", "AbortError: This operation was aborted")
  await s.call("desk_save", "AbortError: This operation was aborted", 60_000)
  await s.call("note", "crash")
  await s.write({ method: "notifications/cancelled", params: { requestId: "not a tool call", reason: TIMED_OUT } })
  assert.deepEqual(s.log(), [
    "desk_recall timeout-starting", "desk_recall starting", "desk_recall busy", "desk_recall ok", "desk_recall timeout",
    "task_update ok", "other ok", "desk_save timeout", "note lost",
  ], "a call a person stopped at once is no failure, and a tool name that isn't one is not written down")
}))

test("early in the day, when yesterday has no calls to read, today's failures still start the filer", () => scratch(async (base) => {
  const s = session(base, { clock: { now: Date.parse("2026-12-31T02:00:00Z") } })
  await s.open()
  for (let i = 0; i < 40; i += 1) await s.call("desk_recall", TIMED_OUT)
  assert.equal(s.launches.length, 1)
}))

test("a save that ran out of time counts as a timeout, and one that says it is in does not", () => scratch(async (base) => {
  const s = session(base)
  await s.open()
  const says = (status, isError) => ({ isError, content: [{ type: "text", text: JSON.stringify({ status }) }] })
  await s.call("note", says("not_saved", true))
  await s.call("note", says("unknown", true))
  await s.call("note", says("saved", false))
  assert.deepEqual(s.log(), ["note timeout", "note timeout", "note ok"])
}))

test("a call a failed start never took is counted as lost", () => scratch(async (base) => {
  const s = session(base)
  await s.write({ id: 1, method: "tools/call", params: { name: "desk_recall" } })
  s.children[0].emit("error", new Error("ENOENT"))
  s.children[0].pid = undefined
  s.children[0].emit("error", new Error("ENOENT"))
  assert.deepEqual(s.log(), ["desk_recall lost"])
}))

test("failures of several sessions add up and start the filer once in six hours, with nothing private in what it is given", () => scratch(async (base) => {
  const clock = { now: START }
  const first = session(base, { clock })
  const second = session(base, { clock, env: { COPILOT_AGENT_SESSION_ID: "", CLAUDE_PROJECT_DIR: path.join(base, "project") } })
  await first.open()
  await second.open()
  for (let index = 0; index < 12; index += 1) await first.call("task_update", OK)
  for (let index = 0; index < 5; index += 1) await first.call("desk_recall", TIMED_OUT)
  for (let index = 0; index < 4; index += 1) await second.call("desk_recall", TURNED_AWAY("admitting"))
  assert.deepEqual([...first.launches, ...second.launches], [], "nine failures are not yet many")
  await second.call("made_up_by_someone", TIMED_OUT)
  assert.equal(second.launches.length, 1)
  const [node, args, env] = second.launches[0]
  assert.equal(node, "/node")
  assert.equal(args[0], path.join(mcpRoot, "scripts", "file-desk-problem.js"))
  assert.deepEqual(args.slice(1, 8), ["--mechanism", MECHANISM, "--reason", REASON, "--host", "claude", "--fix-attempt"])
  assert.match(args[8], /In the last 6 hours 10 of 22 calls failed: 4 turned away while Desk started, 1 timed out before Desk had answered any call, 5 timed out after Desk had started\. Failed calls by tool: desk_recall 9 of 9\./u)
  assert.doesNotMatch(args[8], /made_up|private words/u)
  assert.equal(env.DESK_PLUGIN_ROOT, path.dirname(mcpRoot))
  const stamp = path.join(resolveDeskStateDir({ env }), "filer-throttle", `${launchStampKey(MECHANISM, REASON)}.json`)
  assert.equal(JSON.parse(readFileSync(stamp, "utf8")).pending, true, "the filer's own record of a launch that hasn't ended")

  await first.call("desk_recall", TIMED_OUT)
  assert.equal(first.launches.length, 0, "the other session's filing counts for the whole computer")
  clock.now += 6 * 3_600_000
  await first.call("desk_recall", TIMED_OUT)
  assert.equal(first.launches.length, 0, "old failures no longer count")
  for (let index = 0; index < 9; index += 1) await first.call("desk_recall", TIMED_OUT)
  assert.equal(first.launches.length, 1)
}))

test("the report names the tool that fails most first, and no tools when only made-up ones failed", () => scratch(async (base) => {
  const s = session(base)
  await s.open()
  for (const [name, times] of [["desk_save", 3], ["desk_recall", 7]]) for (let index = 0; index < times; index += 1) await s.call(name, TIMED_OUT)
  assert.match(s.launches[0][1][8], /Failed calls by tool: desk_recall 7 of 7, desk_save 3 of 3\./u)
  s.clock.now += 7 * 3_600_000
  for (let index = 0; index < 10; index += 1) await s.call("made_up_by_someone", TIMED_OUT)
  assert.equal(s.launches.length, 2)
  assert.doesNotMatch(s.launches[1][1][8], /by tool|made_up/u)
}))

test("one tool that fails mostly is enough, however many other calls work; a third of failures is needed otherwise", () => scratch(async (base) => {
  const s = session(base)
  await s.open()
  for (let index = 0; index < 60; index += 1) await s.call("task_update", OK)
  for (let index = 0; index < 11; index += 1) await s.call("desk_search", OK)
  for (let index = 0; index < 10; index += 1) await s.call("desk_search", TIMED_OUT)
  assert.equal(s.launches.length, 0)
  await s.call("desk_search", TIMED_OUT)
  assert.equal(s.launches.length, 1)
}))

test("a session that sends nothing starts no filing, and leaves it to the next one", () => scratch(async (base) => {
  const held = session(base)
  await held.open()
  setPushHold(held.env, true)
  assert.equal(pushesHeld(held.env), true)
  for (let index = 0; index < 11; index += 1) await held.call("desk_recall", TIMED_OUT)
  assert.equal(held.launches.length, 0)
  const next = session(base, { clock: held.clock, env: { COPILOT_AGENT_SESSION_ID: "", CLAUDE_PROJECT_DIR: "" } })
  await next.open()
  await next.call("desk_recall", TIMED_OUT)
  assert.equal(next.launches[0][1][6], "unknown")
}))

test("a removed plugin copy claims no filing, and a state folder that can't be written never breaks a call", () => scratch(async (base) => {
  const gone = session(base, { index: path.join(base, "gone", "mcp", "index.js") })
  await gone.open()
  for (let index = 0; index < 11; index += 1) await gone.call("desk_recall", TIMED_OUT)
  assert.equal(gone.launches.length, 0)
  assert.equal(existsSync(path.join(resolveDeskStateDir({ env: gone.env }), "filer-throttle")), false)
  writeFileSync(path.join(base, "file"), "")
  const unwritable = session(base, { env: { XDG_STATE_HOME: path.join(base, "file") } })
  await unwritable.open()
  await unwritable.call("desk_recall", TIMED_OUT)
  assert.deepEqual(unwritable.launches, [])
}))

test("days older than eight are removed, and a line that can't be read is passed over", () => scratch(async (base) => {
  const s = session(base)
  const dir = path.join(resolveDeskStateDir({ env: s.env }), "call-outcomes")
  mkdirSync(dir, { recursive: true })
  for (const name of ["2026-12-01.log", "2026-12-23.log", "notes.txt"]) writeFileSync(path.join(dir, name), "")
  appendFileSync(path.join(dir, "2026-12-31.log"), `${START - 5} desk_recall lo\n${"x".repeat(40)}\n`.repeat(20))
  await s.open()
  for (let index = 0; index < 9; index += 1) await s.call("desk_recall", TIMED_OUT)
  assert.deepEqual(readdirSync(dir).sort(), ["2026-12-23.log", "2026-12-31.log", "notes.txt"])
  assert.equal(s.launches.length, 0)
}))

test("a made-up run of failures becomes an open public issue by itself, and comes back as a new one a week after that was fixed", () => scratch(async (base) => {
  const s = session(base)
  await s.open()
  for (let index = 0; index < 10; index += 1) await s.call("desk_recall", TIMED_OUT)
  const [, args, env] = s.launches[0]
  const issues = []
  const store = "ourostack/desk"
  const runner = async (call, options = {}) => {
    const ok = (body) => ({ code: 0, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "" })
    if (call[0] === "--version") return ok("gh version 2.80.0 (2026-01-01)\n")
    if (call[1] === "status") return ok("github.com\n  ✓ Logged in to github.com account someone (keyring)\n  - Active account: true\n  - Git operations protocol: https\n")
    if (call[1] === "token") return ok("made-up\n")
    const [method, route] = [call[2], call[7]]
    if (route === `repos/${store}`) return ok({ full_name: store, private: false, allow_forking: true, default_branch: "main", permissions: { push: true, pull: true } })
    if (route.startsWith(`repos/${store}/issues?`)) return ok(issues)
    if (route.includes("/comments")) return ok(method === "GET" ? [] : { id: 1 })
    const { title, body, labels } = JSON.parse(options.input)
    issues.push({ number: issues.length + 1, html_url: `https://github.com/${store}/issues/${issues.length + 1}`, title, body, labels: labels.map((name) => ({ name })), state: "open" })
    return ok(issues.at(-1))
  }
  const file = (at) => fileDeskProblem(env, { mechanism: args[2], rawText: args[4], host: args[6], fixAttempt: args[8], runner, now: () => at })
  assert.equal((await file(START)).result, "filed")
  assert.equal(issues[0].state, "open")
  assert.match(issues[0].body, /- Error: Many Desk calls on one computer got no answer/u)
  assert.match(issues[0].body, /10 of 10 calls failed/u)
  assert.ok(!issues[0].body.includes(base))
  assert.equal((await file(START + 1)).result, "known")

  const day = 86_400_000
  Object.assign(issues[0], { state: "closed", state_reason: "completed", closed_at: new Date(START).toISOString() })
  assert.equal((await file(START + 6 * day)).result, "known", "computers are still moving to the release that fixed it")
  issues[0].state_reason = "not_planned"
  assert.equal((await file(START + 8 * day)).result, "known")
  issues[0].state_reason = "completed"
  issues.push({ ...issues[0], number: 2, state_reason: "duplicate" })
  assert.deepEqual(await file(START + 8 * day), { result: "filed", url: `https://github.com/${store}/issues/3` })
}))
