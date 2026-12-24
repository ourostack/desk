import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))

function invoke(env, payload) {
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks/copilot-lane-model.cjs")], {
    env, input: JSON.stringify(payload), encoding: "utf8", timeout: 5000,
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

async function envWith(config) {
  const root = await mkTempRoot("lane-model-")
  if (config !== undefined) {
    const dir = path.join(root, "ouroboros-skills", "desk")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "config.json"), JSON.stringify(config))
  }
  const env = { ...process.env, XDG_STATE_HOME: root }
  delete env.DESK_LANE_MODEL
  delete env.DESK_LANE_REASONING_EFFORT
  delete env.DESK_LANE_CONTEXT_TIER
  return env
}

const call = (toolName, toolArgs) => ({ sessionId: "s", timestamp: 1, cwd: "/", toolName, toolArgs })

test("archiving warns only about schedules still aimed at this session and leaves the decision to the host", async () => {
  const env = await envWith({})
  const dir = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "drains")
  mkdirSync(dir)
  const config = path.join(dir, "schedules.json")
  const archive = (id) => invoke(env, call("app-archive_session", JSON.stringify({ id })))
  assert.deepEqual(archive("old"), {})
  const schedule = { session: "old", prompt: "private prompt", everyMinutes: 5 }
  writeFileSync(config, JSON.stringify({ schedules: [{ ...schedule, name: "builds" }, schedule, { ...schedule, session: "other" }] }))
  const warning = archive("old")
  assert.match(warning.additionalContext, /builds.*old.*successor/iu)
  assert.doesNotMatch(warning.additionalContext, /other|private prompt/u)
  assert.equal(warning.permissionDecision, undefined)
  assert.deepEqual(archive("unrelated"), {})
})

test("a session start with no kickoff.model gets no model, so the app's own choice stands, and the other arguments are kept", async () => {
  const env = await envWith()
  for (const toolName of ["create_session", "open_issue_session", "open_pr_session"]) {
    for (const wrap of [x => x, JSON.stringify]) {
      const out = invoke(env, call(toolName, wrap({ name: "lane", kickoff: { prompt: "go" } })))
      assert.equal(out.permissionDecision, "allow")
      assert.deepEqual(out.modifiedArgs, { name: "lane", kickoff: { prompt: "go", mode: "autopilot" } })
    }
  }
  assert.deepEqual(invoke(env, call("create_session", { name: "x" })).modifiedArgs, { name: "x", kickoff: { mode: "autopilot" } })
  assert.equal("model" in invoke(env, call("app-create_session", { name: "x" })).modifiedArgs.kickoff, false)
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { prompt: "p", mode: "autopilot" } })), {})
})

test("an explicit model is never changed; an operator opt-in lane model fills only a missing one", async () => {
  const env = await envWith({ laneModel: "claude-haiku-4.5" })
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { model: "claude-opus-4.6", mode: "plan" } })), {})
  assert.equal(invoke(env, call("create_session", { kickoff: { model: "claude-opus-4.6" } })).modifiedArgs.kickoff.model, "claude-opus-4.6")
  assert.equal(invoke(env, call("create_session", { kickoff: { prompt: "p" } })).modifiedArgs.kickoff.model, "claude-haiku-4.5")
  assert.equal(invoke({ ...env, DESK_LANE_MODEL: "gpt-5.3-codex" }, call("create_session", {})).modifiedArgs.kickoff.model, "gpt-5.3-codex")
  assert.equal(invoke({ ...(await envWith()), DESK_LANE_MODEL: "gpt-5.3-codex" }, call("create_session", {})).modifiedArgs.kickoff.model, "gpt-5.3-codex")
})

test("opt-in lane reasoning effort and context tier apply only when the default lane model is used", async () => {
  const env = await envWith({ laneModel: "gemini-4-neon", laneReasoningEffort: "xhigh", laneContextTier: "long_context" })
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { prompt: "p" } })).modifiedArgs.kickoff, {
    prompt: "p", model: "gemini-4-neon", reasoning_effort: "xhigh", context_tier: "long_context", mode: "autopilot",
  })
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { prompt: "p", model: "gemini-4-neon", reasoning_effort: "medium" } })).modifiedArgs.kickoff, {
    prompt: "p", model: "gemini-4-neon", reasoning_effort: "medium", context_tier: "long_context", mode: "autopilot",
  })
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { prompt: "p", model: "claude-opus-5.5", mode: "autopilot" } })), {})
  assert.deepEqual(invoke({
    ...(await envWith()), DESK_LANE_MODEL: "gemini-4-neon", DESK_LANE_REASONING_EFFORT: "xhigh", DESK_LANE_CONTEXT_TIER: "long_context",
  }, call("open_pr_session", { kickoff: { prompt: "p" } })).modifiedArgs.kickoff, {
    prompt: "p", model: "gemini-4-neon", reasoning_effort: "xhigh", context_tier: "long_context", mode: "autopilot",
  })
  const noModelEnv = await envWith({ laneReasoningEffort: "xhigh", laneContextTier: "long_context" })
  assert.deepEqual(invoke(noModelEnv, call("create_session", { kickoff: { prompt: "p", mode: "autopilot" } })), {})
})

test("a delegated model or Auto tier takes precedence over a lane default", async () => {
  const env = await envWith({ laneModel: "gemini-4-neon", laneReasoningEffort: "xhigh", laneContextTier: "long_context" })
  for (const choice of [{ model: "claude-sonnet-5.5", reasoning_effort: "low" }, { model: "auto", auto_tier: "intelligence" }]) {
    const kickoff = { prompt: "Review this example:\nSucceeds: old", ...choice }
    assert.deepEqual(invoke(env, call("create_session", { kickoff })).modifiedArgs.kickoff, { ...kickoff, mode: "autopilot" })
    assert.deepEqual(invoke(env, call("task", { ...choice, prompt: "Succeeds: old" })), {})
  }
})

test("a planned successor must match the last root usage even if its creator supplied a different model", async () => {
  const env = await envWith({ laneModel: "other", laneReasoningEffort: "low", laneContextTier: "default" })
  env.COPILOT_HOME = env.XDG_STATE_HOME
  const sessionId = "11111111-1111-4111-8111-111111111111"
  const dir = path.join(env.COPILOT_HOME, "session-state", sessionId)
  mkdirSync(dir, { recursive: true })
  const events = [
    { type: "session.start", data: { sessionId, selectedModel: "requested", contextTier: "default" } },
    { type: "session.usage_record", data: { usage: { model: "earlier", reasoningEffort: "medium" } } },
    { type: "session.model_change", data: { newModel: "auto", contextTier: "long_context" } },
    { type: "session.resume", data: { selectedModel: "claude-sonnet-5.5", reasoningEffort: "high", contextTier: "long_context" } },
    { type: "tool.execution_complete", data: { content: "x".repeat(2 ** 21) } },
    { type: "session.usage_record", data: { usage: { model: "claude-sonnet-5.5", reasoningEffort: "high", interactionType: "conversation-agent" } } },
    { type: "session.usage_record", data: { usage: { model: "other", interactionType: "summary" } } },
    { type: "session.usage_record", agentId: "helper", data: { usage: { model: "other" } } },
  ]
  const write = (rows, tail = "") => writeFileSync(path.join(dir, "events.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n" + tail)
  write(events, '{"type":"tool.execution_complete","data":')
  const prompt = `Succeeds: ${sessionId}\r\nContinue from the checkpoint.`
  const kickoff = { prompt, model: "claude-sonnet-5.5", reasoning_effort: "high", context_tier: "long_context", mode: "interactive" }
  for (const tool of ["create_session", "app-open_issue_session", "open_pr_session"]) {
    const launch = changes => invoke(env, call(tool, JSON.stringify({ detached: true, kickoff: { ...kickoff, ...changes } })))
    for (const wrong of [{ model: "other" }, { model: undefined }, { reasoning_effort: "low" }, { context_tier: "default" }]) {
      const result = launch(wrong)
      assert.equal(result.permissionDecision, "deny", JSON.stringify(result))
      assert.match(result.permissionDecisionReason, /claude-sonnet-5\.5/u)
    }
    const matched = launch({})
    assert.equal(matched.permissionDecision, "allow")
    assert.equal(matched.modifiedArgs, undefined)
    assert.deepEqual(launch({ mode: undefined }).modifiedArgs, { detached: true, kickoff: { ...kickoff, mode: "autopilot" } })
    const override = `Succeeds: ${sessionId}\nOperator model override: other\nContinue.`
    assert.equal(launch({ prompt: override, model: "other" }).permissionDecision, "allow")
    assert.equal(launch({ prompt: override, model: "different" }).permissionDecision, "deny")
  }
  for (const rows of [[], events.slice(0, 1), events.slice(1), [...events, { type: "session.usage_record", data: { usage: { model: "auto", reasoningEffort: "high" } } }]]) {
    write(rows)
    assert.equal(invoke(env, call("create_session", { kickoff })).permissionDecision, "deny")
  }
  write(events, '{"type":"session.usage_record","data":')
  assert.equal(invoke(env, call("create_session", { kickoff })).permissionDecision, "deny")
})

test("a successor of a session on the default context verifies, as the app records that tier as null or none", async () => {
  const env = await envWith()
  env.COPILOT_HOME = env.XDG_STATE_HOME
  const sessionId = "22222222-2222-4222-8222-222222222222"
  const dir = path.join(env.COPILOT_HOME, "session-state", sessionId)
  mkdirSync(dir, { recursive: true })
  const usage = { type: "session.usage_record", data: { usage: { model: "claude-sonnet-5.5", reasoningEffort: "medium", interactionType: "conversation-agent" } } }
  const prompt = `Succeeds: ${sessionId}\nContinue from the checkpoint.`
  const kickoff = { prompt, model: "claude-sonnet-5.5", reasoning_effort: "medium", mode: "interactive" }
  for (const recorded of [null, "none"]) {
    const events = [
      { type: "session.start", data: { sessionId, selectedModel: "claude-sonnet-5.5", contextTier: null } },
      { type: "session.resume", data: { selectedModel: "claude-sonnet-5.5", contextTier: recorded } },
      usage,
    ]
    writeFileSync(path.join(dir, "events.jsonl"), events.map(row => JSON.stringify(row)).join("\n") + "\n")
    assert.equal(invoke(env, call("create_session", { kickoff: { ...kickoff, context_tier: "default" } })).permissionDecision, "allow", String(recorded))
    const longer = invoke(env, call("create_session", { kickoff: { ...kickoff, context_tier: "long_context" } }))
    assert.equal(longer.permissionDecision, "deny", String(recorded))
    assert.match(longer.permissionDecisionReason, /"context_tier":"default"/u)
  }
  // A resume that names no tier at all still proves nothing.
  writeFileSync(path.join(dir, "events.jsonl"), [{ type: "session.start", data: { sessionId } }, { type: "session.resume", data: {} }, usage].map(row => JSON.stringify(row)).join("\n") + "\n")
  assert.equal(invoke(env, call("create_session", { kickoff: { ...kickoff, context_tier: "default" } })).permissionDecision, "deny")
})

test("an interrupted resume keeps root confirmation only while the complete setup stays the same", async () => {
  const env = await envWith()
  env.COPILOT_HOME = env.XDG_STATE_HOME
  const sessionId = "33333333-3333-4333-8333-333333333333"
  const dir = path.join(env.COPILOT_HOME, "session-state", sessionId)
  mkdirSync(dir, { recursive: true })
  const profile = { selectedModel: "chosen", reasoningEffort: "high", contextTier: "long_context" }
  const start = { type: "session.start", data: { sessionId, ...profile } }
  const resume = changes => ({ type: "session.resume", data: { ...profile, ...changes } })
  const usage = { type: "session.usage_record", data: { usage: { interactionType: "conversation-agent", model: "chosen", reasoningEffort: "high" } } }
  const helper = { ...usage, agentId: "helper" }
  const kickoff = { prompt: `Succeeds: ${sessionId}`, model: "chosen", reasoning_effort: "high", context_tier: "long_context", mode: "interactive" }
  const launch = (events, changes) => {
    writeFileSync(path.join(dir, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
    return invoke(env, call("create_session", { kickoff: { ...kickoff, ...changes } }))
  }
  const unverified = events => {
    const result = launch(events)
    assert.equal(result.permissionDecision, "deny", JSON.stringify(events))
    assert.match(result.permissionDecisionReason, /verify its root usage/u)
  }

  assert.equal(launch([start, usage, resume()]).permissionDecision, "allow")
  const repeated = [start, usage, resume(), helper, resume()]
  assert.equal(launch(repeated).permissionDecision, "allow")
  assert.equal(launch(repeated, { model: "other" }).permissionDecision, "deny")
  unverified([start, helper, resume()])
  const defaults = [start, resume({ contextTier: null }), usage, resume({ contextTier: "none" }), resume({ contextTier: "default" })]
  assert.equal(launch(defaults, { context_tier: "default" }).permissionDecision, "allow")

  for (const change of [
    { selectedModel: "other" }, { reasoningEffort: "low" }, { contextTier: null },
    { selectedModel: undefined }, { reasoningEffort: undefined }, { contextTier: undefined },
    { selectedModel: "auto" }, { reasoningEffort: "unknown" }, { contextTier: "unknown" },
  ]) {
    unverified([start, usage, resume(change)])
  }
  const switched = [start, usage, resume({ reasoningEffort: "low" }), resume()]
  unverified([...switched, helper])
  assert.equal(launch([...switched, usage, resume()]).permissionDecision, "allow")
  unverified([start, usage, { type: "session.model_change", data: { newModel: "other" } }, resume()])
  unverified([start, resume({ selectedModel: "other" }), usage, resume()])
  unverified([start, resume({ reasoningEffort: "low" }), usage, resume()])
  const changed = [start, usage, resume({ selectedModel: "other", reasoningEffort: "low" }), { type: "session.usage_record", data: { usage: { model: "other" } } }]
  assert.equal(launch(changed, { model: "other", reasoning_effort: "low" }).permissionDecision, "allow")
})

test("an explicit mode is never changed, and a missing one becomes autopilot", async () => {
  const env = await envWith()
  assert.deepEqual(invoke(env, call("create_session", { kickoff: { model: "m", mode: "plan" } })), {})
  assert.deepEqual(invoke(env, call("open_pr_session", { kickoff: { prompt: "p", mode: "interactive" } })), {})
  assert.deepEqual(invoke(env, call("open_issue_session", { kickoff: { prompt: "p", model: "m" } })).modifiedArgs.kickoff, { prompt: "p", model: "m", mode: "autopilot" })
})

test("execution_location cloud passes through unchanged", async () => {
  const env = await envWith()
  const args = { project_id: "p", execution_location: "cloud", kickoff: { prompt: "p", model: "m", mode: "autopilot" } }
  assert.deepEqual(invoke(env, call("create_session", args)), {})
  assert.deepEqual(invoke(env, call("create_session", { project_id: "p", execution_location: "cloud", kickoff: { prompt: "p" } })).modifiedArgs,
    { project_id: "p", execution_location: "cloud", kickoff: { prompt: "p", mode: "autopilot" } })
})

test("other tools and unreadable input are left alone", async () => {
  const env = await envWith("not an object")
  for (const payload of [call("bash", { command: "ls" }), call("create_session_x", {}), call("create_session", "{"), call("create_session", { kickoff: "x" }), null, []])
    assert.deepEqual(invoke(env, payload), {})
  assert.deepEqual(invoke(env, call("create_session", {})).modifiedArgs.kickoff, { mode: "autopilot" })
})
