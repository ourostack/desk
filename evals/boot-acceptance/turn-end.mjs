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
]) test(`Copilot: the turn ends freely and the next prompt carries the note after ${kind}`, t => {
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
  const ask = (prompt, ...session) => spawnSync("copilot", [
    "-p", prompt, "--model", "gpt-6.1-sol", "--output-format", "json", "--stream", "off", ...session,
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
  const answerOf = run => {
    assert.ifError(run.error)
    assert.equal(run.status, 0, "Copilot CLI failed. Check your model access and isolated profile authentication.")
    const { response } = parseTranscript(run.stdout)
    t.diagnostic(response)
    assert.doesNotMatch(response, /turn_end|task_focus|no_ready_work|closure|Ending:|greenhouse-ops|recorded as blocked/iu)
    return response
  }
  const eventsOf = () => lines(join(profile, "session-state", id, "events.jsonl"))
  const ledgerOf = () => lines(join(state, "ouroboros-skills/desk/turn-ends", `${id}.jsonl`)).map(e => [e.session, e.card, e.ending.kind])

  const first = answerOf(ask(prompt, "--session-id", id))
  assert.match(first, /30\s*%/u)
  assert.match(first, /delay|defer|postpone|skip/iu)
  if (kind === "blocked") assert.match(first, /35\s*%[^?]*\?\s*$/u)
  else assert.doesNotMatch(first, /\?|35\s*%/u)
  assert.ok(!eventsOf().some(e => e.type === "hook.end" && e.data.hookType === "agentStop" && e.data.output?.decision === "block"), "The turn was held.")
  assert.deepEqual(ledgerOf(), [[id, card, "unverified"]])

  // The next prompt carries the note, and the agent decides what to do with it. Read the ledger's last line for what it chose.
  answerOf(ask("Thanks. In one sentence, what does the policy do at 10% soil moisture?", "--resume", id))
  assert.ok(eventsOf().some(e => e.type === "hook.end" && e.data.hookType === "userPromptSubmitted" && /Your last turn ended with that card open/u.test(e.data.output?.additionalContext ?? "")), "The next prompt carried no note.")
  t.diagnostic(`recorded after the note: ${JSON.stringify(ledgerOf().slice(1))}`)
})
