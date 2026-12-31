// A card's sentence about a pull request stays as it was typed; opening the card says what GitHub says now.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { stopsWith } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { linksIn, settledLinks, stepRuns } from "../../../../../plugins/desk/mcp/src/tools/settled-links.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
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
const runReply = (id, conclusion, status = "completed", extra = {}) => ({
  code: 0, stdout: JSON.stringify({ id, repository: { full_name: "Sample/Pumps" }, status, conclusion, ...extra }),
})

async function cardWith(body) {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const card = `---\ntitle: New pump\nstatus: validating\n---\n\n${body}\n`
  await fs.writeFile(file, card)
  return { deskRoot, file, card, input: { track: "water", slug: "new-pump" } }
}

test("a new session sees both finished runs on a queued step when opening the card or editing a different step", async () => {
  const queued = `| compare | — | pumps | in progress | queued: [first](${runUrl(71)}), ${runUrl(72)}?check_suite_focus=true |`
  const { deskRoot, file, card, input } = await cardWith(`${steps(queued, "| manual | — | pumps | pending | — |")}\n\n**Next step:** Both runs are queued.`)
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
  assert.doesNotMatch(updated.report_as, /queued/u)
  assert.match(updated.report_as, /finished/u)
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
      `| second | — | pumps | pending | ${runUrl(11).toUpperCase()}#summary, ${runUrl(11)}. |`,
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

test("a later successful rerun cannot stand in for a failed attempt, a cancelled job or a lookalike URL", async () => {
  const url = runUrl(71)
  const evidence = `${url}/attempts/1, ${url}/job/38#step:1, ${url}.json, ${url}/attempts/2, ${url}/job/39.`
  const routes = []
  const gh = async (args) => {
    const route = args.at(-1)
    routes.push(route)
    if (route.endsWith("/attempts/1")) return runReply(71, "failure", "completed", { run_attempt: 1 })
    if (route.endsWith("/attempts/2")) return runReply(71, "success", "completed", { run_attempt: 3 })
    if (route.endsWith("/jobs/38") || route.endsWith("/jobs/39")) {
      const id = Number(route.split("/").at(-1))
      return { code: 0, stdout: JSON.stringify({ id, run_id: id === 38 ? 71 : 72, run_url: "https://api.github.com/repos/sample/pumps/actions/runs/71", status: "completed", conclusion: id === 38 ? "cancelled" : "success" }) }
    }
    return runReply(71, "success")
  }
  const answer = await ask(steps(`| test | — | pumps | in progress | ${evidence} |`), gh)
  assert.deepEqual(answer.step_runs, [
    { step: "test", url: `${url}/attempts/1`, status: "completed", conclusion: "failure" },
    { step: "test", url: `${url}/job/38`, kind: "job", status: "completed", conclusion: "cancelled" },
    { step: "test", url: `${url}/attempts/2`, status: "unavailable" },
    { step: "test", url: `${url}/job/39`, kind: "job", status: "unavailable" },
  ])
  assert.deepEqual(routes, ["runs/71/attempts/1", "jobs/38", "runs/71/attempts/2", "jobs/39"].map((suffix) => `/repos/sample/pumps/actions/${suffix}`))
})

test("an edit that appends the first Steps table reports the run from the saved card", async () => {
  const { deskRoot, file, input } = await cardWith("**Next step:** Still queued.")
  const table = steps(`| test | — | pumps | in progress | ${runUrl(1)} |`)
  const gh = async () => runReply(1, "failure")
  const result = await task_update({ deskRoot, input: { ...input, body_append: table }, gh })
  assert.deepEqual(result.step_runs, [{ step: "test", url: runUrl(1), status: "completed", conclusion: "failure" }])
  assert.deepEqual(result.step_runs, (await desk_context({ deskRoot, input, gh })).task.step_runs)
  assert.doesNotMatch(result.report_as, /queued/u)
  assert.ok((await fs.readFile(file, "utf8")).includes(table))
  const offline = await task_update({ deskRoot, input: { ...input, note: "Checked the valve" }, gh: async () => ({ code: 1 }) })
  assert.match(offline.report_as, /unavailable/u)
  assert.doesNotMatch(offline.report_as, /queued|finished/u)
})

test("a tight context keeps completed runs ahead of unreadable links and counts what did not fit", async () => {
  const evidence = Array.from({ length: 40 }, (_, index) => runUrl(index + 1)).join(" ")
  const table = steps(`| test | — | pumps | in progress | ${evidence} |`)
  const { deskRoot, input } = await cardWith(`${table}\n\n**Next step:** Queued.`)
  const gh = async (args) => {
    const id = Number(args.at(-1).split("/").at(-1))
    return id <= 20 ? { code: 1 } : runReply(id, "failure")
  }
  const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: 200 }, gh })
  assert.ok(budget.used_chars <= budget.char_budget, `${budget.used_chars} > ${budget.char_budget}`)
  assert.ok(JSON.stringify(task.step_runs).length < budget.char_budget)
  assert.equal(budget.truncated, true)
  assert.deepEqual(task.step_runs[0], { step: "test", url: runUrl(21), status: "completed", conclusion: "failure" })
  for (const status of ["completed", "unavailable"]) {
    assert.equal(task.step_runs.filter((run) => run.status === status).length + task.step_runs_not_shown[status], 20)
  }
  const full = await desk_context({ deskRoot, input, gh })
  assert.equal(full.task.step_runs.length, 40)
  assert.equal(full.task.step_runs_not_shown, undefined)
})

test("a wait with PR reminders and run outcomes keeps the facts visible at the minimum budget", async () => {
  const { deskRoot, input } = await cardWith(`${steps(`| check | — | pumps | in progress | ${runUrl(1)} |`)}\n\n**Next step:** Wait for sample/pumps#7.`)
  const gh = async (args) => args[1] === "graphql" ? fakeGh()(args) : runReply(1, "failure")
  const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: 200 }, gh })
  assert.ok(budget.used_chars <= budget.char_budget)
  assert.equal(budget.truncated, true)
  assert.deepEqual(task.settled_links.links, ["sample/pumps#7 merged 2026-02-03T10:20Z"])
  assert.equal(task.step_runs_not_shown.completed, 1)
  for (const extra of ["", " https://github.com/sample/unknown/pull/2"]) {
    const crowded = await cardWith(`${steps(`| test | — | pumps | blocked | ${runUrl(1)}${extra} |`)}\n\n**Next step:** Wait for sample/pumps#7 sample/pumps#9 sample/valves#4.`)
    const small = await desk_context({ deskRoot: crowded.deskRoot, input: { ...input, token_budget: 200 }, gh })
    assert.ok(small.budget.used_chars <= small.budget.char_budget)
    const pr = small.task.settled_links
    assert.equal(pr.links.length + pr.not_shown, 3)
    if (extra) assert.match(pr.not_checked, /sample\/unknown#2/u)
    else assert.equal(pr.not_checked, undefined)
    assert.equal(small.task.step_runs_not_shown.completed, 1)
  }
})

test("a PR named only in a truncated step stays identifiable when GitHub did not answer", async () => {
  const gh = async (args) => args[1] === "graphql" ? fakeGh()(args) : runReply(1, "failure")
  for (const count of [1, 20]) {
    const prs = Array.from({ length: count }, (_, i) => `https://github.com/sample/unknown/pull/${100 + i}`).join(" ")
    const table = steps(`| test | — | pumps | in progress | ${runUrl(1)} ${prs} |`)
    const { deskRoot, input } = await cardWith(`${table}\n\n**Next step:** Wait for checks.`)
    const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: 200 }, gh })
    assert.ok(budget.used_chars <= budget.char_budget)
    assert.equal(budget.truncated, true)
    assert.doesNotMatch(task.content, /sample\/unknown/u)
    assert.match(task.settled_links.not_checked, /sample\/unknown#100\b/u)
    const shown = task.settled_links.not_checked.match(/sample\/unknown#\d+/gu).length
    if (count > 1) assert.ok(shown < count)
    assert.equal(shown + (task.settled_links.unchecked_omitted ?? 0), count)
    assert.equal(task.step_runs_not_shown.completed, 1)
  }
})

test("an unchecked reference too long to show is counted, never cut into another PR number", async () => {
  const ref = `sample/${"p".repeat(400)}#12345`
  const { deskRoot, input } = await cardWith(`${steps(`| test | — | pumps | in progress | ${runUrl(1)} ${ref} |`)}\n\n**Next step:** Wait for checks.`)
  const gh = async (args) => args[1] === "graphql" ? fakeGh()(args) : runReply(1, "failure")
  const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: 200 }, gh })
  assert.ok(budget.used_chars <= budget.char_budget)
  assert.deepEqual(task.settled_links, { unchecked_omitted: 1 })
  const full = await desk_context({ deskRoot, input, gh })
  assert.ok(full.task.settled_links.not_checked.includes(ref))
})

test("missing or inconsistent run evidence never turns into success or refuses a card edit", async () => {
  const { deskRoot, file, input } = await cardWith(steps(`| compare | — | pumps | in progress | ${runUrl(1)} |`))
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
  const { deskRoot } = await cardWith(steps(`| test | — | pumps | in progress | ${runUrl(1)} |`))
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
  const body = steps(`| compare | — | pumps | in progress | ${runUrl(1)} ${runUrl(2)} |`)
  const gh = (args) => args.at(-1).endsWith("/1") ? new Promise(() => {}) : runReply(2, "failure")
  const result = await stepRuns(body, { gh, budgetMs: 30 })
  assert.deepEqual(result.step_runs, [
    { step: "compare", url: runUrl(1), status: "unavailable", note: "GitHub is slow to answer, so Desk is still asking. Open the card again in a minute." },
    { step: "compare", url: runUrl(2), status: "completed", conclusion: "failure" },
  ])
})

test("a run that GitHub answers for too late is shown the next time, until a newer answer replaces it", async () => {
  const body = steps(`| compare | — | pumps | in progress | ${runUrl(1)} |`)
  const waiting = []
  const gh = (args, options) => new Promise((resolve) => waiting.push({ resolve, options }))
  const look = async () => (await stepRuns(body, { gh, budgetMs: 30 })).step_runs?.[0]
  const answer = async (reply) => {
    waiting.shift().resolve(reply)
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.equal((await look()).status, "unavailable")
  assert.equal((await look()).status, "unavailable")
  assert.equal(waiting.length, 1, "a lookup under way is not asked again")
  assert.ok(waiting[0].options.timeoutMs >= 30_000 && waiting[0].options.background)
  await answer(runReply(1, "failure"))
  const late = await look()
  assert.deepEqual([late.status, late.conclusion], ["completed", "failure"])
  assert.match(late.note, /hasn't answered this time/u)
  assert.ok(Math.abs(Date.now() - Date.parse(late.seen_at)) < 60_000)
  await answer({ code: 1 })
  assert.equal((await look()).conclusion, "failure", "a failed lookup does not take the result away")
  await answer(runReply(1, null, "in_progress"))
  assert.match((await look()).note, /^It was in_progress at \d{4}-.*still asking/u, "a run started again has no result yet")
})

test("with every lookup slow, opening the card again reaches the runs that were not asked about the first time", async () => {
  const body = steps(`| compare | — | pumps | in progress | ${[1, 2, 3, 4, 5, 6].map(runUrl).join(" ")} |`)
  const gh = (args) => new Promise((resolve) => setTimeout(() => resolve(runReply(Number(args.at(-1).split("/").at(-1)), "success")), 60))
  const completed = async () => (await stepRuns(body, { gh, budgetMs: 20 })).step_runs.filter((run) => run.status === "completed").length
  assert.equal(await completed(), 0)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await completed(), 4)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await completed(), 6)
})

test("runs that stay in progress do not keep a finished one from being asked about", async () => {
  const body = steps(`| compare | — | pumps | in progress | ${[1, 2, 3, 4, 5].map(runUrl).join(" ")} |`)
  const gh = async (args) => {
    await new Promise((resolve) => setTimeout(resolve, 60))
    const id = Number(args.at(-1).split("/").at(-1))
    return id === 5 ? runReply(5, "success") : runReply(id, null, "in_progress")
  }
  const look = async () => {
    const { step_runs } = await stepRuns(body, { gh, budgetMs: 20 })
    await new Promise((resolve) => setTimeout(resolve, 200))
    return step_runs.at(-1)
  }
  await look()
  await look()
  assert.equal((await look()).conclusion, "success")
})

test("a card edit says that a finished check is an earlier answer", async () => {
  const { deskRoot, input } = await cardWith(`${steps(`| check | — | pumps | in progress | ${runUrl(1)} |`)}\n\n**Next step:** Wait for the check.`)
  let replies = 0
  const gh = async () => (replies += 1) === 1 ? runReply(1, "failure") : { code: 1 }
  const first = await task_update({ deskRoot, input: { ...input, note: "Checked the valve" }, gh })
  assert.match(first.report_as, /a GitHub Actions check has finished\.$/u)
  const second = await task_update({ deskRoot, input: { ...input, note: "Checked it again" }, gh })
  assert.match(second.report_as, /had finished at \d{4}-.*GitHub hasn't answered since\.$/u)
})

test("a background command stops with its process, and a signal is passed on only when nobody else listens for it", () => {
  const host = Object.assign(new EventEmitter(), { pid: 7, sent: [], kill(pid, signal) { this.sent.push([pid, signal]) } })
  const child = () => Object.assign(new EventEmitter(), { killed: [], kill(signal) { this.killed.push(signal) } })
  const listening = () => ["exit", "SIGTERM", "SIGINT", "SIGHUP"].map((name) => host.listenerCount(name)).join("")
  const stopWith = stopsWith(host)
  const [done, failed] = [child(), child()]
  stopWith(done)
  stopWith(failed)
  assert.equal(listening(), "1111")
  done.emit("close")
  assert.equal(listening(), "1111", "one still runs")
  failed.emit("error", new Error("gone"))
  assert.equal(listening(), "0000")

  const told = child()
  stopWith(told)
  host.emit("SIGTERM", "SIGTERM")
  assert.deepEqual([told.killed, host.sent, listening()], [["SIGKILL"], [[7, "SIGTERM"]], "0000"])

  const ours = child()
  stopWith(ours)
  host.once("SIGINT", () => {})
  host.on("SIGHUP", () => {})
  host.emit("SIGHUP", "SIGHUP")
  assert.deepEqual([ours.killed, host.sent.length], [["SIGKILL"], 1], "somebody else handles it")

  // A library such as signal-exit also passes a signal on only when it is the last one listening.
  host.removeAllListeners("SIGTERM")
  host.on("SIGTERM", () => { if (host.listenerCount("SIGTERM") === 1) host.kill(7, "passed on by the other") })
  stopWith(child())
  host.emit("SIGTERM", "SIGTERM")
  assert.deepEqual(host.sent.splice(1), [[7, "passed on by the other"]], "the two don't wait for each other")

  const last = child()
  stopWith(last)
  host.emit("exit", 0)
  assert.deepEqual([last.killed, host.sent.length], [["SIGKILL"], 1])
})

for (const [how, last, signal] of [["ends by itself", "", null], ["is told to end", "process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 100000)", "SIGTERM"]])
  test(`a lookup that goes on after the reply does not keep the process open, and stops when the process ${how}`, { skip: signal !== null && process.platform === "win32" }, async () => {
    const module = new URL("../../../../../plugins/desk/mcp/src/runtime/boot.js", import.meta.url).href
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { writeSync } from "node:fs"
      import { spawn } from "node:child_process"
      import { commandRunner } from ${JSON.stringify(module)}
      const shown = (...args) => { const child = spawn(...args); writeSync(1, String(child.pid)); return child }
      commandRunner(process.execPath, { spawn: shown })(["-e", "setTimeout(() => {}, 120000)"], { timeoutMs: 120000, background: true })
      ${last}
    `], { timeout: 90_000, killSignal: "SIGKILL", encoding: "utf8" })
    assert.equal(result.signal, signal, result.stderr)
    const running = () => {
      try { return process.kill(Number(result.stdout), 0) } catch { return false }
    }
    for (let waited = 0; running() && waited < 20_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(running(), false)
  })

test("a small context keeps both reminders and only whole link results that fit", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "new-pump" }
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const merged = { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") }
  const numbers = Array.from({ length: 12 }, (_, index) => index + 11)
  const gh = async () => ({ stdout: JSON.stringify({ data: Object.fromEntries(numbers.map((_, index) => [`l${index}`, merged])) }) })
  const call = { deskRoot, input, gh }
  const tiny = () => desk_context({ ...call, input: { ...input, token_budget: 200 } })
  const write = refs => fs.writeFile(file, `---\nstatus: processing\n---\n**Next step:** Handed off to the installation worker.\n\n${refs}\n`)
  const check = ({ task, budget, track_context }) => {
    const { before_editing, before_handover, settled_links, frontmatter, content } = task
    const trackChars = (track_context?.title?.length ?? 0) + (track_context?.scope?.length ?? 0) + (track_context?.excerpt?.length ?? 0)
    const actual = JSON.stringify({ before_editing, before_handover, settled_links }).length + JSON.stringify(frontmatter).length + content.length + trackChars
    assert.ok(actual <= budget.char_budget, `${actual} characters returned for ${budget.char_budget} available`)
    assert.equal(budget.used_chars, actual)
    assert.equal(budget.truncated, true)
    assert.match(before_editing, /coordinate before editing/iu)
    assert.match(before_handover, /not just in the log\.$/u)
    assert.ok(settled_links.not_shown > 0)
    assert.equal((settled_links.links?.length ?? 0) + settled_links.not_shown, numbers.length)
  }
  const refs = numbers.map(number => `sample/pumps#${number}`).join(" ")
  await write(refs)
  const full = await desk_context(call)
  const small = await tiny()
  check(small)
  assert.equal(full.task.settled_links.links.length, numbers.length)
  assert.equal(full.task.settled_links.not_shown, undefined)
  assert.equal(small.task.before_handover, full.task.before_handover)
  assert.equal(small.task.before_editing, full.task.before_editing)
  assert.ok(small.task.settled_links.links.length > 0)
  assert.deepEqual(small.task.settled_links.links, full.task.settled_links.links.slice(0, small.task.settled_links.links.length))
  await write(`${refs} sample/${"x".repeat(800)}#99`)
  const partial = await tiny()
  check(partial)
  assert.equal(partial.task.settled_links.unchecked_omitted, 1)
  assert.match((await desk_context(call)).task.settled_links.not_checked, /#99/u)
  await fs.writeFile(path.join(deskRoot, "water", "track.md"), `---\ntitle: Water\nscope: ${"pumps ".repeat(60)}\n---\n`)
  check(await tiny())
})

test("a 200-token context counts the frontmatter it returns beside notices and flags an omitted object", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "new-pump", token_budget: 200 }
  const file = path.join(deskRoot, input.track, input.slug, "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const merged = { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") }
  const gh = async () => ({ stdout: JSON.stringify({ data: { l0: merged, l1: merged, l2: merged } }) })
  const read = async (length, next, tokens = 200) => {
    const padding = "x".repeat(length - JSON.stringify({ status: "processing", padding: "" }).length)
    await fs.writeFile(file, `---\nstatus: processing\npadding: ${padding}\n---\n**Next step:** ${next}\n\nsample/pumps#11 sample/pumps#12 sample/pumps#13\n`)
    const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: tokens }, gh })
    const { before_editing, before_handover, settled_links } = task
    const actual = JSON.stringify({ before_editing, before_handover, settled_links }).length + JSON.stringify(task.frontmatter).length + task.content.length
    assert.equal(budget.used_chars, actual)
    assert.ok(actual <= budget.char_budget)
    assert.match(before_handover, /not just in the log\.$/u)
    return { task, budget }
  }
  const assigned = "Handed off to the installation worker."
  const small = await read(187, assigned)
  assert.equal(JSON.stringify(small.task.frontmatter).length, 187)
  assert.match(small.task.before_editing, /coordinate before editing/iu)
  assert.equal(small.budget.truncated, true)
  const oversized = await read(1200, assigned)
  assert.equal(oversized.task.frontmatter_truncated, true)
  assert.equal(oversized.budget.truncated, true)
  assert.equal(oversized.task.before_editing, small.task.before_editing)
  assert.equal(oversized.task.settled_links.links.length, 3, "links don't make room for a frontmatter that is left out anyway")
  assert.equal((await read(1200, "Review the filter.")).task.before_editing, undefined)
  const roomy = await read(1200, assigned, 4000)
  assert.equal(JSON.stringify(roomy.task.frontmatter).length, 1200)
  assert.equal(roomy.budget.truncated, false)
  assert.equal(roomy.task.settled_links.links.length, 3)
})

test("the smallest context holds every notice at once, keeps the reminders whole and says what it left out", async () => {
  const { deskRoot, input } = await cardWith(`${steps(`| check | — | pumps | in progress | ${runUrl(1)} ${runUrl(2)} |`)}\n\n**Next step:** Wait for sample/pumps#7, sample/pumps#9 and sample/unknown#2.`)
  const pr = { ...pull("OPEN"), number: 42, headRefName: "fix/issue-8" }
  const gh = async (args) => args[1] === "graphql"
    ? { stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") }, l1: { issueOrPullRequest: { __typename: "Issue", state: "OPEN", closedByPullRequestsReferences: { nodes: [pr] } } } } }) }
    : runReply(Number(args.at(-1).split("/").at(-1)), "failure")
  const current = path.join(deskRoot, "own")
  const file = path.join(deskRoot, input.track, input.slug, "task.md")
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Wait for", "Fit it. It waits for"))
  const inspect = async () => ({ current, branch: "main", trees: [{ dir: current, branch: "main" }, { dir: "other", branch: "work/new-pump", sessions: 1 }] })
  const call = { deskRoot, input, gh, inspect, statusContext: { launchCwd: current } }
  const full = await desk_context(call)
  assert.match(full.task.before_editing, /sample\/pumps#42/u)
  assert.equal(full.budget.truncated, false)
  const { task, budget } = await desk_context({ ...call, input: { ...input, token_budget: 200 } })
  const { before_editing, before_handover, still_waiting, settled_links, step_runs, step_runs_not_shown, unfinished_steps, frontmatter, content } = task
  assert.equal(before_handover, full.task.before_handover)
  assert.equal(still_waiting, full.task.still_waiting)
  assert.match(before_editing, /^Possible overlap\..*coordinate before editing\.$/u)
  assert.equal(settled_links.links.length + settled_links.not_shown, 1)
  assert.equal(step_runs.length + step_runs_not_shown.completed, 2)
  assert.equal(budget.truncated, true)
  const actual = JSON.stringify({ still_waiting, before_handover, before_editing, settled_links, step_runs, step_runs_not_shown }).length + (JSON.stringify(unfinished_steps)?.length ?? 0) + JSON.stringify(frontmatter).length + content.length
  assert.ok(actual <= budget.char_budget, `${actual} > ${budget.char_budget}`)
  assert.equal(budget.used_chars, actual)
})

test("a short context keeps a merged pull request ahead of the names nobody could look up", async () => {
  const names = Array.from({ length: 30 }, (_, index) => `sample/unknown#${100 + index}`)
  const { deskRoot, input } = await cardWith(`${names.join(" ")} sample/pumps#7\n\n**Next step:** Fit it.`)
  const gh = async () => ({ stdout: JSON.stringify({ data: { l30: { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") } } }) })
  for (const token_budget of [200, 300]) {
    const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget }, gh })
    const { links, not_shown, not_checked, unchecked_omitted } = task.settled_links
    assert.deepEqual([links, not_shown], [["sample/pumps#7 merged 2026-02-03T10:20Z"], 0])
    assert.equal((not_checked?.split(", ").length ?? 0) + unchecked_omitted, names.length)
    assert.ok(unchecked_omitted > 0 && budget.used_chars <= budget.char_budget)
  }
})

test("a long frontmatter shortens the card's body and not the log, and leaves its room to the body when it's left out", async () => {
  const { deskRoot, file, input } = await cardWith("**Next step:** Fit it.")
  const entries = Array.from({ length: 8 }, (_, index) => `## 2026-02-0${index + 1} 10:00\n\n${index === 5 ? "Sam said: \"Stop work on the valve.\"" : "Checked the valve. ".repeat(20)}\n`)
  await fs.writeFile(path.join(path.dirname(file), "log.md"), entries.join("\n"))
  const read = async (length) => {
    await fs.writeFile(file, `---\nstatus: validating\npadding: ${"x".repeat(length)}\n---\n**Next step:** Fit it.\n\n${"Lay the pipe. ".repeat(1000)}`)
    return desk_context({ deskRoot, input })
  }
  const short = await read(100)
  assert.equal(short.log_tail.included_entries, entries.length)
  for (const [length, included] of [[5000, entries.length], [9000, 4]]) {
    const { log_tail, task, budget } = await read(length)
    assert.ok(log_tail.included_entries >= included)
    assert.match(log_tail.decision_review.entries[0].text, /Stop work/u)
    assert.equal(task.frontmatter.padding.length, length)
    assert.ok(task.content.length >= 2000 && task.content.length < short.task.content.length)
    assert.ok(budget.used_chars <= budget.char_budget)
  }
  const { task } = await read(20000)
  assert.equal(task.frontmatter_truncated, true)
  assert.ok(task.content.length > 8000)
})

test("an oversized open PR pointer still leaves room for handover and reports truncation", async () => {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\nstatus: processing\n---\n**Next step:** Fix sample/${"x".repeat(900)}#12.\n`)
  const gh = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/issue-12" } } } }) })
  const { task, budget } = await desk_context({ deskRoot, input: { track: "water", slug: "new-pump", token_budget: 200 }, gh })
  assert.match(task.before_editing, /coordinate before editing/iu)
  assert.match(task.before_handover, /not just in the log\.$/u)
  assert.equal(budget.truncated, true)
  const actual = JSON.stringify({ before_editing: task.before_editing, before_handover: task.before_handover }).length + JSON.stringify(task.frontmatter).length + task.content.length
  assert.ok(actual <= budget.char_budget)
  assert.equal(budget.used_chars, actual)
})

test("blank Git origin preserves a focused creation, its card-only notice and genuine failure on a duplicate", async () => {
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  const { createFocusHolder } = await import("../../../../../plugins/desk/mcp/src/runtime/desk-session.js")
  const deskRoot = await mkTempDeskRoot()
  const launchCwd = await mkTempDeskRoot()
  await fs.mkdir(path.join(launchCwd, ".git"))
  await fs.writeFile(path.join(launchCwd, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.writeFile(path.join(launchCwd, ".git", "config"), '[remote "origin"]\nurl = ""\n')
  const focus = createFocusHolder()
  const ctx = { deskRoot, statusContext: { launchCwd, focus } }
  const task = { track: "water", slug: "replace-filter" }
  const input = { ...task, title: "Replace filter", repos: [{ name: "sample/pumps" }], focus: true, body: "**Next step:** Handed off to the installation worker." }
  const created = await callTool({ ...ctx, name: "task_create", input })
  const result = JSON.parse(created.content[0].text)
  assert.deepEqual(focus.get(), task)
  const file = path.join(deskRoot, task.track, task.slug, "task.md")
  const card = await fs.readFile(file, "utf8")
  assert.equal(result.status, "created", result.message)
  assert.match(result.before_editing, /handoff/iu)
  const resumed = await callTool({ ...ctx, name: "desk_context", input: task })
  assert.equal(JSON.parse(resumed.content[0].text).task.before_editing, result.before_editing)
  focus.set(null)
  const duplicate = await callTool({ ...ctx, name: "task_create", input: { ...input, body: "Do not replace this card." } })
  assert.equal(duplicate.isError, true)
  assert.equal(JSON.parse(duplicate.content[0].text).code, "task_create_task_already_exists_at")
  assert.equal(focus.get(), null)
  assert.equal(await fs.readFile(file, "utf8"), card)
})

test("a follow-up sees another checkout on focused creation and resume, without a claim or issue", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter", title: "Replace filter", repos: [{ name: "sample/pumps" }] }
  const current = path.join(deskRoot, "own")
  const other = path.join(deskRoot, "private-location")
  for (const dir of [current, other]) {
    await fs.mkdir(path.join(dir, ".git"), { recursive: true })
    await fs.writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")
    await fs.writeFile(path.join(dir, ".git", "config"), '[remote "origin"]\nurl = https://github.com/sample/pumps.git\n')
  }
  let branch = "work/replace-filter"
  const inspect = async dir => ({
    current: dir, branch: dir === current ? "my/replace-filter" : branch,
    trees: [{ dir: current, branch: "my/replace-filter" }, { dir: other, branch }],
  })
  const statusContext = { launchCwd: current, focus: { set() {} } }
  const call = { deskRoot, input, statusContext, inspect }
  const created = await task_create({ ...call, input: { ...input, focus: true } })
  assert.match(created.before_editing, /worktree list/u)
  assert.doesNotMatch(created.before_editing, /private-location|work\/|owner|claimed/u)
  const peer = { ...call, statusContext: { launchCwd: other } }
  const [a, b] = await Promise.all([taskFocus(call), desk_context(peer)])
  assert.equal(a.before_editing, created.before_editing)
  assert.equal(b.task.before_editing, a.before_editing)
  assert.match(a.before_editing, /coordinate/iu)
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  const original = await fs.readFile(file, "utf8")
  await fs.writeFile(file, `${original}\nFor comparison see sample/valves#19.\n`)
  const comparison = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/another" } } } }) })
  assert.equal((await taskFocus({ ...call, gh: comparison })).before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** Replace the filter. For comparison see sample/valves#19.\n`)
  assert.equal((await desk_context({ ...call, gh: comparison })).task.before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** Replace the filter. For comparison see sample/pumps#19.\n`)
  assert.equal((await desk_context({ ...call, gh: comparison })).task.before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** For comparison, see sample/pumps#19.\n`)
  assert.equal((await taskFocus({ deskRoot, input, gh: comparison })).before_editing, undefined)
  await fs.writeFile(file, original)
  for (branch of ["review/replace-filter", "work/replace-filter-tests", "main"]) {
    assert.equal((await taskFocus(call)).before_editing, undefined)
  }
  const resources = "## Resources\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n"
  branch = "topic/other-name"
  await fs.writeFile(file, `${original}\n${resources}| branch:sample/pumps#topic/other-name | step install | - | remove | - | - |\n`)
  assert.match((await taskFocus(call)).before_editing, /resource on this card/u)
  for (const decided of ["named transfer", "retained-with-trigger: kept for the installer", "[pending] removal"]) {
    await fs.writeFile(file, `${original}\n${resources}| worktree:${other} | step install | - | remove | - | ${decided} |\n`)
    assert.equal((await taskFocus(call)).before_editing, undefined, decided)
  }
  await fs.writeFile(file, `${original}\n**Next step:** Fix https://github.com/sample/pumps/issues/17.\n`)
  branch = "work/issue-17-pump"
  const offline = async () => ({ timedOut: true, stdout: "" })
  assert.match((await taskFocus({ ...call, gh: offline })).before_editing, /issue #17/u)
  branch = "work/issue-170"
  const mine = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "my/replace-filter" } } } }) })
  assert.equal((await taskFocus({ ...call, gh: mine })).before_editing, undefined)
  const fork = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: {
    ...pull("OPEN"), headRefName: "my/replace-filter", headRepository: { nameWithOwner: "fork/pumps" },
  } } } }) })
  assert.match((await taskFocus({ ...call, gh: fork })).before_editing, /sample\/pumps#17/u)
  await fs.writeFile(file, `${original}\n**Next step:** Fix https://github.com/sample/valves/issues/17.\n`)
  branch = "work/issue-17-pump"
  assert.equal((await taskFocus({ ...call, gh: offline })).before_editing, undefined)
  await fs.writeFile(file, original)
  branch = "work/replace-filter"
  await fs.writeFile(file, original.replace("sample/pumps", "sample/valves"))
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await fs.writeFile(file, original)
  await fs.utimes(path.join(other, ".git", "HEAD"), new Date(0), new Date(0))
  assert.equal((await taskFocus(call)).before_editing, undefined)
  assert.equal((await taskFocus({ ...call, inspect: async () => { throw new Error("git unavailable") } })).before_editing, undefined)
  assert.equal((await taskFocus({ ...call, inspect: () => new Promise(() => {}) })).before_editing, undefined)
})

test("a matching checkout offers a read-only comparison and an optional handoff for the current card", async () => {
  const deskRoot = await mkTempDeskRoot()
  const root = await fs.realpath(await mkTempDeskRoot())
  const project = path.join(root, "project")
  const other = path.join(root, "private-location")
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 10000, env: { ...process.env, GIT_ALLOW_PROTOCOL: "" },
  }).trim()
  await fs.mkdir(project)
  git(project, "init", "-q", "-b", "main")
  git(project, "config", "remote.origin.url", "https://github.com/sample/labels.git")
  await fs.writeFile(path.join(project, "label.txt"), "Small\n")
  git(project, "add", "label.txt")
  git(project, "commit", "-qm", "Initial label")
  git(project, "worktree", "add", "-q", "-b", "private-worker/adjust-label", other)
  const input = { track: "packing", slug: "adjust-label" }
  const folder = path.join(deskRoot, input.track, input.slug)
  await fs.mkdir(folder, { recursive: true })
  const card = "---\nstatus: processing\nrepos:\n  - name: sample/labels\n---\n**Next step:** Change the small label to medium.\n"
  await fs.writeFile(path.join(folder, "task.md"), card)
  const call = { deskRoot, input, statusContext: { launchCwd: project } }
  const focus = async () => (await taskFocus(call)).before_editing
  assert.match(await focus(), /worktree list/u, "a concurrent start is only a lead")
  await fs.writeFile(path.join(project, "notes.txt"), "Another change\n")
  git(project, "add", "notes.txt")
  git(project, "commit", "-qm", "Local notes")
  await fs.writeFile(path.join(other, "label.txt"), "Medium\n")
  const uncertain = await focus()
  const inspect = notice => git(project, .../`git (diff HEAD\.\.\.[0-9a-f]+ --)`/u.exec(notice)[1].split(" "))
  assert.equal(inspect(uncertain), "", "the local branch is ahead, but the peer has uncommitted work")
  assert.match(git(other, "status", "--porcelain"), /label\.txt/u)
  assert.match(uncertain, /uncommitted/iu)
  assert.match(uncertain, /only.*(?:independent|separate|distinct)/iu)
  for (const risk of [/partial/iu, /empty/iu, /fail/iu, /unclear|uncertain/iu]) {
    assert.match(uncertain.split(". ").find(sentence => /coordinate/iu.test(sentence)), risk)
  }
  assert.doesNotMatch(uncertain, /different, proceed/iu)
  git(other, "commit", "-qam", "Private subject")
  const peer = git(other, "rev-parse", "HEAD")
  await fs.writeFile(path.join(folder, "task.md"), card.replace("medium.", "medium and add a barcode."))
  const partial = await focus()
  assert.doesNotMatch(inspect(partial), /barcode/u)
  assert.match(partial, /coordinate.*partial/iu)
  assert.deepEqual(await fs.readdir(folder), ["task.md"])
  await fs.writeFile(path.join(folder, "task.md"), card)
  const [notice, context] = await Promise.all([focus(), desk_context({ ...call, input: { ...input, token_budget: 200 } })])
  assert.equal(context.task.before_editing, notice)
  assert.match(context.task.before_handover, /each thing they asked for/u)
  assert.ok(context.budget.used_chars <= context.budget.char_budget)
  const { before_editing, before_handover, frontmatter, content } = context.task
  assert.equal(context.budget.used_chars, JSON.stringify({ before_editing, before_handover }).length + JSON.stringify(frontmatter).length + content.length)
  assert.doesNotMatch(notice, /private|fixture@|label\.txt|Small|Medium/iu)
  assert.match(inspect(notice), /-Small\n\+Medium/u)
  assert.match(notice, /(?:verified|confirmed) (?:duplicate|overlap)/iu)
  assert.match(notice, /if .*volunteer.*(?:share|sharing)/iu)
  assert.doesNotMatch(notice, /task lead|accepted|assigned to/iu)
  const update = JSON.parse(/`task_update` (\{.+\})/u.exec(notice)[1])
  assert.deepEqual(Object.keys(update).sort(), ["log", "slug", "track"])
  assert.equal(update.track, input.track)
  assert.equal(update.slug, input.slug)
  assert.ok(update.log.includes(peer.slice(0, 12)))
  assert.match(update.log, /defer.*I (?:offer|volunteer) to verify/iu)
  assert.deepEqual(await fs.readdir(folder), ["task.md"], "inspection did not log or change the task")
  assert.equal(await fs.readFile(path.join(folder, "task.md"), "utf8"), card)
  const logged = await task_update({ deskRoot, input: update, spawnGit: () => ({ status: 1 }), schedulePush: () => assert.fail("unexpected publication") })
  assert.equal(logged.status, "logged")
  assert.ok((await fs.readFile(path.join(folder, "log.md"), "utf8")).includes(update.log))
  git(other, "branch", "-m", "review/adjust-label")
  assert.equal(await focus(), undefined)
  git(other, "branch", "-m", "work/adjust-label-size")
  assert.equal(await focus(), undefined)
  assert.equal(git(other, "rev-parse", "HEAD"), peer)
  assert.equal(git(project, "status", "--porcelain"), "")
  assert.equal(git(other, "status", "--porcelain"), "")
})

test("safe later comparisons survive equal or unreadable tips without exposing legacy names", async () => {
  const current = await mkTempDeskRoot()
  const refs = path.join(current, ".git", "refs", "heads")
  await fs.mkdir(path.join(refs, "topic"), { recursive: true })
  await fs.writeFile(path.join(current, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.writeFile(path.join(refs, "main"), "a".repeat(40))
  await fs.writeFile(path.join(refs, "topic", "adjust-label"), "b".repeat(40))
  await fs.writeFile(path.join(current, ".git", "config"), '[remote "origin"]\nurl = https://github.com/sample/labels.git\n')
  const inspect = async () => ({
    current, branch: "main",
    trees: [{ dir: current, branch: "main" }, { dir: "other", branch: "topic/adjust-label", sessions: 1 }],
  })
  const card = { content: "", data: { repos: [{ name: "sample/labels" }] } }
  for (const track of ["sk-private", "quoted`name"]) {
    const result = await settledLinks({ card, task: { track, slug: "adjust-label", launchCwd: current }, inspect })
    assert.match(result.before_editing, /worktree list/u)
    assert.doesNotMatch(result.before_editing, /task_update|private|quoted|git diff/u)
  }
  const task = { track: "packing", slug: "adjust-label", launchCwd: current }
  assert.match((await settledLinks({ card, task, inspect })).before_editing, /git diff/u)
  const mixed = async () => {
    const local = await inspect()
    local.trees.unshift({ dir: "missing", branch: "missing/adjust-label", sessions: 1 },
      { dir: "same", branch: "same/adjust-label", sessions: 1 })
    return local
  }
  await fs.mkdir(path.join(refs, "same"))
  await fs.writeFile(path.join(refs, "same", "adjust-label"), "a".repeat(40))
  const { before_editing: offered } = await settledLinks({ card, task, inspect: mixed })
  const command = /`git (diff HEAD\.\.\.[0-9a-f]+ --)`/u.exec(offered)[1]
  assert.ok(command.includes("b".repeat(40)))
  await fs.mkdir(path.join(current, ".git", "objects"))
  assert.throws(() => execFileSync("git", command.split(" "), { cwd: current, timeout: 10000, stdio: "pipe", env: { ...process.env, GIT_ALLOW_PROTOCOL: "" } }),
    error => Number.isInteger(error.status) && error.status !== 0)
  assert.match(offered, /coordinate.*fail/iu)
  await fs.writeFile(path.join(refs, "topic", "adjust-label"), "not-a-commit")
  const fallback = (await settledLinks({ card, task, inspect: mixed })).before_editing
  assert.match(fallback, /worktree list/u)
  assert.doesNotMatch(fallback, /git diff|task_update/u)
})

test("current handoffs and delegated steps distinguish assignment from work; callbacks and reviews stay quiet", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const write = (body, status = "processing") => fs.writeFile(file, `---\nstatus: ${status}\n---\n${body}\n`)
  const call = { deskRoot, input }
  await write("**Next step:** Handed off to the installation worker for implementation.")
  const focused = await taskFocus(call)
  const resumed = await desk_context({ ...call, input: { ...input, token_budget: 200 } })
  assert.match(focused.before_editing, /handoff.*confirm/iu)
  assert.match(focused.before_handover, /each thing they asked for/u)
  assert.equal(resumed.task.before_editing, focused.before_editing)
  assert.equal(resumed.task.before_handover, focused.before_handover)
  assert.ok(resumed.budget.used_chars <= resumed.budget.char_budget)
  const callback = await taskFocus({ ...call, input: { ...input, turn_end: { kind: "done", shipped: "abc1234" } } })
  assert.equal(callback.before_editing, undefined)
  assert.equal(callback.before_handover, focused.before_handover)
  await fs.writeFile(file, "---\nstatus: processing\nupdated: 2001-01-01T00:00:00Z\n---\n**Next step:** Handed off to an installation worker.\n")
  assert.equal((await desk_context(call)).task.before_editing, undefined)
  const steps = "## Steps\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-filter | - | pumps | in progress | task:water/install-kit |"
  await write(steps)
  assert.match((await taskFocus(call)).before_editing, /fit-filter.*delegated|delegated.*fit-filter/iu)
  const pair = `${steps}\n| raise-flag | - | flags | in progress | task:water/send-flag |`
  await write(`**Next step:** Work on raise-flag.\n\n${pair}`)
  assert.match((await taskFocus(call)).before_editing, /raise-flag/u)
  await write(pair)
  assert.equal((await taskFocus(call)).before_editing, undefined)
  for (const body of [steps.replace("in progress", "delivered"), steps.replace("water/install-kit", "water/replace-filter"),
    "**Next step:** Assigned to the reviewer for review.", "**Next step:** Review the implementation.\n\n" + steps,
    "## Progress log\n- 2025-01-01: Handed off to another worker.", "**Next step:** Build the filter."]) {
    await write(body)
    assert.equal((await taskFocus(call)).before_editing, undefined)
  }
  await write("**Next step:** Assigned to the installation worker.", "done")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await write("**Next step:** Assigned to the installation worker.")
  await fs.mkdir(path.join(deskRoot, "water", "_archive"))
  await fs.rename(path.dirname(file), path.join(deskRoot, "water", "_archive", input.slug))
  assert.equal((await desk_context(call)).task.before_editing, undefined)
})

test("only the latest implementation handoff counts, and a worker never gets its own assignment back as a conflict", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const dir = path.join(deskRoot, "water", "replace-filter")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "task.md"), "---\nstatus: processing\n---\n**Next step:** Fit the filter.\n")
  const log = path.join(dir, "log.md")
  const call = { deskRoot, input }
  const date = new Date()
  const stamp = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace("T", " ")
  const logEntry = (text, at = stamp) => fs.writeFile(log, `## ${at}\n\nChild session: private-worker\n\n${text}\n`)
  await logEntry("Assigned to install the filter.")
  const focus = await taskFocus(call)
  assert.match(focus.before_editing, /log.*confirm/iu)
  assert.doesNotMatch(focus.before_editing, /private-worker/u)
  assert.equal((await desk_context(call)).task.before_editing, focus.before_editing)
  assert.equal((await taskFocus({ ...call, env: { COPILOT_AGENT_SESSION_ID: "private-worker" } })).before_editing, undefined)
  assert.equal((await desk_context({ ...call, env: { AGENCY_SESSION_ID: "private-worker" } })).task.before_editing, undefined)
  for (const text of ["Delegated S2 to S4", "Assigned to implement flag mounting, then send for review.", "Implement flag mounting, then send for review."]) {
    await logEntry(text)
    assert.equal((await desk_context(call)).task.before_editing, focus.before_editing)
    assert.equal((await taskFocus(call)).before_editing, focus.before_editing)
  }
  for (const text of ["Assigned to review the filter.", "Assigned to verify the change.", "Delegated S2 to S4 for verification only.", "Verify flag mounting.", "Implementation finished.", "Build failed."]) {
    await logEntry(text)
    assert.equal((await desk_context(call)).task.before_editing, undefined)
  }
  await logEntry("Assigned to implement.", "2001-01-01 01:01")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  assert.equal((await desk_context(call)).task.before_editing, undefined)
  await logEntry("Assigned to fit the filter.")
  await fs.writeFile(path.join(dir, "task.md"), "---\nstatus: processing\n---\n**Next step:** Review the filter.\n")
  assert.equal((await desk_context(call)).task.before_editing, undefined)
})

test("only an open implementation linked to this work prompts coordination, in the existing GitHub read", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17.\n")
  const pr = { ...pull("OPEN"), number: 42, headRefName: "fix/issue-17" }
  const issue = { __typename: "Issue", state: "OPEN", closedByPullRequestsReferences: { nodes: [pr] } }
  let item = issue
  let calls = 0
  const gh = async (args) => {
    calls++
    assert.match(args[5], /closedByPullRequestsReferences\(first: \d+\)/u)
    const data = { l0: { issueOrPullRequest: item }, l1: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/another" } } }
    return { stdout: JSON.stringify({ data }) }
  }
  const call = { deskRoot, input, gh }
  const focused = await taskFocus(call)
  assert.match(focused.before_editing, /sample\/pumps#42.*coordinate/iu)
  assert.equal(calls, 1)
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17, using sample/pumps#88 for comparison.\n")
  assert.equal((await taskFocus(call)).before_editing, focused.before_editing)
  item = { ...issue, closedByPullRequestsReferences: { nodes: [] } }
  assert.equal((await desk_context(call)).task.before_editing, undefined, "the only open PR is for comparison")
  item = { ...pr, number: 17 }
  assert.match((await desk_context(call)).task.before_editing, /sample\/pumps#17/u)
  item = { ...pr, number: 17, headRefName: "review/issue-17" }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = pull("MERGED", "2026-02-03T10:20:30Z")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = { __typename: "Issue", state: "OPEN" }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await fs.writeFile(file, "---\nstatus: processing\n---\n## Outcome\nFix sample/pumps#17.\n")
  item = issue
  assert.match((await taskFocus(call)).before_editing, /sample\/pumps#42/u)
  item = { ...issue, closedByPullRequestsReferences: { nodes: [{ ...pr, repository: { nameWithOwner: "sample/valves" } }] } }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = { ...issue, closedByPullRequestsReferences: { nodes: {} } }
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Handed off to another worker for sample/pumps#17.\n")
  assert.match((await taskFocus(call)).before_editing, /handoff/iu)
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17.\n")
  const priorCalls = calls
  const partial = await task_create({ ...call, input: { ...input, slug: "new-job", title: "New job", focus: true, body: `Fix sample/pumps#17\n\n${steps(`| fit | — | pumps | in progress | ${runUrl(5)} |`)}` } })
  assert.equal(partial.status, "created")
  assert.equal(partial.before_editing, undefined)
  assert.equal(partial.step_runs, undefined)
  assert.equal(calls, priorCalls, "creating a card doesn't add a network round trip")
  const failed = await taskFocus({ ...call, gh: async () => { throw new Error("offline") } })
  assert.equal(failed.before_editing, undefined)
  assert.match(failed.settled_links.not_checked, /sample\/pumps#17/u)
  await fs.appendFile(file, "\n## Background\nFor comparison see sample/pumps#8.\n")
  assert.equal((await taskFocus({ ...call, gh: fakeGh() })).before_editing, undefined)
})
