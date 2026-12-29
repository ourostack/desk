// The front door: a dependency-free MCP server that answers the handshake at once and hands tool calls to the session.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { PassThrough } from "node:stream"
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { DOCTOR_REPAIRS, FRONT_DOOR_TOOLS, startFrontDoor } from "../../../../../plugins/desk/mcp/src/runtime/front-door.js"
import { ACTION_TOOLS } from "../../../../../plugins/desk/mcp/src/actions/served.js"
import { TOOL_NAMES } from "../../../../../plugins/desk/mcp/src/tool-names.js"

function serve(options = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = []
  let buffered = ""
  output.on("data", (chunk) => {
    buffered += chunk.toString("utf8")
    let newline
    while ((newline = buffered.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buffered.slice(0, newline)))
      buffered = buffered.slice(newline + 1)
    }
  })
  const door = startFrontDoor({ input, output, ...options })
  const send = (message) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  return { input, output, lines, door, send }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

// mcp/idle-proxy.cjs answers these two for a server that has not started. After changing a tool, run this file with UPDATE_DESK_CATALOG=1 to rewrite desk-catalog.json.
test("the idle proxy's own handshake and desk-catalog.json are what the front door answers", async () => {
  const catalog = new URL("../../../../../plugins/desk/mcp/desk-catalog.json", import.meta.url)
  if (process.env.UPDATE_DESK_CATALOG === "1") writeFileSync(catalog, `{ "tools": [\n${FRONT_DOOR_TOOLS.map((tool) => JSON.stringify(tool)).join(",\n")}\n] }\n`)
  const { handshakeResult } = createRequire(import.meta.url)("../../../../../plugins/desk/mcp/idle-proxy.cjs")
  const { lines, send } = serve({ serverVersion: "3.2.1" })
  const asks = [{ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }, { id: 2, method: "initialize" }]
  for (const ask of asks) send(ask)
  send({ id: 3, method: "tools/list" })
  await tick()
  assert.deepEqual(lines.slice(0, 2).map((line) => line.result), asks.map((ask) => handshakeResult(ask, "3.2.1")))
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")), lines[2].result, "desk-catalog.json is out of date: run this file with UPDATE_DESK_CATALOG=1")
})

test("initialize advertises configured icons only to icon-capable protocols", async () => {
  const icons = [{ src: "https://desk.example/assets/desk-logo.png" }]
  const { lines, send, input, door } = serve({ serverIcons: icons, callTool: () => ({}) })
  for (const protocolVersion of ["2025-11-25", "2025-06-18", "2024-11-05"]) {
    send({ id: protocolVersion, method: "initialize", params: { protocolVersion } })
  }
  input.end()
  await door.closed
  assert.deepEqual(lines[0].result.serverInfo.icons, icons)
  for (const line of lines.slice(1)) assert.equal(Object.hasOwn(line.result.serverInfo, "icons"), false)
})

test("the tool list is the canonical one, and desk_doctor takes a format and a repair", () => {
  assert.deepEqual(FRONT_DOOR_TOOLS.map((tool) => tool.name), TOOL_NAMES)
  const doctor = FRONT_DOOR_TOOLS.find((tool) => tool.name === "desk_doctor")
  assert.deepEqual(doctor.inputSchema.properties.repair.enum, ["switch_state_branch", "repair_card_frontmatter"])
  assert.deepEqual(DOCTOR_REPAIRS, ["switch_state_branch", "repair_card_frontmatter"])
  assert.equal(doctor.inputSchema.additionalProperties, false)
})

test("initialize, ping, tools/list, unknown methods and parse errors answer at once; the handshake fires once", async () => {
  const handshakes = []
  const { lines, send, input, door } = serve({ serverVersion: "1.2.3", callTool: () => assert.fail("no call"), onHandshake: () => handshakes.push("h") })
  send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })
  send({ id: 2, method: "initialize", params: {} })
  send({ id: 3, method: "ping" })
  send({ method: "notifications/initialized" })
  send({ id: 4, method: "tools/list" })
  send({ method: "notifications/other" })
  send({ id: 5, method: "resources/list" })
  input.write("{not json\n\n")
  input.end()
  await door.closed
  assert.deepEqual(handshakes, ["h"])
  assert.equal(lines[0].result.protocolVersion, "2024-11-05")
  assert.deepEqual(lines[0].result.serverInfo, { name: "desk-mcp", version: "1.2.3" })
  assert.deepEqual(lines[0].result.capabilities, { tools: { listChanged: true } })
  assert.equal(lines[1].result.protocolVersion, "2025-06-18")
  assert.deepEqual(lines[2].result, {})
  assert.deepEqual(lines[3].result.tools.map((tool) => tool.name), TOOL_NAMES)
  assert.equal(lines[4].error.code, -32601)
  assert.equal(lines[5].error.code, -32700)
  assert.equal(lines.length, 6)
})

test("the handshake hook waits for tools/list: notifications/initialized alone never starts admission", async () => {
  const handshakes = []
  const { lines, send, input, door } = serve({ callTool: () => ({}), onHandshake: () => handshakes.push("h") })
  door.notifyToolsChanged()
  send({ method: "notifications/initialized" })
  await tick()
  assert.deepEqual(handshakes, [], "a host sends tools/list after notifications/initialized, often in a separate write")
  door.notifyToolsChanged()
  send({ id: 1, method: "tools/list" })
  send({ id: 2, method: "tools/list" })
  input.end()
  await door.closed
  assert.deepEqual(handshakes, ["h"], "a second tools/list does not fire the hook again")
  assert.deepEqual(lines[0], { jsonrpc: "2.0", method: "notifications/tools/list_changed" })
  assert.equal(lines[1].id, 1)
})

test("tool calls answer synchronously or later, errors become isError results, and input end waits for calls in flight", async () => {
  let release
  const calls = []
  const { lines, send, input, door } = serve({
    callTool: ({ name, input: toolInput, signal }) => {
      calls.push([name, toolInput, signal instanceof AbortSignal])
      if (name === "desk_status") return { content: [{ type: "text", text: "sync" }] }
      if (name === "desk_search") return new Promise((resolve) => { release = resolve })
      if (name === "desk_recall") return Promise.reject(new Error("async failure"))
      if (name === "desk_save") return Promise.reject("not an error")
      throw new Error("sync failure")
    },
  })
  send({ id: 1, method: "tools/call", params: { name: "desk_status" } })
  send({ id: 2, method: "tools/call", params: { name: "desk_search", arguments: { query: "x" } } })
  send({ id: 3, method: "tools/call", params: { name: "desk_recall" } })
  send({ id: 4, method: "tools/call", params: { name: "desk_save" } })
  send({ id: 5, method: "tools/call", params: {} })
  input.end()
  await tick()
  release({ content: [{ type: "text", text: "late" }] })
  await door.closed
  assert.deepEqual(calls[1], ["desk_search", { query: "x" }, true])
  assert.deepEqual(calls[0][1], {})
  const byId = new Map(lines.map((line) => [line.id, line]))
  assert.equal(byId.get(1).result.content[0].text, "sync")
  assert.equal(byId.get(2).result.content[0].text, "late")
  const failure = JSON.parse(byId.get(3).result.content[0].text)
  assert.deepEqual([failure.status, failure.code, failure.tool, failure.message], ["degraded", "tool_exception", "desk_recall", "async failure"])
  assert.match(failure.fix, /Desk is still serving/u)
  assert.equal(JSON.parse(byId.get(4).result.content[0].text).message, "not an error")
  const syncFailure = JSON.parse(byId.get(5).result.content[0].text)
  assert.deepEqual([syncFailure.code, syncFailure.tool, syncFailure.message], ["tool_exception", null, "sync failure"])
  assert.equal(byId.get(5).result.isError, true)
})

test("notifications/cancelled aborts the matching call in flight", async () => {
  const reasons = []
  const { lines, send, input, door } = serve({
    callTool: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        reasons.push(signal.reason.message)
        resolve({ content: [{ type: "text", text: "cancelled" }] })
      })
    }),
  })
  send({ id: 7, method: "tools/call", params: { name: "desk_search" } })
  send({ id: 8, method: "tools/call", params: { name: "desk_search" } })
  await tick()
  send({ method: "notifications/cancelled", params: { requestId: 7, reason: "user stopped" } })
  send({ method: "notifications/cancelled", params: { requestId: 8 } })
  send({ method: "notifications/cancelled", params: { requestId: 99 } })
  input.end()
  await door.closed
  assert.deepEqual(reasons, ["user stopped", "cancelled by the client"])
  assert.equal(lines.length, 2)
})

test("a closed output drops writes, and an input error rejects closed", async () => {
  const { send, output, door, input } = serve({ callTool: () => ({}) })
  output.destroy()
  send({ id: 1, method: "ping" })
  input.destroy(new Error("stdin broke"))
  await assert.rejects(door.closed, /stdin broke/u)
  const ended = serve({ callTool: () => ({}) })
  ended.output.end()
  ended.send({ id: 1, method: "ping" })
  ended.input.end()
  await ended.door.closed
})

test("a final line without a newline is still answered at input end", async () => {
  const { lines, input, door } = serve({ callTool: () => ({}) })
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))
  await door.closed
  assert.deepEqual(lines, [{ jsonrpc: "2.0", id: 1, result: {} }])
})

test("the default handshake hook is optional", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const door = startFrontDoor({ input, output, callTool: () => ({}) })
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`)
  await door.closed
})

test("tools/list serves the declared annotations before and after the handshake: task_focus is read-only, desk_doctor is not, archive and save stay destructive", async () => {
  const { lines, send, input, door } = serve({ callTool: () => ({}), onHandshake: () => {} })
  send({ id: 1, method: "tools/list" })
  door.notifyToolsChanged()
  send({ id: 2, method: "tools/list" })
  input.end()
  await door.closed
  const lists = lines.filter((line) => line.result?.tools).map((line) => Object.fromEntries(line.result.tools.map((tool) => [tool.name, tool.annotations])))
  assert.equal(lists.length, 2)
  for (const list of lists) {
    assert.equal(list.task_focus.readOnlyHint, true)
    assert.equal(list.desk_doctor.readOnlyHint, false)
    assert.equal(list.task_archive.destructiveHint, true)
    assert.equal(list.desk_save.destructiveHint, true)
    for (const [name, { annotations }] of Object.entries(ACTION_TOOLS)) {
      const { openWorldHint: _generatedOpenWorld, ...generated } = annotations
      const { openWorldHint: _servedOpenWorld, ...served } = list[name]
      assert.deepEqual(served, generated, name)
    }
  }
})

test("tools/list tells clients which tools can reach outside the desk", async () => {
  const { lines, send, input, door } = serve({ callTool: () => ({}) })
  send({ id: 1, method: "tools/list" })
  input.end()
  await door.closed
  const expected = {
    task_create: true, task_update: true, task_archive: true, task_focus: true, task_signoff: true,
    track_create: true, track_update: true, friction_add: true, friction_rollup: true, lesson_add: true,
    desk_save: true, note: true, desk_search: true, desk_recall: true, desk_ready: true,
    desk_context: true, desk_status: true, desk_doctor: true, desk_skill: true,
    improvement_open: true, improvement_next: true, improvement_update: true,
  }
  const tools = lines[0].result.tools
  assert.deepEqual(tools.map((tool) => tool.name), Object.keys(expected))
  for (const tool of tools) {
    assert.equal(typeof tool.annotations?.openWorldHint, "boolean", tool.name)
    assert.equal(tool.annotations.openWorldHint, expected[tool.name], tool.name)
  }
})
