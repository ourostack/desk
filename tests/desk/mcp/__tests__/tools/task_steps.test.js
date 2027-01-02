// task_update's `step` and task_create's `steps`: the only way an agent writes a card's `## Steps` table.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { promises as fs } from "node:fs"
import { pathToFileURL } from "node:url"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { TOOL_INPUT_SCHEMAS } from "../../../../../plugins/desk/mcp/src/tool-schemas.js"
import { readSteps } from "../../../../../plugins/desk/mcp/src/desk/steps.js"
import { cardName } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { mkTempDeskRoot } from "./_helpers.js"

const REPOS = [{ name: "widgets" }, { name: "gadgets" }]
const PR = "https://github.com/o/widgets/pull/7"
const HEAD = "| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|"

async function newCard(body = "## Outcome\n\nShip it.\n\n## Progress log\n\n- 2026-10-01: began\n", extra = {}) {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "chain", title: "T", body, repos: REPOS, ...extra } })
  return { root, file: path.join(root, "t", "chain", "task.md") }
}
const update = (root, step, more = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", step, ...more } })
const rows = async (file) => readSteps((await fs.readFile(file, "utf8")).replace(/^---[\s\S]*?\n---\n/u, "")).rows.map(({ line, ...row }) => row)

test("the first step creates the table right after the Outcome section, and later steps add rows", async () => {
  const { root, file } = await newCard()
  const first = await update(root, { id: "api", depends_on: [], repo: "widgets" })
  assert.deepEqual(first.step, { id: "api", depends_on: [], repo: "widgets", state: "pending", evidence: "" })
  assert.equal(first.step_note, "now ready: api")
  const second = await update(root, { id: "ui", depends_on: ["api"], repo: "gadgets" })
  assert.equal(second.step_note, undefined)
  const text = await fs.readFile(file, "utf8")
  assert.match(text, new RegExp(`Ship it\\.\\n\\n## Steps\\n\\n${HEAD.replaceAll("|", "\\|")}\\n\\| api \\| — \\| widgets \\| pending \\| — \\|\\n\\| ui \\| api \\| gadgets \\| pending \\| — \\|\\n\\n## Progress log`, "u"))
})

test("a card with no Outcome section gets the table at the top, an empty body gets only the table, and an Outcome last in the body is followed by it", async () => {
  for (const [body, pattern] of [
    ["\n\nIntro.\n", /^---[\s\S]*?---\n\n## Steps\n\n\| Step[^\n]*\n\|---[^\n]*\n\| a \| — \| — \| pending \| — \|\n\nIntro\.\n$/u],
    ["", /---\n\n?## Steps\n\n\| Step[^\n]*\n\|---[^\n]*\n\| a \| — \| — \| pending \| — \|\n$/u],
    ["## Outcome\n\nShip it.", /Ship it\.\n\n## Steps\n\n\| Step[^\n]*\n\|---[^\n]*\n\| a \| — \| — \| pending \| — \|\n$/u],
    ["```\n## Outcome\n```\n\n## Outcome\n\nReal.\n\n## Other\n\nx\n", /Real\.\n\n## Steps\n[\s\S]*\| a \|[^\n]*\n\n## Other\n\nx\n$/u],
  ]) {
    const { root, file } = await newCard(body)
    await update(root, { id: "a", depends_on: [], repo: "—" })
    assert.match(await fs.readFile(file, "utf8"), pattern)
  }
})

test("a step write keeps a hand-written table's extra columns and column order, and body_append never touches the table", async () => {
  const table = "| Owner | State | Step | Evidence | Repo | Depends on |\n|--|--|--|--|--|--|\n| ari | pending | api | | widgets | — |\n| ari | pending | ui | | widgets | api |"
  const { root, file } = await newCard(`## Outcome\n\nx\n\n## Steps\n\nNotes.\n\n${table}\n\nAfter.\n`)
  await update(root, { id: "api", state: "in progress" }, { body_append: "## Steps\n\nstray text" })
  await update(root, { id: "docs", depends_on: [], repo: "—" })
  const text = await fs.readFile(file, "utf8")
  assert.match(text, /\| ari \| in progress \| api \| — \| widgets \| — \|\n\| ari \| pending \| ui \| \| widgets \| api \|\n\|  \| pending \| docs \| — \| — \| — \|\n\nAfter\./u)
  assert.match(text, /After\.\n+## Steps\n\nstray text\n?$/u)
  assert.deepEqual((await rows(file)).map((row) => row.id), ["api", "ui", "docs"])
})

test("two updates to different rows both stay, and a stale expect is refused with the current row", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  await update(root, { id: "b", depends_on: [], repo: "gadgets" })
  await update(root, { id: "a", state: "in progress", expect: "pending" })
  await update(root, { id: "b", state: "In Progress", expect: "pending" })
  assert.deepEqual((await rows(file)).map((row) => [row.id, row.state]), [["a", "in progress"], ["b", "in progress"]])
  const before = await fs.readFile(file, "utf8")
  await assert.rejects(update(root, { id: "a", state: "blocked", reason: "x", expect: "pending" }), /step "a" is not as you last saw it \(expect "pending"\); now a: state in progress, depends on nothing, repo widgets, evidence none; no step was changed\./u)
  await assert.rejects(update(root, { id: "zzz", state: "pending", expect: "pending" }), /there is no such step/u)
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("an evidence update saves the new words and tells the writer which live wait it lost", async () => {
  const wait = "Look again by: 2099-01-05T10:30Z"
  const { root, file } = await newCard(undefined, { steps: [{ id: "build", state: "in progress", evidence: `Started the job. ${wait}` }] })
  const evidence = "The build job has it"
  const answer = await update(root, { id: "build", evidence })
  assert.equal(answer.status, "updated")
  assert.equal((await rows(file))[0].evidence, evidence)
  const note = (answer.steps_notes ?? []).join("\n")
  assert.ok(note.includes(wait), note)
  assert.doesNotMatch(note, /Started the job/u)
  assert.match(note, /build.*worker/iu)
  assert.match(note, /task_update.*evidence/u)
  assert.match(note, /last sentence/u)
  assert.match(note, /Waits for .*to merge.*to close.*to be released in/u)
  assert.match(note, /actions\/runs\/\d+/u)
  assert.match(note, /Look again by: YYYY-MM-DDThh:mmZ/iu)
  assert.equal((await update(root, { id: "build", evidence: "Still building" })).steps_notes, undefined)
})

test("a readable replacement, an expired wait or a step leaving progress needs no warning", async () => {
  const { root } = await newCard(undefined, { repos: [{ name: "o/widgets" }] })
  const save = (evidence, state = "in progress") => update(root, { id: "build", state, evidence })
  for (const evidence of [
    "Waits for 2099-01-05", "Look again by: 2099-02-01T10:00Z", "Waits for #7 to merge", "Waits for o/widgets#7. Look again by: 2001-01-01T10:00Z",
    "Waits for https://github.com/o/widgets/actions/runs/34. Look again by: 2001-01-01T10:00Z", "Building",
  ]) assert.equal((await save(evidence)).steps_notes, undefined, evidence)
  await save("Waits for 2099-01-05")
  assert.equal((await save("Stopped", "pending")).steps_notes, undefined)
})

test("replacing the Steps section checks the old GitHub waits, even when the rows move", async () => {
  const run = "https://github.com/o/widgets/actions/runs/34"
  const table = (entries) => `${HEAD}\n${entries.map(([id, evidence]) => `| ${id} | — | o/widgets | in progress | ${evidence} |`).join("\n")}`
  const before = [["release", "Waits for #7 to be released in v2-*"], ["merged", "Waits for #7 to merge"], ["shipped", "Waits for #7 to be released in v1-*"], ["run", `Waits for ${run}`]]
  const { root } = await newCard(`## Steps\n\n${table(before)}\n`, { repos: [{ name: "o/widgets" }] })
  const markdown = table(before.toReversed().map(([id]) => [id, "The job has it"]))
  const gh = async (args) => {
    const pull = { __typename: "PullRequest", state: "MERGED", mergeCommit: { oid: "abc" } }
    const data = { a0: { issueOrPullRequest: pull, releases: { nodes: [{ tagName: "v1-1", isDraft: false }] } } }
    const body = args[1] === "graphql" ? { data } : args[1].includes("/compare/") ? { status: "ahead" } : { status: "completed", conclusion: "success" }
    return { code: 0, stdout: JSON.stringify(body) }
  }
  const answer = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", replace_section: { heading: "Steps", markdown } }, gh })
  assert.equal(answer.steps_notes?.length, 1)
  assert.match(answer.steps_notes[0], /release.*Waits for #7 to be released in v2-\*/u)
})

test("an unreadable GitHub wait is named as unchecked and never blocks the save", async () => {
  const { root, file } = await newCard(undefined, { repos: [{ name: "o/widgets" }], steps: [{ id: "build", state: "in progress", evidence: "Waits for #7 to close" }] })
  const step = { id: "build", evidence: "The job has it" }
  const gh = async () => ({ code: 1, stderr: "offline", stdout: "" })
  const answer = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step }, gh })
  assert.equal((await rows(file))[0].evidence, step.evidence)
  assert.match(answer.steps_notes[0], /Waits for #7 to close.*couldn't check/u)
})

/** GitHub, where the issues and pull requests numbered in `closed` are closed and all others are open. */
const gitHubWith = (...closed) => async (args) => {
  const names = [...args.join(" ").matchAll(/(a\d+): ?repository\([^)]*\) ?\{ ?issueOrPullRequest\(number: ?(\d+)/gu)]
  const data = Object.fromEntries(names.map(([, alias, number]) => [alias, { issueOrPullRequest: { __typename: "Issue", state: closed.includes(Number(number)) ? "CLOSED" : "OPEN" }, releases: { nodes: [] } }]))
  return { code: 0, stdout: JSON.stringify({ data }) }
}
const updateWith = (root, step, gh) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", step }, gh })

test("a step write that takes out a wait names it in the answer, and the write still goes through", async () => {
  for (const state of ["pending", "in progress"]) {
    const { root, file } = await newCard(undefined, { steps: [{ id: "ship", state, evidence: "Waits for o/widgets#11, o/widgets#12 to close and o/widgets#13 to be released in v2-*" }] })
    const evidence = "Built. Waits for o/widgets#11"
    const answer = await updateWith(root, { id: "ship", evidence }, gitHubWith())
    assert.equal((await rows(file))[0].evidence, evidence)
    assert.equal(answer.steps_notes?.length, 1)
    assert.match(answer.steps_notes[0], /"ship".*o\/widgets#12 to close and o\/widgets#13 to be released in v2-\*.*didn't mean to.*add/u)
    assert.doesNotMatch(answer.steps_notes[0], /#11|worker/u)
    assert.equal((await updateWith(root, { id: "ship", evidence: "Tested. Waits for o/widgets#11" }, gitHubWith())).steps_notes, undefined, "said once")
  }
})

test("a pending step that loses its only wait is told, unless the step moved on or went to another card", async () => {
  const wait = "Waits for o/widgets#12"
  const { root } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: wait }] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "other", title: "Build", body: "Build it." } })
  assert.match((await updateWith(root, { id: "ship", evidence: "Ready to ship" }, gitHubWith())).steps_notes[0], /end step\.evidence with "Waits for o\/widgets#12"/u)
  for (const step of [{ evidence: "task:t/other" }, { state: "in review", evidence: "Up for review" }, { state: "blocked", evidence: "Which colour?" }, { state: "dropped", evidence: "Not wanted" }]) {
    await updateWith(root, { id: "ship", state: "pending", evidence: wait }, gitHubWith())
    const said = (await updateWith(root, { id: "ship", ...step }, gitHubWith())).steps_notes ?? []
    assert.doesNotMatch(said.join("\n"), /#12/u, step.evidence)
  }
})

test("a write that takes nothing out adds nothing to the answer", async () => {
  const { root } = await newCard(undefined, { repos: [{ name: "o/widgets" }], steps: [{ id: "ship", state: "pending", evidence: "Waits for #12 and #13" }] })
  for (const evidence of [
    "Waits for o/widgets#13 to close, https://github.com/O/Widgets/issues/12 and #14", "Waits for #12, #13 and #14. Look again by: 2099-01-05",
    "Waits for #12, #13 and #14. Look again by: 2099-02-05",
  ]) assert.equal((await updateWith(root, { id: "ship", evidence }, gitHubWith())).steps_notes, undefined, evidence)
})

test("only the waits that haven't ended are named, and an unread one is said to be unchecked", async () => {
  const { root } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: "" }] })
  const before = "Waits for o/widgets#11, o/widgets#12, o/widgets#13 and 2001-01-05"
  const replaced = async (gh) => {
    await updateWith(root, { id: "ship", evidence: before }, gitHubWith(11, 12, 13))
    return (await updateWith(root, { id: "ship", evidence: "Waits for o/widgets#11" }, gh)).steps_notes
  }
  assert.equal(await replaced(gitHubWith(12, 13)), undefined)
  const [one] = await replaced(gitHubWith(12))
  assert.match(one, /o\/widgets#13/u)
  assert.doesNotMatch(one, /#12|2001|couldn't check/u)
  assert.match((await replaced(async () => ({ code: 1, stderr: "offline", stdout: "" })))[0], /#12 and o\/widgets#13.*couldn't check/u)
})

test("a date taken out of a list of waits is named", async () => {
  const { root } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: "Waits for o/widgets#12 and 2099-01-05" }] })
  assert.match((await updateWith(root, { id: "ship", evidence: "Waits for o/widgets#12" }, gitHubWith())).steps_notes[0], /2099-01-05/u)
})

test("a wait for a release that becomes a wait for the merge is named, and the other way round is not", async () => {
  const { root } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: "Waits for o/widgets#12" }] })
  assert.equal((await updateWith(root, { id: "ship", evidence: "Waits for o/widgets#12 to be released in v2-*" }, gitHubWith())).steps_notes, undefined)
  assert.match((await updateWith(root, { id: "ship", evidence: "Built. Waits for o/widgets#12" }, gitHubWith())).steps_notes[0], /o\/widgets#12 to be released in v2-\*/u)
})

test("it says when the wait was added in a long, busy card whose history was merged from two computers", async () => {
  const { root, file } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: "" }] })
  const git = (args, minutesAgo = 0) => {
    const date = new Date(Date.now() - minutesAgo * 60_000 - 5000).toISOString()
    const done = spawnSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
    assert.equal(done.status, 0, done.stderr)
  }
  const save = async (change, minutesAgo) => {
    await fs.writeFile(file, change(await fs.readFile(file, "utf8")))
    git(["add", "-A"])
    git(["commit", "-qm", "save"], minutesAgo)
  }
  const waitsFor = (evidence) => (text) => text.replace(/(\| ship \| — \| — \| pending \| )[^|]*\|/u, `$1${evidence} |`)
  git(["init", "-q", "-b", "one"])
  await save((text) => `${text}\nA line.\n\nAnother line.\n\nLast line.\n`, 600)
  git(["branch", "two"])
  await save(waitsFor("Waits for o/widgets#12"), 300)
  git(["checkout", "-q", "two"])
  await save((text) => text.replace("Last line.", "Last line, changed."), 180)
  git(["checkout", "-q", "one"])
  git(["merge", "-q", "--no-edit", "two"], 120)
  await save(waitsFor("Waits for o/widgets#12 and o/widgets#13"), 60)
  for (let size = 1; size <= 32; size++) await save((text) => `${text}\n${"A long card. ".repeat(size === 1 ? 5000 : 1)}\n`, 40 - size)
  await save(waitsFor("Checked. Waits for o/widgets#12 and o/widgets#13"), 2)
  const shallow = path.join(await mkTempDeskRoot(), "copy")
  git(["clone", "-q", "--depth", "1", pathToFileURL(root).href, shallow])
  const replaced = async (desk) => (await updateWith(desk, { id: "ship", evidence: "Waits for o/widgets#14" }, gitHubWith())).steps_notes[0]
  assert.doesNotMatch(await replaced(shallow), /added .* ago/u, "a shallow copy can't tell")
  const note = await replaced(root)
  assert.match(note, /o\/widgets#12 \(added 5 hours ago\)/u)
  assert.match(note, /o\/widgets#13 \(added 1 hour ago\)/u)
})

test("it says when that wait was added", async () => {
  const { root, file } = await newCard(undefined, { steps: [{ id: "ship", state: "pending", evidence: "" }] })
  const git = (args, minutesAgo = 0) => {
    const date = new Date(Date.now() - minutesAgo * 60_000 - 5000).toISOString()
    const done = spawnSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
    assert.equal(done.status, 0, done.stderr)
  }
  const original = await fs.readFile(file, "utf8")
  const save = async (evidence, minutesAgo) => {
    await fs.writeFile(file, original.replace(/(\| ship \| — \| — \| pending \| )[^|]*\|/u, `$1${evidence} |`))
    git(["add", "-A"])
    git(["commit", "-qm", "save"], minutesAgo)
  }
  git(["init", "-q"])
  await save("Waits for o/widgets#10", 30 * 24 * 60)
  await save("Waits for o/widgets#10 and o/widgets#11", 4 * 24 * 60)
  await save("Waits for o/widgets#10, o/widgets#11 and o/widgets#12", 3 * 60)
  await save("Waits for o/widgets#10, o/widgets#11, o/widgets#12, o/widgets#13 and o/widgets#14", 5)
  git(["mv", "t/chain", "t/moved"])
  git(["commit", "-qm", "move"], 1)
  const answer = await task_update({ deskRoot: root, input: { track: "t", slug: "moved", step: { id: "ship", evidence: "Waits for o/widgets#15" } }, gh: gitHubWith() })
  assert.match(answer.steps_notes[0], /o\/widgets#13 and o\/widgets#14 \(added 5 minutes ago\)/u)
  assert.match(answer.steps_notes[0], /o\/widgets#12 \(added 3 hours ago\)/u)
  assert.match(answer.steps_notes[0], /o\/widgets#11 \(added 4 days ago\)/u)
  assert.match(answer.steps_notes[0], /o\/widgets#10[;.]/u, "older than the week Desk reads")
})

test("a handoff to an unfinished card replaces a wait and can itself be lost", async () => {
  const { root } = await newCard(undefined, { steps: [{ id: "build", state: "in progress", evidence: "Waits for 2099-01-05" }] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "other", title: "Build", body: "Build it." } })
  const replace = (evidence) => update(root, { id: "build", evidence })
  assert.equal((await replace("task:t/other")).steps_notes, undefined)
  await task_create({ deskRoot: root, input: { track: "t", slug: "check", title: "Check", body: "Check it." } })
  assert.equal((await replace("task:t/other and task:t/check and task:t/missing")).steps_notes, undefined)
  const note = (await replace("The job has it")).steps_notes[0]
  assert.match(note, /task:t\/other.*task:t\/check.*worker/u)
  assert.doesNotMatch(note, /task:t\/missing/u)
})

test("a conflict ends the wait for the worker's own pull request, not another branch's", async () => {
  const env = { ...process.env, DESK_WORK_CARD: "home/t/chain" }
  const prev = "Waits for o/widgets#7 to merge"
  const { root } = await newCard(undefined, { steps: [{ id: "build", state: "in progress", evidence: prev }] })
  const save = async (headRefName) => {
    const pull = { __typename: "PullRequest", state: "OPEN", headRefName, mergeable: "CONFLICTING" }
    const gh = async () => ({ code: 0, stdout: JSON.stringify({ data: { a0: { issueOrPullRequest: pull, releases: { nodes: [] } } } }) })
    return task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id: "build", state: "in progress", evidence: "The job has it" } }, env, gh })
  }
  assert.equal((await save(cardName(env.DESK_WORK_CARD))).steps_notes, undefined)
  await update(root, { id: "build", evidence: prev })
  assert.match((await save("somebody-else")).steps_notes[0], /Waits for o\/widgets#7 to merge/u)
  await update(root, { id: "build", state: "in review", evidence: `Review o/widgets#7. ${prev}` })
  assert.equal((await save("somebody-else")).steps_notes, undefined)
})

test("a bare number without a repository the work reader can use does not replace a wait", async () => {
  const { root } = await newCard(undefined, { repos: ["o/widgets"], steps: [{ id: "build", state: "in progress", evidence: "Waits for 2099-01-05" }] })
  const answer = await update(root, { id: "build", evidence: "Waits for #7" })
  assert.match(answer.steps_notes[0], /Waits for 2099-01-05/u)
})

test("clearing the step repository can make the same wait unreadable", async () => {
  const { root } = await newCard(undefined, { steps: [{ id: "build", state: "in progress", repo: "o/other", evidence: "Waits for #7 to close" }] })
  const answer = await update(root, { id: "build", repo: "—" })
  assert.match(answer.steps_notes[0], /Waits for #7 to close/u)
})

test("a partial GitHub answer neither singles out a review nor keeps an unrelated wait alive", async () => {
  const review = "Review o/widgets#1 and o/other#2."
  const { root } = await newCard(undefined, { steps: [
    { id: "both", state: "in review", evidence: `${review} Waits for o/widgets#1 to merge` },
    { id: "closed", state: "in review", evidence: `Review o/widgets#1 for o/shop#3. Waits for o/shop#3 to close` },
  ] })
  const pull = { __typename: "PullRequest", state: "OPEN", mergeable: "CONFLICTING" }
  const entry = (issueOrPullRequest) => ({ issueOrPullRequest, releases: { nodes: [] } })
  const gh = async (args) => {
    if (args.includes("--paginate")) return new Promise(() => {})
    if (args.join(" ").includes("number:3")) {
      const other = { ...pull, mergeable: "MERGEABLE", repository: { viewerPermission: "READ" }, reviewThreads: { pageInfo: { hasNextPage: true } } }
      return { code: 0, stdout: JSON.stringify({ data: { a0: entry({ __typename: "Issue", state: "CLOSED" }), a1: entry(other) } }) }
    }
    return { code: 1, stdout: JSON.stringify({ data: { a0: entry(pull), a1: entry(pull) }, errors: [{ type: "FORBIDDEN", path: ["a1", "releases"] }] }) }
  }
  const save = (id) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id, state: "in progress", evidence: "The job has it" } }, gh })
  assert.match((await save("both")).steps_notes[0], /Waits for o\/widgets#1 to merge/u)
  assert.equal((await save("closed")).steps_notes, undefined)
})

test("a step needs only a name, and a repo outside the card is taken with a note", async () => {
  const { root, file } = await newCard()
  await assert.rejects(update(root, { id: "", depends_on: [], repo: "—" }), /row 1 needs a short kebab-case name/u)
  await assert.rejects(update(root, { id: "Bad Name", depends_on: [], repo: "—" }), /step "Bad Name" needs a short kebab-case name/u)
  await assert.rejects(update(root, { id: "a", depends_on: ["ghost"], repo: "—" }), /depends on "ghost", which is not a step/u)
  await assert.rejects(update(root, { id: "a", depends_on: "x", repo: "—" }), /Pass `depends_on` as a list of step names; step "a" gave something else/u)
  await assert.rejects(update(root, { id: "a", depends_on: [], repo: "—", color: "red" }), /unknown field `color`/u)
  await assert.rejects(update(root, { id: "a", depends_on: [], repo: "—", state: "started" }), /step "a" has state "started"/u)
  await assert.rejects(update(root, { id: "a", depends_on: ["a"], repo: "—" }), /circle: a -> a/u)
  const bare = await update(root, { id: "a" })
  assert.deepEqual([bare.step.depends_on, bare.step.repo, bare.step.state, bare.steps_notes], [[], null, "pending", undefined])
  const other = await update(root, { id: "c", repo: "other" })
  assert.match(other.steps_notes.join("\n"), /^Add "other" to the card's `frontmatter\.repos`.*the card lists widgets, gadgets\.$/u)
  assert.equal((await rows(file))[1].repo, "other")
  await assert.rejects(update(root, { id: "b", depends_on: ["a"], repo: "—" }).then(() => update(root, { id: "a", state: "pending", depends_on: ["b"] })), /circle: a -> b -> a/u)
})

test("#4016: a step can name its repo as owner/name or name, and the card's own name for it is written", async () => {
  const stored = (repo) => `## Outcome\n\nShip it.\n\n## Steps\n\n${HEAD}\n| a | — | ${repo} | in progress | — |\n`
  const listed = [{ name: "widgets", url: "https://github.com/o/widgets" }, { name: "o/gadgets" }]
  for (const [repo, step, expected] of [
    ["o/widgets", { evidence: "branch up" }, ["widgets", "in progress"]],
    ["o/widgets", { repo: "widgets" }, ["widgets", "in progress"]],
    ["o/widgets", { state: "pending" }, ["widgets", "pending"]],
    ["wrong", { repo: "O/Widgets" }, ["widgets", "in progress"]],
    ["wrong", { repo: "gadgets" }, ["o/gadgets", "in progress"]],
  ]) {
    const { root, file } = await newCard(stored(repo), { repos: listed })
    const answer = await update(root, { id: "a", ...step })
    assert.deepEqual([answer.step.repo, answer.step.state], expected)
    assert.equal(answer.steps_notes, undefined)
    assert.equal((await rows(file))[0].repo, expected[0])
  }
})

test("#4016: a repo name that fits two of the card's repos, or has another owner, is kept as given", async () => {
  const gh = (repo) => `https://github.com/${repo}`
  for (const [repos, repo] of [
    [[{ name: "o/widgets" }, { name: "p/widgets" }], "widgets"],
    [[{ name: "o/widgets" }], "fork/widgets"],
    [[{ name: "widgets", url: gh("o/widgets") }], "fork/widgets"],
  ]) {
    const { root } = await newCard(undefined, { repos })
    const answer = await update(root, { id: "a", repo })
    assert.equal(answer.step.repo, repo)
    assert.match(answer.steps_notes.join("\n"), /to the card's `frontmatter\.repos`/u)
    assert.equal((await update(root, { id: "a", evidence: "branch up" })).step.repo, repo)
  }
})

test("#4016: a step in a repo the card doesn't list takes a pull request as evidence", async () => {
  const { root, file } = await newCard(undefined, { steps: [{ id: "a", depends_on: [], repo: "other", evidence: "https://github.com/o/other/pull/7" }] })
  const evidence = "https://github.com/o/other/pull/8"
  assert.equal((await update(root, { id: "a", evidence })).step.evidence, evidence)
  assert.deepEqual((await rows(file)).map((row) => [row.repo, row.evidence]), [["other", evidence]])
})

test("#4016: the card's URL says which of its repos an owner/name is, in task_create too", async () => {
  const repos = [{ name: "widgets", url: "https://github.com/o/widgets" }, { name: "w2", url: "git@github.com:p/widgets.git" }]
  const steps = [{ id: "a", depends_on: [], repo: "p/widgets" }, { id: "b", depends_on: [], repo: "o/widgets" }]
  const { root, file } = await newCard(undefined, { repos, steps })
  assert.deepEqual((await rows(file)).map((row) => row.repo), ["w2", "widgets"])
  const answer = await update(root, { id: "a", repo: "o/widgets" })
  assert.equal(answer.step.repo, "widgets")
  assert.equal(answer.steps_notes, undefined)
})

test("depends_on and repo change whatever the step's state", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  await update(root, { id: "b", depends_on: ["a"], repo: "widgets" })
  await update(root, { id: "b", state: "in progress" })
  assert.equal((await update(root, { id: "b", repo: "gadgets", depends_on: [] })).steps_notes, undefined)
  assert.deepEqual((await rows(file)).map(({ repo, state, depends_on }) => [repo, state, depends_on])[1], ["gadgets", "in progress", []])
})

test("a reason for blocked or dropped is asked for, written into Evidence and cleared when the state moves on", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  for (const [state, reason] of [["blocked", undefined], ["dropped", "  "]]) {
    const bare = await update(root, { id: "a", state, reason })
    assert.match(bare.steps_notes.at(-1), new RegExp(`^Say why with \`reason\`: step "a" is ${state} and the card doesn't say why`, "u"))
    assert.equal(bare.step.evidence, "no reason given")
    await update(root, { id: "a", state: "pending", expect: state })
    assert.equal((await rows(file))[0].evidence, "")
  }
  await update(root, { id: "a", state: "blocked", reason: "waits on | infra\nteam" })
  assert.match(await fs.readFile(file, "utf8"), /\| a \| — \| widgets \| blocked \| waits on \\\| infra team \|/u)
  assert.equal((await rows(file))[0].evidence, "waits on | infra team")
  await update(root, { id: "a", state: "blocked", evidence: "still waiting" })
  assert.equal((await rows(file))[0].evidence, "waits on | infra team (was: still waiting)", "evidence never erases the reason")
  await update(root, { id: "a", expect: "blocked" })
  assert.equal((await rows(file))[0].evidence, "waits on | infra team (was: still waiting)")
  // A reason is not evidence: leaving blocked drops it. Evidence the step already had is kept.
  await update(root, { id: "a", state: "in progress" })
  assert.equal((await rows(file))[0].evidence, "still waiting")
  await update(root, { id: "a", evidence: "branch up" })
  await update(root, { id: "a", state: "blocked" })
  assert.equal((await rows(file))[0].evidence, "no reason given (was: branch up)")
  await update(root, { id: "a", reason: "infra" })
  assert.equal((await rows(file))[0].evidence, "infra (was: branch up)")
  assert.equal((await update(root, { id: "a", state: "dropped", evidence: "moved to t/other" })).steps_notes, undefined, "the evidence says why")
  await update(root, { id: "a", state: "pending", evidence: "branch up", expect: "dropped" })
  assert.equal((await rows(file))[0].evidence, "branch up")
})

test("a link and a reason are both kept, whichever way they come", async () => {
  const { root, file } = await newCard()
  const evidence = async () => (await rows(file))[0].evidence
  const linked = await update(root, { id: "a", state: "blocked", evidence: PR })
  assert.match(linked.steps_notes[0], /^Say why with `reason`/u, "a link doesn't say why")
  assert.equal(await evidence(), `no reason given (was: ${PR})`)
  await update(root, { id: "a", evidence: "waits on review" })
  assert.equal(await evidence(), `waits on review (was: ${PR})`, "a line of text fills the missing reason")
  await update(root, { id: "a", state: "in progress", reason: "review came back" })
  assert.equal(await evidence(), `${PR}; review came back`)
  await update(root, { id: "a", reason: "review came back" })
  assert.equal(await evidence(), `${PR}; review came back`, "said once")
  await update(root, { id: "a", state: "blocked", reason: "no reviewer", evidence: PR })
  assert.equal(await evidence(), `no reviewer (was: ${PR})`)
  await update(root, { id: "b", reason: "just started" })
  assert.equal((await rows(file))[1].evidence, "just started")
  const card = await update(root, { id: "c", state: "in progress", evidence: "task:t/other", reason: "handed over" })
  assert.equal((await rows(file))[2].evidence, "task:t/other")
  assert.match(card.steps_notes.join("\n"), /^Put the reason in `note` or `log`: step "c" follows its own card/mu)
  const listed = await update(root, { id: "b", evidence: [PR, "the shelf holds"], reason: 7 })
  assert.equal((await rows(file))[1].evidence, `${PR}, the shelf holds`)
  assert.match(listed.steps_notes[0], /^Pass `reason` as text: step "b" got something else/u)
  await update(root, { id: "b", state: "blocked", evidence: "task:t/other" })
  await update(root, { id: "b", repo: "widgets" })
  assert.equal((await rows(file))[1].evidence, "no reason given (was: task:t/other)")
  const { root: blocked, file: blockedFile } = await newCard("## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| a | — | — | blocked | task:t/other |\n")
  await update(blocked, { id: "a", repo: "widgets" })
  assert.equal((await rows(blockedFile))[0].evidence, "task:t/other", "a step blocked by its own card keeps the bare reference")
})

test("a caller may set in review, merged and delivered on a step with a pull request or a card of its own", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  for (const state of ["in review", "merged"]) {
    const answer = await update(root, { id: "a", state, evidence: PR })
    assert.deepEqual([answer.step.state, answer.steps_notes], [state, undefined])
  }
  const delivered = await update(root, { id: "a", state: "Delivered", reason: PR })
  assert.equal(delivered.steps_notes, undefined)
  assert.equal((await rows(file))[0].state, "delivered")
})

test("where Desk cannot read the state (an Azure DevOps PR, a commit) the agent declares it with evidence, and the answer says so", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  assert.match((await update(root, { id: "a", state: "merged" })).steps_notes[0], /^Add `evidence` to step "a".*the card doesn't show what proves it\.$/u)
  await update(root, { id: "a", state: "pending" })
  const merged = await update(root, { id: "a", state: "merged", evidence: "https://dev.azure.com/o/p/_git/r/pullrequest/3" })
  assert.deepEqual(merged.steps_notes, ['Keep the state of step "a" current yourself: Desk can\'t read merged from this evidence, only from a GitHub pull request or a `task:` card.'])
  const delivered = await update(root, { id: "a", state: "delivered", evidence: "a1b2c3d4 on origin/main", expect: "merged" })
  assert.equal(delivered.step.state, "delivered")
  assert.equal((await rows(file))[0].state, "delivered")
  assert.equal((await update(root, { id: "a", state: "delivered" })).steps_notes, undefined, "said once")
  assert.match((await update(root, { id: "b", state: "delivered", evidence: "task: t/c please" })).steps_notes[0], /can't read delivered/u)
})

test("the task_update schema offers every step state, so a step that shipped without a PR can be declared delivered", () => {
  const states = TOOL_INPUT_SCHEMAS.task_update.properties.step.properties.state.enum
  assert.deepEqual(states, ["pending", "in progress", "blocked", "in review", "merged", "delivered", "dropped"])
})

test("dropping a step blocks its live dependents unless the call names them as still valid", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  for (const id of ["b", "c", "d", "e"]) await update(root, { id: id, depends_on: ["a"], repo: "widgets" })
  await update(root, { id: "c", state: "in progress" })
  await update(root, { id: "d", state: "blocked", reason: "other reason" })
  await update(root, { id: "a", state: "in progress" })
  await assert.rejects(update(root, { id: "a", state: "dropped", reason: "x", dependents_ok: "b" }), /Pass `dependents_ok` as a list of step names/u)
  const answer = await update(root, { id: "a", state: "dropped", reason: "not needed", dependents_ok: ["e"] })
  assert.deepEqual(answer.blocked_dependents, ["b", "c"])
  assert.equal(answer.step_note, "now ready: e")
  assert.deepEqual((await rows(file)).map((row) => [row.id, row.state, row.evidence]), [
    ["a", "dropped", "not needed"],
    ["b", "blocked", "depends on a, which was dropped"],
    ["c", "blocked", "depends on a, which was dropped"],
    ["d", "blocked", "other reason"],
    ["e", "pending", ""],
  ])
  const again = await update(root, { id: "a", state: "dropped", reason: "still not needed" })
  assert.equal(again.blocked_dependents, undefined)
})

test("a table Desk cannot read is left as prose and step writes are refused with the reason, while the rest of the card still updates", async () => {
  const { root, file } = await newCard("## Steps\n\n| Step | State |\n|---|---|\n| a | pending |\n")
  const before = await fs.readFile(file, "utf8")
  await assert.rejects(update(root, { id: "b", depends_on: [], repo: "—" }), /task_update: Fix the `## Steps` table with `replace_section`.*has no Depends on, Repo, Evidence column, so step "b" has nowhere to go/u)
  assert.equal(await fs.readFile(file, "utf8"), before)
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", note: "still works", body_append: "More." } })
  assert.match(await fs.readFile(file, "utf8"), /- \d{4}-\d{2}-\d{2}: still works/u)
  // The table can be put right and written to in one call.
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id: "b", state: "in progress" }, replace_section: { heading: "Steps", markdown: "| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| a | — | — | pending | — |" } } })
  assert.deepEqual((await rows(file)).map((row) => [row.id, row.state]), [["a", "pending"], ["b", "in progress"]])
})

test("a Steps section with prose and no table gets its table under the prose", async () => {
  const { root, file } = await newCard("## Outcome\n\nx\n\n## Steps\n\nNone yet.\n\n## Notes\n\ny\n")
  await update(root, { id: "a" })
  assert.match(await fs.readFile(file, "utf8"), /## Steps\n\nNone yet\.\n\n\| Step \|.*\n\|---.*\n\| a \|.*\n\n## Notes/u)
})

test("a step can arrive as a JSON string, and a bad one is refused before the card changes", async () => {
  const { root, file } = await newCard()
  const before = await fs.readFile(file, "utf8")
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: '{"id": "a", "depends_on": [], "repo": "widgets"}' } })
  assert.deepEqual((await rows(file)).map((row) => row.id), ["a"])
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: "nope" } }), /`step` must be an object/u)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "chain", note: "n", step: { id: "a", state: "stuck" } } }), /has state "stuck"/u)
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /\n- [\d-]+: n\n/u)
  assert.notEqual(before, await fs.readFile(file, "utf8"))
})

test("repos changed in the same call count: a step may name a repo the call adds", async () => {
  const { root, file } = await newCard()
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", frontmatter: { repos: [{ name: "widgets" }, { name: "newrepo" }] }, step: { id: "a", depends_on: [], repo: "newrepo" } } })
  assert.equal((await rows(file))[0].repo, "newrepo")
})

test("task_create writes its steps in order, each able to depend on the ones before it", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: {
      track: "t", slug: "made", title: "T", repos: REPOS, body: "## Outcome\n\nGo.\n",
      steps: [{ id: "api", depends_on: [], repo: "widgets" }, '{"id": "ui", "depends_on": ["api"], "repo": "gadgets"}'],
    },
  })
  const file = path.join(root, "t", "made", "task.md")
  assert.deepEqual((await rows(file)).map((row) => [row.id, row.depends_on]), [["api", []], ["ui", ["api"]]])
  await assert.rejects(task_create({ deskRoot: root, input: { track: "t", slug: "made-two", title: "T", steps: "api" } }), /`steps` must be a list/u)
  await assert.rejects(task_create({ deskRoot: root, input: { track: "t", slug: "made-two", title: "T", repos: REPOS, steps: [{ id: "a", depends_on: ["b"], repo: "—" }] } }), /task_create: step "a" depends on "b"/u)
  await assert.rejects(fs.access(path.join(root, "t", "made-two")))
  await task_create({ deskRoot: root, input: { track: "t", slug: "made-three", title: "T", steps: [{ id: "a", depends_on: [], repo: "—" }] } })
  assert.equal((await rows(path.join(root, "t", "made-three", "task.md")))[0].repo, null)
})

test("refusals name the row and the rule: several unknown fields, a missing or non-text id, a stale row with dependencies", async () => {
  const { root } = await newCard("## Outcome\n\nx\n", { repos: undefined })
  await assert.rejects(update(root, { id: "a", depends_on: [], repo: "—", color: 1, size: 2 }), /unknown fields `color`, `size`; it takes `id`/u)
  await assert.rejects(update(root, { id: 5, depends_on: [], repo: "—" }), /row 1 needs a short kebab-case name/u)
  assert.match((await update(root, { id: "a", depends_on: [], repo: "widgets" })).steps_notes[0], /the card lists no repos\.$/u)
  await update(root, { id: "a", repo: "—" })
  await update(root, { id: "b", depends_on: ["a"], repo: "—" })
  await assert.rejects(update(root, { id: "b", expect: "delivered" }), /now b: state pending, depends on a, repo none, evidence none/u)
  const plain = await update(root, { id: "a", state: "dropped", reason: "no longer needed" })
  assert.deepEqual(plain.blocked_dependents, ["b"])
})

test("evidence survives a step being blocked and unblocked, and a drop keeps a blocked dependent's evidence behind the reason", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  await update(root, { id: "b", depends_on: ["a"], repo: "widgets" })
  await update(root, { id: "a", state: "in progress", evidence: PR })
  await update(root, { id: "a", state: "blocked", reason: "waits on infra" })
  assert.equal((await rows(file))[0].evidence, `waits on infra (was: ${PR})`)
  await update(root, { id: "a", state: "blocked", reason: "still waits" })
  assert.equal((await rows(file))[0].evidence, `still waits (was: ${PR})`)
  await update(root, { id: "a", state: "in progress" })
  assert.equal((await rows(file))[0].evidence, PR)
  await update(root, { id: "b", state: "in progress", evidence: "branch b" })
  await update(root, { id: "a", state: "dropped", reason: "not needed" })
  assert.deepEqual((await rows(file)).map((row) => row.evidence), [`not needed (was: ${PR})`, "depends on a, which was dropped (was: branch b)"])
  await update(root, { id: "b", state: "pending", expect: "blocked" })
  assert.equal((await rows(file))[1].evidence, "branch b")
})

test("a settled step is reopened with a note, and quietly when the caller says what it expected", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  await update(root, { id: "a", state: "dropped", reason: "not needed" })
  assert.deepEqual((await update(root, { id: "a", state: "in progress" })).steps_notes, ['Set step "a" back to dropped if another session settled it: this call moved it from dropped to in progress. Its evidence said "not needed".'])
  await update(root, { id: "a", state: "dropped", reason: "not needed" })
  assert.equal((await update(root, { id: "a", state: "pending", expect: "dropped" })).steps_notes, undefined)
  assert.equal((await rows(file))[0].state, "pending")
})

test("a rewritten row keeps its other cells: an escaped pipe stays one cell, and cells past the header stay", async () => {
  const table = "| Step | Depends on | Repo | State | Evidence | Note |\n|---|---|---|---|---|---|\n| a | — | widgets | pending | — | left \\| right | extra one | extra two |"
  const { root, file } = await newCard(`## Outcome\n\nx\n\n## Steps\n\n${table}\n`)
  await update(root, { id: "a", state: "in progress" })
  const line = (await fs.readFile(file, "utf8")).split("\n").find((text) => text.startsWith("| a |"))
  assert.equal(line, "| a | — | widgets | in progress | — | left \\| right | extra one | extra two |")
  assert.equal((await rows(file))[0].evidence, "")
  assert.equal((await rows(file))[0].state, "in progress")
})

test("expect is checked against the card as it is when the write happens", async () => {
  const { root, file } = await newCard()
  await update(root, { id: "a", depends_on: [], repo: "widgets" })
  const original = fs.readFile
  let reads = 0
  fs.readFile = async (target, ...rest) => {
    const content = await original(target, ...rest)
    // The second read of the card is the one made just before the write: another session changes the row between the two.
    if (String(target) === file && (reads += 1) === 2) await fs.writeFile(file, content.toString().replace("| pending |", "| in progress |"))
    return reads === 2 ? original(target, ...rest) : content
  }
  try {
    await assert.rejects(update(root, { id: "a", state: "blocked", reason: "x", expect: "pending" }), /not as you last saw it \(expect "pending"\); now a: state in progress/u)
  } finally {
    fs.readFile = original
  }
  assert.equal((await rows(file))[0].state, "in progress")
  assert.deepEqual((await fs.readdir(path.dirname(file))), ["task.md"])
})

test("a step keeps its reason and its link through every order of blocking, dropping and going on", async () => {
  const { root, file } = await newCard("## Steps\n\n" + HEAD + "\n| a | — | — | pending | — |\n| b | — | — | blocked | " + PR + " |\n")
  const cell = async (id) => (await rows(file)).find((row) => row.id === id).evidence
  await update(root, { id: "a", state: "blocked", evidence: `waiting on review of ${PR}` })
  await update(root, { id: "a", repo: "widgets" })
  assert.equal(await cell("a"), `waiting on review of ${PR}`, "said once")
  await update(root, { id: "a", state: "in progress" })
  assert.equal(await cell("a"), `waiting on review of ${PR}`)

  await update(root, { id: "b", reason: "vendor v2 (was: v1) is late" })
  assert.equal(await cell("b"), `vendor v2 (was: v1) is late (was: ${PR})`)
  const dropped = await update(root, { id: "b", state: "dropped" })
  assert.equal(await cell("b"), `vendor v2 (was: v1) is late (was: ${PR})`)
  assert.equal(dropped.steps_notes, undefined, "the card says why")
  await update(root, { id: "b", state: "in progress" })
  assert.equal(await cell("b"), PR)

  await update(root, { id: "b", evidence: "done) half" })
  await update(root, { id: "b", state: "blocked", reason: "x" })
  await update(root, { id: "b", state: "in progress" })
  assert.equal(await cell("b"), "done) half", "brackets that don't pair")
  await update(root, { id: "b", state: "blocked", reason: "the vendor (Contoso)" })
  assert.equal(await cell("b"), "the vendor (Contoso) (was: done) half)")
  await update(root, { id: "a", state: "blocked", reason: "x" })
  await update(root, { id: "a", evidence: "the vendor (Contoso)" })
  assert.equal(await cell("a"), "x (was: the vendor (Contoso))")
})

test("a reason that ends in a bracket is only a reason, and a reopened step without evidence says no more than that", async () => {
  const { root, file } = await newCard("## Steps\n\n" + HEAD + "\n| a | — | — | blocked | late (vendor) |\n| b | — | — | delivered | — |\n")
  await update(root, { id: "a", state: "in progress" })
  assert.equal((await rows(file))[0].evidence, "")
  const reopened = await update(root, { id: "b", state: "in progress" })
  assert.match(reopened.steps_notes.join(), /moved it from delivered to in progress\.$/u)
})

test("a reason that names another pull request stays out of the evidence", async () => {
  const { root, file } = await newCard()
  const answer = await update(root, { id: "a", repo: "widgets", state: "in progress", evidence: PR, reason: "follow-up in https://github.com/o/widgets/pull/8" })
  assert.equal((await rows(file))[0].evidence, PR)
  assert.match(answer.steps_notes[0], /^Put the reason in `note` or `log`: it names another pull request/u)
  await update(root, { id: "a", reason: `see ${PR}` })
  assert.equal((await rows(file))[0].evidence, `${PR}; see ${PR}`)
})

test("a step or resource that an open code fence would hide is refused", async () => {
  const { root, file } = await newCard("```\n## Outcome\n")
  const before = await fs.readFile(file, "utf8")
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "chain", resource: { identity: "branch:o/r#x" } } }), { code: "resources_close_the_code_fence" })
  assert.equal(await fs.readFile(file, "utf8"), before)
  const closed = await newCard("## Outcome\n\n```\nopen\n")
  await assert.rejects(update(closed.root, { id: "a" }), { code: "steps_close_the_code_fence" })
})
