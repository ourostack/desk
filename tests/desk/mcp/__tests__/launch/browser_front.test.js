// Desk's browser tools are on Desk's own MCP server, and their process starts on the first browser call (#4460).
//
// The spawned tests start Desk exactly as each host's shipped declaration does. The in-process ones hand browser-front.cjs its streams and a fake browser process.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import { removeTreeSync } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { bootstrapPath, isolatedEnv, makeIsolatedHome, mcpRoot } from "./_mcp_handshake.js"
import { openSession } from "./_mcp_session.js"

const require = createRequire(import.meta.url)
const { browserFront, browserLaunch, relayDebugging } = require(path.join(mcpRoot, "browser-front.cjs"))
const bootstrap = require(bootstrapPath)
const pluginRoot = path.dirname(mcpRoot)
const readServers = (file) => JSON.parse(readFileSync(path.join(pluginRoot, file), "utf8")).mcpServers
const HOSTS = {
  "Claude Code": { args: readServers(".mcp.claude-codex.json").desk.args, env: { DESK_PLUGIN_ROOT: pluginRoot } },
  "Copilot CLI": { args: readServers(".mcp.copilot.json").desk.args.map((arg) => arg.replace("${COPILOT_PLUGIN_ROOT}", pluginRoot)), env: {} },
}
const BROWSER_TOOLS = ["browser_command", "browser_context"]
const CLOSE_UNKNOWN = { name: "browser_context", arguments: { action: "close", contextId: "none" } }
const posixOnly = process.platform === "win32" ? "reads the process table with pgrep and ps" : false
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The pids of the browser processes (web.cjs) this process started. */
function browserPids(pid) {
  return spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)
    .filter((child) => /[\\/]web\.cjs/u.test(spawnSync("ps", ["-o", "command=", "-p", child], { encoding: "utf8" }).stdout))
}

async function openDesk(host, extra = {}) {
  const fixture = await makeIsolatedHome("desk-browser-front-")
  const env = isolatedEnv(fixture, { ...host.env, DESK_BROWSER_STATE_DIR: path.join(fixture.home, "browser"), ...extra })
  return openSession({ command: process.execPath, args: host.args, cwd: fixture.root, env })
}

const namesOf = (session) => session.tools.result.tools.map((tool) => tool.name)

for (const [name, host] of Object.entries(HOSTS)) {
  test(`${name}: the browser tools are listed at startup, no browser process runs until one is called, and that first call answers`, { skip: posixOnly, timeout: 90000 }, async () => {
    const session = await openDesk(host)
    try {
      for (const tool of BROWSER_TOOLS) assert.equal(namesOf(session).filter((listed) => listed === tool).length, 1, tool)
      assert.ok(namesOf(session).includes("desk_status"))
      await session.call("desk_status")
      assert.deepEqual(browserPids(session.child.pid), [], "a session that opened no browser has no process for one")

      const first = await session.request("tools/call", CLOSE_UNKNOWN)
      assert.equal(first.result.structuredContent.code, "browser_failure", "the browser's own answer")
      assert.equal(browserPids(session.child.pid).length, 1)
      await session.request("tools/call", CLOSE_UNKNOWN)
      assert.equal(browserPids(session.child.pid).length, 1, "later calls use the same process")
    } finally {
      await session.close()
    }
  })
}

function stoppedBrowser(response) {
  assert.equal(response.result?.isError, true, JSON.stringify(response))
  assert.equal(response.result.structuredContent, undefined, JSON.stringify(response))
  // Windows reports a killed subprocess as exit code 1 rather than a signal.
  const ended = process.platform === "win32" ? "signal SIGKILL|exit code 1|exit code 23" : "signal SIGKILL|exit code 23"
  assert.match(response.result.content?.[0]?.text ?? "", new RegExp(`^Desk's browser process stopped \\((?:${ended})\\).*Open one again with browser_context`, "u"))
}

async function closeAfterExit(request) {
  let response = await request()
  if (response.result?.structuredContent === undefined) {
    stoppedBrowser(response)
    // Only this close of a nonexistent context is safe to repeat, not an arbitrary browser action.
    response = await request()
  }
  assert.equal(response.result?.structuredContent?.code, "browser_failure", JSON.stringify(response))
  return response
}

async function waitForExit(pid) {
  for (let waited = 0; waited < 10000; waited += 50) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === "ESRCH") return
      throw error
    }
    await sleep(50)
  }
  assert.fail(`fixture process ${pid} did not exit`)
}

test("stopping an idle Desk server leaves the browser process alone, and a killed one is replaced without replaying an action", { timeout: 90000 }, async (t) => {
  const fixture = await makeIsolatedHome("desk-browser-exit-")
  const root = path.join(fixture.root, "plugin", "mcp")
  mkdirSync(root, { recursive: true })
  const receipt = path.join(fixture.home, "actions.jsonl")
  const catalog = JSON.parse(readFileSync(path.join(mcpRoot, "desk-catalog.json"), "utf8"))
  const files = {
    "package.json": JSON.stringify({ version: "1.0.0", toolProtocol: 1, engines: { node: ">=18" } }),
    "desk-catalog.json": JSON.stringify(catalog),
    "web-catalog.json": readFileSync(path.join(mcpRoot, "web-catalog.json"), "utf8"),
    // Neither fixture can open a browser. Both report their own identity over the real MCP streams.
    "index.js": `
      const readline = require("node:readline");
      const fs = require("node:fs");
      const tools = ${JSON.stringify(catalog.tools)};
      const browser = false;
      ${fixtureResponder()}
    `,
    "web.cjs": `
      const readline = require("node:readline");
      const fs = require("node:fs");
      const browser = true;
      ${fixtureResponder()}
    `,
  }
  for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(root, name), contents)
  writeFileSync(path.join(root, "..", "plugin.json"), JSON.stringify({ name: "desk", version: "1.0.0" }))
  t.diagnostic(`owned disposable profile: ${fixture.root}; files: ${Object.keys(files).map((name) => path.join(root, name)).join(", ")}, ${path.join(root, "..", "plugin.json")}, ${receipt}`)
  const session = await openSession({
    command: process.execPath,
    args: ["-e", `require(${JSON.stringify(bootstrapPath)}).run({mcpRoot:${JSON.stringify(root)}})`],
    cwd: fixture.root,
    env: isolatedEnv(fixture, { DESK_MCP_IDLE_MS: "100", DESK_TEST_BROWSER_RECEIPT: receipt }),
  })
  try {
    const status = () => session.request("tools/call", { name: "desk_status", arguments: {} })
    const close = () => session.request("tools/call", CLOSE_UNKNOWN)
    const firstServer = (await status()).result.structuredContent
    const firstBrowser = (await close()).result.structuredContent
    assert.equal(firstServer.parentPid, session.child.pid)
    assert.equal(firstBrowser.parentPid, session.child.pid)
    assert.ok(Number.isSafeInteger(firstBrowser.pid) && firstBrowser.pid > 0)
    await waitForExit(firstServer.pid)
    const nextServer = (await status()).result.structuredContent
    assert.notEqual(nextServer.pid, firstServer.pid, "the idle server really restarted")
    assert.equal((await close()).result.structuredContent.pid, firstBrowser.pid, "its browser survived")

    process.kill(firstBrowser.pid, "SIGKILL")
    await waitForExit(firstBrowser.pid)
    const replacement = (await closeAfterExit(close)).result.structuredContent
    assert.notEqual(replacement.pid, firstBrowser.pid)
    assert.equal(replacement.parentPid, session.child.pid)

    const lost = await session.request("tools/call", { name: "browser_command", arguments: { action: "die" } })
    stoppedBrowser(lost)
    const lastAnswer = await close()
    assert.equal(lastAnswer.result?.isError, true, JSON.stringify(lastAnswer))
    const last = lastAnswer.result.structuredContent
    assert.equal(last?.code, "browser_failure", JSON.stringify(lastAnswer))
    assert.equal(last.parentPid, session.child.pid)
    assert.ok(Number.isSafeInteger(last.pid) && last.pid > 0)
    assert.notEqual(last.pid, replacement.pid)
    const actions = readFileSync(receipt, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(actions, [{ id: lost.id, pid: replacement.pid }], "an executed action with no answer was never replayed")
    t.diagnostic(JSON.stringify({ firstServer, nextServer, firstBrowser, replacement, lost, last, actions }))
  } finally {
    await session.close()
  }
})

function fixtureResponder() {
  return `
    const input = readline.createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined) return;
      if (browser && message.params.arguments.action === "die") {
        fs.appendFileSync(process.env.DESK_TEST_BROWSER_RECEIPT, JSON.stringify({ id: message.id, pid: process.pid }) + "\\n");
        process.exit(23);
      }
      const identity = { pid: process.pid, parentPid: process.ppid };
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk-mcp", version: "1.0.0" } }
        : message.method === "tools/list" ? { tools }
        : { content: [{ type: "text", text: JSON.stringify(identity) }], structuredContent: { ...identity, ...(browser ? { code: "browser_failure" } : {}) }, isError: browser };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    });
    input.on("close", () => process.exit(0));
  `
}

test("with the idle stop off, the browser tools are there too and closing the session ends their process", { skip: posixOnly, timeout: 90000 }, async () => {
  const session = await openDesk(HOSTS["Copilot CLI"], { DESK_MCP_IDLE_MS: "0" })
  let browser
  try {
    for (const tool of BROWSER_TOOLS) assert.ok(namesOf(session).includes(tool), tool)
    await session.request("tools/call", CLOSE_UNKNOWN)
    browser = Number(browserPids(session.child.pid)[0])
  } finally {
    await session.close()
  }
  const running = () => { try { process.kill(browser, 0); return true } catch { return false } }
  for (let waited = 0; running() && waited < 10000; waited += 50) await sleep(50)
  assert.equal(running(), false)
})

// ---- in process ----

const line = (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`
const tick = () => new Promise((resolve) => setImmediate(resolve))
const TOOLS = [{ name: "browser_context" }, { name: "browser_command" }]

function fakeBrowser({ pid = 77 } = {}) {
  const child = Object.assign(new EventEmitter(), { pid, stdin: new PassThrough(), stdout: new PassThrough(), received: "" })
  child.stdin.on("data", (chunk) => { child.received += chunk })
  return child
}

/** A front with a host on one side and a reader in Desk's place on the other. */
function front({ children = [fakeBrowser()], stdout = new PassThrough(), ...options } = {}) {
  const stdin = new PassThrough()
  const state = { stdin, stdout, toHost: "", toDesk: "", deskEnded: false, errors: "", launched: 0, timers: [] }
  stdout.on("data", (chunk) => { state.toHost += chunk })
  const made = browserFront({
    stdin, stdout, tools: TOOLS,
    stderr: { write: (text) => { state.errors += text } },
    launch: () => {
      const child = children[state.launched++]
      if (child instanceof Error) throw child
      return child
    },
    setTimer: (run) => { state.timers.push(run); return run },
    debugging: () => [],
    clearTimer: (timer) => { state.timers = state.timers.filter((each) => each !== timer) },
    ...options,
  })
  made.input.on("data", (chunk) => { state.toDesk += chunk })
  made.input.on("end", () => { state.deskEnded = true })
  state.answers = () => state.toHost.split("\n").filter(Boolean).map((text) => JSON.parse(text))
  return Object.assign(state, made)
}

const browserCall = (id) => line({ id, method: "tools/call", params: { name: "browser_command", arguments: {} } })

for (const closeFirst of [true, false]) {
  test(`a call before exit is observed is not replayed, with ${closeFirst ? "close" : "the last-lines limit"} settling it`, async () => {
    const [first, second] = [fakeBrowser(), fakeBrowser({ pid: 78 })]
    const f = front({ children: [first, second] })
    f.stdin.write(browserCall("possibly-executed"))
    await tick()
    first.stdin.emit("error", new Error("EPIPE"))
    assert.equal(f.launched, 1, "a failed write is not permission to replay")
    first.emit("exit", null, "SIGKILL")
    const requests = []
    const recovered = closeAfterExit(async () => {
      if (requests.length === 0) {
        if (closeFirst) first.emit("close")
        else f.timers[0]()
        await tick()
        requests.push("lost")
        return f.answers()[0]
      }
      f.stdin.write(line({ id: "recovery", method: "tools/call", params: CLOSE_UNKNOWN }))
      await tick()
      requests.push("recovery")
      second.stdout.write(line({ id: "recovery", result: { structuredContent: { code: "browser_failure" } } }))
      await tick()
      return f.answers()[1]
    })
    await recovered
    first.emit("close")
    assert.equal(first.received, browserCall("possibly-executed"))
    assert.equal(second.received, line({ id: "recovery", method: "tools/call", params: CLOSE_UNKNOWN }))
    assert.equal(f.answers().length, 2, "late close never answers twice")
    f.stdin.end()
    await tick(); await tick()
    assert.equal(f.deskEnded, true, "both pending calls settled")
  })
}

test("a close after an observed exit needs no extra call, and an unrelated error is not retried", async () => {
  let calls = 0
  await closeAfterExit(async () => {
    calls += 1
    return { result: { structuredContent: { code: "browser_failure" } } }
  })
  assert.equal(calls, 1)
  calls = 0
  await assert.rejects(closeAfterExit(async () => {
    calls += 1
    return { result: { isError: true, content: [{ type: "text", text: "an unrelated failure" }] } }
  }), assert.AssertionError)
  assert.equal(calls, 1)
})

test("only browser calls leave the host's stream; every other line reaches Desk byte for byte", async () => {
  const child = fakeBrowser()
  const f = front({ children: [child] })
  const others = `{ "jsonrpc":"2.0",  "id":1,"method":"initialize" }\n${line({ id: 2, method: "tools/call", params: { name: "note", arguments: { text: "browser_command — ünïcode" } } })}{"browser_ not json\n${line({ method: "notifications/cancelled", params: { requestId: 2 } })}`
  f.stdin.write(others.slice(0, 70))
  f.stdin.write(others.slice(70) + browserCall("a"))
  f.stdin.write(line({ method: "notifications/cancelled", params: { requestId: "a" } }) + line({ id: 3, method: "ping" }))
  await tick()
  assert.equal(f.toDesk, others + line({ id: 3, method: "ping" }), "a cancelled browser call is not Desk's either")
  assert.equal(child.received, browserCall("a"))
  child.stdout.write(`noise\n${line({ id: "a", result: { content: [] } })}${line({ method: "notifications/message", params: {} })}`)
  await tick()
  assert.deepEqual(f.answers(), [{ jsonrpc: "2.0", id: "a", result: { content: [] } }, { jsonrpc: "2.0", method: "notifications/message", params: {} }])
})

test("the browser tools are added once to each tools/list answer and to nothing else", async () => {
  const f = front()
  f.stdin.write(line({ id: 1, method: "tools/list" }) + line({ id: 2, method: "tools/list" }) + line({ id: 3, method: "tools/list" }))
  await tick()
  f.output.write("not json\n")
  assert.equal(f.toHost, "not json\n", "a line that is no message goes through as it is")
  f.toHost = ""
  const error = line({ id: 3, error: { code: -32601, message: "no" } })
  f.output.write(line({ id: 9, result: { tools: [] } }) + line({ id: 1, method: "sampling/createMessage" }) + error)
  const answer = line({ id: 1, result: { tools: [{ name: "note" }] } })
  f.output.write(answer.slice(0, 20))
  f.output.write(answer.slice(20))
  f.output.write(line({ id: 2, result: { tools: [{ name: "note" }, { name: "browser_context" }] } }))
  await tick()
  const [other, request, refused, first, second] = f.answers()
  assert.deepEqual(other.result.tools, [])
  assert.equal(request.method, "sampling/createMessage")
  assert.equal(refused.error.message, "no")
  assert.deepEqual(first.result.tools.map((tool) => tool.name), ["note", "browser_context", "browser_command"])
  assert.deepEqual(second.result.tools.map((tool) => tool.name), ["note", "browser_context", "browser_command"])
})

test("a browser process that ends answers its waiting calls with what to do, and the next call starts another", async () => {
  const [first, second] = [fakeBrowser(), fakeBrowser()]
  const f = front({ children: [first, second] })
  f.stdin.write(browserCall(1) + browserCall(2))
  await tick()
  first.stdout.write(line({ id: 1, result: { content: [] } }))
  first.stdin.emit("error", new Error("EPIPE"))
  first.emit("exit", null, "SIGKILL")
  f.stdin.write(browserCall(3))
  await tick()
  assert.equal(second.received, browserCall(3))
  assert.deepEqual(f.answers().map((answer) => answer.id), [1], "its last lines can still arrive")
  first.emit("close")
  assert.equal(f.timers.length, 0)
  await tick()
  const lost = f.answers()[1]
  assert.equal(lost.id, 2)
  assert.equal(lost.result.isError, true)
  assert.match(lost.result.content[0].text, /signal SIGKILL.*Open one again with browser_context/u)

  // A browser it left behind can hold its output open: the wait for its last lines ends by itself.
  second.emit("exit", 1, null)
  f.timers[0]()
  await tick()
  assert.match(f.answers()[2].result.content[0].text, /exit code 1/u)
  second.emit("close")
  assert.equal(f.answers().length, 3, "its output closing later answers nothing twice")
})

test("a browser process that cannot start is answered, and Desk keeps running", async () => {
  const unstarted = Object.assign(fakeBrowser(), { pid: undefined })
  const withoutStreams = Object.assign(new EventEmitter(), { pid: undefined })
  const working = fakeBrowser()
  const f = front({ children: [new Error("EACCES"), withoutStreams, unstarted, working] })
  f.stdin.write(browserCall(1) + browserCall(2))
  withoutStreams.emit("error", new Error("EMFILE"))
  f.stdin.write(browserCall(3))
  await tick()
  unstarted.emit("error", new Error("ENOENT"))
  f.stdin.write(browserCall(4))
  await tick()
  unstarted.emit("exit", -2, null)
  f.stdin.write(browserCall(5))
  await tick()
  assert.equal(working.received, browserCall(4) + browserCall(5), "the end of one that never ran leaves the running one in use")
  assert.deepEqual(f.answers().map((answer) => [answer.id, answer.result.isError]), [[1, true], [2, true], [3, true]])
  for (const answer of f.answers()) assert.match(answer.result.content[0].text, /no browser opened\. Make the same call again/u)
  assert.match(f.errors, /EACCES[\s\S]*ENOENT/u)
  working.emit("error", "kill failed")
  assert.equal(f.answers().length, 3, "an error of a running process is not its end")
})

test("when the host leaves, Desk ends once the browser's last answers are out, or after the limit", async () => {
  const idle = front()
  idle.stdin.end("last")
  await tick(); await tick()
  assert.equal(idle.deskEnded, true)
  assert.equal(idle.toDesk, "last")

  const child0 = fakeBrowser()
  const unfinished = front({ children: [child0] })
  unfinished.stdin.end(browserCall(1).trimEnd())
  await tick(); await tick()
  assert.equal(child0.received, browserCall(1), "a last line without its newline is still a browser call")
  child0.stdout.write(line({ id: 1, result: {} }))
  await tick(); await tick()
  assert.deepEqual([unfinished.answers().length, unfinished.toDesk, unfinished.deskEnded], [1, "", true])

  const child = fakeBrowser()
  const busy = front({ children: [child] })
  busy.stdin.end(browserCall(1))
  await tick(); await tick()
  assert.equal(child.stdin.writableEnded, true, "the browser process is told to finish")
  assert.equal(busy.deskEnded, false)
  child.stdout.write(line({ id: 1, result: {} }))
  await tick(); await tick()
  assert.equal(busy.deskEnded, true)
  assert.equal(busy.answers().length, 1)

  const late = fakeBrowser()
  const slow = front({ children: [late] })
  slow.stdin.end(browserCall(1))
  await tick(); await tick()
  slow.timers[0]()
  late.stdout.write(line({ id: 1, result: {} }))
  await tick(); await tick()
  assert.equal(slow.deskEnded, true)
})

test("the browser process hears what debugging Desk's own process runs with, and hears it again only when that changes", async () => {
  const child = fakeBrowser()
  let on = ["--require"]
  const f = front({ children: [child], debugging: () => on })
  const told = () => child.received.split("\n").filter(Boolean).map((text) => JSON.parse(text)).filter((message) => message.id === undefined)
  f.stdin.write(browserCall(1) + browserCall(2))
  await tick()
  assert.equal(JSON.parse(child.received.split("\n")[0]).method, "notifications/desk/relay", "before the call it matters to")
  on = []
  f.stdin.write(browserCall(3))
  await tick()
  assert.deepEqual(told().map((message) => message.params.debugging), [["--require"], []])
})

test("debugging is named without its value, and the way a host starts Desk is not debugging", () => {
  const names = (...args) => JSON.parse(spawnSync(process.execPath, [...args, "-e", `console.log(JSON.stringify(require(${JSON.stringify(path.join(mcpRoot, "browser-front.cjs"))}).relayDebugging()))`], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } }).stdout)
  assert.deepEqual(names(), [])
  assert.deepEqual(names("--trace-warnings", "--title=SECRET"), ["--trace-warnings", "--title"])
  assert.ok(names("--inspect=127.0.0.1:0").includes("an attached Node inspector"))
  assert.ok(Array.isArray(relayDebugging()))
})

test("Desk hears when the host's output is full and when what it wrote has left", async () => {
  const stdout = Object.assign(new EventEmitter(), { write: (text, written) => { written?.(); return false } })
  const f = front({ stdout })
  assert.equal(f.output.write("part of a line"), true)
  let left = false
  assert.equal(f.output.write("\n", () => { left = true }), false)
  assert.equal(left, true)
})

test("a host whose input or output fails ends Desk and the browser process", async () => {
  const child = fakeBrowser()
  const f = front({ children: [child] })
  const seen = []
  f.input.on("error", (error) => seen.push(error.message))
  const onOutput = (error) => seen.push(error.message)
  f.output.on("error", onOutput)
  f.stdin.write(browserCall(1))
  await tick()
  f.stdin.emit("error", new Error("in"))
  f.stdout.emit("error", new Error("out"))
  f.output.removeListener("error", onOutput)
  assert.equal(f.stdout.listenerCount("error"), 0)
  assert.deepEqual(seen, ["in", "out"])
  assert.equal(child.stdin.writableEnded, true)
  assert.equal(f.output.destroyed, false)

  const unused = front()
  unused.input.on("error", (error) => seen.push(error.message))
  unused.stdin.emit("error", new Error("in, with no browser"))
  assert.deepEqual([seen.at(-1), unused.launched], ["in, with no browser", 0])
  f.stdout.destroy()
  assert.equal(f.output.destroyed, true)
})

test("the browser process keeps the host's folder and Node while they exist", async () => {
  const root = await mkTempRoot("desk-browser-launch-")
  const kept = browserLaunch({ mcpRoot, node: process.execPath, cwd: root, env: { A: "1" } })
  assert.deepEqual([kept.command, kept.args, kept.options.cwd, kept.options.env], [process.execPath, [path.join(mcpRoot, "web.cjs")], root, { A: "1" }])
  for (const cwd of [path.join(root, "gone"), null]) {
    const gone = browserLaunch({ mcpRoot, node: path.join(root, "no-node"), cwd, env: { DESK_PLUGIN_ROOT: "/removed" } })
    assert.deepEqual([gone.command, gone.options.cwd, gone.options.env], ["node", path.parse(mcpRoot).root, { DESK_PLUGIN_ROOT: pluginRoot }])
  }
})

test("a hosted Desk offers no browser, and a removed copy opens it from the newest installed one", async () => {
  const cache = await mkTempRoot("desk-browser-copies-")
  const copy = (version) => {
    const folder = path.join(cache, version)
    mkdirSync(path.join(folder, "mcp"), { recursive: true })
    writeFileSync(path.join(folder, "plugin.json"), JSON.stringify({ name: "desk", repository: "r", version }))
    writeFileSync(path.join(folder, "mcp", "package.json"), JSON.stringify({ version, toolProtocol: 1, engines: { node: ">=18" } }))
    for (const file of ["index.js", "web.cjs"]) writeFileSync(path.join(folder, "mcp", file), "")
    cpSync(path.join(mcpRoot, "web-catalog.json"), path.join(folder, "mcp", "web-catalog.json"))
    return folder
  }
  const started = copy("1.0.0")
  const newer = copy("1.1.0")
  const home = await mkTempRoot("desk-browser-home-")
  const chosen = path.join(home, ".nvm", "versions", "node", "v22.18.0", "bin", "node")
  mkdirSync(path.dirname(chosen), { recursive: true })
  writeFileSync(chosen, "", { mode: 0o755 })
  const run = (env, options) => {
    const stdin = new PassThrough()
    const spawned = []
    bootstrap.run({
      env: { PATH: "", DESK_MCP_IDLE_MS: "0", ...env }, args: [], mcpRoot: path.join(started, "mcp"), stdin, stdout: new PassThrough(), stderr: { write() {} },
      importIndex: (file, args, streams) => { streams.input.on("data", () => {}); return new Promise(() => {}) },
      // Desk's own server may run in another installed Node; only the browser's process counts here.
      spawn: (command, args) => { if (args[0].endsWith("web.cjs")) spawned.push(args[0]); return fakeBrowser() },
      ...options,
    })
    return { stdin, spawned }
  }
  const hosted = run({ DESK_HOSTED: "1" })
  const alone = run({}, { scanRoot: await mkTempRoot("desk-browser-no-copies-") })
  const local = run({})
  const old = run({}, { current: { path: path.join(home, "old-node"), version: "v16.20.2", abi: "93" }, homeDir: home, systemPrefix: home, platform: "linux", arch: "x64", probe: () => ({ version: "22.18.0", abi: "127" }) })
  await tick()
  renameSync(started, `${cache}-removed`)
  assert.equal(existsSync(started), false)
  for (const each of [hosted, alone, local, old]) each.stdin.write(browserCall(1))
  await tick(); await tick()
  removeTreeSync(`${cache}-removed`)
  assert.deepEqual(hosted.spawned, [])
  assert.deepEqual(alone.spawned, [path.join(started, "mcp", "web.cjs")], "with no other copy, the call is answered by the start that fails")
  for (const each of [local, old]) assert.deepEqual(each.spawned, [path.join(newer, "mcp", "web.cjs")])
})
