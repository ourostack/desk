// The idle memory budget: a Desk MCP server that nobody has spoken to for a while holds under 100 MB (it was about 460 MB per hosted
// session on the Mac mini, 15 GB for 33 of them). The host's process stays, the server behind it leaves, and the next call brings it
// back with the answer unchanged. While it is in use, a session's memory does not grow with the desk: the search index is a file every
// session shares (a session on a 4,500-file desk held about 700 MB when each built its own in memory).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { bootstrapPath, isolatedEnv, makeIsolatedHome } from "../launch/_mcp_handshake.js"

const IDLE_MS = 1500
const IDLE_BUDGET_MB = 100
const HOT_CALL_BUDGET_MS = 1500
const TASKS = 300
// 40 MB of text. A session that built its own index in memory grew by about 150 MB on it at every start.
const LARGE = { tasks: 1000, repeat: 700 }
const FIRST_SEARCH_MB = 130
const LATER_SEARCH_MB = 60

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function syntheticDesk(desk, { tasks = TASKS, repeat = 20 } = {}) {
  const git = (...args) => spawnSync("git", ["-C", desk, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" })
  git("init", "-q")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  for (let task = 0; task < tasks; task += 1) {
    const folder = path.join(desk, "tasks", `t${String(task).padStart(4, "0")}`)
    mkdirSync(folder, { recursive: true })
    writeFileSync(path.join(folder, "README.md"), `# Task ${task}\n\n${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(repeat)}\n`)
  }
  git("add", "-A")
  git("commit", "-q", "-m", "synthetic desk")
}

// The coverage run instruments every Node it spawns, which adds the instrumenter's own heap; the budgets are for the real thing.
const instrumented = Object.keys(process.env).some((name) => name.startsWith("NYC_"))

/** Speaks MCP over a server's stdio. */
function client(server) {
  const waiting = new Map()
  let buffered = ""
  let stderr = ""
  server.stderr.on("data", (chunk) => { stderr += chunk })
  server.stdout.on("data", (chunk) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      try { const message = JSON.parse(line); waiting.get(message.id)?.(message) } catch { /* not a message */ }
    }
  })
  let nextId = 1
  return {
    request: (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}; stderr:\n${stderr}`)), 60000)
      waiting.set(id, (message) => { clearTimeout(timer); resolve(message) })
      server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    }),
    async close() {
      const closed = new Promise((resolve) => server.once("exit", resolve))
      server.stdin.end()
      const killer = setTimeout(() => server.kill("SIGKILL"), 10000)
      await closed
      clearTimeout(killer)
    },
  }
}

function rssMb(pid) {
  const out = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()
  return Number(out) / 1024
}

function childPids(pid) {
  return spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)
}

test("an idle Desk MCP server holds under 100 MB: its server process is released after the idle time and the next call brings it back", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const fixture = await makeIsolatedHome("desk-idle-memory-")
  syntheticDesk(fixture.desk)
  const proxy = spawn(process.execPath, [bootstrapPath, "--root", fixture.desk], {
    env: isolatedEnv(fixture, { DESK_MCP_IDLE_MS: String(IDLE_MS) }),
    stdio: ["pipe", "pipe", "pipe"],
  })
  const { request, close } = client(proxy)
  const status = () => request("tools/call", { name: "desk_status", arguments: {} })

  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "budget", version: "1" } })
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
    const first = await status()
    assert.ok(first.result, `the first call answers: ${JSON.stringify(first)}`)
    assert.equal(childPids(proxy.pid).length, 1, "the server runs while it is in use")

    for (let waited = 0; childPids(proxy.pid).length > 0 && waited < 30000; waited += 250) await sleep(250)
    assert.equal(childPids(proxy.pid).length, 0, "the server is released after the idle time")
    const idleMb = rssMb(proxy.pid)
    if (!instrumented) assert.ok(idleMb < IDLE_BUDGET_MB, `an idle session holds ${idleMb.toFixed(1)} MB, budget ${IDLE_BUDGET_MB} MB`)

    const resumed = await status()
    assert.deepEqual(Object.keys(resumed.result).sort(), Object.keys(first.result).sort(), "the call after the release gets the same kind of answer")
    const started = Date.now()
    await status()
    const hotMs = Date.now() - started
    assert.ok(hotMs < HOT_CALL_BUDGET_MS, `a call on a running server took ${hotMs} ms, budget ${HOT_CALL_BUDGET_MS} ms`)
  } finally {
    await close()
  }
})

test("an idle desk-web server holds under 100 MB: no browser stays open past the idle time and the process itself stays small", { skip: process.platform === "win32", timeout: 60000 }, async () => {
  const webFile = path.join(path.dirname(bootstrapPath), "web.cjs")
  const server = spawn(process.execPath, [webFile], { stdio: ["pipe", "pipe", "pipe"] })
  const { request, close } = client(server)
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "budget", version: "1" } })
    const listed = await request("tools/list")
    assert.ok(listed.result.tools.length > 0, "the tools are listed")
    await sleep(IDLE_MS)
    const idleMb = rssMb(server.pid)
    if (!instrumented) assert.ok(idleMb < IDLE_BUDGET_MB, `an idle desk-web holds ${idleMb.toFixed(1)} MB, budget ${IDLE_BUDGET_MB} MB`)
    assert.equal(childPids(server.pid).length, 0, "no browser or helper process is left running")
  } finally {
    await close()
  }
})

test("a session's search holds little of a large desk in memory, on the start that builds the index and on a later one", { skip: instrumented, timeout: 120000 }, async () => {
  const { desk } = await makeIsolatedHome("desk-large-memory-")
  syntheticDesk(desk, LARGE)
  const start = () => {
    const run = spawnSync(process.execPath, ["--max-semi-space-size=4", "--input-type=module", "-e", `
      const { createSearchEngine } = await import(${JSON.stringify(pathToFileURL(path.join(path.dirname(bootstrapPath), "src/search/engine.js")).href)})
      const before = process.memoryUsage.rss()
      const engine = createSearchEngine({ deskRoot: ${JSON.stringify(desk)}, semantic: "unsupported" })
      const { results } = await engine.lexical({ query: "lorem", limit: 1 })
      console.log(JSON.stringify({ found: results.length, mb: (process.memoryUsage.rss() - before) / 1024 / 1024 }))
      await engine.close()
    `], { encoding: "utf8", env: { ...process.env, DESK: desk } })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout)
  }
  for (const [which, budget] of [["the start that builds the index", FIRST_SEARCH_MB], ["a later start", LATER_SEARCH_MB]]) {
    const { found, mb } = start()
    assert.equal(found, 1)
    assert.ok(mb < budget, `${which} grew by ${mb.toFixed(0)} MB for search on a desk with 40 MB of text, budget ${budget} MB`)
  }
})
