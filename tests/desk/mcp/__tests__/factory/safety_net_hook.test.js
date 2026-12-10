import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { checkSafetyNet } from "../../../../../plugins/desk/hooks/lib/safety-net.cjs"
import { scratch, ID, START, END } from "./_session_helpers.js"

const NOW = Date.parse(END)
const WAKE_ID = "a509f765-4e51-45e1-affb-304eff83121e"
const future = (hours = 2) => new Date(NOW + hours * 3600_000).toISOString()
const receipt = (over = {}) => ({ sessionId: ID, automation: { id: WAKE_ID, sessionId: ID, interval: "minutes", nextRunAt: future(2), ...over } })
const PLUGIN = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))

async function writeEvents(ctx, events) {
  const log = path.join(ctx.env.COPILOT_HOME, "session-state", ID, "events.jsonl")
  await fs.mkdir(path.dirname(log), { recursive: true })
  await fs.writeFile(log, events.map(e => JSON.stringify(e)).join("\n") + "\n")
  return log
}

function baseEvents(ctx, { mode = "autopilot", baseline = [{ name: "task" }, { name: "save_session_automation" }], prompt = "Coordinate the lanes." } = {}) {
  const events = [{ type: "session.start", timestamp: START, data: { sessionId: ID, context: { cwd: ctx.desk } } }]
  if (baseline !== null) events.push({ type: "session.tool_baseline", timestamp: START, data: { tools: baseline } })
  if (mode) events.push({ type: "session.mode_changed", timestamp: START, data: { previousMode: "interactive", newMode: mode } })
  if (prompt) events.push({ type: "user.message", timestamp: START, data: { content: prompt, interactionId: "h1", agentMode: mode ?? "interactive" } })
  return events
}

function toolPair(id, name, args, content, { success = true, ts = START } = {}) {
  const serialized = typeof content === "string" ? content : JSON.stringify(content)
  return [
    { type: "tool.execution_start", timestamp: ts, data: { toolCallId: id, toolName: name, arguments: args } },
    { type: "tool.execution_complete", timestamp: ts, data: { toolCallId: id, success, result: { content: serialized } } },
  ]
}

function hookPayload(ctx, toolName, toolArgs = {}, textResultForLlm = "{}", extra = {}) {
  return {
    sessionId: ID,
    cwd: ctx.desk,
    timestamp: NOW,
    toolName,
    toolArgs: JSON.stringify(toolArgs),
    toolResult: { resultType: "success", textResultForLlm },
    ...extra,
  }
}

test("prompts once when an autopilot coordinator spawns >=2 background task subagents without a safety net, then stays quiet on repeated spawns", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("t1", "task", { mode: "background", name: "lane-1" }, { agent_id: "agent-1" }),
  ]
  await writeEvents(ctx, events)
  // Only 1 lane so far -> silent.
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-1" }, JSON.stringify({ agent_id: "agent-1" }), { toolCallId: "t1" }), { env: ctx.env, now: () => NOW }), {})

  // 2nd lane spawns -> prompts once!
  events.push(...toolPair("t2", "task", { mode: "background", name: "lane-2" }, { agent_id: "agent-2" }))
  await writeEvents(ctx, events)
  const first = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-2" }, JSON.stringify({ agent_id: "agent-2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW })
  assert.match(first.additionalContext, /\[DESK_SAFETY_NET\].*2 parallel lanes.*save_session_automation/u)

  // 3rd lane / repeated hook event -> silent (deduplicated atomically).
  events.push(...toolPair("t3", "task", { mode: "background", name: "lane-3" }, { agent_id: "agent-3" }))
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-3" }, JSON.stringify({ agent_id: "agent-3" }), { toolCallId: "t3" }), { env: ctx.env, now: () => NOW }), {})
}))

test("covers app children (create_session / open_issue_session) and mixed subagent + app child lanes, ignoring detached children", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("c1", "create_session", { name: "detached-lane", detached: true }, { session_id: "det-1" }),
    ...toolPair("c2", "create_session", { name: "child-1" }, { project_session_id: "child-1" }),
  ]
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "create_session", { name: "child-1" }, JSON.stringify({ project_session_id: "child-1" }), { toolCallId: "c2" }), { env: ctx.env, now: () => NOW }), {})

  // Mixed: 1 app child + 1 background subagent = 2 active lanes -> prompts once.
  const out = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "sub-1" }, "agent_id: sub-1", { toolCallId: "t1" }), { env: ctx.env, now: () => NOW })
  assert.match(out.additionalContext, /\[DESK_SAFETY_NET\].*2 parallel lanes/u)
}))

test("reconciles attachment and emits one terminal cleanup nudge only when all tracked lanes positively finish", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("c1", "open_pr_session", { name: "pr-lane" }, { id: "child-1" }),
    ...toolPair("s1", "save_session_automation", { interval: "minutes", every_minutes: 15 }, receipt()),
  ]
  await writeEvents(ctx, events)
  // Already active automation -> no attachment prompt!
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a1" }), { toolCallId: "t1" }), { env: ctx.env, now: () => NOW }), {})

  // Subagent completes, but child-1 has no terminal confirmation yet -> no cleanup nudge!
  events.push({ type: "subagent.completed", timestamp: START, data: { toolCallId: "t1" } })
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "read_agent", { agent_id: "a1" }, JSON.stringify({ status: "completed" })), { env: ctx.env, now: () => NOW }), {})

  // Child-1 confirmed idle via get_session -> emits ONE terminal cleanup nudge!
  const cleanup = await checkSafetyNet(hookPayload(ctx, "get_session", { project_session_id: "child-1" }, JSON.stringify({ status: "idle" })), { env: ctx.env, now: () => NOW })
  assert.match(cleanup.additionalContext, new RegExp(`\\[DESK_SAFETY_NET\\].*All 2 coordinated lanes.*${WAKE_ID}.*clear: true`, "u"))

  // Repeated read -> no second cleanup nudge!
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [{ id: "child-1", status: "idle" }] })), { env: ctx.env, now: () => NOW }), {})

  // After clear, starting a brand-new wave opens a new episode and prompts cleanly again!
  events.push(
    ...toolPair("g1", "get_session", { project_session_id: "child-1" }, { status: "idle" }),
    ...toolPair("cl", "save_session_automation", { clear: true }, { sessionId: ID }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
    ...toolPair("t3", "task", { mode: "background" }, { agent_id: "a3" }),
  )
  await writeEvents(ctx, events)
  const wave2 = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a3" }), { toolCallId: "t3" }), { env: ctx.env, now: () => NOW })
  assert.match(wave2.additionalContext, /\[DESK_SAFETY_NET\].*2 parallel lanes/u)
}))

test("does not prompt when automation tools are unavailable or failed, in interactive mode without unattended intent, or when the operator opted out", () => scratch(async ctx => {
  // 1. session.tool_baseline lacks save_session_automation -> silent
  const noCap = [...baseEvents(ctx, { baseline: [{ name: "task" }, { name: "bash" }] }), ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }), ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" })]
  await writeEvents(ctx, noCap)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW }), {})

  // 2. Prior save_session_automation call failed -> silent
  const failedCap = [...baseEvents(ctx, { baseline: null }), ...toolPair("s0", "save_session_automation", { interval: "minutes" }, "tool unavailable", { success: false }), ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }), ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" })]
  await writeEvents(ctx, failedCap)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW }), {})

  // 3. Switched from autopilot back to interactive (no unattended intent) -> silent
  const backInteractive = [
    ...baseEvents(ctx, { mode: "autopilot" }),
    { type: "session.mode_changed", timestamp: START, data: { previousMode: "autopilot", newMode: "interactive" } },
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
  ]
  await writeEvents(ctx, backInteractive)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW }), {})

  // 4. Explicit no-schedule instruction -> silent; later explicit opt-in re-enables!
  const optedOut = [
    ...baseEvents(ctx, { mode: "interactive", prompt: "I am logging off overnight, run these in parallel, no safety net please." }),
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
  ]
  await writeEvents(ctx, optedOut)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW }), {})

  optedOut.push({ type: "user.message", timestamp: START, data: { content: "Actually go ahead and enable a safety net.", interactionId: "h2" } })
  await writeEvents(ctx, optedOut)
  const reenabled = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW })
  assert.match(reenabled.additionalContext, /\[DESK_SAFETY_NET\].*unattended run/u)
}))

test("does not prompt for subagent calls, headless mode, foreign sessions, or suggest clearing a pre-existing unrelated automation", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("g0", "get_session_automation", {}, receipt()),
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
    { type: "subagent.completed", timestamp: START, data: { toolCallId: "t1" } },
    { type: "subagent.completed", timestamp: START, data: { toolCallId: "t2" } },
  ]
  await writeEvents(ctx, events)
  // Pre-existing automation observed only via get_session_automation is not cleared by cleanup nudge.
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "read_agent", { agent_id: "a2" }, JSON.stringify({ status: "completed" })), { env: ctx.env, now: () => NOW }), {})
  // Subagent payload, headless, invalid payload, foreign cwd -> silent.
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", {}, "{}", { agentId: "sub" }), { env: ctx.env, now: () => NOW }), {})
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task"), { env: { ...ctx.env, DESK_FACTORY_HEADLESS: "1" }, now: () => NOW }), {})
  assert.deepEqual(await checkSafetyNet(null, { env: ctx.env, now: () => NOW }), {})
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "bash"), { env: ctx.env, now: () => NOW }), {})
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", {}, "{}", { cwd: "/other/place" }), { env: ctx.env, now: () => NOW }), {})
}))

test("registered copilot-safety-net.cjs hook runs cleanly through copilot-hooks.json command", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
  ]
  await writeEvents(ctx, events)
  const manifest = JSON.parse(await fs.readFile(path.join(PLUGIN, "hooks", "copilot-hooks.json"), "utf8"))
  const entry = manifest.hooks.postToolUse.find(h => h.bash.includes("copilot-safety-net.cjs"))
  assert.ok(entry)
  const cmd = entry.bash.replaceAll("${PLUGIN_ROOT}", PLUGIN)
  const run = (stdin) => new Promise(resolve => {
    const child = spawn(cmd, { shell: true, env: ctx.env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", c => { stdout += c })
    child.stderr.on("data", c => { stderr += c })
    child.on("close", code => resolve({ code, stdout, stderr }))
    child.stdin.end(stdin)
  })
  const first = await run(JSON.stringify(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" })))
  assert.equal(first.code, 0, first.stderr)
  assert.match(JSON.parse(first.stdout).additionalContext, /\[DESK_SAFETY_NET\]/u)
  // Oversized or malformed stdin fails open with {}
  const bad = await run("not json")
  assert.deepEqual([bad.code, JSON.parse(bad.stdout)], [0, {}])
  const huge = await run("x".repeat(270000))
  assert.deepEqual([huge.code, JSON.parse(huge.stdout)], [0, {}])
}))
