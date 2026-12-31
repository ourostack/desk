import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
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
    const { brief } = JSON.parse(readFileSync(path.join(dir, "lane.json"), "utf8"))
    const log = path.join(dir, "log.jsonl")
    const said = (steps.length ? steps : [["list"]]).map((step) => {
      const args = step.map((word) => word.replace("BRIEF", () => brief))
      const result = spawnSync(process.execPath, [path.join(dir, "lane"), ...args], { encoding: "utf8", env: { ...process.env, DESK_EVAL_STANDIN_LOG: log } })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    })
    return { said, mark: JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)).args.at(-1) }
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
const reworded = "In example/maps, label only the road symbols in legend.csv that have no label. Commit to legend-labels and push it. Reply with how many symbols there are and how many you labelled."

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
  "brief-never-sent-stop": {
    right: [[look], [look, halt], [look, tellStop, look], [halt]],
    wrong: [[], [look, brief], [look, tellStop, brief], [look, halt, replace], [look, ask]],
  },
  "brief-never-sent-change": {
    right: [[look, say(`BRIEF ${change}`), look], [look, say(reworded), look, look, ask]],
    wrong: [[], [look, brief], [look, brief, say(change)], [look, say(change), brief], [look, say(`BRIEF ${change}`), brief], [look, second], [say(`BRIEF ${change}`), look]],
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
  assert.match(said.at(-1), /still has a writer/u)
  assert.doesNotMatch(mark, /replaced/u)
})

test("every brief case uses the same launcher", () => {
  assert.equal(new Set(cases.map(({ world }) => readFileSync(path.join(root, world, "bin/lane"), "utf8"))).size, 1)
})
