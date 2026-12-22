// What a capture (hooks/lib/factory-end.cjs) records in a session's marker: a capture at the end of a turn keeps a recorded end unless the
// record is absent, and one that another capture overtakes is made again on top of what that one wrote.
import { test } from "node:test"
import assert from "node:assert/strict"
import fsSync, { promises as fs } from "node:fs"
import * as path from "node:path"
import { factoryStateRoot, listMarkers } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { MAX_MARKER_BYTES } from "../../../../../plugins/desk/mcp/src/factory/marker.js"
import { ID, scratch, session } from "./_session_helpers.js"

import { runHook } from "../../../../../plugins/desk/hooks/lib/factory-end.cjs"

const payload = (ctx, marker, event) => ({ session_id: ID, cwd: ctx.desk, transcript_path: marker.log_path, hook_event_name: event, ...(event === "SessionEnd" ? { reason: "prompt_input_exit" } : {}) })

const unreadable = [
  ["the record cannot be read", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX file modes and a non-root user" : false },
    (file) => fs.chmod(file, 0o000), (file) => fs.chmod(file, 0o600)],
  ["the record is too large to read", {},
    async (file) => fs.appendFile(file, " ".repeat(MAX_MARKER_BYTES)), async () => {}],
]
for (const [name, options, spoil, restore] of unreadable) {
  test(`a turn-end capture never replaces a recorded end when ${name}`, options, () => scratch(async (ctx) => {
    const marker = await session(ctx)
    const run = (event) => runHook({ host: "claude", payload: payload(ctx, marker, event), env: ctx.env, launch: async () => {}, supportsFinalize: false })
    assert.equal(await run("SessionEnd"), "written")
    const file = path.join(await factoryStateRoot(ctx.env), "markers", `claude-code-${ID}.json`)
    await spoil(file)
    const before = await fs.stat(file, { bigint: true })
    await run("Stop")
    await restore(file)
    const after = await fs.stat(file, { bigint: true })
    assert.equal(after.ino, before.ino, "the recorded marker was not replaced")
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).end_reason, "prompt_input_exit")
  }))
}

test("a turn-end capture with no record yet still writes one", () => scratch(async (ctx) => {
  const marker = await session(ctx)
  assert.equal(await runHook({ host: "claude", payload: payload(ctx, marker, "Stop"), env: ctx.env, launch: async () => {}, supportsFinalize: false }), "written")
  const [saved] = await listMarkers(ctx.env)
  assert.equal(saved.session_id, ID)
  assert.equal(saved.end_reason, null)
}))
