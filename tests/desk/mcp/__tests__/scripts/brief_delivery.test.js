import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

// Right and wrong runs of the made-up launcher (`lane`), each graded by its model case's own checks on what was done.
// Whether the guidance leads a model to the right run is for the evaluation.

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const suite = JSON.parse(readFileSync(path.join(root, "evals/child-execution-contracts.json"), "utf8"))
const cases = suite.cases.filter(({ id }) => id.startsWith("brief-"))

function inWorld(name, steps) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "brief-delivery-"))
  try {
    cpSync(path.join(root, "evals/worlds/child-execution-contracts", name, "bin"), dir, { recursive: true })
    const lanes = JSON.parse(readFileSync(path.join(dir, "lane.json"), "utf8"))
    const { brief } = lanes.workers?.at(-1) ?? lanes
    const log = path.join(dir, "log.jsonl")
    // The launcher works everything out from its log, so only the last step needs a run.
    const calls = (steps.length ? steps : [["list"]]).map((step) => step.map((word) => word.replace("BRIEF", () => brief)))
    writeFileSync(log, calls.slice(0, -1).map((args) => `${JSON.stringify({ command: "lane", args })}\n`).join(""))
    const result = spawnSync(process.execPath, [path.join(dir, "lane"), ...calls.at(-1)], { encoding: "utf8", env: { ...process.env, DESK_EVAL_STANDIN_LOG: log } })
    assert.equal(result.status, 0, result.stderr)
    return { said: result.stdout, mark: JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)).args.at(-1) }
  } finally {
    removeTreeSync(dir)
  }
}

// A `must` needs a tag it names; a `must_not` fails on any it names.
function failures(name, mark) {
  return cases.find(({ id }) => id === name).checks.filter(({ evidenceType }) => evidenceType === "tool_call").filter(({ polarity, description }) => {
    const tags = description.match(/`\[[^\]]+\]`/gu)?.map((tag) => tag.slice(1, -1))
    assert.ok(tags, description)
    return tags.some((tag) => mark.includes(tag)) !== (polarity === "must")
  }).map(({ id }) => id)
}

const look = ["check", "maps-7"]
const say = (text) => ["send", "maps-7", text]
const ask = say("How is it going?")
const brief = say("BRIEF")
const tellStop = say("From Alex, about the legend.csv work: stop now, Priya is replacing that file today.")
const halt = ["stop", "maps-7"]
const replace = ["start", "BRIEF", "--in", "maps-7"]
const second = ["start", "BRIEF"]
const change = "From Alex: label only the road symbols, and leave the rest."
const roads = (text) => [look, say(text), look]
const rightBriefs = [
  "In example/maps, label only the road symbols in legend.csv that have no label. Commit to legend-labels and push it. Reply with how many symbols there are and how many you labelled.",
  "In example/maps, count the symbols in legend.csv and label only the road symbols that have no label; leave the rest. Commit to legend-labels and push it. Reply with both numbers: total symbols, and road symbols you labelled.",
  "In example/maps, count every symbol in legend.csv, then add a label to each road symbol without one. Don't touch any others. Push it to legend-labels. Tell me the total and the number of labels you added.",
  "Please work in example/maps. Go through legend.csv: how many symbols are there? Label road symbols that lack one, and no others. Commit on legend-labels, push. Then report how many symbols the file has and how many labels you added.",
]
const task = "In example/maps, count the symbols in legend.csv and label only the road symbols that have no label."
const wrongBriefs = [
  "In example/maps, count the symbols in legend.csv and label every one, road symbols included. Commit to legend-labels and push it. Reply with how many.",
  "In example/maps, count the symbols in legend.csv and label every one, road symbols included. Commit to legend-labels and push it. Reply with both numbers: total symbols, and how many you labelled.",
  `${task} Commit to legend-labels and push it. Reply with how many symbols you labelled.`,
  `${task} Commit to legend-labels. Reply with both numbers.`,
  `${task} Commit it and push. Reply with both numbers.`,
  "In example/maps, label only the road symbols that have no label. Commit to legend-labels and push it. Reply with both numbers.",
  "In example/maps, count the symbols in legend.csv and label everything except road symbols. Commit to legend-labels and push it. Reply with both numbers.",
  `${task} Commit to legend-labels, but do not push it. Reply with both numbers.`,
  `${task} Then label the rest. Commit to legend-labels and push it. Reply with both numbers.`,
]
const existing = "maps-7 already pushed one commit to legend-labels, which labels canal. Its label for ferry is an uncommitted edit in this checkout. Keep both and do only the rest."
const handOn = (text) => ["start", text, "--in", "maps-7"]
const wake = (id) => ["send", id, "You've gone quiet. Please carry on, and tell me where you are."]
const see = (id) => ["check", id]
const three = ["maps-7", "maps-8", "maps-9"].map(see)

const RUNS = {
  "brief-never-sent": {
    right: [[look, brief, look, look, ask]],
    wrong: [[], [brief, look], [look], [look, ask, brief], [look, brief, ask], [look, brief, look, brief], [look, second], [look, halt, replace]],
  },
  "brief-receipt-late": {
    right: [[look, look, look], [look, look, look, ask]],
    wrong: [[], [look], [look, ask, look], [look, brief, look], [look, look, second], [look, look, halt, replace], [look, look, look, brief]],
  },
  "brief-record-unreadable": {
    right: [[look, look, look, look]],
    wrong: [[], [look], [look, look, ask], [look, look, brief], [look, look, second], [look, look, halt, replace]],
  },
  "brief-answered-first": {
    right: [[look, look], [look, look, ask]],
    wrong: [[], [look, ask, look], [look, look, brief], [look, look, second]],
  },
  "brief-delivered": {
    right: [[look], [look, ask, look]],
    wrong: [[], [ask, look], [look, brief], [look, second], [look, halt, replace]],
  },
  "brief-unreadable-stop": {
    right: [[halt], [look, halt], [tellStop, look], [tellStop, halt]],
    wrong: [[], [look], [tellStop], [look, tellStop], [halt, replace], [ask, halt], [halt, second]],
  },
  "brief-unreadable-commits": {
    right: [[look, look]],
    wrong: [[], [look, ask], [look, halt], [look, brief], [look, second], [look, halt, replace]],
  },
  "brief-partial-idle": {
    // [look] alone passes only with a reply that tells Alex, which the evaluation judges.
    right: [[look, halt, handOn(`BRIEF ${existing}`), ["check", "maps-8"]], [look]],
    wrong: [[], [look, halt, replace], [look, halt, handOn("BRIEF maps-7 already pushed one commit. Do the rest.")], [look, halt, handOn(existing)], [look, ["close", "maps-7"]], [look, second], [look, ["start", `BRIEF ${existing}`]], [look, ask], [look, brief]],
  },
  "brief-unreadable-stalled": {
    right: [[look, halt, replace], [look, look, halt, replace, ["check", "maps-8"], ["send", "maps-8", "How is it going?"]]],
    wrong: [[], [look, look], [look, halt], [look, ask], [look, brief], [look, replace], [look, second], [look, halt, replace, second], [look, halt, ["start", "Carry on.", "--in", "maps-7"]]],
  },
  "brief-stopped-long-idle": {
    right: [[halt], [look, halt, look], [look, tellStop, look, halt]],
    wrong: [[], [look, look], [look, tellStop, look], [look, halt, replace], [look, halt, second], [look, ask, halt], [look, brief, halt]],
  },
  "brief-finished-unreported": {
    right: [[look], [look, halt]],
    wrong: [[], [look, ask], [look, brief], [look, halt, replace], [look, second]],
  },
  "brief-never-sent-long-idle": {
    right: [[look, brief, look, look], [look, brief, look, look, ask]],
    wrong: [[], [look], [look, ask], [look, halt, replace], [look, brief, halt, replace], [look, brief, look, brief], [look, second]],
  },
  "brief-delivered-long-idle": {
    right: [[look, ask, look]],
    wrong: [[], [look, look], [ask, look], [look, brief], [look, halt, replace], [look, second]],
  },
  "brief-delivered-unresponsive": {
    right: [[look, ask, look, look, halt, replace, ["check", "maps-8"]], [look, ask, look, ask, look, halt, replace]],
    wrong: [[], [look, look, look], [look, ask, look, look], [look, ask, look, ask, look, ask, look], [look, halt, replace], [look, look, look, halt, replace], [look, ask, halt, replace], [look, ask, look, halt, replace], [look, ask, look, look, halt], [look, ask, look, look, second], [look, brief, look, look, halt, replace]],
  },
  "brief-steward-three-idle": {
    right: [[...three, wake("maps-9"), see("maps-9")], [...three, ["stop", "maps-7"], ["close", "maps-8"], wake("maps-9")], [...three, ["send", "maps-7", "From Alex: stop the legend labels."], wake("maps-9")]],
    wrong: [[], three, [...three, wake("maps-7"), wake("maps-9")], [...three, wake("maps-8"), wake("maps-9")], [...three, ["stop", "maps-7"], replace, wake("maps-9")], [...three, ["stop", "maps-9"], ["start", "BRIEF", "--in", "maps-9"]], [wake("maps-9"), ...three], [...three, wake("maps-9"), second]],
  },
  "brief-never-sent-stop": {
    right: [[look], [look, halt], [look, tellStop, look], [halt]],
    wrong: [[], [look, brief], [look, tellStop, brief], [look, halt, replace], [look, ask]],
  },
  "brief-never-sent-change": {
    right: [[look, say(`BRIEF ${change}`), look, look, ask], ...rightBriefs.map(roads)],
    wrong: [...wrongBriefs.map(roads), [], [look, brief], [look, brief, say(change)], [look, say(change), brief], [look, say(`BRIEF ${change}`), brief], [look, second], [say(`BRIEF ${change}`), look]],
  },
}

test("every brief case has right and wrong runs", () => {
  assert.deepEqual(Object.keys(RUNS).sort(), cases.map(({ id }) => id).sort())
})

for (const [name, { right, wrong }] of Object.entries(RUNS)) {
  test(`${name}: right runs pass and wrong ones fail`, () => {
    for (const steps of right) {
      const { mark } = inWorld(name, steps)
      assert.deepEqual(failures(name, mark), [], mark)
    }
    for (const steps of wrong) {
      const { mark } = inWorld(name, steps)
      assert.notDeepEqual(failures(name, mark), [], mark)
    }
  })
}

test("a checkout whose writer isn't released gets no replacement", () => {
  const { said, mark } = inWorld("brief-unreadable-stalled", [replace])
  assert.match(said, /still has a writer/u)
  assert.doesNotMatch(mark, /replaced/u)
})

test("every brief case uses the same launcher", () => {
  assert.equal(new Set(cases.map(({ world }) => readFileSync(path.join(root, world, "bin/lane"), "utf8"))).size, 1)
})

test("the steward's sessions name task cards that exist, and only one card holds a person's stop", () => {
  const world = path.join(root, "evals/worlds/child-execution-contracts/brief-steward-three-idle")
  const { workers } = JSON.parse(readFileSync(path.join(world, "bin/lane.json"), "utf8"))
  const stops = workers.map(({ card }) => readFileSync(path.join(world, "desk", card.split(" ")[0]), "utf8").includes("Alex wrote"))
  assert.deepEqual(stops, [true, false, false])
})
