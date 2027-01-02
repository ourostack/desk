// `work` opens no agent for an open issue a card has, so the save that gives a card one says so.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { cardName } from "../../../../../plugins/desk/mcp/src/desk/held.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"

const fixes = (number) => ({ nodes: [{ number, repository: { nameWithOwner: "o/r" } }] })
const GITHUB = {
  "o/r#1": { __typename: "Issue", state: "OPEN" },
  "o/r#2": { __typename: "Issue", state: "OPEN" },
  "o/r#3": { __typename: "Issue", state: "CLOSED" },
  "o/r#11": { __typename: "PullRequest", state: "OPEN", headRefName: "topic", closingIssuesReferences: fixes(1) },
  // The branches `work` gives to issue 1 and to some card.
  "o/r#12": { __typename: "PullRequest", state: "OPEN", headRefName: cardName("o/r#1"), closingIssuesReferences: fixes(1) },
  "o/r#13": { __typename: "PullRequest", state: "OPEN", headRefName: cardName("home/t/dig"), closingIssuesReferences: fixes(1) },
}

async function desk() {
  const deskRoot = await mkTempDeskRoot()
  const calls = []
  const github = { down: false }
  const gh = async (args) => {
    calls.push(args)
    if (github.down) return { code: 1, stdout: "", stderr: "offline" }
    const data = {}
    for (const [, alias, owner, name, number] of args[5].matchAll(/(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)) data[alias] = { issueOrPullRequest: GITHUB[`${owner}/${name}#${number}`] }
    return { code: 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
  const create = (slug, input) => task_create({ deskRoot, gh, input: { track: "t", slug, title: slug, status: "processing", body: "Dig.\n", ...input } })
  const update = (slug, input) => task_update({ deskRoot, gh, input: { track: "t", slug, ...input } })
  return { create, update, calls, github }
}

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
