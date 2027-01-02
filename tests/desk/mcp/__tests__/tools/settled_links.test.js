// A card's sentence about a pull request stays as it was typed; opening the card says what GitHub says now.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { stopsWith } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { droppedWaitNotes, linksIn, settledLinks, stepRuns } from "../../../../../plugins/desk/mcp/src/tools/settled-links.js"
import { readWait } from "../../../../../plugins/desk/mcp/src/desk/waits.js"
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

test("a save checks both joined waits before reporting a new step ready, even with a reason", async () => {
  const evidence = `Waits for ${runUrl(1)} and Waits for ${runUrl(2)}`
  for (const pending of [1, 2, null]) {
    const { deskRoot, input } = await cardWith("## Outcome\n\nA working pump.")
    const gh = async (args) => {
      const id = Number(args.at(-1).split("/").at(-1))
      return id === pending ? runReply(id, null, "queued") : runReply(id, "success")
    }
    const answer = await task_update({ deskRoot, input: { ...input, step: { id: "ship", evidence, reason: pending === 1 ? "(Need both runs)" : "(See #42)" } }, gh })
    assert.equal(answer.step_note, pending ? undefined : "now ready: ship")
    assert.deepEqual(answer.next_step_gaps?.ready, pending ? undefined : ["ship"])
    const edited = await task_update({ deskRoot, input: { ...input, step: { id: "ship", evidence: `${evidence}. Check it.` } }, gh })
    assert.equal(edited.step_note, undefined)
  }
})

test("a run without a known conclusion cannot establish readiness", async () => {
  const { deskRoot, input } = await cardWith("## Outcome\n\nA working pump.")
  const step = { id: "ship", evidence: `Waits for ${runUrl(1)}` }
  const answer = await task_update({ deskRoot, input: { ...input, step }, gh: async () => runReply(1, null) })
  assert.equal(answer.step_note, undefined)
  assert.equal(answer.next_step_gaps, undefined)
})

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
  const ref = `sample/${"p".repeat(90)}#12345`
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

// A step that drops `evidence` for "Building", saved in card `t/chain`; `gh` answers the wait's reads.
const dropped = (evidence, gh, { env = {}, cardStatus = async () => "processing" } = {}) => droppedWaitNotes(
  [{ id: "build", state: "in progress", evidence }], [{ id: "build", state: "in progress", evidence: "Building" }],
  { oldRepo: "o/widgets", repo: "o/widgets", env, gh, card: "t/chain", cardStatus },
)
const restoredFrom = (notes) => JSON.parse(/lost its wait: ("[^"]+")/u.exec(notes[0])[1])
const graphql = (issueOrPullRequest, releases = []) => ({ code: 0, stdout: JSON.stringify({ data: { a0: { issueOrPullRequest, releases: { nodes: releases } } } }) })

test("a lost run and pull request bounded by a time are put back in the same words", async () => {
  const prior = "Waits for https://github.com/o/widgets/actions/runs/34 and o/widgets#7 to close. Look again by: 2099-01-05T10:00Z"
  const restored = restoredFrom(await dropped(prior, async () => ({ code: 1, stdout: "", stderr: "offline" })))
  assert.equal(restored, "Waits for https://github.com/o/widgets/actions/runs/34 and o/widgets#7 to close. Look again by: 2099-01-05T10:00Z")
  assert.deepEqual(readWait(restored).waits, readWait(prior, "o/widgets").waits)
})

test("a handoff to the card itself, or to a card Desk can't read, is not a wait", async () => {
  assert.deepEqual(await dropped("task:t/chain", async () => assert.fail("no GitHub")), [])
  const cardStatus = async () => { throw new Error("unreadable") }
  assert.deepEqual(await dropped("task:t/other", async () => assert.fail("no GitHub"), { cardStatus }), [])
})

test("a release check GitHub refuses, or one that runs out of time, leaves the wait unchecked", async () => {
  const merged = { __typename: "PullRequest", state: "MERGED", mergeCommit: { oid: "abc" } }
  const prior = "Waits for o/widgets#7 to be released in v2-*"
  const refused = async (args) => args[1] === "graphql" ? graphql(merged, [{ tagName: "v2-1", isDraft: false }]) : { code: 1, stdout: "", stderr: "HTTP 502" }
  assert.match((await dropped(prior, refused))[0], /o\/widgets#7 to be released in v2-\*.*couldn't check/u)
  let late
  const slow = async (args) => {
    if (args[1] !== "graphql") return assert.fail("no time is left to compare")
    await new Promise((resolve) => setTimeout(resolve, 2_200))
    late = Date.now()
    return graphql(merged, [{ tagName: "v2-1", isDraft: false }])
  }
  assert.match((await dropped(prior, slow))[0], /couldn't check/u)
  while (late === undefined) await new Promise((resolve) => setTimeout(resolve, 50))
})

test("the worker's own pull request is a wait while it goes on, and unknown while GitHub can't tell", async () => {
  const env = { DESK_WORK_CARD: "home/t/chain" }
  const { cardName } = await import("../../../../../plugins/desk/mcp/src/runtime/work-ready.js")
  const own = { __typename: "PullRequest", state: "OPEN", headRefName: cardName(env.DESK_WORK_CARD) }
  const queued = await dropped("Waits for o/widgets#7 to merge", async () => graphql({ ...own, mergeQueueEntry: { state: "QUEUED" } }), { env })
  assert.match(queued[0], /Waits for o\/widgets#7 to merge\."/u)
  assert.doesNotMatch(queued[0], /couldn't check/u)
  const deciding = { ...own, mergeable: "UNKNOWN", autoMergeRequest: { enabledAt: "2027-01-01T00:00:00Z" }, repository: { viewerPermission: "WRITE" }, reviewThreads: { nodes: [] }, commits: { nodes: [] } }
  assert.match((await dropped("Waits for o/widgets#7 to merge", async () => graphql(deciding), { env }))[0], /couldn't check/u)
})
