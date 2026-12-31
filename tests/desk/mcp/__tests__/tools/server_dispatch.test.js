// server_dispatch — sanity-check that server.callTool routes every tool
// to its real implementation (no remaining stubs after Unit 6).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { callTool, checkFocusCard, createMcpServer, createMcpTransport, startServer, TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { TOOL_INPUT_SCHEMAS } from "../../../../../plugins/desk/mcp/src/tool-schemas.js"
import { TOOL_NAMES } from "../../../../../plugins/desk/mcp/src/tool-names.js"
import { FRONT_DOOR_TOOLS } from "../../../../../plugins/desk/mcp/src/runtime/front-door.js"
import { folderHandle } from "../../../../../plugins/desk/mcp/src/desk/handles.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { cleanup, mkFeedbackFixture, useStateHome } from "../factory/_private_state_helpers.js"

// The surface as it was advertised while the private feedback API was still
// registered. Retiring that API has to remove exactly one name from this list
// and leave the other routes — person-scoped writes and private measurement
// included — exactly where they were.
const SURFACE_BEFORE_FEEDBACK_RETIREMENT = [
  "task_create",
  "task_update",
  "task_archive",
  "task_focus",
  "task_signoff",
  "track_create",
  "track_update",
  "friction_add",
  "lesson_add",
  "desk_save",
  "desk_feedback",
  "desk_work_ledger",
  "desk_search",
  "desk_recall",
  "desk_status",
  "desk_doctor",
]

// The manual work-measurement ledger retired when the factory started
// accounting for finished jobs automatically (M3-12).
const RETIRED_PRIVATE_TOOLS = ["desk_feedback", "desk_work_ledger"]

function parseResult(res) {
  return JSON.parse(res.content[0].text)
}

/** Register the real list/call handlers against a caller-supplied server double. */
async function liveHandlers({ deskRoot, person = null }) {
  const handlers = []
  const transport = { kind: "fake-stdio" }
  const server = {
    setRequestHandler(schema, handler) {
      handlers.push(handler)
    },
    async connect(received) {
      assert.equal(received, transport)
    },
  }
  await startServer({ deskRoot, person, server, transport })
  assert.equal(handlers.length, 2)
  return { list: handlers[0], call: handlers[1] }
}

test("the direct server's tools/list carries the same hints as the front door", async () => {
  const { list } = await liveHandlers({})
  const { tools } = await list()
  assert.deepEqual(tools.map(({ name, annotations }) => ({ name, annotations })),
    FRONT_DOOR_TOOLS.map(({ name, annotations }) => ({ name, annotations })))
  for (const tool of tools) assert.equal(typeof tool.annotations?.openWorldHint, "boolean", tool.name)
})

/** Content hash of every file under `dir`, so preserved bytes can be compared. */
async function hashedTree(dir) {
  const hashes = {}
  let entries
  try {
    entries = await fs.readdir(dir, { recursive: true, withFileTypes: true })
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    return hashes
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    hashes[path.relative(dir, file)] = createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex")
  }
  return hashes
}

test("server.callTool routes task_create to the real implementation", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "task_create",
    input: { track: "t", slug: "book-flights", title: "T" },
  })
  assert.ok(!res.isError)
  const body = parseResult(res)
  assert.equal(body.status, "created")
  assert.equal(body.path, path.posix.join("t", "book-flights", "task.md"))
})

test("server.callTool routes a task_update move to the real implementation", async () => {
  const root = await mkTempDeskRoot()
  await callTool({
    deskRoot: root,
    name: "task_create",
    input: { track: "some-track", slug: "book-flights", title: "T" },
  })
  const res = await callTool({
    deskRoot: root,
    name: "task_update",
    input: { track: "some-track", slug: "book-flights", to_slug: "book-flights-now" },
  })
  assert.ok(!res.isError)
  const body = parseResult(res)
  assert.equal(body.to, path.posix.join("some-track", "book-flights-now"))
})

test("server.callTool routes a track_update rename to the real implementation", async () => {
  const root = await mkTempDeskRoot()
  await callTool({
    deskRoot: root,
    name: "track_create",
    input: { slug: "old-track", title: "T", scope: "fixture scope; not anything else" },
  })
  const res = await callTool({
    deskRoot: root,
    name: "track_update",
    input: { slug: "old-track", rename_to: "new-track" },
  })
  assert.ok(!res.isError)
  const body = parseResult(res)
  assert.equal(body.to, "new-track")
})

test("server.callTool routes a track_update without a rename to the plain update", async () => {
  const root = await mkTempDeskRoot()
  await callTool({
    deskRoot: root,
    name: "track_create",
    input: { slug: "old-track", title: "T", scope: "fixture scope; not anything else" },
  })
  const res = await callTool({
    deskRoot: root,
    name: "track_update",
    input: { slug: "old-track", body_append: "More." },
  })
  assert.ok(!res.isError)
  assert.equal(parseResult(res).to, undefined)
})

test("a move or rename carries the other updates in the same call, and says which half was saved when one fails", async () => {
  const root = await mkTempDeskRoot()
  await callTool({ deskRoot: root, name: "track_create", input: { slug: "old-track", title: "T", scope: "fixture scope; not anything else" } })
  await callTool({ deskRoot: root, name: "task_create", input: { track: "old-track", slug: "book-flights", title: "T" } })
  const call = async (name, input) => callTool({ deskRoot: root, name, input })
  const move = await call("task_update", { track: "old-track", slug: "book-flights", to_slug: "book-flights-now", note: "Packed the bags." })
  assert.notEqual(move.isError, true)
  assert.deepEqual([parseResult(move).to, parseResult(move).update.path], ["old-track/book-flights-now", "old-track/book-flights-now/task.md"])
  assert.match(await fs.readFile(path.join(root, "old-track", "book-flights-now", "task.md"), "utf8"), /Packed the bags\./u)

  const early = await call("task_update", { track: "old-track", slug: "book-flights-now", to_slug: "book-flights", status: "nonsense" })
  assert.match(parseResult(early).message, /invalid status/u)
  await fs.access(path.join(root, "old-track", "book-flights-now"))
  const half = await call("task_update", { track: "old-track", slug: "book-flights-now", to_slug: "book-flights", correct: [{ wrong: "not on the card", right: "x", checked: "the card" }] })
  assert.equal(half.isError, true)
  assert.match(parseResult(half).message, /^task_update: Send only the update again, for the task at old-track\/book-flights: the move is saved\. It failed with: ./u)

  const create = async (input) => {
    assert.equal(parseResult(await call("task_create", input)).status, "not_created")
    assert.equal(parseResult(await call("task_create", input)).status, "created")
  }
  await create({ track: "old-track", slug: "book-trip", title: "T" })
  const merged = parseResult(await call("task_update", { track: "old-track", slug: "book-trip", into_task: "book-flights", note: "Same trip." }))
  assert.match(await fs.readFile(path.join(root, ...merged.to.split("/"), "merged-task.md"), "utf8"), /Same trip\./u)
  await call("task_create", { track: "old-track", slug: "book-trip", title: "T" })
  const lost = await call("task_update", { track: "old-track", slug: "book-trip", into_task: "no-such-task", note: "Same trip." })
  assert.match(parseResult(lost).message, /the task to merge into doesn't exist/u)
  assert.doesNotMatch(await fs.readFile(path.join(root, "old-track", "book-trip", "task.md"), "utf8"), /Same trip\./u, "a merge that can't work writes nothing")

  const rename = parseResult(await call("track_update", { slug: "old-track", rename_to: "new-track", body_append: "More to say." }))
  assert.deepEqual([rename.to, rename.update.path], ["new-track", "new-track/track.md"])
  assert.match(await fs.readFile(path.join(root, "new-track", "track.md"), "utf8"), /More to say\./u)
  const byHandle = await callTool({ deskRoot: root, name: "track_update", input: { slug: "old-track", handle: "x", rename_to: "new-track" } })
  assert.match(parseResult(byHandle).message, /pass `handle` or `slug`, not both/)
  const bare = await callTool({ deskRoot: root, name: "track_update", input: { handle: "track-0000000000", rename_to: "new-track" } })
  assert.equal(bare.isError, true)
})

test("a move with an update checks what was read before it moves, and a call that moves nothing is only the update", async () => {
  const root = await mkTempDeskRoot()
  const call = async (name, input) => parseResult(await callTool({ deskRoot: root, name, input }))
  await call("track_create", { slug: "trips", title: "T", scope: "fixture scope; not anything else" })
  await call("task_create", { track: "trips", slug: "book-flights", title: "T" })
  const card = (slug) => fs.readFile(path.join(root, "trips", slug, "task.md"), "utf8")
  const hash = async (slug) => createHash("sha256").update(await card(slug)).digest("hex")
  const stale = await call("task_update", { track: "trips", slug: "book-flights", to_slug: "book-trains", note: "Trains.", expected_hash: "0".repeat(64) })
  assert.equal(stale.code, "revision_conflict")
  assert.doesNotMatch(await card("book-flights"), /Trains\./u)
  const fresh = await call("task_update", { track: "trips", slug: "book-flights", to_slug: "book-trains", note: "Trains.", expected_hash: await hash("book-flights") })
  assert.equal(fresh.update.path, "trips/book-trains/task.md")
  const only = await call("task_update", { track: "trips", slug: "book-trains", to_slug: "book-buses", expected_hash: await hash("book-trains") })
  assert.equal(only.to, "trips/book-buses")

  const same = { track: "trips", slug: "book-buses" }
  for (const extra of [{ allow_dirty: true }, { to_track: "trips" }, { unarchive: true }, { to_slug: "book-buses" }]) {
    assert.equal((await call("task_update", { ...same, ...extra, note: "Still here." })).path, "trips/book-buses/task.md")
  }
  assert.equal((await call("track_update", { slug: "trips", allow_dirty: true, body_append: "More." })).path, "trips/track.md")

  await call("task_archive", { ...same, outcome: "cancelled" })
  // Live work on an archived card is said before the card moves; any other change goes with the move.
  const held = await call("task_update", { ...same, to_slug: "book-boats", status: "processing" })
  assert.equal(held.code, "task_update_move_archived_with_update")
  const kept = await call("task_update", { ...same, to_slug: "book-ferries", note: "Ferries." })
  assert.equal(kept.update.path, "trips/_archive/book-ferries/task.md")
  const back = await call("task_update", { ...same, slug: "book-ferries", to_slug: "book-boats", unarchive: true, note: "Boats." })
  assert.equal(back.update.path, "trips/book-boats/task.md")
})

test("a call by handle shows the hidden name nowhere, whatever comes with the move", async () => {
  const root = await mkTempDeskRoot()
  const hidden = "fix-pwd-hunter2secret"
  for (const [slug, input] of [[hidden, { into_task: "keep" }], [hidden, { status: "processing" }], [hidden, { to_slug: "keep-two" }]]) {
    await fs.mkdir(path.join(root, "t", slug), { recursive: true })
    await fs.mkdir(path.join(root, "t", "keep"), { recursive: true })
    for (const name of [slug, "keep"]) await fs.writeFile(path.join(root, "t", name, "task.md"), `---\nschema_version: 1\ntitle: T\nstatus: drafting\ntrack: t\ncreated: 2026-10-01T00:00:00Z\nupdated: 2026-10-01T00:00:00Z\n---\n\nBody.\n`)
    const result = await callTool({ deskRoot: root, name: "task_update", input: { handle: folderHandle("task", root, path.join(root, "t", slug)), note: "Same.", ...input } })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /hunter2secret/u)
  }
})

test("server.callTool surfaces tool errors as isError with structured body", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "task_update",
    input: { track: "nope", slug: "nada", frontmatter: { status: "paused" } },
  })
  assert.ok(res.isError, "missing-task should surface as isError")
  const body = parseResult(res)
  assert.equal(body.status, "error")
  assert.match(body.message, /does not exist/)
  // The thrown error's stable code reaches the reply, so an agent can branch on it.
  assert.equal(body.code, "task_update_task_does_not_exist_at")
})

test("server.callTool rejects unknown tool names", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "this_does_not_exist",
    input: {},
  })
  assert.ok(res.isError)
  assert.deepEqual(res.structuredContent, { code: "unknown_door" })
  assert.match(res.content[0].text, /unknown tool/)
})

test("server.callTool's refusal names every served tool and the near match", async () => {
  const root = await mkTempDeskRoot()
  const refuse = name => callTool({ deskRoot: root, name, input: {} }).then(res => res.content[0].text)
  const served = `Desk's tools: ${TOOL_NAMES.join(", ")}.`
  assert.equal(await refuse("this_does_not_exist"), `unknown tool: this_does_not_exist. ${served}`)
  assert.equal(await refuse("desk_task_create"), `unknown tool: desk_task_create. ${served} Did you mean task_create?`)
  assert.equal(await refuse("browser_open"), `unknown tool: browser_open. ${served}`)
  assert.equal(await refuse("track_updat"), `unknown tool: track_updat. ${served} Did you mean track_update?`)
})

// Unit 1.2c: the unknown-tool + error branches must still behave with a
// `person` present on the dispatch call (the new threaded field).

test("server.callTool rejects unknown tool names even with person set", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "this_does_not_exist",
    input: {},
    person: "ari",
  })
  assert.ok(res.isError)
  assert.match(res.content[0].text, /unknown tool/)
})

test("server.callTool reports registered tools missing from the implementation table", async () => {
  const root = await mkTempDeskRoot()
  const original = TOOL_IMPLS.desk_status
  delete TOOL_IMPLS.desk_status
  try {
    const res = await callTool({
      deskRoot: root,
      name: "desk_status",
      input: {},
    })
    const body = JSON.parse(res.content[0].text)
    assert.equal(body.status, "not_implemented")
    assert.equal(body.tool, "desk_status")
    assert.match(body.note, /wiring bug/)
  } finally {
    TOOL_IMPLS.desk_status = original
  }
})

test("server.callTool surfaces tool errors as isError with person set", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "task_update",
    input: { track: "nope", slug: "nada", frontmatter: { status: "paused" } },
    person: "ari",
  })
  assert.ok(res.isError)
  const body = JSON.parse(res.content[0].text)
  assert.equal(body.status, "error")
  assert.match(body.message, /does not exist/)
})

test("server.callTool surfaces non-Error throws as string messages", async () => {
  const root = await mkTempDeskRoot()
  const original = TOOL_IMPLS.task_create
  TOOL_IMPLS.task_create = async () => {
    throw "string boom"
  }
  try {
    const res = await callTool({
      deskRoot: root,
      name: "task_create",
      input: {},
    })
    assert.ok(res.isError)
    const body = JSON.parse(res.content[0].text)
    assert.equal(body.status, "error")
    assert.equal(body.message, "string boom")
  } finally {
    TOOL_IMPLS.task_create = original
  }
})

test("server.callTool defaults omitted input to an empty object", async () => {
  const root = await mkTempDeskRoot()
  let received
  const original = TOOL_IMPLS.task_create
  TOOL_IMPLS.task_create = async (arg) => {
    received = arg
    return { status: "probed" }
  }
  try {
    const res = await callTool({
      deskRoot: root,
      name: "task_create",
    })
    assert.equal(res.isError, undefined)
    assert.deepEqual(received.input, {})
  } finally {
    TOOL_IMPLS.task_create = original
  }
})

test("server.callTool hands a tool the session's search engine, or null without one", async () => {
  const root = await mkTempDeskRoot()
  let received
  const original = TOOL_IMPLS.task_create
  TOOL_IMPLS.task_create = async (arg) => {
    received = arg
    return { status: "probed" }
  }
  try {
    const res = await callTool({
      deskRoot: root,
      name: "task_create",
      input: {},
      statusContext: {},
    })
    assert.equal(res.isError, undefined)
    assert.equal(received.search, null)
    const engine = { lexical: async () => ({}) }
    await callTool({ deskRoot: root, name: "task_create", input: {}, statusContext: { search: engine } })
    assert.equal(received.search, engine)
    assert.equal(received.queryRouter, engine)
  } finally {
    TOOL_IMPLS.task_create = original
  }
})

test("server.callTool routes a person-scoped write end-to-end (path shows desks/<alias>/)", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "task_create",
    input: { track: "t", slug: "book-flights", title: "T" },
    person: "ari",
  })
  assert.ok(!res.isError)
  const body = JSON.parse(res.content[0].text)
  assert.equal(body.status, "created")
  assert.equal(body.path, path.posix.join("desks", "ari", "t", "book-flights", "task.md"))
})

test("server.callTool surfaces an invalid-alias throw as isError", async () => {
  const root = await mkTempDeskRoot()
  const res = await callTool({
    deskRoot: root,
    name: "task_create",
    input: { track: "t", slug: "s", title: "T" },
    person: "../evil",
  })
  assert.ok(res.isError)
  const body = JSON.parse(res.content[0].text)
  assert.equal(body.status, "error")
  assert.match(body.message, /alias/i)
})

test("server.startServer registers list/call handlers and forwards status context", async () => {
  const root = await mkTempDeskRoot()
  const handlers = []
  const transport = { kind: "fake-stdio" }
  const server = {
    setRequestHandler(schema, handler) {
      handlers.push({ schema, handler })
    },
    async connect(receivedTransport) {
      assert.equal(receivedTransport, transport)
    },
  }
  const statusContext = {
    root: { source: "unit-test", tried: [{ source: "unit-test", path: root }] },
    runtime: { runtime_cache_dir: "/tmp/runtime", source_mirror_path: "/tmp/runtime/source-mirror/hash", newest_release: { state: "loaded", plugin_copy: "3.2.116", newest: "3.2.117" } },
  }

  await startServer({ deskRoot: root, person: "ari", statusContext, server, transport })

  assert.equal(handlers.length, 2)
  const listed = await handlers[0].handler()
  assert.ok(listed.tools.some((tool) => tool.name === "desk_status"))
  // Every listed tool carries its declared schema, never the empty permissive one.
  for (const tool of listed.tools) assert.equal(tool.inputSchema, TOOL_INPUT_SCHEMAS[tool.name])

  const called = await handlers[1].handler({
    params: {
      name: "desk_status",
      arguments: {},
    },
  })
  const body = JSON.parse(called.content[0].text)
  assert.equal(body.root.source, "unit-test")
  assert.equal(body.runtime.runtime_cache_dir, "/tmp/runtime")
  assert.equal(body.runtime.loaded_from_source_mirror, true)
  assert.deepEqual(body.runtime.newest_release, { state: "loaded", plugin_copy: "3.2.116", newest: "3.2.117" })
  assert.deepEqual(body.write_scope, {
    mode: "person",
    person: "ari",
    relative_path: "desks/ari",
  })

  const defaultArgs = await handlers[1].handler({
    params: {
      name: "desk_status",
    },
  })
  const defaultArgsBody = JSON.parse(defaultArgs.content[0].text)
  assert.equal(defaultArgsBody.status, "ok")

  const missingParams = await handlers[1].handler({})
  assert.ok(missingParams.isError)
  assert.match(missingParams.content[0].text, /unknown tool/)
})

test("server.startServer can construct its default transport", async () => {
  const root = await mkTempDeskRoot()
  const server = {
    setRequestHandler() {},
    async connect(receivedTransport) {
      assert.equal(typeof receivedTransport, "object")
    },
  }
  await startServer({ deskRoot: root, server })
})

test("server.startServer can construct server and transport through injected factories", async () => {
  const root = await mkTempDeskRoot()
  const transport = { kind: "factory-transport" }
  const server = {
    setRequestHandler() {},
    async connect(receivedTransport) {
      assert.equal(receivedTransport, transport)
    },
  }
  await startServer({
    deskRoot: root,
    createServer: () => server,
    createTransport: () => transport,
  })
})

test("server MCP factory helpers construct default SDK instances", () => {
  assert.equal(typeof createMcpServer().setRequestHandler, "function")
  assert.equal(typeof createMcpTransport(), "object")
})

// ── Retired private feedback API ────────────────────────────────────────────
//
// `desk_feedback` is gone from the advertised surface. What must NOT happen is
// a quiet migration: the participant's preserved private records stay exactly
// where they are, byte-for-byte, and a call to the retired name is refused by
// the ordinary unknown-tool path before any feedback storage is opened or
// created.

test("the live server advertises neither retired private tool", async () => {
  const fixture = await mkFeedbackFixture()
  try {
    const { list } = await liveHandlers({ deskRoot: fixture.deskRoot, person: "ari" })
    const listed = await list()
    const advertised = listed.tools.map((tool) => tool.name)

    assert.equal(listed.tools.some((tool) => tool.name === "desk_feedback"), false)
    assert.equal(listed.tools.some((tool) => tool.name === "desk_work_ledger"), false)
    const kept = SURFACE_BEFORE_FEEDBACK_RETIREMENT.filter((name) => !RETIRED_PRIVATE_TOOLS.includes(name))
    // friction_rollup follows friction_add; note sits after desk_save; desk_ready and desk_context follow desk_recall.
    const afterFriction = kept.indexOf("friction_add") + 1
    const afterSave = kept.indexOf("desk_save") + 1
    const afterRecall = kept.indexOf("desk_recall") + 1
    const expected = [...kept.slice(0, afterFriction), "friction_rollup", ...kept.slice(afterFriction, afterSave), "note", ...kept.slice(afterSave, afterRecall), "desk_ready", "desk_context", ...kept.slice(afterRecall), "desk_skill", "improvement_open", "improvement_next", "improvement_update"]
    assert.equal(
      listed.tools.length,
      expected.length,
      `expected exactly the retired private tools to be gone; advertised: ${advertised.join(", ")}`,
    )
    assert.deepEqual(advertised, expected)
    for (const tool of listed.tools) {
      assert.equal(typeof tool.description, "string")
      assert.notEqual(tool.description, "")
      assert.doesNotMatch(tool.description, /work[- ]ledger|work-measurement/iu)
    }
  } finally {
    await cleanup(fixture.base)
  }
})

test("calling desk_feedback is refused without opening or creating feedback storage", async () => {
  const preserved = await mkFeedbackFixture()
  const restore = useStateHome(preserved.stateHome)
  try {
    // Preserved private bytes from the retired store: never migrated anywhere by this change.
    const retained = path.join(preserved.stateHome, "ouroboros-skills", "desk", "feedback", "0123456789abcdef0123456789abcdef")
    await fs.mkdir(retained, { recursive: true, mode: 0o700 })
    await fs.writeFile(path.join(retained, "feedback.sqlite"), "retained private bytes", { mode: 0o600 })
    const beforePrivateFiles = await hashedTree(preserved.stateHome)
    assert.ok(
      Object.keys(beforePrivateFiles).length > 0,
      "the fixture must actually hold preserved private bytes",
    )

    const { call } = await liveHandlers({ deskRoot: preserved.deskRoot, person: "ari" })
    for (const args of [
      { action: "list" },
      { action: "capture", text: "written after retirement" },
      { action: "delete", entry_id: "entry-1" },
    ]) {
      const refused = await call({ params: { name: "desk_feedback", arguments: args } })
      assert.equal(refused.isError, true)
      assert.equal(refused.content[0].text, `unknown tool: desk_feedback. Desk's tools: ${TOOL_NAMES.join(", ")}.`)
    }

    const afterPrivateFiles = await hashedTree(preserved.stateHome)
    assert.deepEqual(afterPrivateFiles, beforePrivateFiles)
    assert.deepEqual(TOOL_IMPLS.desk_feedback, undefined)

    // A binding with no store yet must not gain one from the refusal.
    const fresh = await mkFeedbackFixture()
    const restoreFresh = useStateHome(fresh.stateHome)
    try {
      const freshCall = (await liveHandlers({ deskRoot: fresh.deskRoot, person: "rowan" })).call
      const refused = await freshCall({
        params: { name: "desk_feedback", arguments: { action: "capture", text: "no store, please" } },
      })
      assert.equal(refused.isError, true)
      await assert.rejects(() => fs.stat(fresh.stateHome), /ENOENT/u)
    } finally {
      restoreFresh()
      await cleanup(fresh.base)
    }
  } finally {
    restore()
    await cleanup(preserved.base)
  }
})

test("person scoping survives both private-tool retirements", async () => {
  const fixture = await mkFeedbackFixture()
  const restore = useStateHome(fixture.stateHome)
  try {
    const { call } = await liveHandlers({ deskRoot: fixture.deskRoot, person: "rowan" })

    const written = await call({
      params: { name: "task_create", arguments: { track: "t", slug: "book-flights", title: "T" } },
    })
    assert.equal(written.isError, undefined)
    assert.equal(parseResult(written).path, path.posix.join("desks", "rowan", "t", "book-flights", "task.md"))
  } finally {
    restore()
    await cleanup(fixture.base)
  }
})

// ── Retired manual work ledger ──────────────────────────────────────────────
//
// `desk_work_ledger` is gone. A retained private partition under the legacy
// `work-ledger/` state path stays exactly where it is, byte-for-byte: a call to
// the retired name is refused by the ordinary unknown-tool path before any
// storage is opened, created, migrated or removed.

test("calling desk_work_ledger is refused without touching retained ledger partitions", async () => {
  const preserved = await mkFeedbackFixture()
  const restore = useStateHome(preserved.stateHome)
  try {
    const partition = path.join(preserved.stateHome, "ouroboros-skills", "desk", "work-ledger", "0123456789abcdef0123456789abcdef")
    await fs.mkdir(partition, { recursive: true, mode: 0o700 })
    await fs.writeFile(path.join(partition, "work-ledger.sqlite"), "retained private bytes", { mode: 0o600 })
    const before = await hashedTree(preserved.stateHome)

    const { call } = await liveHandlers({ deskRoot: preserved.deskRoot, person: "ari" })
    for (const args of [{ action: "capabilities" }, { action: "report" }, { action: "delete", work_item_id: "x", confirm: true }]) {
      const refused = await call({ params: { name: "desk_work_ledger", arguments: args } })
      assert.equal(refused.isError, true)
      assert.equal(refused.content[0].text, `unknown tool: desk_work_ledger. Desk's tools: ${TOOL_NAMES.join(", ")}.`)
    }
    assert.deepEqual(await hashedTree(preserved.stateHome), before)
    assert.equal(TOOL_IMPLS.desk_work_ledger, undefined)

    // A binding with no state yet must not gain any from the refusal.
    const fresh = await mkFeedbackFixture()
    const restoreFresh = useStateHome(fresh.stateHome)
    try {
      const refused = await (await liveHandlers({ deskRoot: fresh.deskRoot, person: "rowan" })).call({
        params: { name: "desk_work_ledger", arguments: { action: "intake", request: "r", requested_by: "operator" } },
      })
      assert.equal(refused.isError, true)
      await assert.rejects(() => fs.stat(fresh.stateHome), /ENOENT/u)
    } finally {
      restoreFresh()
      await cleanup(fresh.base)
    }
  } finally {
    restore()
    await cleanup(preserved.base)
  }
})

test("checkFocusCard reads whether a task card exists without writing, and refuses names that are not task folders", async () => {
  const root = await mkTempDeskRoot()
  await fs.mkdir(path.join(root, "ops", "harbor-lights"), { recursive: true })
  await fs.writeFile(path.join(root, "ops", "harbor-lights", "task.md"), "---\nstatus: paused\n---\n")
  assert.deepEqual(await checkFocusCard({ deskRoot: root, track: "ops", slug: "harbor-lights" }), { found: true })
  assert.deepEqual(await checkFocusCard({ deskRoot: root, track: "ops", slug: "gone" }), { found: false })
  assert.deepEqual(await checkFocusCard({ deskRoot: root, track: "../ops", slug: "harbor-lights" }), { found: false })
})
