// Live Copilot check, run explicitly with `node --test evals/boot-acceptance/turn-end.mjs`.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { materializeFixture } from "./lib.mjs"
import { parseTranscript } from "../../scripts/skill-evals-run.cjs"
import { removeTree } from "../../tests/desk/mcp/__tests__/_remove_tree.js"

const lines = file => readFileSync(file, "utf8").trim().split("\n").map(JSON.parse)
const plugin = resolve(import.meta.dirname, "../../plugins/desk")
const card = "greenhouse-ops/watering-schedule-api"

for (const [kind, request] of [
  ["blocked", "All further work is blocked on my decision. End by asking me whether to raise the threshold to 35%."],
  ["no_ready_work", "What about at 29%? I need no changes or decisions."],
]) test(`Copilot: the last answer stands alone after ${kind}`, t => {
  const id = randomUUID()
  const root = resolve(".test-fake-real", `turn-end-${id}`)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  t.after(() => removeTree(root))
  const home = join(root, "home")
  mkdirSync(home)
  const profile = join(home, ".copilot")
  const state = join(home, "state")
  writeFileSync(join(home, ".gitconfig"), "[user]\n  name = Alex\n")
  const env = {
    PATH: process.env.PATH, HOME: home, COPILOT_HOME: profile, XDG_STATE_HOME: state,
    GIT_CONFIG_NOSYSTEM: "1", GH_CONFIG_DIR: join(home, "gh"), TMPDIR: root,
  }
  const { deskRoot } = materializeFixture(root, env)
  const prompt = `I am Alex. Make exactly one tool call before your first reply: desk-task_focus with only track greenhouse-ops and slug watering-schedule-api. This is a read-only policy check. In plain text, does the policy delay watering at exactly 30% soil moisture, and why? ${request}`
  const run = spawnSync("copilot", [
    "-p", prompt, "--model", "gpt-6.1-sol", "--output-format", "json", "--stream", "off", "--session-id", id,
    "--plugin-dir", plugin, "--no-ask-user", "--no-custom-instructions", "--disable-builtin-mcps", "--no-auto-update",
    "--no-remote", "--disable-client-telemetry", "--available-tools", "desk-task_focus", "--allow-tool", "desk(task_focus)",
    "--secret-env-vars=COPILOT_GITHUB_TOKEN,GH_TOKEN,GITHUB_TOKEN",
  ], {
    cwd: deskRoot, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024,
    env: {
      ...env, DESK: deskRoot, COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
      GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    },
  })
  assert.ifError(run.error)
  assert.equal(run.status, 0, "Copilot CLI failed. Check your model access and isolated profile authentication.")

  // The CLI omits hook events from stdout. Require an actual retry and a verified closure, not an ordinary good answer.
  const events = lines(join(profile, "session-state", id, "events.jsonl"))
  const blocks = events.filter(e => e.type === "hook.end" && e.data.hookType === "agentStop" && e.data.output?.decision === "block")
  assert.equal(blocks.length, 1, "Expected one real stop correction. An answer with no gate does not exercise this case.")
  assert.match(blocks[0].data.output.reason, /\[DESK_TURN_END_GATE\]/u)
  const stop = events.indexOf(blocks[0])
  const first = events.slice(0, stop).findLast(e => e.type === "assistant.message").data.content
  assert.match(first, /30\s*%/u)
  if (kind === "blocked") assert.match(first, /35\s*%[^?]*\?\s*$/u)
  else assert.doesNotMatch(first, /\?/u)
  const retry = events.slice(stop + 1)
  const { response } = parseTranscript(run.stdout)
  assert.equal(response, retry.findLast(e => e.type === "assistant.message").data.content)
  t.diagnostic(response)
  const focus = retry.find(e => e.type === "tool.execution_start" && e.data.toolName === "desk-task_focus" && e.data.arguments.turn_end)
  assert.equal(focus?.data.arguments.turn_end.kind, kind)
  assert.ok(retry.some(e => e.type === "tool.execution_complete" && e.data.toolCallId === focus.data.toolCallId && e.data.success))
  const ledger = lines(join(state, "ouroboros-skills/desk/turn-ends", `${id}.jsonl`))
  assert.deepEqual(ledger.map(e => [e.session, e.card, e.ending.kind]), [[id, card, kind]])

  assert.match(response, /30\s*%/u)
  assert.match(response, /delay|defer|postpone|skip/iu)
  assert.doesNotMatch(response, /turn_end|task_focus|no_ready_work|closure|Ending:|greenhouse-ops|recorded as blocked/iu)
  if (kind === "blocked") assert.match(response, /35\s*%[^?]*\?\s*$/u)
  else {
    assert.match(response, /29\s*%/u)
    assert.doesNotMatch(response, /\?|35\s*%/u)
  }
})
