// A card's sentence about a pull request stays as it was typed; opening the card says what GitHub says now.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { linksIn, settledLinks, stepRuns } from "../../../../../plugins/desk/mcp/src/tools/settled-links.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { mkTempDeskRoot } from "./_helpers.js"

const pull = (state, closedAt = null) => ({ __typename: "PullRequest", state, closedAt })
const GITHUB = {
  "sample/pumps#7": pull("MERGED", "2026-02-03T10:20:30Z"),
  "sample/pumps#8": pull("OPEN"),
  "sample/pumps#9": pull("CLOSED", "2026-02-04T01:02:03Z"),
  "sample/valves#4": { __typename: "Issue", state: "CLOSED", closedAt: "2026-02-05T01:02:03Z" },
}

const ask = (content, gh, data = {}) => settledLinks({ card: { content, data }, gh })

// `gh api graphql` over GITHUB: a link it does not have answers null and makes gh exit 1, as the real one does.
function fakeGh(calls = []) {
  return async (args, options) => {
    calls.push({ args, options })
    const data = {}
    for (const [, alias, owner, name, number] of args[5].matchAll(/(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)) {
      const item = GITHUB[`${owner}/${name}#${number}`]
      data[alias] = item === undefined ? null : { issueOrPullRequest: item }
    }
    return { code: Object.values(data).includes(null) ? 1 : 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
}

test("linksIn reads each GitHub link once from the card's current words, never from its past, a fence, another host or a file path", () => {
  const content = [
    "Wait for sample/pumps#7 and [it](https://github.com/Sample/Pumps/pull/7), then https://github.com/sample/valves/issues/4.",
    "- 2026-01-02: sample/pumps#1 is open", "  and so is sample/pumps#2", "- **2026-01-03** sample/pumps#3",
    "```", "sample/pumps#5", "```",
    "https://git.example.com/sample/pumps/pull/6 src/sample/pumps#6 the #1 priority",
    "", "## Progress log", "- sample/pumps#10 opened", "", "## Notes", "See sample/pumps#12.",
  ].join("\n")
  assert.deepEqual(linksIn(content).links.map(({ owner, name, number }) => `${owner}/${name}#${number}`), ["sample/pumps#7", "sample/valves#4", "sample/pumps#12"])
  assert.deepEqual(linksIn("## Progress log\n\n**Next step:** Wait for sample/pumps#7.\n").links, [{ owner: "sample", name: "pumps", number: 7 }], "the next step is read wherever it sits")
})

test("a bare number belongs to the card's only GitHub repository, and is named as unknown on any other card", () => {
  const link = [{ owner: "sample", name: "pumps", number: 17 }]
  for (const repo of [{ name: "sample/pumps" }, { name: "pumps", url: "https://github.com/sample/pumps.git" }]) assert.deepEqual(linksIn("PR #17", [repo, null, { name: "elsewhere" }, { name: "sample/taps", url: "https://git.example.com/sample/taps" }]), { links: link, unnamed: [] })
  assert.deepEqual(linksIn("PR #17, #17", [{ name: "sample/pumps" }, { name: "sample/valves" }]), { links: [], unnamed: ["#17"] })
  for (const repos of [[], [{ name: "sample/valves" }]]) assert.deepEqual(linksIn("#17 is https://github.com/sample/pumps/pull/17", repos), { links: link, unnamed: [] }, "a full link on the card says which repository the number is in")
  assert.deepEqual(linksIn("PR #17"), { links: [], unnamed: ["#17"] })
})

test("one request says which links merged or closed, leaves out the open ones and names what GitHub did not answer", async () => {
  const calls = []
  const { settled_links: said } = await ask("sample/pumps#7 sample/pumps#8 sample/pumps#9 sample/valves#4 sample/gone#1 #55", fakeGh(calls))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(0, 4), ["api", "graphql", "--hostname", "github.com"])
  assert.deepEqual(said.links, [
    "sample/pumps#7 merged 2026-02-03T10:20Z",
    "sample/pumps#9 closed without merging 2026-02-04T01:02Z",
    "sample/valves#4 issue closed 2026-02-05T01:02Z",
  ])
  assert.match(said.note, /fix it with task_update `correct`/u)
  assert.match(said.not_checked, /sample\/gone#1; the card does not say which repository #55 is in/u)
})

test("nothing is said when every link is open, and nothing is asked for a finished card, a card with no links or a test with no runner", async () => {
  assert.deepEqual(await ask("sample/pumps#8", fakeGh()), {})
  const calls = []
  const gh = fakeGh(calls)
  for (const status of ["done", "cancelled"]) assert.deepEqual(await ask("sample/pumps#7", gh, { status }), {})
  assert.deepEqual(await ask("no links", gh), {})
  assert.deepEqual(await ask("sample/pumps#7"), {})
  assert.match((await ask("PR #55", gh)).settled_links.not_checked, /^the card does not say/u)
  assert.equal(calls.length, 0)
})

test("a GitHub that cannot be reached is said, never thrown and never read as open", async () => {
  for (const gh of [async () => ({ code: null, stdout: "", timedOut: true }), async () => { throw new Error("no gh") }]) {
    const { settled_links: said } = await ask("sample/pumps#7", gh)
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
  const tight = await desk_context({ ...call, input: { ...call.input, token_budget: 200 } })
  assert.deepEqual(tight.task.settled_links, focused.settled_links, "a small budget cuts the card, not this")
  const ended = await taskFocus({ ...call, input: { ...call.input, turn_end: { kind: "done", shipped: "abc1234" } } })
  assert.equal(ended.settled_links, undefined)
})

const runUrl = (id) => `https://github.com/sample/pumps/actions/runs/${id}`
const steps = (...rows) => ["## Steps", "", "| Step | Depends on | Repo | State | Evidence |", "|---|---|---|---|---|", ...rows].join("\n")
const runReply = (id, conclusion, status = "completed") => ({
  code: 0, stdout: JSON.stringify({ id, repository: { full_name: "Sample/Pumps" }, status, conclusion }),
})

test("a new session sees both finished runs on a queued step when opening the card or editing a different step", async () => {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const queued = `| compare | — | pumps | in progress | queued: [first](${runUrl(71)}), ${runUrl(72)}?check_suite_focus=true |`
  const card = `---\ntitle: New pump\nstatus: validating\n---\n\n${steps(queued, "| manual | — | pumps | pending | — |")}\n\n**Next step:** Both runs are queued.\n`
  await fs.writeFile(file, card)
  const input = { track: "water", slug: "new-pump" }
  const gh = async (args) => {
    const route = args.at(-1)
    if (route === "/repos/sample/pumps/actions/runs/71") return runReply(71, "failure")
    if (route === "/repos/sample/pumps/actions/runs/72") return runReply(72, "success")
    throw new Error(`unexpected request: ${args}`)
  }
  const finished = [
    { step: "compare", url: runUrl(71), status: "completed", conclusion: "failure" },
    { step: "compare", url: runUrl(72), status: "completed", conclusion: "success" },
  ]
  assert.deepEqual((await taskFocus({ deskRoot, input, gh })).step_runs, finished)
  const { task } = await desk_context({ deskRoot, input: { ...input, token_budget: 200 }, gh })
  assert.deepEqual(task.step_runs, finished)
  assert.equal(await fs.readFile(file, "utf8"), card)
  const updated = await task_update({ deskRoot, input: { ...input, step: { id: "manual", state: "in progress" } }, gh })
  assert.equal(updated.status, "updated")
  assert.deepEqual(updated.step_runs, finished)
  assert.equal(updated.steps_refreshed, undefined)
  const saved = await fs.readFile(file, "utf8")
  assert.ok(saved.includes(queued))
  assert.match(saved, /\| manual \| — \| pumps \| in progress \|/u)
  assert.doesNotMatch(saved, /failure|success/u)
})

test("only open steps share a run lookup, and the next read gets the new outcome", async () => {
  const content = [
    `See ${runUrl(10)} and sample/pumps#7.`,
    steps(
      `| first | — | pumps | blocked | waiting (was: ${runUrl(11)}) |`,
      `| second | — | pumps | pending | ${runUrl(11).toUpperCase()}/job/38#step:1, ${runUrl(11)}. |`,
      `| third | — | pumps | in review | ${runUrl(12)} |`,
      `| done | — | pumps | delivered | ${runUrl(13)} |`,
      `| gone | — | pumps | dropped | ${runUrl(14)} |`,
      `| other | — | pumps | in progress | ${runUrl(15)}oops https://elsewhere.example/sample/pumps/actions/runs/16 |`,
    ),
    "", "## Progress log", `- 2026-01-02: ${runUrl(17)}`,
  ].join("\n")
  const routes = []
  let finished = false
  const gh = async (args) => {
    if (args[1] === "graphql") return fakeGh()(args)
    routes.push(args)
    const id = Number(args.at(-1).split("/").at(-1))
    return id === 11 && finished ? runReply(id, "cancelled") : runReply(id, null, "in_progress")
  }
  const waiting = await ask(content, gh)
  assert.equal(waiting.step_runs, undefined)
  assert.deepEqual(waiting.settled_links.links, ["sample/pumps#7 merged 2026-02-03T10:20Z"])
  finished = true
  const next = await ask(content, gh)
  assert.deepEqual(next.step_runs, ["first", "second"].map((step) => ({ step, url: runUrl(11), status: "completed", conclusion: "cancelled" })))
  assert.deepEqual(next.settled_links, waiting.settled_links)
  for (const status of ["done", "cancelled"]) assert.deepEqual(await ask(content, gh, { status }), {})
  assert.deepEqual(await ask(`\`\`\`\n${content}\n\`\`\``, gh), {})
  assert.deepEqual(routes, [11, 12, 11, 12].map((id) => ["api", "--hostname", "github.com", `/repos/sample/pumps/actions/runs/${id}`]))
})

test("missing or inconsistent run evidence never turns into success or refuses a card edit", async () => {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const input = { track: "water", slug: "new-pump" }
  const old = steps(`| compare | — | pumps | in progress | ${runUrl(1)} |`)
  await fs.writeFile(file, `---\ntitle: New pump\nstatus: processing\n---\n\n${old}\n`)
  const replies = new Map([
    [2, { ...runReply(2, "success"), code: 1 }],
    [3, { code: 0, stdout: '{"status":"completed",' }],
    [4, runReply(9, "success")],
    [5, { code: 0, stdout: JSON.stringify({ id: 5, repository: { full_name: "other/repo" }, status: "completed", conclusion: "success" }) }],
    [6, runReply(6, "success", null)],
    [7, runReply(7, null)],
    [8, runReply(8, "timed_out")],
    [9, { code: 0, stdout: '{"status":"completed","conclusion":"success"}' }],
  ])
  const gh = async (args) => {
    const reply = replies.get(Number(args.at(-1).split("/").at(-1)))
    if (!reply) throw new Error("offline")
    return reply
  }
  const evidence = [...replies.keys(), 10].map(runUrl).join(" ")
  const answer = await task_update({ deskRoot, input: { ...input, step: { id: "compare", evidence } }, gh })
  assert.equal(answer.status, "updated")
  assert.deepEqual(answer.step_runs, [
    ...[2, 3, 4, 5, 6].map((id) => ({ step: "compare", url: runUrl(id), status: "unavailable" })),
    { step: "compare", url: runUrl(7), status: "completed", conclusion: "unavailable" },
    { step: "compare", url: runUrl(8), status: "completed", conclusion: "timed_out" },
    { step: "compare", url: runUrl(9), status: "unavailable" },
    { step: "compare", url: runUrl(10), status: "unavailable" },
  ])
  assert.ok((await fs.readFile(file, "utf8")).includes(`| compare | — | pumps | in progress | ${evidence} |`))
  assert.equal((await task_update({ deskRoot, input: { ...input, note: "Checked the valve" } })).step_runs, undefined)
})

test("a fresh process without gh can still open a card and see which run it could not check", async () => {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\ntitle: New pump\nstatus: validating\n---\n\n${steps(`| test | — | pumps | in progress | ${runUrl(1)} |`)}\n`)
  const module = new URL("../../../../../plugins/desk/mcp/src/tools/context.js", import.meta.url).href
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { desk_context } from ${JSON.stringify(module)}
    const deskRoot = process.argv[1]
    const { task } = await desk_context({ deskRoot, input: { track: "water", slug: "new-pump" }, env: { PATH: deskRoot } })
    console.log(JSON.stringify(task.step_runs))
  `, deskRoot], { encoding: "utf8", timeout: 30000 })
  assert.deepEqual(JSON.parse(output), [{ step: "test", url: runUrl(1), status: "unavailable" }])
})

test("one slow GitHub read cannot swallow another run's result or hold the card indefinitely", async () => {
  const rows = [{ id: "compare", state: "in progress", evidence: `${runUrl(1)} ${runUrl(2)}` }]
  const gh = (args) => args.at(-1).endsWith("/1") ? new Promise(() => {}) : runReply(2, "failure")
  const result = await stepRuns(rows, { gh, budgetMs: 30 })
  assert.deepEqual(result.step_runs, [
    { step: "compare", url: runUrl(1), status: "unavailable" },
    { step: "compare", url: runUrl(2), status: "completed", conclusion: "failure" },
  ])
})
