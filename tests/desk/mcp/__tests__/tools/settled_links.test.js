// A card's sentence about a pull request stays as it was typed; opening the card says what GitHub says now.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { linksIn, settledLinks } from "../../../../../plugins/desk/mcp/src/tools/settled-links.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { mkTempDeskRoot } from "./_helpers.js"

const pull = (state, closedAt = null) => ({ __typename: "PullRequest", state, closedAt })
const GITHUB = {
  "sample/pumps#7": pull("MERGED", "2026-02-03T10:20:30Z"),
  "sample/pumps#8": pull("OPEN"),
  "sample/pumps#9": pull("CLOSED", "2026-02-04T01:02:03Z"),
  "sample/valves#4": { __typename: "Issue", state: "CLOSED", closedAt: "2026-02-05T01:02:03Z" },
}

// `gh api graphql` over GITHUB: a link it does not have answers null and makes gh exit 1, as the real one does.
function fakeGh(calls = []) {
  return async (args, options) => {
    calls.push({ args, options })
    const data = {}
    for (const [, alias, owner, name, number] of args[3].matchAll(/(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)) {
      const item = GITHUB[`${owner}/${name}#${number}`]
      data[alias] = item === undefined ? null : { issueOrPullRequest: item }
    }
    return { code: Object.values(data).includes(null) ? 1 : 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
}

test("linksIn finds each GitHub link once, and leaves out dated entries, fences, other hosts and file paths", () => {
  const content = [
    "Wait for sample/pumps#7 and [it](https://github.com/Sample/Pumps/pull/7), then https://github.com/sample/valves/issues/4.",
    "- 2026-01-02: sample/pumps#1 is open",
    "```", "sample/pumps#2", "```",
    "https://git.example.com/sample/pumps/pull/3 src/sample/pumps#5",
  ].join("\n")
  assert.deepEqual(linksIn(content), [{ owner: "sample", name: "pumps", number: 7 }, { owner: "sample", name: "valves", number: 4 }])
})

test("one request says which links merged or closed, leaves out the open ones and names what GitHub did not answer", async () => {
  const calls = []
  const { settled_links: said } = await settledLinks({ content: "sample/pumps#7 sample/pumps#8 sample/pumps#9 sample/valves#4 sample/gone#1", gh: fakeGh(calls) })
  assert.equal(calls.length, 1)
  assert.deepEqual(said.links, [
    "sample/pumps#7 merged 2026-02-03T10:20Z",
    "sample/pumps#9 closed without merging 2026-02-04T01:02Z",
    "sample/valves#4 issue closed 2026-02-05T01:02Z",
  ])
  assert.match(said.note, /correct it with task_update/u)
  assert.match(said.not_checked, /sample\/gone#1/u)
})

test("nothing is said when every link is open, and nothing is asked for a finished card, a card with no links or a test with no runner", async () => {
  assert.deepEqual(await settledLinks({ content: "sample/pumps#8", gh: fakeGh() }), {})
  const calls = []
  const gh = fakeGh(calls)
  for (const status of ["done", "cancelled"]) assert.deepEqual(await settledLinks({ content: "sample/pumps#7", status, gh }), {})
  assert.deepEqual(await settledLinks({ content: "no links", gh }), {})
  assert.deepEqual(await settledLinks({ content: "sample/pumps#7" }), {})
  assert.equal(calls.length, 0)
})

test("a GitHub that cannot be reached is said, never thrown and never read as open", async () => {
  for (const gh of [async () => ({ code: null, stdout: "", timedOut: true }), async () => { throw new Error("no gh") }]) {
    const { settled_links: said } = await settledLinks({ content: "sample/pumps#7", gh })
    assert.deepEqual(Object.keys(said), ["not_checked"])
    assert.match(said.not_checked, /sample\/pumps#7/u)
  }
})

test("task_focus and desk_context put it beside a quiet card's next step and leave the card as it was", async () => {
  const root = await mkTempDeskRoot()
  const file = path.join(root, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const card = "---\ntitle: New pump\nstatus: processing\n---\n\nThe pump is not merged yet: sample/pumps#7.\n\n**Next step:** When sample/pumps#8 merges, fit it.\n"
  await fs.writeFile(file, card)
  const call = { deskRoot: root, input: { track: "water", slug: "new-pump" }, gh: fakeGh() }
  const focused = await taskFocus(call)
  assert.equal(focused.next_step, "When sample/pumps#8 merges, fit it.")
  assert.deepEqual(focused.settled_links.links, ["sample/pumps#7 merged 2026-02-03T10:20Z"])
  const { task, budget } = await desk_context(call)
  assert.deepEqual(task.settled_links, focused.settled_links)
  assert.ok(budget.used_chars <= budget.char_budget)
  assert.equal(await fs.readFile(file, "utf8"), card)
  const ended = await taskFocus({ ...call, input: { ...call.input, turn_end: { kind: "done", shipped: "abc1234" } } })
  assert.equal(ended.settled_links, undefined)
})
