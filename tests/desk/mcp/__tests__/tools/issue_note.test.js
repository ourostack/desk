// `work` opens no agent for an open issue a card has, so the save that gives a card one says so.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { cardName } from "../../../../../plugins/desk/mcp/src/desk/held.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { pull, redPull, world } from "../runtime/_work_helpers.js"

const fixes = (number) => ({ nodes: [{ number, repository: { nameWithOwner: "o/r" } }] })
const GITHUB = {
  "o/r#1": { __typename: "Issue", state: "OPEN" },
  "o/r#2": { __typename: "Issue", state: "OPEN" },
  "o/r#3": { __typename: "Issue", state: "CLOSED" },
  "o/r#11": { __typename: "PullRequest", state: "OPEN", headRefName: "topic", closingIssuesReferences: fixes(1) },
  // The branches `work` gives to issue 1 and to some card.
  "o/r#12": { __typename: "PullRequest", state: "OPEN", headRefName: cardName("o/r#1"), closingIssuesReferences: fixes(1) },
  "o/r#13": { __typename: "PullRequest", state: "OPEN", headRefName: cardName("home/t/dig"), closingIssuesReferences: fixes(1) },
  "o/r#14": redPull("o/r#14"),
  "o/r#15": pull("o/r#15", { state: "MERGED" }),
}

async function desk() {
  const deskRoot = await mkTempDeskRoot()
  const calls = []
  const github = { down: false }
  const gh = async (args) => {
    calls.push(args)
    if (github.down) return { code: 1, stdout: "", stderr: "offline" }
    const data = {}
    for (const [, alias, owner, name, number] of args[5].matchAll(/(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)) data[alias] = { issueOrPullRequest: GITHUB[`${owner}/${name}#${number}`.toLowerCase()] }
    return { code: 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
  const create = (slug, input) => task_create({ deskRoot, gh, input: { track: "t", slug, title: slug, status: "processing", body: "Dig.\n", ...input } })
  const update = (slug, input) => task_update({ deskRoot, gh, input: { track: "t", slug, ...input } })
  return { create, update, calls, github, deskRoot, gh }
}

test("a save names just the open reviews it gives the card, in the same lookup as its issues", async () => {
  const { create, update, calls, github } = await desk()
  const made = await create("dig", { steps: [{ id: "land", state: "in review", evidence: "o/r#2 fixed by o/r#11 and O/r#11, after o/r#15" }] })
  assert.match(made.issue_note, /o\/r#2/u)
  assert.match(made.pull_note, /o\/r#11.*no separate agent/u)
  assert.doesNotMatch(made.pull_note, /#2|#15/u)
  assert.equal(calls.length, 1)
  assert.equal((await update("dig", { note: "Checked again." })).pull_note, undefined)
  assert.equal(calls.length, 1)
  github.down = true
  const offline = await update("dig", { step: { id: "second", state: "in review", evidence: "https://github.com/o/r/pull/14. Waits for o/r#14 to merge" } })
  assert.equal(offline.status, "updated")
  assert.match(offline.pull_note, /GitHub didn't answer.*o\/r#14.*work/u)
  assert.doesNotMatch(offline.pull_note, /#11/u)
})

test("a paused card reports a new sole review even when GitHub can't identify the old companion", async () => {
  const { create, update, github } = await desk()
  const paused = { status: "paused", pause_reason: { operator_words: "Pause digging." } }
  const step = { id: "land", state: "in review" }
  for (const slug of ["partial", "offline"]) {
    await create(slug, { ...paused, steps: [{ ...step, evidence: "Fix o/r#22 with o/r#21 on o/r#14. Waits for o/r#14 to merge" }] })
    github.down = slug === "offline"
    const took = await update(slug, { step: { ...step, evidence: "Fix o/r#22 with o/r#14. Waits for o/r#14 to merge" } })
    assert.match(took.pull_note, /GitHub didn't answer.*o\/r#14.*Waits for o\/r#14 to merge/u)
    assert.doesNotMatch(took.pull_note, /#22/u)
  }
})

test("bare reviews use the queue's repository and reopening can reserve a branch without a review", async () => {
  const { create, update, github } = await desk()
  const paused = { status: "paused", pause_reason: { operator_words: "Pause digging." } }
  const steps = [{ id: "land", state: "in review", evidence: "#14" }]
  assert.match((await create("mixed", { ...paused, repos: ["local", { name: "o/r" }], steps })).pull_note, /o\/r#14/u)
  assert.equal((await create("local", { ...paused, repos: ["o/r"], steps })).pull_note, undefined)
  await create("dig", { status: "cancelled", steps: [{ id: "wait", evidence: "Waits for o/r#13 to merge" }] })
  assert.match((await update("dig", paused)).pull_note, /o\/r#13.*branch.*no separate agent/u)
  for (const slug of ["later", "offline"]) {
    await create(slug, { status: "cancelled", steps: [{ id: "check", evidence: "Check the release" }] })
    github.down = slug === "offline"
    assert.match((await update(slug, { ...paused, next_step: "Waits for o/r#13 to merge" })).pull_note, /o\/r#13.*branch.*no separate agent/u)
  }
})

test("the saved card and work ready agree on which stopped PRs get a separate agent, even on pause", { skip: process.platform === "win32" && "the stand-in gh needs a shebang" }, async () => {
  const { create, update, deskRoot, gh } = await desk()
  const stopped = (number) => pull(`o/r#${number}`, { mergeable: "CONFLICTING" })
  const pulls = [stopped(11), stopped(12), { ...stopped(13), headRefName: cardName("home/t/dig") }, GITHUB["o/r#14"]]
  const { host, publish } = world({
    pulls, refs: Object.fromEntries(pulls.map((node) => [node.id, node])),
    checks: { "o/r#14": [{ isRequired: true, conclusion: "FAILURE", checkSuite: { databaseId: 1, workflowRun: null } }] },
  })
  const oak = host("oak", { issues: "org:o" })
  const offered = () => {
    publish({ "t/dig/task.md": readFileSync(path.join(deskRoot, "t/dig/task.md"), "utf8") })
    const { ready, waiting, problems } = oak.ready()
    assert.equal(problems, undefined)
    assert.ok(!waiting.some(({ id }) => id.includes("#")))
    return ready.map(({ id }) => id).filter((id) => id.includes("#")).sort()
  }
  const made = await create("dig", { status: "paused", pause_reason: { operator_words: "Pause digging." }, steps: [
    { id: "land", state: "in review", evidence: "o/r#11 is up. Waits for o/r#11 to merge" },
    { id: "compare", state: "pending", evidence: "Compare with o/r#12 and o/r#14" },
  ] })
  assert.equal(made.status, "created")
  assert.deepEqual(offered(), ["o/r#12", "o/r#14"])
  assert.match(made.pull_note, /o\/r#11.*no separate agent/u)
  assert.doesNotMatch(made.pull_note, /#1[234]/u)
  assert.equal((await update("dig", { status: "processing" })).pull_note, undefined)
  assert.deepEqual(offered(), ["o/r#12", "o/r#14"])
  const fetchFn = async () => ({ status: 200, text: async () => JSON.stringify({ state: "open", merged_at: null, labels: [] }) })
  const took = await task_update({ deskRoot, gh, fetchFn, input: { track: "t", slug: "dig", step: { id: "compare", evidence: "https://github.com/o/r/pull/12 on o/r#14. Waits for o/r#14 to merge" } } })
  assert.equal(took.status, "updated")
  assert.deepEqual(took.steps_refreshed, ["compare: pending -> in review"])
  assert.match(took.pull_note, /o\/r#12.*no separate agent.*Waits for o\/r#12 to merge/u)
  assert.doesNotMatch(took.pull_note, /#11|#14/u)
  assert.deepEqual(offered(), ["o/r#14"])
  assert.equal((await update("dig", { step: { id: "compare", evidence: "Waits for o/r#12 to merge" } })).pull_note, undefined)
  assert.deepEqual(offered(), ["o/r#12", "o/r#14"])
})

test("task_create and task_update say which open issue a card has now, and how to leave it in line, only when that changes", async () => {
  const { create, update, calls } = await desk()
  const made = await create("dig", { steps: [{ id: "a", evidence: "Fix o/r#1" }, { id: "b" }] })
  assert.equal(made.status, "created")
  assert.match(made.issue_note, /This card has o\/r#1 now, so `work` opens no agent for it\..*`Waits for o\/r#1 to close`/u)
  const asked = calls.length
  assert.equal((await update("dig", { note: "Half done." })).issue_note, undefined)
  assert.equal((await update("dig", { step: { id: "a", state: "in progress", evidence: "Fix o/r#1, half done" } })).issue_note, undefined)
  assert.equal(calls.length, asked, "GitHub isn't asked about an issue the card already had")
  const named = await update("dig", { step: { id: "b", evidence: "Like o/r#2" } })
  assert.equal(named.status, "updated")
  assert.match(named.issue_note, /This card has o\/r#2 now/u)
})

test("nothing is said of an issue a step only waits for, a closed one, a pull request or a settled step", async () => {
  const { create, update } = await desk()
  assert.equal((await create("dig", { steps: [{ id: "a", evidence: "Waits for o/r#1 to close" }, { id: "b", evidence: "Until o/r#1 is live" }, { id: "c" }] })).issue_note, undefined)
  for (const step of [{ id: "c", evidence: "See o/r#3 and o/r#11" }, { id: "c", state: "dropped", evidence: "o/r#2 does it" }]) assert.equal((await update("dig", { step })).issue_note, undefined)
})

test("a card that gets no agent has no issue, and is told when it starts to", async () => {
  const { create, update, calls } = await desk()
  assert.equal((await create("dig", { status: "drafting", body: "**Next step:** Fix o/r#1.\n" })).issue_note, undefined)
  assert.equal(calls.length, 0)
  assert.match((await update("dig", { status: "processing" })).issue_note, /This card has o\/r#1 now.*end the next step with/u)
})

test("an issue whose pull request a step waited for is the card's once that wait goes", async () => {
  const { create, update } = await desk()
  assert.equal((await create("dig", { steps: [{ id: "a", evidence: "O/r#1 has its own worker. Waits for o/r#11 to merge" }] })).issue_note, undefined)
  assert.match((await update("dig", { step: { id: "a", evidence: "Fix o/r#1" } })).issue_note, /This card has o\/r#1 now/u)
})

test("a wait for a pull request that may be the card's own says so, unless it is that of the issue's own worker", async () => {
  const { create, update } = await desk()
  assert.equal((await create("dig", { steps: [{ id: "a", evidence: "Like o/r#1. Waits for o/r#12 to merge" }] })).issue_note, undefined)
  assert.match((await update("dig", { step: { id: "a", evidence: "Fix o/r#1. Waits for o/r#13 to merge" } })).issue_note, /^If the pull request a step waits for is this card's own, this card has o\/r#1 now/u)
})

test("when GitHub doesn't answer, the note says so and the card is saved, without a word about a link to a pull request", async () => {
  const { create, update, github } = await desk()
  github.down = true
  const made = await create("dig", { steps: [{ id: "a", evidence: "Fix o/r#1" }, { id: "b" }] })
  assert.equal(made.status, "created")
  assert.match(made.issue_note, /GitHub didn't say what o\/r#1 is\. If it's an open issue, it belongs to this card now/u)
  assert.equal((await update("dig", { step: { id: "b", state: "in review", evidence: "https://github.com/o/r/pull/21" } })).issue_note, undefined)
  assert.match((await update("dig", { step: { id: "a", evidence: "Fix o/r#2" } })).issue_note, /what o\/r#2 is/u, "pull request 21 isn't issue 2")
})
