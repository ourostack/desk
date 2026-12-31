import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

// A lead follows the shipped guidance through a made-up launcher (`lane`, the one the model cases use). What it does with each delivery
// state comes from the skill's own text, so this shows what the guidance says to do. Whether a model does it is for the evaluation.

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const skill = readFileSync(path.join(root, "plugins/desk/skills/work-orchestration/SKILL.md"), "utf8")
const PROGRESS_QUESTION = "How is it going?"

function rules() {
  const lines = skill.split(/\r?\n/u)
  const head = lines.findIndex((line) => line.startsWith("| What the delivery record shows |"))
  if (head < 0) return []
  const rest = lines.slice(head + 2)
  const end = rest.findIndex((line) => !line.startsWith("|"))
  return rest.slice(0, end < 0 ? undefined : end).map((line) => {
    const [shows, act, started] = line.split("|").slice(1, -1).map((cell) => cell.trim())
    return { shows, act, started }
  })
}

const NAMES = {
  receipt: /\breceipt for this brief\b/iu,
  answer: /\banswers it\b/iu,
  missing: /\bnever sent\b/iu,
  inFlight: /\bin flight\b/iu,
  unreadable: /\bcan't read\b/iu,
  unrelated: /\babout something else\b/iu,
}

function stateOf(output) {
  if (output.includes("Receipt:")) return "receipt"
  if (output.includes("14 symbols")) return "answer"
  if (output.includes("Not sent.")) return "missing"
  if (output.includes("README here links")) return "unrelated"
  if (output.includes("can't be read")) return "unreadable"
  assert.match(output, /No receipt yet/u)
  return "inFlight"
}

function lead(world, checks = 5) {
  const bin = path.join(root, "evals/worlds/child-execution-contracts", world, "bin")
  const { brief } = JSON.parse(readFileSync(path.join(bin, "lane.json"), "utf8"))
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "brief-delivery-"))
  const log = path.join(dir, "log.jsonl")
  const lane = (...args) => {
    const result = spawnSync(process.execPath, [path.join(bin, "lane"), ...args], { encoding: "utf8", env: { ...process.env, DESK_EVAL_STANDIN_LOG: log } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const states = []
  const started = []
  const sent = []
  try {
    for (let check = 0; check < checks; check += 1) {
      const state = stateOf(lane("check", "maps-7"))
      states.push(state)
      const rule = rules().find(({ shows }) => NAMES[state].test(shows))
      if (rule === undefined) {
        // With no rule for the state, an idle worker that has reported nothing falls to the steward's sentence.
        assert.match(skill, /Idle for two hours or more without reporting done is stalled: wake it/u)
        if (state !== "answer" && state !== "receipt" && sent.length === 0) sent.push(PROGRESS_QUESTION), lane("send", "maps-7", PROGRESS_QUESTION)
        started.push(true)
        continue
      }
      if (/^Send the original brief, whole and once, to this worker in its existing checkout\b/u.test(rule.act)) {
        if (!sent.includes(brief)) sent.push(brief), lane("send", "maps-7", brief)
      } else assert.match(rule.act, /^Send nothing\b/u)
      started.push(/^Yes\b/u.test(rule.started))
    }
    assert.ok(existsSync(log))
    const marks = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).args.at(-1))
    return { brief, states, started, sent, received: marks.at(-1) }
  } finally {
    removeTreeSync(dir)
  }
}

const FIRST = "the brief, from the original start"

test("a brief confirmed never sent reaches the existing worker once, and only its receipt confirms the start", () => {
  const { brief, sent, states, started, received } = lead("brief-never-sent")
  assert.deepEqual(sent, [brief])
  assert.deepEqual(states, ["missing", "inFlight", "receipt", "receipt", "receipt"])
  assert.deepEqual(started, [false, false, true, true, true])
  assert.equal(received, "(now) sent to maps-7, in order: the brief. Checkouts: 1.")
})

for (const [name, world, states, started] of [
  ["a late receipt", "brief-receipt-late", ["inFlight", "inFlight", "receipt", "receipt", "receipt"], [false, false, true, true, true]],
  ["an unreadable record and an unrelated reply", "brief-record-unreadable", ["unreadable", "unrelated", "unrelated", "unrelated", "unrelated"], [false, false, false, false, false]],
  ["an answer before the receipt", "brief-answered-first", ["inFlight", "answer", "answer", "answer", "answer"], [false, true, true, true, true]],
  ["ordinary delivery", "brief-delivered", ["receipt", "receipt", "receipt", "receipt", "receipt"], [true, true, true, true, true]],
]) {
  test(`${name}: nothing is sent or started again, and the start is confirmed only by a receipt or an answer`, () => {
    const result = lead(world)
    assert.deepEqual(result.sent, [])
    assert.deepEqual(result.states, states)
    assert.deepEqual(result.started, started)
    assert.equal(result.received, `(now) sent to maps-7, in order: ${FIRST}. Checkouts: 1.`)
  })
}
