import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { runRecovery, launchBootstrap } from "../../../../../plugins/desk/mcp/scripts/local-recovery.js"
import { commitRoute } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"

// Outside the checkout and removed at exit: the fixture holds a link to itself, which a test that walks the checkout beside this one would loop on (#5035).
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "recovery-protocol-")))
process.on("exit", () => rmSync(root, { recursive: true, force: true }))
const base = ["--root", root, "--operation", "task_update"]
const status = () => ({
  state: "ready", root: { valid: true, path: root },
  write_scope: { mode: "workspace", person: null, relative_path: "." },
  sync: "no remote configured",
})
function stream(text = "{}") {
  const input = new PassThrough()
  input.end(text)
  return input
}
function mockTransport(answer = () => ({ status: "updated" }), statusOf = status) {
  const sent = []
  const launch = async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    input.on("data", (chunk) => {
      const request = JSON.parse(chunk.toString())
      sent.push(request)
      if (request.id === undefined) return
      let result
      if (request.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      if (request.method === "tools/list") result = { tools: [{ name: "task_update" }, { name: "desk_save" }] }
      if (request.params?.name === "desk_status") result = { content: [{ type: "text", text: JSON.stringify(statusOf()) }] }
      if (["task_update", "desk_save"].includes(request.params?.name)) result = { content: [{ type: "text", text: JSON.stringify(answer()) }] }
      output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n")
    })
    return { input, output, close: async () => input.end() }
  }
  return { sent, launch }
}
function recovery(options = {}) {
  return runRecovery({ argv: base, cwd: root, env: {}, input: stream(), timeoutMs: 1000, ...options })
}

test("split UTF-8 stdin preserves exact payload bytes before dispatch", async () => {
  const privateValue = "PRIVATE_caf\u00e9_PAYLOAD"
  const bytes = Buffer.from(JSON.stringify({ note: privateValue }))
  const split = bytes.indexOf(Buffer.from("\u00e9")) + 1
  const input = new PassThrough()
  input.write(bytes.subarray(0, split))
  setImmediate(() => input.end(bytes.subarray(split)))
  const transport = mockTransport(() => ({ status: "nothing_to_commit" }))
  const result = await recovery({ input, launch: transport.launch })
  const call = transport.sent.find((request) => request.params?.name === "task_update")
  assert.equal(call.params.arguments.note, privateValue)
  assert.equal(result.exitCode, 0)
})

test("split UTF-8 MCP frames preserve exact private strings for input redaction", async () => {
  const privateValue = "PRIVATE_caf\u00e9_PAYLOAD"
  const transport = mockTransport(() => ({ status: "nothing_to_commit", note: privateValue }))
  const launch = async () => {
    const connection = await transport.launch()
    const write = connection.output.write.bind(connection.output)
    connection.output.write = (chunk) => {
      const bytes = Buffer.from(chunk)
      const index = bytes.indexOf(Buffer.from("\u00e9"))
      if (index === -1) return write(bytes)
      write(bytes.subarray(0, index + 1))
      setImmediate(() => write(bytes.subarray(index + 1)))
      return true
    }
    return connection
  }
  const result = await recovery({ input: stream(JSON.stringify({ note: privateValue })), launch })
  assert.equal(result.exitCode, 0)
  assert.equal(result.report.result.note, "[input redacted]")
  assert.doesNotMatch(JSON.stringify(result.report), /PRIVATE_/u)
})

for (const bytes of [Buffer.from([0xff]), Buffer.from([0xc3])]) {
  test(`invalid or incomplete UTF-8 input refuses before launch: ${bytes.toString("hex")}`, async () => {
    const input = new PassThrough()
    input.end(bytes)
    const result = await recovery({ input, launch: async () => assert.fail("no launch") })
    assert.equal(result.report.code, "invalid_utf8")
    assert.equal(result.report.effects.mutation, "not_dispatched")
  })
}

for (const bytes of [Buffer.from([0xff]), Buffer.from([0xc3])]) {
  test(`invalid or incomplete UTF-8 protocol refuses before dispatch: ${bytes.toString("hex")}`, async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    input.on("data", () => output.end(bytes))
    const result = await recovery({ launch: async () => ({
      input, output, close: async () => input.end(),
    }) })
    assert.equal(result.report.code, "protocol_parse_error")
    assert.equal(result.report.effects.mutation, "not_dispatched")
  })
}

for (const argv of [
  [], ["--root"], ["--root", root], [...base, "--operation", "task_create"],
  ["--root", root, "--operation", "task_signoff"], [...base, "--override", "yes"],
  [...base, "--person", "--root"], [...base, "--person", ""],
]) {
  test(`argument refusal has no dispatch: ${JSON.stringify(argv)}`, async () => {
    const result = await recovery({ argv, launch: async () => assert.fail("must not launch") })
    assert.equal(result.report.code, "invalid_arguments")
    assert.equal(result.exitCode, 1)
  })
}

test("a time limit it can't use is refused by name, and the largest is accepted", async () => {
  for (const value of ["0", "-1", "1.5", "1e3", "5m", "2147483648"]) {
    const result = await recovery({ argv: [...base, "--timeout-ms", value], launch: async () => assert.fail("must not launch") })
    assert.equal(result.report.code, "invalid_arguments", value)
    assert.match(result.report.readback, /--timeout-ms takes a whole number of milliseconds/u, value)
  }
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }))
  const largest = await recovery({ argv: [...base, "--timeout-ms", "2147483647"], launch: fixture.launch })
  assert.equal(largest.exitCode, 0)
})

test("a retryable status error is read again before sending one mutation", async () => {
  let reads = 0
  const message = "Call desk_status again: desk_status call did not settle within 1500 ms of its status run ending"
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }), () =>
    ++reads === 1 ? { ...status(), status_error: message } : status())
  const result = await recovery({ launch: fixture.launch })
  assert.equal(result.exitCode, 0)
  assert.equal(reads, 2)
  assert.equal(result.report.status_error, message)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("retryable status errors stop at the limit with a redacted reason and no write", async () => {
  const secret = "PRIVATE_STATUS_VALUE"
  const fixture = mockTransport(undefined, () => ({ ...status(), status_error: `Call desk_status again: ${secret}` }))
  const result = await recovery({
    argv: [...base, "--timeout-ms", "2000"], timeoutMs: 20,
    input: stream(JSON.stringify({ note: secret })), launch: fixture.launch,
  })
  assert.equal(result.report.code, "timeout")
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.match(result.report.status_error, /Call desk_status again: \[input redacted\]/u)
  assert.match(result.report.readback, /--timeout-ms/u)
  assert.ok(fixture.sent.filter((request) => request.params?.name === "desk_status").length >= 2)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 0)
})

test("the CLI timeout option lets a slow status finish despite a shorter default", async () => {
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }))
  const result = await recovery({
    argv: [...base, "--timeout-ms", "20000"], timeoutMs: 50,
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).state) {
          setTimeout(() => write(text), 100)
          return true
        }
        return write(text)
      }
      return transport
    },
  })
  assert.equal(result.exitCode, 0)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("a timeout after a retryable status and dispatched write never resends it", async () => {
  let reads = 0
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }), () =>
    ++reads === 1 ? { ...status(), status_error: "Call desk_status again: try shortly" } : status())
  const result = await recovery({
    argv: [...base, "--timeout-ms", "2000"],
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).status === "nothing_to_commit") return true
        return write(text)
      }
      return transport
    },
  })
  assert.equal(result.report.code, "timeout")
  assert.equal(result.report.effects.mutation, "unknown")
  assert.equal(result.report.result, null)
  assert.match(result.report.readback, /Do not retry/u)
  assert.match(result.report.readback, /--timeout-ms/u)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("explicit root that is a file is unavailable", async () => {
  const file = path.join(root, "not-a-directory")
  writeFileSync(file, "")
  const result = await recovery({ argv: ["--root", file, "--operation", "task_update"] })
  assert.equal(result.report.code, "root_unavailable")
})

for (const text of ["null", "[]", '"PRIVATE_JSON_SENTINEL"', "{bad", "x".repeat(1024 * 1024 + 1)]) {
  test(`stdin parse or size refusal never launches (${text.length} bytes)`, async () => {
    const result = await recovery({ input: stream(text), launch: async () => assert.fail("no launch") })
    assert.ok(["invalid_json", "input_too_large"].includes(result.report.code))
    assert.equal(result.report.effects.mutation, "not_dispatched")
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_JSON_SENTINEL/u)
  })
}

test("input-file loads JSON without exposing the contents in child argv", async () => {
  const file = path.join(root, "payload.json")
  writeFileSync(file, '{"note":"PRIVATE_FILE_SENTINEL"}')
  const fixture = mockTransport()
  const result = await recovery({
    argv: [...base, "--input-file", file],
    input: stream("not used"),
    launch: async (options) => {
      assert.doesNotMatch(JSON.stringify(options.argv), /PRIVATE_FILE_SENTINEL/u)
      return fixture.launch(options)
    },
  })
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FILE_SENTINEL/u)
})

for (const [name, setup] of [
  ["missing", () => path.join(root, "missing.json")],
  ["large", () => { const file = path.join(root, "large.json"); writeFileSync(file, " ".repeat(1024 * 1024 + 1)); return file }],
]) {
  test(`${name} input file refuses`, async () => {
    const result = await recovery({ argv: [...base, "--input-file", setup()] })
    assert.equal(result.report.code, "input_file_unavailable")
  })
}

test("commit override environment refuses rather than changing the environment", async () => {
  const env = { DESK_TOOL_COMMIT: "0" }
  const result = await recovery({ env, launch: async () => assert.fail("no launch") })
  assert.equal(result.report.code, "commit_override_refused")
  assert.deepEqual(env, { DESK_TOOL_COMMIT: "0" })
})

for (const [name, mutate, expected] of [
  ["root unavailable", (state) => { state.root.path = path.join(root, "absent") }, "actual_root_unavailable"],
  ["invalid root", (state) => { state.root.valid = false }, "actual_root_unavailable"],
  ["missing root", (state) => { state.root.path = null }, "actual_root_unavailable"],
  ["no scope", (state) => { delete state.write_scope }, "scope_mismatch"],
  ["unknown mode", (state) => { state.write_scope.mode = "anything" }, "scope_mismatch"],
  ["workspace person", (state) => { state.write_scope.person = "ari" }, "scope_mismatch"],
  ["workspace path", (state) => { state.write_scope.relative_path = "desks/ari" }, "scope_mismatch"],
  ["person path", (state) => { state.write_scope = { mode: "person", person: "ari", relative_path: "." } }, "scope_mismatch"],
  ["missing person", (state) => { state.write_scope = { mode: "person", person: null, relative_path: "desks/ari" } }, "scope_mismatch"],
  ["authority refused", (state) => { state.state = "degraded:authority_invalid" }, "admission_refused"],
]) {
  test(`${name} refuses before operation`, async () => {
    const fixture = mockTransport()
    const original = fixture.launch
    const result = await recovery({
      launch: async (options) => {
        const transport = await original(options)
        const write = transport.output.write.bind(transport.output)
        transport.output.write = (text) => {
          const message = JSON.parse(text)
          if (message.result?.content) {
            const state = JSON.parse(message.result.content[0].text)
            mutate(state)
            message.result.content[0].text = JSON.stringify(state)
          }
          return write(JSON.stringify(message) + "\n")
        }
        return transport
      },
    })
    assert.equal(result.report.code, expected)
    assert.equal(fixture.sent.some((request) => request.params?.name === "task_update"), false)
  })
}

for (const [name, wire, expected] of [
  ["malformed JSON", () => "PRIVATE_PARSE_SENTINEL\n", "protocol_parse_error"],
  ["protocol version", () => '{"jsonrpc":"1.0"}\n', "protocol_parse_error"],
  ["error response", (request) => JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { message: "PRIVATE_ERROR_SENTINEL" } }) + "\n", "protocol_error"],
  ["no result", (request) => JSON.stringify({ jsonrpc: "2.0", id: request.id }) + "\n", "protocol_parse_error"],
  ["oversized response", () => "x".repeat(4 * 1024 * 1024 + 1), "protocol_parse_error"],
]) {
  test(`${name} is a nonzero protocol failure without raw text`, async () => {
    const result = await recovery({
      launch: async () => {
        const input = new PassThrough()
        const output = new PassThrough()
        input.on("data", (text) => output.write(wire(JSON.parse(text.toString()))))
        return { input, output, close: async () => input.end() }
      },
    })
    assert.equal(result.report.code, expected)
    assert.equal(result.exitCode, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/u)
  })
}

for (const value of [null, [], "PRIVATE_RESULT_SENTINEL"]) {
  test(`non-object tool payload (${JSON.stringify(value)}) is unknown, never successful`, async () => {
    const fixture = mockTransport(() => value)
    const result = await recovery({ launch: fixture.launch })
    assert.equal(result.report.code, "tool_parse_error")
    assert.equal(result.report.effects.mutation, "unknown")
  })
}

test("unexpected tool status cannot become success", async () => {
  const fixture = mockTransport(() => ({ status: "degraded" }))
  const result = await recovery({ launch: fixture.launch })
  assert.equal(result.report.code, "unexpected_tool_result")
  assert.equal(result.exitCode, 2)
})

test("read-only admission polling does not retry the mutation", async () => {
  const fixture = mockTransport()
  const original = fixture.launch
  let statuses = 0
  const result = await recovery({
    launch: async (options) => {
      const transport = await original(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).state) {
          const state = JSON.parse(message.result.content[0].text)
          if (statuses++ === 0) { state.state = "admitting"; state.root.path = null }
          message.result.content[0].text = JSON.stringify(state)
        }
        return write("\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n" + JSON.stringify(message) + "\n")
      }
      return transport
    },
  })
  assert.equal(result.report.actualRoot, root)
  assert.equal(statuses, 2)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("symlink requested root resolves to the verified actual root", async () => {
  const link = path.join(root, "root-link")
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir")
  const fixture = mockTransport()
  const result = await recovery({ argv: ["--root", link, "--operation", "task_update"], launch: fixture.launch })
  assert.equal(result.report.requestedRoot, root)
  assert.equal(result.report.actualRoot, root)
})

test("closing a session unsuccessfully cannot leave success-shaped completion", async () => {
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }))
  const result = await recovery({
    launch: async (options) => {
      const transport = await fixture.launch(options)
      transport.close = async () => { throw new Error("PRIVATE_SHUTDOWN_SENTINEL") }
      return transport
    },
  })
  assert.equal(result.report.code, "child_shutdown_unknown")
  assert.equal(result.exitCode, 2)
  assert.equal(result.report.transport.shutdown, "unknown")
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/u)
  assert.equal(result.shutdownError.message, "PRIVATE_SHUTDOWN_SENTINEL", "a caller in this process still gets the cause")
})

test("bootstrap spawn failure is an explicit closed transport", async () => {
  const result = await recovery({
    launch: (options) => launchBootstrap({ ...options, cwd: path.join(root, "missing-cwd") }),
  })
  assert.ok(["transport_error", "transport_closed"].includes(result.report.code))
  assert.equal(result.exitCode, 1)
})

test("nested arrays and escaped payload values are redacted", async () => {
  const secret = 'PRIVATE_NESTED_"SENTINEL'
  const fixture = mockTransport(() => ({ status: "error", message: JSON.stringify({ secret }), nested: [secret, 1, null] }))
  const result = await recovery({ input: stream(JSON.stringify({ nested: [{ secret }] })), launch: fixture.launch })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NESTED/u)
})

test("ready cached status is read again before mutation, not treated as fresh authority", async () => {
  const fixture = mockTransport()
  let reads = 0
  const result = await recovery({
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).state) {
          const state = JSON.parse(message.result.content[0].text)
          if (reads++ === 0) {
            state.root.path = null
            state.detail_pending = true
            state.status_detail = "unavailable: status computation pending"
          }
          message.result.content[0].text = JSON.stringify(state)
        }
        return write(JSON.stringify(message) + "\n")
      }
      return transport
    },
  })
  assert.equal(result.report.actualRoot, root)
  assert.equal(reads, 2)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("recovery reference documents the maintained command, refusal and five-field reporting boundary", () => {
  const readme = readFileSync(new URL("../../../../../plugins/desk/mcp/README.md", import.meta.url), "utf8")
  const skill = readFileSync(new URL("../../../../../plugins/desk/skills/desk-problem/SKILL.md", import.meta.url), "utf8")
  for (const text of [readme, skill]) {
    assert.match(text, /node .*scripts\/local-recovery\.js/u)
    assert.match(text, /confirmed .*mismatch/iu)
    assert.match(text, /permission.*validation.*missing.card/iu)
    assert.match(text, /unknown/iu)
  }
  assert.match(readme, /push_pending/u)
  assert.match(skill, /broke.*means.*fix.*file.*tell/u)
})

for (const old of [true, false]) {
  test(`${old ? "old" : "owned-session"} cached detail ${old ? "refuses" : "remains usable under load"}`, async () => {
    const fixture = mockTransport()
    const result = await recovery({
      launch: async (options) => {
        const transport = await fixture.launch(options)
        const write = transport.output.write.bind(transport.output)
        transport.output.write = (text) => {
          const message = JSON.parse(text)
          if (message.result?.content && JSON.parse(message.result.content[0].text).state) {
            const state = JSON.parse(message.result.content[0].text)
            state.status_detail = "cached: this computation was already running"
            state.status_detail_from = new Date(old ? 0 : Date.now()).toISOString()
            message.result.content[0].text = JSON.stringify(state)
          }
          return write(JSON.stringify(message) + "\n")
        }
        return transport
      },
    })
    if (old) {
      assert.equal(result.report.code, "status_stale")
      assert.equal(fixture.sent.some((request) => request.params?.name === "task_update"), false)
    } else {
      assert.equal(result.report.preflight.statusDetail, "cached_in_owned_session")
      assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
    }
  })
}

test("credential-shaped runtime error text is scrubbed even when not in the input", async () => {
  const fixture = mockTransport(() => ({ status: "error", message: "synthetic ghp_1234567890abcdefghijklmnopqrstuv" }))
  const result = await recovery({ launch: fixture.launch })
  assert.doesNotMatch(JSON.stringify(result), /ghp_/u)
})

test("default API arguments refuse without a requested operation", async () => {
  const result = await runRecovery()
  assert.equal(result.exitCode, 1)
  assert.equal(result.report.code, "invalid_arguments")
})

test("no Git observation is explicit partial state, not commit success", async () => {
  const fixture = mockTransport()
  const result = await recovery({ env: { PATH: "" }, launch: fixture.launch })
  assert.equal(result.report.effects.commit, "unknown")
  assert.equal(result.report.code, "commit_not_observed")
})

test("a commit the tool could not read back stays unknown, never read as not observed (#561)", async () => {
  const gitRoot = path.join(root, "git-desk")
  mkdirSync(gitRoot, { recursive: true })
  const git = (...args) => assert.equal(spawnSync("git", ["-C", gitRoot, ...args], { encoding: "utf8" }).status, 0)
  git("init", "-q"); git("config", "user.email", "t@example.com"); git("config", "user.name", "T")
  git("commit", "-q", "--allow-empty", "-m", "seed")
  const fixture = mockTransport(() => ({ status: "updated", commit: { status: "unknown", reason: "timeout" } }), () => ({ ...status(), root: { valid: true, path: gitRoot } }))
  const result = await runRecovery({ argv: ["--root", gitRoot, "--operation", "task_update"], cwd: gitRoot, env: { PATH: process.env.PATH }, input: stream(), timeoutMs: 1000, launch: fixture.launch })
  assert.equal(result.report.effects.commit, "unknown", "an unchanged HEAD does not prove the commit is absent when the tool could not tell")
  assert.equal(result.report.status, "partial")
  assert.equal(result.exitCode, 2)
})

test("#4811: a queued commit stays partial even with no remote", async () => {
  for (const operation of ["desk_save", "task_update"]) {
    const fixture = mockTransport(() => ({ status: "commit_queued", commit: { status: "queued" } }))
    const { report, exitCode } = await recovery({ argv: ["--root", root, "--operation", operation], timeoutMs: 30_000, launch: fixture.launch })
    assert.equal(report.status, "partial")
    assert.equal(report.effects.commit, "queued")
    assert.equal(report.code, "commit_queued")
    assert.match(report.readback, /desk_status/u)
    assert.equal(exitCode, 2)
  }
})

test("commit_unknown stays partial with no remote or deferred publication", async () => {
  for (const publication of [[], ["--publication", "deferred"]]) {
    const fixture = mockTransport(() => ({ status: "commit_unknown", commit: { status: "unknown", reason: "timeout" } }))
    const result = await recovery({ argv: [...base, ...publication], launch: fixture.launch })
    assert.equal(result.report.effects.commit, "unknown")
    assert.equal(result.report.status, "partial")
    assert.equal(result.report.code, "commit_unknown")
    assert.equal(result.exitCode, 2)
  }
})

test("non-string input values are not echoed or reinterpreted", async () => {
  const fixture = mockTransport(() => ({ status: "nothing_to_commit", nested: [null, 1, false, { note: "" }] }))
  const result = await recovery({ input: stream('{"nested":[null,1,false,{"note":""}]}'), launch: fixture.launch })
  assert.equal(result.exitCode, 0)
  assert.equal(result.report.effects.mutation, "reported_complete")
})

for (const [name, modify, code] of [
  ["missing operation", (message) => { if (message.result?.tools) message.result.tools = [] }, "operation_unavailable"],
  ["status error", (message) => {
    if (message.result?.content) {
      const state = JSON.parse(message.result.content[0].text)
      state.status_error = "status calculation failed"
      message.result.content[0].text = JSON.stringify(state)
    }
  }, "status_unavailable"],
]) {
  test(`${name} never dispatches the mutation`, async () => {
    const fixture = mockTransport()
    const result = await recovery({
      launch: async (options) => {
        const transport = await fixture.launch(options)
        const write = transport.output.write.bind(transport.output)
        transport.output.write = (text) => { const message = JSON.parse(text); modify(message); return write(JSON.stringify(message) + "\n") }
        return transport
      },
    })
    assert.equal(result.report.code, code)
    assert.equal(fixture.sent.some((request) => request.params?.name === "task_update"), false)
  })
}

test("malformed activation cannot justify a state-branch override", async () => {
  const config = path.join(root, "broken-activation.json")
  writeFileSync(config, "{bad")
  const result = await recovery({ argv: [...base, "--activation-config", config, "--state-branch", "main"] })
  assert.equal(result.report.code, "activation_unavailable")
})

test("person argument must match the runtime-reported scope", async () => {
  const fixture = mockTransport()
  const result = await recovery({ argv: [...base, "--person", "ari"], launch: fixture.launch })
  assert.equal(result.report.code, "scope_mismatch")
})

for (const unknown of [false, true]) {
  test(`owned child shutdown ${unknown ? "reports retention" : "uses its exact child handle"}`, async () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.pid = 12345
    const signals = []
    child.kill = (signal) => {
      signals.push(signal)
      if (!unknown) child.emit("exit", 0)
    }
    const transport = launchBootstrap({
      argv: ["--onboarding", "desk:first-run"], env: process.env, cwd: root,
      spawnChild: () => child, shutdownMs: 1,
    })
    try {
      if (unknown) await assert.rejects(transport.close(), (error) => error.code === "child_shutdown_unknown")
      else await transport.close()
      assert.deepEqual(signals, ["SIGTERM"])
      assert.equal(transport.pid, 12345)
    } finally {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
  })
}

for (const boundary of ["input", "output", "end"]) {
  test(`${boundary} transport loss is explicit before mutation`, async () => {
    const result = await recovery({
      launch: async () => {
        const input = new PassThrough()
        const output = new PassThrough()
        input.once("data", () => {
          if (boundary === "end") output.end()
          else (boundary === "input" ? input : output).emit("error", new Error("synthetic loss"))
        })
        return { input, output, close: async () => input.end() }
      },
    })
    assert.equal(result.report.code, boundary === "end" ? "transport_closed" : "transport_error")
    assert.equal(result.report.effects.mutation, "not_dispatched")
    assert.equal(result.report.transport.shutdown, "closed")
  })
}

test("split protocol frames and non-text content remain standard MCP", async () => {
  const fixture = mockTransport(() => ({ status: "nothing_to_commit" }))
  const result = await recovery({
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content) message.result.content.unshift({ type: "image", data: "ignored" })
        const wire = JSON.stringify(message) + "\n"
        write(wire.slice(0, 4))
        return write(wire.slice(4))
      }
      return transport
    },
  })
  assert.equal(result.exitCode, 0)
})

test("tool result with no textual JSON is unknown after dispatch", async () => {
  const fixture = mockTransport()
  const result = await recovery({
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).status) {
          message.result.content = [{ type: "image", data: "ignored" }]
        }
        return write(JSON.stringify(message) + "\n")
      }
      return transport
    },
  })
  assert.equal(result.report.code, "tool_parse_error")
  assert.equal(result.report.effects.mutation, "unknown")
})

test("plain launch exceptions remain a generic recovery error", async () => {
  const result = await recovery({ launch: async () => { throw new Error("synthetic failure") } })
  assert.equal(result.report.code, "recovery_error")
})

test("shutdown failure before dispatch preserves non-dispatched effects", async () => {
  const fixture = mockTransport()
  const result = await recovery({
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.tools) message.result.tools = []
        return write(JSON.stringify(message) + "\n")
      }
      transport.close = async () => { throw new Error("synthetic retention") }
      return transport
    },
  })
  assert.equal(result.exitCode, 1)
  assert.equal(result.report.code, "child_shutdown_unknown")
  assert.equal(result.report.effects.mutation, "not_dispatched")
})

test("zero budget never sends a protocol request or mutation", async () => {
  const fixture = mockTransport()
  const result = await recovery({ timeoutMs: 0, launch: fixture.launch })
  assert.equal(result.report.code, "timeout")
  assert.equal(fixture.sent.length, 0)
})

test("a cached pre-admission scope is read again without overriding person authority", async () => {
  const fixture = mockTransport()
  let reads = 0
  const result = await recovery({
    argv: [...base, "--person", "ari"],
    launch: async (options) => {
      const transport = await fixture.launch(options)
      const write = transport.output.write.bind(transport.output)
      transport.output.write = (text) => {
        const message = JSON.parse(text)
        if (message.result?.content && JSON.parse(message.result.content[0].text).state) {
          const state = JSON.parse(message.result.content[0].text)
          if (reads++ === 0) {
            state.status_detail = "cached: scope from pending admission"
            state.status_detail_from = new Date().toISOString()
          } else state.write_scope = { mode: "person", person: "ari", relative_path: "desks/ari" }
          message.result.content[0].text = JSON.stringify(state)
        }
        return write(JSON.stringify(message) + "\n")
      }
      return transport
    },
  })
  assert.equal(result.report.preflight?.writeScope.person, "ari")
  assert.equal(reads, 2)
  assert.equal(fixture.sent.filter((request) => request.params?.name === "task_update").length, 1)
})

test("a transport that breaks after handshake cannot send initialized or mutate", async () => {
  const result = await recovery({
    launch: async () => {
      const input = new PassThrough()
      const output = new PassThrough()
      input.once("data", (text) => {
        const request = JSON.parse(text.toString())
        output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\nmalformed\n")
      })
      return { input, output, close: async () => input.end() }
    },
  })
  assert.equal(result.report.code, "protocol_parse_error")
  assert.equal(result.report.effects.mutation, "not_dispatched")
})

test("a synchronous transport write failure clears its request without mutation", async () => {
  const result = await recovery({
    launch: async () => {
      const input = new PassThrough()
      const output = new PassThrough()
      input.write = () => { throw new Error("synthetic write failure") }
      return { input, output, close: async () => input.end() }
    },
  })
  assert.equal(result.report.code, "recovery_error")
  assert.equal(result.report.effects.mutation, "not_dispatched")
})

test("the command line answers a wrong argument with one usage line and --help with its definition", () => {
  const script = path.resolve("../../../plugins/desk/mcp/scripts/local-recovery.js")
  const wrong = spawnSync(process.execPath, [script, "--root", root, "--operation", "nope"], { encoding: "utf8" })
  assert.equal(wrong.status, 2)
  assert.match(wrong.stderr, /^local-recovery: --operation .* Fix: .*\n$/u)
  assert.equal(wrong.stdout, "")
  const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--operation/u)
  assert.match(help.stdout, /--timeout-ms/u)
})

const CARD_MESSAGE = "task_update: greenhouse/watering-api"
const routeFor = (message = CARD_MESSAGE, captureId = "77f47d62-db74-4900-bb68-48cb02a1b0d5", paths = ["task.md"]) => {
  const argv = (commit) => [process.execPath, path.join(root, "cache/abcdef0123456789abcdef0123456789abcdef01/scripts/finish-commit.js"), "--root", path.join(root, "desks/ari/greenhouse/watering-api"), "--capture-id", captureId, "--message", message, ...paths.flatMap((p) => ["--path", p]), ...(commit ? ["--commit"] : [])]
  const at = path.join(root, "desks/ari/greenhouse/watering-api")
  const git = (...rest) => ["git", "-C", at, ...rest]
  return {
    summary: "Desk's commit of the card greenhouse/watering-api did not land.",
    steps: [{ step: "Read back.", argv: argv(false) }, { step: "Commit once.", argv: argv(true) }, { step: "Publish.", argv: [process.execPath, path.join(root, "cache/scripts/sync-push.js"), "--root", root, "--debounce-ms", "0"] }, { step: "Newer?", argv: [git("diff", "--quiet", "HEAD", "--", ...paths)] }],
    committed_locally_when: { argv: [git("diff", "--exit-code", "HEAD", "--", ...paths), git("log", "-1", "--format=%s", "--", ...paths)], expect: "exits 0" },
    published_when: { argv: [git("fetch", "--quiet"), git("diff", "--exit-code", "HEAD", "@{u}", "--", ...paths)], expect: "both exit 0" },
    newer_unsaved_when: { argv: [git("diff", "--quiet", "HEAD", "--", ...paths)], expect: "exits 0" },
  }
}
const failedCommit = (route) => () => ({ status: "updated", commit: { status: "failed", reason: "hook refused", route_around: route } })
const runRoute = async (route, argv = [], input = { track: "greenhouse", slug: "watering-api", note: "SECRET_TEXT" }) => {
  const transport = mockTransport(failedCommit(route))
  return recovery({ ...(argv.length ? { argv } : {}), input: stream(JSON.stringify(input)), launch: transport.launch })
}

test("deferred local recovery refuses a desk override before starting a server", async () => {
  const transport = mockTransport()
  const result = await recovery({ argv: [...base, "--publication", "deferred"], input: stream('{"desk":"syncing"}'), launch: transport.launch })
  assert.equal(result.report.code, "deferred_desk_override")
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.deepEqual(transport.sent, [])
})

test("deferred recovery restores only the local recorded steps, never an older server's push route", async () => {
  const local = withPublicationMode({ DESK_PUBLICATION: "deferred" }, () => commitRoute({
    root: path.join(root, "greenhouse/watering-api"), paths: ["task.md"], message: CARD_MESSAGE, card: "greenhouse/watering-api",
    capture: { before: "a".repeat(40), branch: "main", expected: [] }, captureId: "77f47d62-db74-4900-bb68-48cb02a1b0d5",
  }))
  const argv = [...base, "--publication", "deferred"]
  const { report } = await runRoute(local, argv)
  const shown = report.result.commit.route_around
  assert.equal(shown.argv_usable, undefined)
  assert.equal(shown.steps.length, 3)
  assert.deepEqual(shown.steps.map(step => step.argv), local.steps.map(step => step.argv))
  assert.doesNotMatch(JSON.stringify(shown), /sync-push|published_when|fetch/u)
  const altered = structuredClone(local)
  altered.steps[2].argv = routeFor().steps[2].argv
  for (const unsafe of [routeFor(), altered]) {
    const old = await runRoute(unsafe, argv)
    assert.equal(old.report.result.commit.route_around.argv_usable, false)
    assert.doesNotMatch(JSON.stringify(old.report.result), /sync-push|published_when|fetch/u)
  }
})

test("a failed card commit's recovery route keeps its runnable argv while the user's own text stays redacted", async () => {
  const secret = "SECRET_NOTE_ghp_0123456789abcdefghijklmnopqrstuvwxyz"
  const route = routeFor()
  const result = await runRoute(route, [], { track: "greenhouse", slug: "watering-api", title: secret, note: secret })
  const shown = result.report.result.commit.route_around
  assert.deepEqual(shown.steps.map((step) => step.argv), route.steps.map((step) => step.argv))
  for (const key of ["committed_locally_when", "published_when", "newer_unsaved_when"]) assert.deepEqual(shown[key].argv, route[key].argv)
  assert.equal(shown.argv_usable, undefined)
  assert.doesNotMatch(JSON.stringify(result.report), /SECRET_NOTE|ghp_/u)
  assert.equal(result.report.code, "commit_failed")
})

test("a card update that also changed its track row keeps its two-path route runnable, and no other parent path does", async () => {
  const route = routeFor(CARD_MESSAGE, undefined, ["task.md", "../track.md"])
  const result = await runRoute(route)
  assert.deepEqual(result.report.result.commit.route_around.steps.map((step) => step.argv), route.steps.map((step) => step.argv))
  const other = await runRoute(routeFor(CARD_MESSAGE, undefined, ["task.md", "../SECRET_TEXT.md"]))
  assert.equal(other.report.result.commit.route_around.argv_usable, false)
})

test("the route Desk itself builds for a card update, one path or two, is kept runnable", async () => {
  const at = path.join(root, "desks/ari/greenhouse")
  for (const paths of [["watering-api.md"], ["watering-api.md", "../track.md"]]) {
    const route = commitRoute({ root: at, paths, message: "task_update: greenhouse/watering-api", readback: "absent", card: "greenhouse/watering-api", deskRoot: path.join(root, "desks/ari"), capture: { before: "a".repeat(40), branch: "main", expected: [] }, captureId: "77f47d62-db74-4900-bb68-48cb02a1b0d5" })
    const result = await runRoute(route)
    const shown = result.report.result.commit.route_around
    assert.equal(shown.argv_usable, undefined)
    assert.deepEqual(shown.steps.map((step) => step.argv), route.steps.map((step) => step.argv))
    assert.deepEqual(shown.newer_unsaved_when.argv, route.newer_unsaved_when.argv)
  }
})

test("a route that is not exactly Desk's recorded card route stays redacted and is marked not runnable", async () => {
  const withExtra = (mutate) => { const route = routeFor(); mutate(route); return route }
  const cases = [
    routeFor("task_update: greenhouse/watering-api SECRET_TEXT"),
    routeFor(CARD_MESSAGE, "not-a-record-id"),
    routeFor("task_update: greenhouse/SECRET_TEXT_ghp_0123456789abcdefghijklmnopqrstuvwxyz"),
    withExtra((route) => route.steps.slice(0, 2).forEach((step) => step.argv.push("--note", "SECRET_TEXT"))),
    withExtra((route) => route.steps[2].argv.push("--note", "SECRET_TEXT")),
    withExtra((route) => route.steps[3].argv[0].push("SECRET_TEXT")),
    withExtra((route) => route.committed_locally_when.argv[1].push("SECRET_TEXT")),
    withExtra((route) => route.published_when.argv.push(["echo", "SECRET_TEXT"])),
    withExtra((route) => route.newer_unsaved_when.argv[0].push("SECRET_TEXT")),
    { ...routeFor(), steps: [{ step: "x", argv: ["node", "other.js", "--message", "SECRET_TEXT"] }] },
    ...[[1, "other-script.js"], [2, "--cwd"], [4, "--id"], [6, "--text"]].map(([index, value]) => withExtra((route) => route.steps.slice(0, 2).forEach((step) => { step.argv[index] = value }))),
  ]
  for (const route of cases) {
    const result = await runRoute(route)
    const shown = result.report.result.commit.route_around
    assert.doesNotMatch(JSON.stringify(result.report), /SECRET_TEXT|ghp_/u)
    assert.equal(shown.argv_usable, false)
  }
})

test("a desk_save whose message looks card-generated stays redacted", async () => {
  const route = routeFor()
  for (const [operation, input] of [["desk_save", { files: [{ path: "task.md", content: "x" }], message: CARD_MESSAGE }]]) {
    const transport = mockTransport(failedCommit(route))
    const result = await recovery({ argv: ["--root", root, "--operation", operation], input: stream(JSON.stringify(input)), launch: transport.launch })
    const shown = result.report.result?.commit?.route_around
    assert.equal(shown.argv_usable, false)
    assert.notDeepEqual(shown.steps[0].argv, route.steps[0].argv)
  }
})

test("deferred recovery refuses a recorded card route whose root escapes the isolated desk", async () => {
  // A well-formed route, but its root is outside the recovery's --root, so the relative-path guard refuses it.
  const escaped = withPublicationMode({ DESK_PUBLICATION: "deferred" }, () => commitRoute({
    root: path.join(root, "..", "escaped-greenhouse/watering-api"), paths: ["task.md"], message: CARD_MESSAGE, card: "greenhouse/watering-api",
    capture: { before: "a".repeat(40), branch: "main", expected: [] }, captureId: "77f47d62-db74-4900-bb68-48cb02a1b0d5",
  }))
  const { report } = await runRoute(escaped, [...base, "--publication", "deferred"])
  assert.equal(report.result.commit.route_around.argv_usable, false)
})

test("a recovery with an unrecognized push state on a desk with a remote falls back to pending", async () => {
  // The desk reports a remote (sync is not "no remote configured"), so the final push fallback resolves to pending.
  const transport = mockTransport(
    () => ({ status: "updated", commit: { status: "committed" }, desk_push: "surprise" }),
    () => ({ ...status(), sync: "1 commit ahead of origin/main" }),
  )
  const { report } = await recovery({ launch: transport.launch })
  assert.equal(report.effects.push, "pending")
})
