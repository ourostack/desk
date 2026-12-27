// Hosted Desk: the flag, the refusal list, the skill list and the tool annotations.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { FRONT_DOOR_TOOLS } from "../../../../plugins/desk/mcp/src/runtime/front-door.js"
import { createDeskSession } from "../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import {
  HOSTED_SHELL_SKILLS,
  HOSTED_UNAVAILABLE,
  TOOL_ANNOTATIONS,
  hostedRefusal,
  isHosted,
} from "../../../../plugins/desk/mcp/src/runtime/hosted.js"
import { TOOL_NAMES } from "../../../../plugins/desk/mcp/src/tool-names.js"
import { mkTempRoot } from "./_temp_roots.js"

const hosted = { DESK_HOSTED: "1" }
const skillsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../plugins/desk/skills")

test("isHosted: unset, empty and 0 are off; anything else is on", () => {
  for (const env of [{}, undefined, { DESK_HOSTED: "" }, { DESK_HOSTED: "0" }]) assert.equal(isHosted(env), false)
  assert.equal(isHosted(hosted), true)
  assert.equal(isHosted({ DESK_HOSTED: " " }), true)
})

test("hostedRefusal refuses the listed tools with the exact reason and leaves the rest alone", () => {
  assert.deepEqual(hostedRefusal("improvement_next", {}, hosted), {
    status: "refused",
    code: "hosted_unavailable",
    tool: "improvement_next",
    reason: "A claimed improvement card needs a coding harness to work it; a hosted chat claim would only hold the card.",
  })
  for (const name of ["desk_recall"]) assert.equal(hostedRefusal(name, {}, hosted).reason, "Hosted Desk has no embedding endpoint; use desk_search.")
  assert.equal(hostedRefusal("task_update", {}, hosted), null)
  assert.equal(hostedRefusal("improvement_next", {}, {}), null, "an ordinary session is never refused")
  assert.equal(hostedRefusal("desk_recall", {}, { DESK_HOSTED: "0" }), null)
})

test("hostedRefusal never refuses a desk_doctor repair", () => {
  assert.equal(hostedRefusal("desk_doctor", {}, hosted), null)
  assert.equal(hostedRefusal("desk_doctor", null, hosted), null)
  assert.equal(hostedRefusal("desk_doctor", { repair: "switch_state_branch" }, hosted), null)
  assert.equal(hostedRefusal("desk_doctor", { repair: "toString" }, hosted), null)
  assert.equal(hostedRefusal("task_update", { repair: "reclaim_controller" }, hosted), null)
})

test("the lists name real tools, repairs and skills", () => {
  for (const name of Object.keys(HOSTED_UNAVAILABLE)) assert.ok(TOOL_NAMES.includes(name), name)
  for (const skill of Object.keys(HOSTED_SHELL_SKILLS)) assert.ok(existsSync(path.join(skillsDir, skill, "SKILL.md")), skill)
  for (const reason of Object.values(HOSTED_SHELL_SKILLS)) assert.ok(reason.length > 0)
})

test("TOOL_ANNOTATIONS covers every tool: read-only follows the declarations in actions/ (desk_status, the session-start health check, declares itself read-only); destructive is the two overwriting tools", () => {
  assert.deepEqual(Object.keys(TOOL_ANNOTATIONS), TOOL_NAMES)
  const readOnly = TOOL_NAMES.filter((name) => TOOL_ANNOTATIONS[name].readOnlyHint)
  assert.deepEqual(readOnly.sort(), ["desk_context", "desk_ready", "desk_recall", "desk_search", "desk_skill", "desk_status", "task_focus"])
  const destructive = TOOL_NAMES.filter((name) => TOOL_ANNOTATIONS[name].destructiveHint)
  assert.deepEqual(destructive.sort(), ["desk_save", "task_archive"])
  assert.equal(TOOL_ANNOTATIONS.desk_doctor.readOnlyHint, false)
})

test("every front-door tool carries its annotations", () => {
  assert.equal(FRONT_DOOR_TOOLS.length, TOOL_NAMES.length)
  for (const tool of FRONT_DOOR_TOOLS) assert.deepEqual(tool.annotations, TOOL_ANNOTATIONS[tool.name], tool.name)
})

async function sessionWith(t, env) {
  const base = await mkTempRoot("desk-hosted-")
  const root = path.join(base, "desk")
  mkdirSync(root, { recursive: true })
  const calls = []
  const runtime = {
    callTool: async ({ name }) => {
      calls.push(name)
      return { content: [{ type: "text", text: JSON.stringify({ status: "ok", tool: name }) }] }
    },
    createSearchEngine: () => ({ warm() {}, noteChange() {}, async close() {}, searchStatus: () => ({ state: "idle" }) }),
  }
  const session = createDeskSession({
    args: { person: null },
    env,
    deskStateDir: path.join(base, "state"),
    readinessStateHome: path.join(base, "readiness"),
    stderr: { write: () => {} },
    resolveInputs: async () => ({ root: { root, source: "explicit-root" }, activation: { activationStatus: null, readinessPolicy: { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }, stateBranch: null } }),
    loadRuntime: async () => ({ runtimeServer: runtime, runtimeStatus: { state: "ready" } }),
  })
  t.after(() => session.dispose())
  return { session, calls }
}

test("a hosted session refuses improvement_next before any implementation runs", async (t) => {
  const { session, calls } = await sessionWith(t, hosted)
  const result = await session.callTool({ name: "improvement_next" })
  assert.equal(result.isError, true)
  assert.deepEqual(JSON.parse(result.content[0].text), hostedRefusal("improvement_next", {}, hosted))
  assert.deepEqual(calls, [])
  assert.equal(JSON.parse((await session.callTool({ name: "desk_search", input: { query: "x" } })).content[0].text).tool, "desk_search")
})

test("a session without the flag still reaches the implementation", async (t) => {
  const { session, calls } = await sessionWith(t, {})
  await session.callTool({ name: "improvement_next" })
  assert.deepEqual(calls, ["improvement_next"])
})

test("a session answers desk_skill itself, before admission and without the runtime", async (t) => {
  const { session, calls } = await sessionWith(t, hosted)
  const result = await session.callTool({ name: "desk_skill", input: { name: "task-lifecycle" } })
  assert.match(result.content[0].text, /^# Desk skill: task-lifecycle/u)
  assert.match((await session.callTool({ name: "desk_skill", input: { name: "git-hygiene" } })).content[0].text, /^# Desk skill: git-hygiene\n\nLeave out the steps that need a shell\./u)
  assert.deepEqual(calls, [])
})
