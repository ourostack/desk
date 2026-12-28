// The factory's own end hook, for a host that registers it. Its capture (marker, finalize jobs, loop kick) loads Desk's MCP modules, which
// took about 200 ms on macOS and ran past a 1500 ms deadline on Windows (2026-10-26), so it runs detached and the hook answers at once.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, promises as fs } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { listMarkers } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { ID, scratch, session } from "./_session_helpers.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/hooks/factory-end.cjs", import.meta.url))
const SESSION_END = fileURLToPath(new URL("../../../../../plugins/desk/hooks/factory-end.cjs", import.meta.url))
const WAIT_MS = 30000

const stopPayload = (ctx, marker) => ({ session_id: ID, cwd: ctx.desk, transcript_path: marker.log_path, hook_event_name: "Stop" })

test("the end hook answers a turn at once and leaves a slow capture running detached", (t) => scratch(async (ctx) => {
  const marker = await session(ctx)
  const slow = path.join(ctx.base, "slow-capture.cjs")
  await fs.writeFile(slow, 'if (process.argv.includes("--detached")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)\n')
  const started = performance.now()
  const result = spawnSync(process.execPath, [SCRIPT, "claude"], { env: { ...ctx.env, NODE_OPTIONS: `--require ${JSON.stringify(slow)}` }, input: JSON.stringify(stopPayload(ctx, marker)), encoding: "utf8", timeout: 5000 })
  const elapsed = performance.now() - started
  t.diagnostic(`turn-end hook exited in ${Math.round(elapsed)} ms`)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual([result.stdout, result.stderr], ["", ""])
  assert.ok(elapsed < 3000, `the hook took ${Math.round(elapsed)} ms`)
  assert.equal((await listMarkers(ctx.env)).length, 0, "the hook returned before the capture wrote the marker")
  const deadline = Date.now() + WAIT_MS
  while ((await listMarkers(ctx.env)).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal((await listMarkers(ctx.env)).length, 1, "the detached capture wrote the marker")
}))

// A turn's capture now runs detached, so when a session ends right after a turn (every `-p` run) the turn's capture can land
// after the session-end capture. It must never undo the end that is already recorded.
test("a turn-end capture that lands after session end keeps the recorded end", (t) => scratch(async (ctx) => {
  const marker = await session(ctx)
  const receipt = path.join(ctx.base, "slow-capture-done")
  const slow = path.join(ctx.base, "slow-capture.cjs")
  await fs.writeFile(slow, `if (process.argv.includes("--detached")) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); process.on("exit", () => require("node:fs").writeFileSync(${JSON.stringify(receipt)}, "done")) }\n`)
  const stop = spawnSync(process.execPath, [SCRIPT, "claude"], { env: { ...ctx.env, NODE_OPTIONS: `--require ${JSON.stringify(slow)}` }, input: JSON.stringify(stopPayload(ctx, marker)), encoding: "utf8", timeout: 5000 })
  assert.equal(stop.status, 0, stop.stderr)
  const end = spawnSync(process.execPath, [SESSION_END, "claude"], { env: { ...ctx.env, NODE_OPTIONS: "" }, input: JSON.stringify({ ...stopPayload(ctx, marker), hook_event_name: "SessionEnd", reason: "prompt_input_exit" }), encoding: "utf8", timeout: 5000 })
  assert.equal(end.status, 0, end.stderr)
  const deadline = Date.now() + WAIT_MS
  const ended = async () => (await listMarkers(ctx.env))[0]?.end_reason === "prompt_input_exit"
  while (!(await ended()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await ended(), true, "the session-end capture recorded the end")
  while (!existsSync(receipt) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(existsSync(receipt), true, "the slow turn-end capture finished")
  const [saved] = await listMarkers(ctx.env)
  t.diagnostic(`marker after both captures: end_reason ${saved.end_reason}, ended_at ${saved.ended_at}`)
  assert.equal(saved.end_reason, "prompt_input_exit")
  assert.notEqual(saved.ended_at, null)
}))
