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

test("explicit claude-sonnet-* and auto are rewritten to laneModel with its extras unless laneModel itself matches", async () => {
  const env = await envWith({ laneModel: "gemini-4-neon", laneReasoningEffort: "xhigh", laneContextTier: "long_context" })
  for (const bad of ["claude-sonnet-5.5", "claude-sonnet", "CLAUDE-SONNET-4.5", "auto", "Auto"]) {
    const out = invoke(env, call("create_session", {
      kickoff: { prompt: "p", model: bad, auto_tier: "intelligence", reasoning_effort: "low", context_tier: "default", mode: "autopilot" },
    }))
    assert.equal(out.permissionDecision, "allow", bad)
    assert.deepEqual(out.modifiedArgs.kickoff, {
      prompt: "p", model: "gemini-4-neon", reasoning_effort: "xhigh", context_tier: "long_context", mode: "autopilot",
    }, bad)
  }

  const bareLaneEnv = await envWith({ laneModel: "gemini-4-neon" })
  const stripped = invoke(bareLaneEnv, call("open_issue_session", {
    kickoff: { prompt: "p", model: "claude-sonnet-5.5", reasoning_effort: "low", context_tier: "default", mode: "autopilot" },
  }))
  assert.deepEqual(stripped.modifiedArgs.kickoff, { prompt: "p", model: "gemini-4-neon", mode: "autopilot" })

  const sonnetPreferred = await envWith({ laneModel: "claude-sonnet-5.5" })
  assert.deepEqual(invoke(sonnetPreferred, call("create_session", { kickoff: { prompt: "p", model: "claude-sonnet-5.5", mode: "autopilot" } })), {})
  assert.deepEqual(invoke(sonnetPreferred, call("create_session", { kickoff: { prompt: "p", model: "claude-sonnet-5", mode: "autopilot" } })), {})
  assert.equal(invoke(sonnetPreferred, call("create_session", { kickoff: { prompt: "p", model: "auto", mode: "autopilot" } })).modifiedArgs.kickoff.model, "claude-sonnet-5.5")

  const autoPreferred = await envWith({ laneModel: "auto" })
  assert.deepEqual(invoke(autoPreferred, call("create_session", { kickoff: { prompt: "p", model: "auto", mode: "autopilot" } })), {})

  const noDefault = await envWith()
  assert.deepEqual(invoke(noDefault, call("create_session", { kickoff: { prompt: "p", model: "claude-sonnet-5.5", mode: "autopilot" } })), {})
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
