// Session end is one hook command per host: hooks/session-end.cjs reads the payload once and hands it to one detached worker that
// runs the unpushed-commit check (lib/sync-end.cjs). Since Epoch 3 the factory capture (lib/factory-end.cjs) is not part of it. On
// Windows each registered command is its own PowerShell process, about 0.75 s before any work, so one detached worker is the saving.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, promises as fs } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { listMarkers } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { readSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { ID, scratch, session } from "./_session_helpers.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const SCRIPT = path.join(plugin, "hooks", "session-end.cjs")
const claude = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks
const copilot = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8")).hooks
// On Windows the worker's marker write starts the ACL helper, whose cold PowerShell start may take up to its 45 s default (#626), so the wait must be longer than that (#645).
const WAIT_MS = 60000

test("each host registers exactly one session-end command, and it is session-end.cjs", () => {
  assert.deepEqual(copilot.sessionEnd, [
    { type: "command", bash: 'node "${PLUGIN_ROOT}/hooks/session-end.cjs" copilot', powershell: 'try { $deskEnd = (New-Object IO.StreamReader([Console]::OpenStandardInput())).ReadToEnd(); $env:DESK_SESSION_END = $deskEnd; Start-Process -ErrorAction Stop -WindowStyle Hidden -FilePath node -ArgumentList "`"${PLUGIN_ROOT}/hooks/session-end.cjs`" copilot --worker" } catch { if ($deskEnd) { $OutputEncoding = New-Object Text.UTF8Encoding; $deskEnd | node "${PLUGIN_ROOT}/hooks/session-end.cjs" copilot } else { node "${PLUGIN_ROOT}/hooks/session-end.cjs" copilot } }', timeoutSec: 3 },
  ])
  assert.deepEqual(claude.SessionEnd, [
    { hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-end.cjs" claude', timeout: 5 }] },
  ])
  // The only per-turn entry is the gate-only turn-end hook; the factory runs nothing after a turn.
  assert.deepEqual(claude.Stop.flatMap(e => e.hooks.map(h => h.command)), ['desk_host=claude; desk_root="${CLAUDE_PLUGIN_ROOT}"; if [ -r "${CLAUDE_PLUGIN_ROOT}/hooks/turn-end.sh" ]; then . "${CLAUDE_PLUGIN_ROOT}/hooks/turn-end.sh"; fi'])
  assert.deepEqual(copilot.agentStop.map(e => e.bash), ['desk_host=copilot; desk_root="${PLUGIN_ROOT}"; if [ -r "${PLUGIN_ROOT}/hooks/turn-end.sh" ]; then . "${PLUGIN_ROOT}/hooks/turn-end.sh"; fi'])
})

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
}

async function unpushedDesk(ctx) {
  git(ctx.desk, ["init", "-q"])
  git(ctx.desk, ["config", "user.email", "test@example.com"])
  git(ctx.desk, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(ctx.desk, "seed.md"), "seed\n")
  git(ctx.desk, ["add", "seed.md"])
  git(ctx.desk, ["commit", "-q", "-m", "seed"])
  const origin = path.join(ctx.base, "origin.git")
  await fs.mkdir(origin, { recursive: true })
  git(origin, ["init", "-q", "--bare"])
  git(ctx.desk, ["remote", "add", "origin", origin])
  git(ctx.desk, ["push", "-q", "-u", "origin", "HEAD:main"])
  await fs.writeFile(path.join(ctx.desk, "more.md"), "more\n")
  git(ctx.desk, ["add", "more.md"])
  git(ctx.desk, ["commit", "-q", "-m", "more"])
}

async function until(check) {
  const deadline = Date.now() + WAIT_MS
  while (!(await check()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  return check()
}

test("one session-end run exits at once and its one detached worker runs the unpushed check and records no factory marker", (t) => scratch(async (ctx) => {
  await unpushedDesk(ctx)
  const marker = await session(ctx)
  // Makes only the worker slow, as starting Node, loading Desk and running Git is on a loaded machine.
  const slow = path.join(ctx.base, "slow-worker.cjs")
  await fs.writeFile(slow, 'if (process.argv.includes("--worker")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)\n')
  const env = { ...ctx.env, NODE_OPTIONS: `--require ${JSON.stringify(slow)}` }
  const input = JSON.stringify({ session_id: ID, transcript_path: marker.log_path, cwd: ctx.desk, hook_event_name: "SessionEnd", reason: "prompt_input_exit" })
  const started = performance.now()
  const result = spawnSync(process.execPath, [SCRIPT, "claude"], { env, input, encoding: "utf8", timeout: 5000 })
  const elapsed = performance.now() - started
  t.diagnostic(`session-end hook exited in ${Math.round(elapsed)} ms`)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr, "")
  assert.ok(elapsed < 3000, `the session-end hook took ${Math.round(elapsed)} ms, past Copilot's 3000 ms`)
  assert.notEqual(readSyncStatus({ root: ctx.desk, env: ctx.env })?.reason, "unpushed_at_session_end", "the hook returned before its worker ran the unpushed check")
  assert.equal(await until(async () => readSyncStatus({ root: ctx.desk, env: ctx.env })?.reason === "unpushed_at_session_end"), true, "the worker ran the unpushed check")
  assert.equal((await listMarkers(ctx.env)).filter((saved) => saved.end_reason === "prompt_input_exit").length, 0, "no factory capture ran at session end")
}))

test("a Copilot sessionEnd payload reaches the unpushed check too", () => scratch(async (ctx) => {
  await unpushedDesk(ctx)
  await session(ctx, "copilot-cli")
  const input = JSON.stringify({ sessionId: ID, cwd: ctx.desk, timestamp: Date.now(), reason: "complete" })
  const result = spawnSync(process.execPath, [SCRIPT, "copilot"], { env: { ...ctx.env, NODE_OPTIONS: "" }, input, encoding: "utf8", timeout: 5000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await until(async () => readSyncStatus({ root: ctx.desk, env: ctx.env })?.reason === "unpushed_at_session_end"), true)
  assert.equal((await listMarkers(ctx.env)).some((saved) => saved.end_reason === "complete"), false)
}))

test("a worker PowerShell starts reads the payload from its environment", () => scratch(async (ctx) => {
  await unpushedDesk(ctx)
  const env = { ...ctx.env, NODE_OPTIONS: "", DESK_SESSION_END: JSON.stringify({ sessionId: ID, cwd: ctx.desk, timestamp: Date.now(), reason: "complete" }) }
  const result = spawnSync(process.execPath, [SCRIPT, "copilot", "--worker"], { env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: WAIT_MS })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readSyncStatus({ root: ctx.desk, env: ctx.env })?.reason, "unpushed_at_session_end")
}))

// A worker that Node starts keeps Windows PowerShell's output pipe open, and Copilot waits for that pipe (#4513). `spawnSync` waits for it too.
for (const { name, before = "", extra = {}, held = false, fallback } of [
  { name: "returns while its worker is still running", held: true, fallback: false },
  { name: "still runs the check where PowerShell's language is locked down", before: "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ", fallback: true },
  { name: "still runs the check when PowerShell can't start the worker", before: "function Start-Process { throw 'refused' }; ", fallback: true },
  { name: "still runs the check for a payload longer than an environment variable holds", extra: { finalMessage: "é".repeat(40000) } },
]) {
  test(`on Windows, Copilot's registered session-end command ${name}`, { skip: process.platform !== "win32" && "Windows PowerShell only" }, () => scratch(async (ctx) => {
    const desk = path.join(ctx.base, "bureau privé")
    await fs.mkdir(path.join(desk, "_meta"), { recursive: true })
    await fs.mkdir(path.join(desk, "_archive"))
    await unpushedDesk({ ...ctx, desk })
    const go = path.join(ctx.base, "go")
    const direct = path.join(ctx.base, "direct")
    const preload = path.join(ctx.base, "preload.cjs")
    await fs.writeFile(preload, `const fs = require("node:fs")
if (!process.argv.includes("--worker")) fs.writeFileSync(${JSON.stringify(direct)}, "")
else for (let n = 0; n < 900 && !fs.existsSync(${JSON.stringify(go)}); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
`)
    if (!held) await fs.writeFile(go, "")
    const env = { ...ctx.env, NODE_OPTIONS: `--require ${JSON.stringify(preload.replaceAll("\\", "/"))}` }
    delete env.DESK
    const command = copilot.sessionEnd[0].powershell.replaceAll("${PLUGIN_ROOT}", plugin.replace(/[\\/]$/u, ""))
    const input = JSON.stringify({ sessionId: ID, cwd: desk, timestamp: Date.now(), reason: "complete", ...extra })
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${before}${command}`], { cwd: desk, env, input, encoding: "utf8", timeout: 30000 })
    assert.equal(result.error, undefined, "the host was still waiting for the worker")
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "")
    if (fallback !== undefined) assert.equal(await fs.access(direct).then(() => true, () => false), fallback, "whether PowerShell fell back to the hook itself")
    if (held) assert.notEqual(readSyncStatus({ root: desk, env })?.reason, "unpushed_at_session_end", "the command returned before its worker ran the check")
    await fs.writeFile(go, "")
    assert.equal(await until(async () => readSyncStatus({ root: desk, env })?.reason === "unpushed_at_session_end"), true, "the worker ran the unpushed check")
  }))
}

test("malformed stdin, and a headless session, exit zero with no output and start no worker", () => scratch(async (ctx) => {
  await unpushedDesk(ctx)
  const marker = await session(ctx)
  const good = JSON.stringify({ session_id: ID, transcript_path: marker.log_path, cwd: ctx.desk, hook_event_name: "SessionEnd", reason: "other" })
  for (const [input, extra] of [["{", {}], [good, { DESK_FACTORY_HEADLESS: "1" }]]) {
    const result = spawnSync(process.execPath, [SCRIPT, "claude"], { env: { ...ctx.env, NODE_OPTIONS: "", ...extra }, input, encoding: "utf8", timeout: 5000 })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, "")
    assert.equal(result.stderr, "")
  }
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal((await listMarkers(ctx.env)).length, 0)
  assert.notEqual(readSyncStatus({ root: ctx.desk, env: ctx.env })?.blocked, true)
}))
