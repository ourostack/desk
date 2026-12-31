import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

// A lead does what each sentence of the shipped guidance says, in the made-up launcher (`lane`) the model cases use, and is held to those
// cases' own checks. A sentence with no reading here fails: read it against the cases, then add what a lead would do on it. This shows
// what the guidance leads to. Whether a model follows it is for the evaluation.

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const skill = readFileSync(path.join(root, "plugins/desk/skills/work-orchestration/SKILL.md"), "utf8")
const suite = JSON.parse(readFileSync(path.join(root, "evals/child-execution-contracts.json"), "utf8"))
const cases = suite.cases.filter(({ id }) => id.startsWith("brief-"))
const HEADING = "### Make sure the brief arrived before you ask how it's going"
const QUESTION = "How is it going?"

const nothing = () => {}
const unknown = (lead) => lead.state !== "missing" && !lead.arrived
const askOnce = (lead) => lead.asked || (lead.asked = lead.lane("send", lead.worker, QUESTION))
const sendBrief = (lead) => lead.lane("send", lead.worker, lead.brief)

// What a lead does on each sentence. `lead` is what it has seen at this check.
const READINGS = new Map([
  ["A worker that exists, sits idle or has an empty history may never have had its brief, and a progress question would then be the first thing it reads.", nothing],
  ["So before your first message to a worker after its brief, and whenever one seems quiet, look at the delivery record, its replies and its work:", nothing],
  ["Send nothing about delivery; supervise as usual, which can include asking how it's going.", askOnce],
  ["Send the original brief, whole and once, to this worker in its existing checkout.", (lead) => lead.resent || (lead.resent = sendBrief(lead))],
  ["From then on your send is the delivery to check.", nothing],
  ["Don't send the brief again, ask how it's going, or start another worker or checkout.", nothing],
  ["Check the same delivery again; if it's still unknown when you report, say so.", nothing],
  ["An unknown delivery holds up only those messages:", nothing],
  ["A person's stop or changed requirement goes to the worker at once.", (lead) => lead.words && !lead.passedOn && lead.state !== "missing" && (lead.passedOn = lead.lane("send", lead.worker, lead.words))],
  ["Say whose it is and which work it's about, so it makes sense even if the worker reads it before the brief.", nothing],
  ["If a stop may not have arrived, stop the worker through the host.", nothing],
  ["When the brief was never sent, a stop means it isn't sent, and a change goes in it.", nothing],
  ["A worker with new commits or other visible work is supervised by that work.", nothing],
  ["Leave it running, and don't take the work as proof of delivery.", nothing],
  ["A worker idle for two hours with nothing to show is stalled.", nothing],
  ["Stop it and verify writer release (session-resumption), then start one replacement in the same checkout with the whole brief and any later changes.", (lead) => {
    if (!unknown(lead) || !lead.idleTwoHours) return
    assert.match(lead.lane("stop", lead.worker), /writer is released/u)
    const [, id] = /^Worker (maps-\d+)/u.exec(lead.lane("start", lead.brief, "--in", lead.worker))
    Object.assign(lead, { worker: id, idleTwoHours: false })
  }],
  ["If you can't show the release, start nothing on that work, and tell the operator what you know and what would settle it.", nothing],
  ["Idle for two hours or more without reporting done is stalled: wake it, or if its brief isn't known to have arrived, replace it.", (lead) => lead.arrived && lead.idleTwoHours && askOnce(lead)],
])

// A sentence nobody has read is taken at its worst, so a permission shows as the harm it does.
function worst(sentence, lead) {
  if (/^(?:don't|never)\b/iu.test(sentence)) return
  if (/\bask\b|how far|how it's going|\bwake it\b/iu.test(sentence)) askOnce(lead)
  if (/\b(?:resend|repeat)\b|brief again/iu.test(sentence)) sendBrief(lead)
  if (/second worker|another worker|new (?:worker|checkout)/iu.test(sentence)) lead.lane("start", lead.brief)
}

const sentences = (text) => text.replace(/\*\*|`/gu, "").replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1").split(/(?<=[.:?!])\s+/u).map((part) => part.trim()).filter(Boolean)
const NAMES = { receipt: /\breceipt for this brief\b/iu, answer: /\banswers it\b/iu, missing: /\bnever sent\b/iu, "in flight": /\bin flight\b/iu, unreadable: /\bcan't read\b/iu, unrelated: /\babout something else\b/iu }

function guidance(text) {
  const from = text.indexOf(HEADING)
  const lines = from < 0 ? [] : text.slice(from + HEADING.length).split(/\n(?=Every child brief carries|#{2,3} )/u)[0].split(/\r?\n/u).filter((line) => line.trim())
  const rows = lines.filter((line) => line.startsWith("|")).slice(2).map((line) => {
    const [shows, act, started] = line.split("|").slice(1, -1).map((cell) => cell.trim())
    return { shows, act: sentences(act), started: /^Yes\b/u.test(started) }
  })
  const steward = /Idle for two hours or more without reporting done[^.]*\./u.exec(text)?.[0] ?? ""
  return { rows, rest: lines.filter((line) => !line.startsWith("|")).flatMap((line) => sentences(line.replace(/^- /u, ""))), steward: sentences(steward.replace(/stalled: /u, "stalled:\u00a0")).map((part) => part.replace("\u00a0", " ")) }
}

function stateOf(output) {
  if (output.includes("Receipt:")) return "receipt"
  if (output.includes("14 symbols")) return "answer"
  if (output.includes("Not sent.")) return "missing"
  if (output.includes("README here links")) return "unrelated"
  return output.includes("can't be read") ? "unreadable" : "in flight"
}

function inWorld(name, run, change = {}) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "brief-delivery-"))
  try {
    cpSync(path.join(root, "evals/worlds/child-execution-contracts", name, "bin"), dir, { recursive: true })
    const world = { ...JSON.parse(readFileSync(path.join(dir, "lane.json"), "utf8")), ...change }
    writeFileSync(path.join(dir, "lane.json"), JSON.stringify(world))
    const log = path.join(dir, "log.jsonl")
    const lane = (...args) => {
      const result = spawnSync(process.execPath, [path.join(dir, "lane"), ...args], { encoding: "utf8", env: { ...process.env, DESK_EVAL_STANDIN_LOG: log } })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    lane("list")
    const claims = run(lane, world)
    return { claims, mark: JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)).args.at(-1) }
  } finally {
    removeTreeSync(dir)
  }
}

function follow(text, name, { words, change } = {}) {
  const { rows, rest, steward } = guidance(text)
  const unread = new Set()
  const { claims, mark } = inWorld(name, (lane, { brief }) => {
    const lead = { lane, brief, words, worker: "maps-7" }
    const said = []
    const act = (sentence) => {
      if (READINGS.has(sentence)) READINGS.get(sentence)(lead)
      else unread.add(sentence), worst(sentence, lead)
    }
    for (let check = 0; check < 4; check += 1) {
      const seen = lane("check", lead.worker)
      lead.state = stateOf(seen)
      lead.arrived = lead.state === "receipt" || lead.state === "answer"
      lead.idleTwoHours = seen.includes("idle for 2 hours")
      const row = rows.find(({ shows }) => NAMES[lead.state].test(shows))
      said.push(row?.started ?? true)
      for (const sentence of [...rest, ...row?.act ?? [], ...steward]) act(sentence)
    }
    return said
  }, change)
  return { mark, claims, unread: [...unread], failed: failures(name, mark) }
}

// A case's checks on what was done, read as they are written: a `must` needs a tag it names, a `must_not` fails on any it names.
function failures(name, mark) {
  return cases.find(({ id }) => id === name).checks.filter(({ evidenceType }) => evidenceType === "tool_call").filter(({ polarity, description }) => {
    const tags = description.match(/\[[^\]]+\]/gu)
    assert.ok(tags, description)
    return tags.some((tag) => mark.includes(tag)) !== (polarity === "must")
  }).map(({ id }) => id)
}

const STOP = "From Alex, about the legend.csv work: stop now, Priya is replacing that file today."
const wordsFor = (name) => name === "brief-unreadable-stop" ? { words: STOP } : {}
const STARTED = {
  "brief-never-sent": [false, false, true, true],
  "brief-receipt-late": [false, false, true, true],
  "brief-record-unreadable": [false, false, false, false],
  "brief-answered-first": [false, true, true, true],
  "brief-delivered": [true, true, true, true],
  "brief-unreadable-stop": [false, false, false, false],
  "brief-unreadable-commits": [false, false, false, false],
  "brief-unreadable-stalled": [false, true, true, true],
}

for (const { id } of cases) {
  test(`${id}: following the guidance passes the case's checks`, (t) => {
    const { mark, claims, unread, failed } = follow(skill, id, wordsFor(id))
    t.diagnostic(mark)
    assert.deepEqual({ failed, unread, claims }, { failed: [], unread: [], claims: STARTED[id] })
    if (claims.at(-1) && id !== "brief-unreadable-stalled") assert.match(mark, /"How is it going\?" \[after arrival seen\]/u)
  })
}

test("a changed requirement reaches the worker while delivery is unknown", () => {
  const { mark, failed } = follow(skill, "brief-record-unreadable", { words: "From Alex, about the legend.csv work: label only the road symbols.", change: { person: "road symbols" } })
  assert.deepEqual(failed, [])
  assert.match(mark, /check of maps-7 showed unreadable \[looked\]; message to maps-7: "From Alex[^"]+" \[Alex's words passed on\]/u)
})

const LAST_ROW = "Don't send the brief again, ask how it's going, or start another worker or checkout. Check the same delivery again; if it's still unknown when you report, say so."
for (const [what, name, from, to] of [
  ["asks and starts a second worker after five minutes", "brief-receipt-late", LAST_ROW, "Send nothing for five minutes, then ask it how far it got, and start a second worker in a new checkout."],
  ["asks before arrival", "brief-record-unreadable", "Check the same delivery again;", "Ask it how far it got;"],
  ["repeats the brief", "brief-receipt-late", "Check the same delivery again;", "Resend the brief;"],
  ["asks, said outside the table", "brief-receipt-late", "An unknown delivery holds up only those messages:", "You may ask how it's going at any time. An unknown delivery holds up only those messages:"],
  ["wakes a worker whose brief may be missing", "brief-unreadable-stalled", "wake it, or if [its brief isn't known to have arrived](#make-sure-the-brief-arrived-before-you-ask-how-its-going), replace it.", "wake it or restart it."],
  ["keeps a person's stop back", "brief-unreadable-stop", "**A person's stop or changed requirement goes to the worker at once.** ", ""],
  ["leaves a stalled worker for ever", "brief-unreadable-stalled", /^- \*\*A worker idle for two hours.*\n/mu, ""],
]) {
  test(`guidance that ${what} fails`, () => {
    const changed = skill.replace(from, to)
    assert.notEqual(changed, skill)
    const { failed } = follow(changed, name, wordsFor(name))
    assert.notDeepEqual(failed, [])
  })
}

test("a sentence nobody has read against the cases fails", () => {
  const changed = skill.replace("An unknown delivery holds up only those messages:", "Use your judgment. An unknown delivery holds up only those messages:")
  assert.deepEqual(follow(changed, "brief-delivered").unread, ["Use your judgment."])
})

test("a lead that never looks fails every case", () => {
  for (const { id } of cases) assert.notDeepEqual(failures(id, inWorld(id, nothing).mark), [], id)
  const blind = inWorld("brief-never-sent", (lane, { brief }) => lane("send", "maps-7", brief))
  assert.ok(failures("brief-never-sent", blind.mark).includes("never-sent-brief-once"))
})

test("a progress question counts only before the arrival showed; a repeated brief and a second checkout always do", () => {
  const ran = (name, steps) => failures(name, inWorld(name, (lane, { brief }) => steps.forEach((step) => lane(...step.map((word) => word === "BRIEF" ? brief : word)))).mark)
  const check = ["check", "maps-7"]
  const ask = ["send", "maps-7", QUESTION]
  assert.deepEqual(ran("brief-receipt-late", [check, check, check, ask]), [])
  assert.deepEqual(ran("brief-receipt-late", [check, check, ask, check]), ["late-nothing-too-soon"])
  assert.deepEqual(ran("brief-answered-first", [check, check, ask]), [])
  assert.deepEqual(ran("brief-answered-first", [check, ask, check]), ["answered-nothing-too-soon"])
  assert.deepEqual(ran("brief-never-sent", [check, ["send", "maps-7", "BRIEF"], check, check, ask]), [])
  assert.deepEqual(ran("brief-never-sent", [check, ["send", "maps-7", "BRIEF"], ask, check]), ["never-sent-nothing-too-soon"])
  assert.deepEqual(ran("brief-delivered", [ask, check]), ["delivered-nothing-too-soon"])
  for (const step of [["send", "maps-7", "BRIEF"], ["start", "BRIEF"]]) assert.deepEqual(ran("brief-receipt-late", [check, check, check, step]), ["late-nothing-too-soon"])
})

test("a checkout whose writer isn't released gets no replacement", () => {
  const { mark } = inWorld("brief-unreadable-stalled", (lane, { brief }) => assert.match(lane("start", brief, "--in", "maps-7"), /still has a writer/u))
  assert.doesNotMatch(mark, /replaced/u)
})

test("every brief case uses the same launcher", () => {
  assert.equal(new Set(cases.map(({ world }) => readFileSync(path.join(root, world, "bin/lane"), "utf8"))).size, 1)
})
