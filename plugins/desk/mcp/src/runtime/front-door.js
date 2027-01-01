// The front door: a dependency-free MCP server on stdio that Desk starts before anything that can fail or take time.
//
// It answers initialize, ping and tools/list at once, always with the full tool set, so the handshake never waits for the runtime pack, the desk root, authority or the search engine, and a host that caches the first tools/list never loses a tool once Desk recovers. Every tools/call goes to the `callTool` it is given, which gates tools by admission state.
//
// It imports only the tool names and their dependency-free input schemas, so it runs before the runtime pack (and its native modules) is restored.

import lateAnswer from "./late-answer.cjs"
import { TOOL_DESCRIPTIONS, TOOL_NAMES } from "../tool-names.js"
import { CARD_FRONTMATTER_REPAIR, DOCTOR_REPAIRS, TOOL_INPUT_SCHEMAS } from "../tool-schemas.js"
import { TOOL_ANNOTATIONS } from "./hosted.js"

export { CARD_FRONTMATTER_REPAIR, DOCTOR_REPAIRS }

// One tool list for every mode, in the canonical order, each with its declared input schema.
export const FRONT_DOOR_TOOLS = Object.freeze(TOOL_NAMES.map((name) => Object.freeze({
  name,
  description: TOOL_DESCRIPTIONS[name],
  inputSchema: TOOL_INPUT_SCHEMAS[name],
  annotations: TOOL_ANNOTATIONS[name],
})))

// Own data properties only; never runs a getter.
const dataValue = (object, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
}

// Opt-in CI diagnostics only: the JSON-RPC id travels as an opaque safe integer so a tool's own trace frame can be matched to its request.
// With any control absent the call keeps exactly its default shape.
function opaqueRequestId(id, env) {
  if (!Number.isSafeInteger(id) || id < 0 || env === null || typeof env !== "object") return {}
  const on = dataValue(env, "CI") === "true" && dataValue(env, "GITHUB_ACTIONS") === "true" && dataValue(env, "DESK_BLACKBOX_NATIVE_RECEIPT_TRACE") === "1"
  return on ? { requestId: id } : {}
}

// How long the idle proxy held the call before this server could take it.
const heldBefore = (ms) => ms > 0 && Number.isFinite(ms) ? { heldMs: ms } : {}

/**
 * Serve MCP on `input`/`output`. `callTool({ name, input, signal })` returns an MCP tool result (or a promise of one).
 * A `task_update` or `desk_save` also gets its JSON-RPC id as `callId`: the idle proxy answers for one that takes too long.
 * `onHandshake` fires once, after the first tools/list reply is written: hosts send tools/list after notifications/initialized, often as a separate write, and admission must not start before that list is answered.
 * `instructions`, when a non-empty string, goes in the initialize result as the server's MCP instructions.
 * `serverIcons`, when supplied, is advertised to protocols that support MCP icons (2025-11-25 onward).
 * Returns `{ closed, notifyToolsChanged }`: `closed` resolves when input ends and every call in flight has answered.
 */
export function startFrontDoor({
  callTool,
  input,
  output,
  serverName = "desk-mcp",
  serverVersion = "0.0.0",
  serverIcons,
  onHandshake = () => {},
  instructions,
  env = process.env,
}) {
  const inFlight = new Map()
  const pending = new Set()
  let buffered = ""
  let handshook = false
  let initialized = false

  const signalHandshake = () => {
    if (handshook) return
    handshook = true
    onHandshake()
  }

  const write = (message) => {
    if (output.destroyed || output.writableEnded) return
    output.write(`${JSON.stringify(message)}\n`)
  }

  const answerCall = (id, result) => write({ jsonrpc: "2.0", id, result })
  // The last resort for a tool that throws: a structured degraded result, never a failed call or a dead process.
  const failCall = (id, name, error) => {
    const message = error instanceof Error ? error.message : String(error)
    return answerCall(id, {
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "degraded",
          code: "tool_exception",
          tool: name ?? null,
          message,
          fix: "The tool failed unexpectedly and Desk is still serving. Retry the call; if it fails the same way, call desk_doctor and report the message.",
        }),
      }],
      isError: true,
    })
  }

  const handleCall = (request) => {
    const { id } = request
    const name = request.params?.name
    const abort = new AbortController()
    let result
    try {
      result = callTool({ name, input: request.params?.arguments ?? {}, signal: abort.signal, ...(lateAnswer.savesLate(name) ? { callId: id, ...(request.params?._meta?.["desk/unsure"] === true ? { unsure: true } : {}) } : {}), ...heldBefore(request.params?._meta?.["desk/heldMs"]), ...opaqueRequestId(id, env) })
    } catch (error) {
      failCall(id, name, error)
      return
    }
    if (typeof result?.then !== "function") {
      answerCall(id, result)
      return
    }
    inFlight.set(id, abort)
    const settled = result
      .then((value) => answerCall(id, value), (error) => failCall(id, name, error))
      .finally(() => {
        inFlight.delete(id)
        pending.delete(settled)
      })
    pending.add(settled)
  }

  const handleLine = (line) => {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
      return
    }
    if (request.method === "notifications/initialized") {
      initialized = true
      return
    }
    if (request.method === "notifications/cancelled") {
      inFlight.get(request.params?.requestId)?.abort(new Error(request.params?.reason ?? "cancelled by the client"))
      return
    }
    if (request.id === undefined) return
    if (request.method === "initialize") {
      const protocolVersion = request.params?.protocolVersion ?? "2025-06-18"
      write({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: serverName,
            version: serverVersion,
            ...(serverIcons?.length && protocolVersion >= "2025-11-25" ? { icons: serverIcons } : {}),
          },
          ...(typeof instructions === "string" && instructions.length > 0 ? { instructions } : {}),
        },
      })
      return
    }
    if (request.method === "ping") {
      write({ jsonrpc: "2.0", id: request.id, result: {} })
      return
    }
    if (request.method === "tools/list") {
      write({ jsonrpc: "2.0", id: request.id, result: { tools: FRONT_DOOR_TOOLS } })
      signalHandshake()
      return
    }
    if (request.method === "tools/call") {
      handleCall(request)
      return
    }
    write({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } })
  }

  const closed = new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buffered += chunk.toString("utf8")
      let newline
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline).trim()
        buffered = buffered.slice(newline + 1)
        if (line.length > 0) handleLine(line)
      }
    }
    const onEnd = () => {
      const line = buffered.trim()
      buffered = ""
      if (line.length > 0) handleLine(line)
      cleanup()
      Promise.allSettled([...pending]).then(() => resolve())
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      input.off("data", onData)
      input.off("end", onEnd)
      input.off("error", onError)
    }
    input.on("data", onData)
    input.on("end", onEnd)
    input.on("error", onError)
    input.resume?.()
  })

  return {
    closed,
    /** Tell a host that honours it to list tools again. The list itself never changes; this only prompts hosts that cached a failure. */
    notifyToolsChanged() {
      if (initialized) write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
    },
  }
}
