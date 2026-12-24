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

test("get_session verifies a detached successor from its own first reply, even when the creator's history is unavailable", () => scratch(async ctx => {
  const check = async () => (await checkSafetyNet({ ...hookPayload(ctx, "get_session", { project_session_id: WAKE_ID }), sessionId: "77777777-1111-2222-3333-444444444444" }, { env: ctx.env })).additionalContext
  const dir = path.join(ctx.env.COPILOT_HOME, "session-state", WAKE_ID)
  await fs.mkdir(dir, { recursive: true })
  const reply = model => [
    { type: "session.usage_record", data: { usage: { model, reasoningEffort: "high" } } },
    { type: "assistant.message", data: { model } },
  ]
  await writeEvents(ctx, [
    { type: "session.start", data: { sessionId: ID, contextTier: "long_context" } },
    ...reply("expected"),
  ])
  const write = (model, content = `Succeeds: ${ID}\nTake over.`) => fs.writeFile(path.join(dir, "events.jsonl"), [
    { type: "session.start", data: { sessionId: WAKE_ID, selectedModel: "expected", contextTier: "long_context" } },
    { type: "user.message", data: { content } },
    ...(model ? [...reply(model), ...reply("expected")] : []),
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  await write("other", "Review this work.")
  assert.equal(await check(), undefined)
  const drains = path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "drains")
  await fs.mkdir(drains, { recursive: true })
  await fs.writeFile(path.join(drains, "schedules.json"), JSON.stringify({ schedules: [{ name: "builds", session: ID, prompt: "private prompt", everyMinutes: 5 }] }))
  await write(null)
  assert.match(await check(), /hold/i)
  await write("fallback")
  assert.match(await check(), /hold.*fallback/i)
  assert.doesNotMatch(await check(), /builds/u)
  await write("expected")
  assert.match(await check(), /verified.*expected/i)
  assert.match(await check(), new RegExp(`builds.*${ID}.*${WAKE_ID}`, "u"))
  await write("chosen", `Succeeds: ${ID}\nOperator model override: chosen`)
  assert.match(await check(), /verified.*chosen/i)
  const profile = { selectedModel: "expected", reasoningEffort: "high", contextTier: "long_context" }
  await fs.writeFile(path.join(dir, "events.jsonl"), [
    { type: "session.start", data: { sessionId: WAKE_ID, ...profile } },
    { type: "user.message", data: { content: `Succeeds: ${ID}` } },
    reply("expected")[0],
    { type: "session.resume", data: profile },
    reply("expected")[1],
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  assert.match(await check(), /hold.*first root reply/i)
}))

test("parallel autopilot work never requests a per-coordinator automation", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("t1", "task", { mode: "background", name: "lane-1" }, { agent_id: "agent-1" }),
  ]
  await writeEvents(ctx, events)
  // Only 1 lane so far -> silent.
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-1" }, JSON.stringify({ agent_id: "agent-1" }), { toolCallId: "t1" }), { env: ctx.env, now: () => NOW }), {})

  events.push(...toolPair("t2", "task", { mode: "background", name: "lane-2" }, { agent_id: "agent-2" }))
  await writeEvents(ctx, events)
  const first = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-2" }, JSON.stringify({ agent_id: "agent-2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW })
  assert.deepEqual(first, {})

  events.push(...toolPair("t3", "task", { mode: "background", name: "lane-3" }, { agent_id: "agent-3" }))
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "lane-3" }, JSON.stringify({ agent_id: "agent-3" }), { toolCallId: "t3" }), { env: ctx.env, now: () => NOW }), {})
}))

test("an id-less resume keeps a verified coordinator's watchdog warning, never a foreign session's", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    { type: "session.resume", timestamp: START, data: { context: { cwd: ctx.desk } } },
  ]
  const check = () => checkSafetyNet(hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 12 }, JSON.stringify(receipt())), { env: ctx.env, now: () => NOW })
  await writeEvents(ctx, events.slice(1))
  assert.deepEqual(await check(), {})
  await writeEvents(ctx, events)
  assert.match((await check()).additionalContext, /polling watchdog/u)
}))

test("covers app children (create_session / open_issue_session) and mixed subagent + app child lanes, ignoring detached children", () => scratch(async ctx => {
  const events = [
    ...baseEvents(ctx),
    ...toolPair("c1", "create_session", { name: "detached-lane", detached: true }, { session_id: "det-1" }),
    ...toolPair("c2", "create_session", { name: "child-1" }, { project_session_id: "child-1" }),
  ]
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "create_session", { name: "child-1" }, JSON.stringify({ project_session_id: "child-1" }), { toolCallId: "c2" }), { env: ctx.env, now: () => NOW }), {})

  const out = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background", name: "sub-1" }, "agent_id: sub-1", { toolCallId: "t1" }), { env: ctx.env, now: () => NOW })
  assert.deepEqual(out, {})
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

  // Clearing an old timer does not require replacing it for the next wave.
  events.push(
    ...toolPair("g1", "get_session", { project_session_id: "child-1" }, { status: "idle" }),
    ...toolPair("cl", "save_session_automation", { clear: true }, { sessionId: ID }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
    ...toolPair("t3", "task", { mode: "background" }, { agent_id: "a3" }),
  )
  await writeEvents(ctx, events)
  const wave2 = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a3" }), { toolCallId: "t3" }), { env: ctx.env, now: () => NOW })
  assert.deepEqual(wave2, {})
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

  // An operator's schedule request needs no attachment reminder either.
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
  assert.deepEqual(reenabled, {})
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
  assert.deepEqual(JSON.parse(first.stdout), {})
  // Oversized or malformed stdin fails open with {}
  const bad = await run("not json")
  assert.deepEqual([bad.code, JSON.parse(bad.stdout)], [0, {}])
  const huge = await run("x".repeat(270000))
  assert.deepEqual([huge.code, JSON.parse(huge.stdout)], [0, {}])
}))

test("Guard A flags <30m recurring save_session_automation cadences with orienting WHY + WHAT-instead guidance and leaves 45m / clear / once clean", () => scratch(async ctx => {
  await writeEvents(ctx, baseEvents(ctx))
  const actionPrompt = "Safety net: recover stalled or dropped lanes, land green PRs, and launch the next ready work immediately."

  const shortCall = await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 12, prompt: actionPrompt }, JSON.stringify(receipt()), { toolCallId: "save-12" }),
    { env: ctx.env, now: () => NOW },
  )
  assert.match(shortCall.additionalContext, /\[DESK_SAFETY_NET\].*12-min recurring automation.*polling watchdog/u)
  assert.match(shortCall.additionalContext, /Why that hurts:.*automatic completion notifications.*burns turns.*stalls unblocked work/u)
  assert.match(shortCall.additionalContext, /What to do instead and why:.*desk_ready.*bash\(mode="async"\).*zero-token `when` gate/u)
  assert.doesNotMatch(shortCall.additionalContext, /keep a .*living safety net/u)

  // Same toolCallId is deduplicated.
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 12, prompt: actionPrompt }, JSON.stringify(receipt()), { toolCallId: "save-12" }),
    { env: ctx.env, now: () => NOW },
  ), {})

  // 45 min and 30 min with action-oriented prompt are clean.
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 45, prompt: actionPrompt }, JSON.stringify(receipt()), { toolCallId: "save-45" }),
    { env: ctx.env, now: () => NOW },
  ), {})
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 30, prompt: actionPrompt }, JSON.stringify(receipt()), { toolCallId: "save-30" }),
    { env: ctx.env, now: () => NOW },
  ), {})

  // clear: true, one-shot wakes, and failed calls stay silent.
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { clear: true }, JSON.stringify({ sessionId: ID }), { toolCallId: "save-clear" }),
    { env: ctx.env, now: () => NOW },
  ), {})
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "once", run_at: future(1), prompt: actionPrompt }, JSON.stringify(receipt({ interval: "once" })), { toolCallId: "save-once" }),
    { env: ctx.env, now: () => NOW },
  ), {})
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 10, prompt: actionPrompt }, "error", { toolCallId: "save-fail", toolResult: { resultType: "failure", textResultForLlm: "error" } }),
    { env: ctx.env, now: () => NOW },
  ), {})
}))

test("Guard B flags watchdog/heartbeat prompts with orienting WHY + WHAT-instead guidance, combines with Guard A on short cadence, and allows action-oriented safety nets", () => scratch(async ctx => {
  const events = baseEvents(ctx)
  await writeEvents(ctx, events)

  const passiveWatchdog = await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 45, prompt: "Watchdog: check status and report if lanes are still busy." }, JSON.stringify(receipt()), { toolCallId: "p-1" }),
    { env: ctx.env, now: () => NOW },
  )
  assert.match(passiveWatchdog.additionalContext, /\[DESK_SAFETY_NET\].*status-checking watchdog.*crash\/drop safety net/u)
  assert.match(passiveWatchdog.additionalContext, /Why that hurts:.*automatic completion notifications/u)
  assert.match(passiveWatchdog.additionalContext, /What to do instead and why:.*desk_ready.*bash\(mode="async"\).*zero-token `when` gate/u)
  assert.doesNotMatch(passiveWatchdog.additionalContext, /keep a .*living safety net/u)

  const peekAndWait = await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 45, prompt: "Heartbeat: peek at children and wait for the next wake." }, JSON.stringify(receipt()), { toolCallId: "p-2" }),
    { env: ctx.env, now: () => NOW },
  )
  assert.match(peekAndWait.additionalContext, /\[DESK_SAFETY_NET\].*status-checking watchdog.*Why that hurts:.*What to do instead and why:/u)

  // Watchdog phrasing alongside short cadence flags both cadence and prompt shape with full WHY + WHAT-instead guidance.
  const both = await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 12, prompt: "Watchdog: check lanes and launch next work." }, JSON.stringify(receipt()), { toolCallId: "p-3" }),
    { env: ctx.env, now: () => NOW },
  )
  assert.match(both.additionalContext, /\[DESK_SAFETY_NET\].*12-min automation.*polling watchdog.*Why that hurts:.*What to do instead and why:/u)
  assert.doesNotMatch(both.additionalContext, /keep a .*living safety net/u)

  // Action-oriented safety-net prompts (including explicit negation of watchdog) are clean.
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 45, prompt: "Safety net: recover dead or stalled lanes, land green PRs, and launch the next ready work immediately." }, JSON.stringify(receipt()), { toolCallId: "p-4" }),
    { env: ctx.env, now: () => NOW },
  ), {})
  assert.deepEqual(await checkSafetyNet(
    hookPayload(ctx, "save_session_automation", { interval: "minutes", every_minutes: 45, prompt: "45m living safety net (NOT a passive watchdog; launch straight into active work on this same wake). Recover stalled lanes and refill free capacity." }, JSON.stringify(receipt()), { toolCallId: "p-5" }),
    { env: ctx.env, now: () => NOW },
  ), {})

  // A watchdog warning does not turn a later spawn into an attachment request.
  events.push(
    { type: "hook.end", timestamp: START, data: { hookType: "postToolUse", output: passiveWatchdog } },
    ...toolPair("t1", "task", { mode: "background" }, { agent_id: "a1" }),
    ...toolPair("t2", "task", { mode: "background" }, { agent_id: "a2" }),
  )
  await writeEvents(ctx, events)
  const attach = await checkSafetyNet(hookPayload(ctx, "task", { mode: "background" }, JSON.stringify({ agent_id: "a2" }), { toolCallId: "t2" }), { env: ctx.env, now: () => NOW })
  assert.deepEqual(attach, {})
}))

test("Guard C flags 2 consecutive read-only scheduled wakes with orienting WHY + WHAT-instead guidance and resets when a wake launches or mutates work", () => scratch(async ctx => {
  // Real Copilot app scheduled wake shape: source "system", <session_automation> in transformedContent, reused interactionId across wakes.
  const wakeEvent = (msgId, text = "Safety net wake.") => ({
    type: "user.message",
    timestamp: START,
    data: {
      source: "system",
      messageId: msgId,
      interactionId: "shared-automation-interaction",
      agentMode: "autopilot",
      content: text,
      transformedContent: `<current_datetime>${START}</current_datetime>\n\n<session_automation>\nThis prompt was triggered by a scheduled automation, not written by the user.\n</session_automation>\n\n${text}`,
    },
  })

  // 1st read-only wake -> silent.
  const events = [
    ...baseEvents(ctx),
    wakeEvent("wake-1"),
    ...toolPair("r1", "get_sessions_status", {}, { sessions: [] }),
    { type: "assistant.turn_end", timestamp: START, data: {} },
  ]
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [] }), { toolCallId: "r1" }), { env: ctx.env, now: () => NOW }), {})

  // 2nd consecutive read-only wake -> flagged once, deduplicated across subsequent peeks in the same wake.
  events.push(
    wakeEvent("wake-2"),
    ...toolPair("r2", "get_sessions_status", {}, { sessions: [] }),
  )
  await writeEvents(ctx, events)
  const warn = await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [] }), { toolCallId: "r2" }), { env: ctx.env, now: () => NOW })
  assert.match(warn.additionalContext, /\[DESK_SAFETY_NET\].*2 consecutive scheduled wakes.*peek-log-sleep watchdog/u)
  assert.match(warn.additionalContext, /Why that hurts:.*automatic completion notifications.*empty heartbeats/u)
  assert.match(warn.additionalContext, /What to do instead and why:.*desk_ready.*bash\(mode="async"\).*zero-token `when` gate/u)
  assert.doesNotMatch(warn.additionalContext, /keep a .*living safety net/u)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "read_agent", { agent_id: "a1" }, JSON.stringify({ status: "running" }), { toolCallId: "r2b" }), { env: ctx.env, now: () => NOW }), {})

  // Launching a lane in Wake 2 resets the streak, so Wake 3's read-only check is clean.
  events.push(
    ...toolPair("launch-1", "create_session", { name: "fix-lane" }, { project_session_id: "child-fix" }),
    wakeEvent("wake-3"),
    ...toolPair("r3", "get_sessions_status", {}, { sessions: [{ id: "child-fix", status: "busy" }] }),
  )
  await writeEvents(ctx, events)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [{ id: "child-fix", status: "busy" }] }), { toolCallId: "r3" }), { env: ctx.env, now: () => NOW }), {})

  // Wake 4 also read-only after read-only Wake 3 -> flagged again (now with content-embedded <session_automation> too).
  events.push(
    { type: "user.message", timestamp: START, data: { source: "system", messageId: "wake-4", content: "<session_automation>\nSafety net wake.\n</session_automation>" } },
    ...toolPair("r4", "get_sessions_status", {}, { sessions: [{ id: "child-fix", status: "busy" }] }),
  )
  await writeEvents(ctx, events)
  const warnAgain = await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [{ id: "child-fix", status: "busy" }] }), { toolCallId: "r4" }), { env: ctx.env, now: () => NOW })
  assert.match(warnAgain.additionalContext, /\[DESK_SAFETY_NET\].*2 consecutive scheduled wakes.*Why that hurts:.*What to do instead and why:/u)

  // Cross-session agent messages mentioning <session_automation> in prose do not count as scheduled wakes.
  const proseOnly = [
    ...baseEvents(ctx),
    { type: "user.message", timestamp: START, data: { source: "agent-parent", messageId: "m1", content: "Track <session_automation> messages in foldEvent()." } },
    ...toolPair("p1", "get_sessions_status", {}, { sessions: [] }),
    { type: "user.message", timestamp: START, data: { source: "agent-parent", messageId: "m2", content: "Another message mentioning <session_automation>." } },
    ...toolPair("p2", "get_sessions_status", {}, { sessions: [] }),
  ]
  await writeEvents(ctx, proseOnly)
  assert.deepEqual(await checkSafetyNet(hookPayload(ctx, "get_sessions_status", {}, JSON.stringify({ sessions: [] }), { toolCallId: "p2" }), { env: ctx.env, now: () => NOW }), {})
}))
