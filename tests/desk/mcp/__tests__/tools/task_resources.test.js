// task_update's `resource`: worktrees and branches recorded as rows of the card's `## Resources` table, and the cleanup reminder in the answer.
// Desk only records and reminds; nothing here is removed by it.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as os from "node:os"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { mkdtempSync, mkdirSync, existsSync, realpathSync } from "node:fs"
import { promises as fs } from "node:fs"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { applyResource, canonicalIdentity, dueResources, openResources, readResources, shellQuote } from "../../../../../plugins/desk/mcp/src/desk/resources.js"
import { cleanupIndexPath, readCleanupIndex, recordCleanupCard } from "../../../../../plugins/desk/mcp/src/desk/cleanup-index.js"
import { activeTasks } from "../../../../../plugins/desk/mcp/src/desk/active-tasks.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { NO_POSIX_MODES } from "../_platform.js"
import { removeTree, removeTreeSync } from "../_remove_tree.js"

// A path as a regular expression that matches it literally, whatever separator or characters it holds.
const literal = (value) => value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")
const THIS_MACHINE = os.hostname().toLowerCase().replace(/(?:\.(?:local|lan|home))+$/u, "")
const REPOS = [{ name: "widgets" }]
const PR = "https://github.com/o/widgets/pull/7"
// A GitHub where pull request 7 is merged and released: Desk derives a step with that PR in Evidence as delivered.
const RELEASED = async (address) => {
  const answer = (status, body) => ({ status, text: async () => JSON.stringify(body) })
  if (address.includes("/contents/")) return answer(404, "")
  if (address.endsWith("/repos/o/widgets")) return answer(200, {})
  return answer(200, { state: "closed", merged_at: "2026-10-06T00:00:00Z", labels: [] })
}
const IN_REVIEW = async (address) => address.includes("/contents/") || address.endsWith("/repos/o/widgets") ? RELEASED(address) : { status: 200, text: async () => JSON.stringify({ state: "open", merged_at: null, labels: [] }) }
const HEADER = "| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |"
const SEP = "|---|---|---|---|---|---|"
const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "desk-resources-")))
const worktree = (name) => {
  const where = path.join(scratch, name)
  mkdirSync(where, { recursive: true })
  return where
}

async function newCard(body = "## Outcome\n\nShip it.\n\n## Progress log\n\n- 2026-10-01: began\n", repos = REPOS) {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "chain", title: "T", body, repos } })
  const file = path.join(root, "t", "chain", "task.md")
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id: "api", depends_on: [], repo: repos.length > 0 ? "widgets" : "—" } } })
  return { root, file }
}
const update = (root, input) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...input }, fetchFn: RELEASED })
const text = (file) => fs.readFile(file, "utf8")

test("the first resource creates the section right after Steps, and the same identity updates its row", async () => {
  const { root, file } = await newCard()
  const where = worktree("api")
  const first = await update(root, { resource: { identity: `worktree:${where}/`, step: "api", intended: "remove after merge" } })
  assert.deepEqual(first.resource, { identity: `worktree:${where}`, owner: "step api", intended: "remove after merge", disposition: "" })
  assert.equal(first.cleanup_due, undefined)
  assert.match(await text(file), new RegExp(`\\| api \\| — \\| widgets \\| pending \\| — \\|\\n\\n## Resources\\n\\n${HEADER.replaceAll("|", "\\|").replaceAll("/", "\\/")}\\n${SEP.replaceAll("|", "\\|")}\\n\\| worktree:${literal(where)} \\| step api \\| — \\| remove after merge \\| — \\|  \\|\\n\\n## Progress log`, "u"))
  await update(root, { resource: { identity: `branch:o/widgets#feat/api` } })
  const again = await update(root, { resource: { identity: `worktree:${where}`, intended: "keep for review" } })
  assert.equal(again.resource.intended, "keep for review")
  assert.equal(again.resource.owner, "step api")
  const read = readResources((await text(file)).replace(/^---[\s\S]*?\n---\n/u, ""))
  assert.deepEqual(read.rows.map((row) => [row.identity, row.owner, row.intended]), [[`worktree:${where}`, "step api", "keep for review"], ["branch:o/widgets#feat/api", "task t/chain", "—"]])
})

test("a card with no Outcome or Steps gets the section at the end of the body, and nothing else changes", () => {
  const out = applyResource("Intro.\n", { identity: "branch:o/r#x" }, "task_update", "t/c")
  assert.equal(out.body, `Intro.\n\n## Resources\n\n${HEADER}\n${SEP}\n| branch:o/r#x | task t/c | — | — | — |  |\n`)
  assert.equal(out.created, true)
  assert.equal(applyResource("", { identity: "branch:o/r#x" }, "task_update", "t/c").body, `## Resources\n\n${HEADER}\n${SEP}\n| branch:o/r#x | task t/c | — | — | — |  |\n`)
  const short = applyResource(`## Resources\n\n${HEADER}\n${SEP}\n| branch:o/r#short |\n`, { identity: "branch:o/r#short", intended: "drop" }, "task_update", "t/c")
  assert.equal(short.row.owner, "")
  const afterOutcome = applyResource("## Outcome\n\nx\n\n## Other\n\ny\n", { identity: "branch:o/r#x" }, "task_update", "t/c")
  assert.match(afterOutcome.body, /x\n\n## Resources\n[\s\S]*\n\n## Other\n\ny\n$/u)
})

test("rows with escaped pipes, extra columns and untyped identities survive other writes byte for byte", async () => {
  const where = worktree("keep")
  const table = [
    `${HEADER.slice(0, -1)}| Extra |`,
    `${SEP.slice(0, -1)}|---|`,
    "| host:vm-3 \\| generation 2 | task a\\|b | none | retain | pointer | | note |",
    `| worktree:${where} | step api | — | remove | — | | mine |`,
    "| branch:o/widgets#odd\\|name-is-not-typed | step api | — | — | — | | |",
  ]
  const { root, file } = await newCard(`## Outcome\n\nx\n\n## Resources\n\nNotes.\n\n${table.join("\n")}\n\nAfter.\n`)
  const before = (await text(file)).split("\n")
  await update(root, { note: "other write", step: { id: "api", state: "in progress" } })
  await update(root, { resource: { identity: "branch:o/widgets#new" } })
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "retained-with-trigger", details: "owner ari | trigger: PR 9 merges" } })
  const lines = (await text(file)).split("\n")
  for (const kept of [table[0], table[1], table[2], table[4], "After.", "Notes."]) assert.ok(lines.includes(kept), kept)
  assert.ok(lines.includes(`| worktree:${where} | step api | — | remove | — | retained-with-trigger: owner ari \\| trigger: PR 9 merges | mine |`))
  assert.ok(lines.includes("| branch:o/widgets#new | task t/chain | — | — | — |  |  |"))
  assert.ok(before.includes(table[2]))
  const read = readResources((await text(file)).replace(/^---[\s\S]*?\n---\n/u, ""))
  assert.equal(read.rows[0].identity, "host:vm-3 | generation 2")
  assert.equal(read.rows[0].owner, "task a|b")
  assert.equal(read.rows.at(-1).terminal, "")
})

test("a card with no Resources table is unchanged by every other write, and a resource refusal changes nothing", async () => {
  const { root, file } = await newCard()
  await update(root, { next_step: "keep going" })
  assert.doesNotMatch(await text(file), /Resources/u)
  const answer = await update(root, { step: { id: "api", state: "in progress" } })
  for (const key of ["resource", "cleanup_due", "cleanup_note"]) assert.equal(key in answer, false)
  assert.doesNotMatch(await text(file), /Resources/u)
  const snapshot = await text(file)
  await assert.rejects(update(root, { resource: { identity: "  " } }), /Pass `identity`, what the resource is/u)
  assert.equal(await text(file), snapshot)
})

test("a row is due when its step is delivered or dropped, the answer lists it with the safe action, and filling the disposition ends it", async () => {
  const { root, file } = await newCard()
  const where = worktree("due")
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id: "ui", depends_on: ["api"], repo: "widgets" } } })
  await update(root, { resource: { identity: `worktree:${where}`, step: "api" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/api", step: "api" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/ui", step: "ui" } })
  const answer = await update(root, { step: { id: "api", evidence: PR } })
  assert.deepEqual(answer.cleanup_due.map((item) => [item.identity, item.why]), [[`worktree:${where}`, "step api is delivered"], ["branch:o/widgets#feat/api", "step api is delivered"]])
  assert.match(answer.cleanup_due[0].action, /worker checkout.*coordinator.*archive the session.*coordinating-lanes.*Never remove that checkout/u)
  assert.match(answer.cleanup_due[0].action, new RegExp(`git worktree remove '${literal(where)}'`, "u"))
  assert.match(answer.cleanup_due[1].action, /git branch -d 'feat\/api'/u)
  assert.match(answer.cleanup_note, /Desk removes nothing/u)
  assert.equal(existsSync(where), true)
  // The same rows are not announced again by a call that makes nothing new due.
  assert.equal("cleanup_due" in (await update(root, { note: "again" })), false)
  const filled = await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "git worktree list no longer shows it" } })
  assert.equal(filled.resource.disposition, "removed-and-absent: git worktree list no longer shows it")
  assert.equal("cleanup_due" in filled, false)
  const tail = await update(root, { step: { id: "ui", state: "dropped", reason: "not needed" } })
  assert.deepEqual(tail.cleanup_due.map((item) => item.identity), ["branch:o/widgets#feat/api", "branch:o/widgets#feat/ui"])
  const body = (await text(file)).replace(/^---[\s\S]*?\n---\n/u, "")
  assert.deepEqual(dueResources(body, { status: "processing" }).map((item) => item.identity), ["branch:o/widgets#feat/api", "branch:o/widgets#feat/ui"])
})

test("a card moving to done or cancelled lists its due rows, and a deleted worktree path reads stale row", async () => {
  for (const status of ["cancelled", "done"]) {
    const { root } = await newCard(undefined, [])
    const where = worktree(`end-${status}`)
    await update(root, { resource: { identity: `worktree:${where}`, step: "api" } })
    await update(root, { resource: { identity: "branch:o/widgets#feat/end" } })
    assert.equal("cleanup_due" in (await update(root, { note: "working" })), false)
    removeTreeSync(where)
    const answer = await update(root, status === "done" ? { status, evidence: { kind: "steps" }, step: { id: "api", evidence: PR } } : { status })
    assert.deepEqual(answer.cleanup_due.map((item) => [item.identity, item.why, item.stale]), [[`worktree:${where}`, status === "done" ? "step api is delivered and the task is done" : `the task is ${status}`, true], ["branch:o/widgets#feat/end", `the task is ${status}`, undefined]])
    assert.match(answer.cleanup_due[0].action, /^stale row: .* is not on this machine/u)
    assert.match(answer.cleanup_due[0].action, /removed-and-absent/u)
  }
})

test("boot counts due rows from the cards it reads, prints one line, and prints nothing when none are due", async () => {
  const { root } = await newCard()
  const where = worktree("boot")
  await update(root, { resource: { identity: `worktree:${where}`, step: "api" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/boot", step: "api" } })
  const quiet = formatBootText({ status: "ready", active_tasks: (await activeTasks(root)) })
  assert.doesNotMatch(quiet, /Cleanup due|cleanup due/u)
  assert.equal("cleanup_due_count" in (await activeTasks(root)).tracks[0].tasks[0], false)
  await update(root, { step: { id: "api", evidence: PR } })
  const [task] = (await activeTasks(root)).tracks[0].tasks
  assert.equal(task.cleanup_due_count, 2)
  const out = formatBootText({ status: "ready", active_tasks: (await activeTasks(root)) })
  assert.match(out, /- t\/chain[^\n]*\n[^\n]*next:[^\n]*\n  Steps: 1 of 1 delivered\n  cleanup due: 2\n/u)
  assert.match(out, /\nCleanup due: 2 items on 1 card \(see the task lines\)\n/u)
  assert.doesNotMatch(out, new RegExp(literal(where), "u"))
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "gone" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/boot", disposition: "named transfer", details: "ari took it, acknowledged" } })
  assert.doesNotMatch(formatBootText({ status: "ready", active_tasks: (await activeTasks(root)) }), /Cleanup due/u)
})

test("a resource needs a name, known fields and a table Desk can read", async () => {
  const { root, file } = await newCard()
  const bad = (resource, pattern) => assert.rejects(update(root, { resource }), pattern)
  for (const identity of [7, "", " — "]) await bad({ identity }, /Pass `identity`, what the resource is/u)
  await bad({ identity: "branch:o/r#x", extra: 1 }, /unknown field `extra`/u)
  await bad({ identity: "branch:o/r#x", extra: 1, more: 2 }, /unknown fields `extra`, `more`/u)
  await bad({ identity: "branch:o/r#x", step: 5 }, /Pass `step` as text/u)
  await bad("{not json", /resource/u)
  assert.doesNotMatch(await text(file), /Resources/u)
  const prose = await newCard("## Outcome\n\nx\n\n## Resources\n\nJust words.\n")
  await update(prose.root, { resource: { identity: "branch:o/r#x" } })
  assert.match(await text(prose.file), /## Resources\n\nJust words\.\n\n\| Exact resource.*\n\|---.*\n\| branch:o\/r#x \|/u, "the table goes under the words")
  assert.equal(canonicalIdentity("worktree:C:\\work\\a\\"), "worktree:C:\\work\\a")
})

test("any resource and any disposition is recorded in the caller's words, and the notes say what Desk won't do with it", async () => {
  const { root, file } = await newCard()
  const vm = await update(root, { resource: { identity: "vm:build-box\n(ssh)", step: "nope", intended: "keep" } })
  assert.deepEqual(vm.resource, { identity: "vm:build-box (ssh)", owner: "step nope", intended: "keep", disposition: "" })
  assert.deepEqual(vm.resource_notes, [
    'Clean up "vm:build-box (ssh)" without a reminder: Desk reminds only about `worktree:<absolute path>`, `branch:<owner/repo>#<name>` and `folder:<machine>:<absolute path>` (this machine is `' + THIS_MACHINE + "`). It is recorded as you named it.",
  ])
  const owned = await update(root, { resource: { identity: "branch:o/r#y", step: "nope" } })
  assert.deepEqual(owned.resource_notes, ['Name a step on this card in `step` if one owns branch:o/r#y: "nope" isn\'t one, so its cleanup comes due only when the task ends.'])
  const gone = await update(root, { resource: { identity: "vm:build-box (ssh)", disposition: "handed back to the lab" } })
  assert.equal(gone.resource.disposition, "handed back to the lab")
  assert.match(gone.resource_notes[0], /^Add `details` for vm:build-box \(ssh\).*only says "handed back to the lab"\.$/u)
  const branch = await update(root, { resources: [{ identity: "branch:o/r#x", details: "deleted, git ls-remote shows nothing" }, { identity: "worktree:relative/path" }] })
  assert.deepEqual(branch.resources.map((row) => row.disposition), ["[pending] deleted, git ls-remote shows nothing", ""])
  assert.equal(branch.resource_notes.length, 1)
  assert.equal(readResources((await text(file)).replace(/^---[\s\S]*?\n---\n/u, "")).rows.length, 4)
  const wrong = await update(root, { resource: { identity: "branch:o/r#x", disposition: "" } })
  assert.equal(wrong.resource.disposition, "", "an empty disposition takes a wrong one back")
  assert.equal(canonicalIdentity("worktree:/a\nb"), "worktree:/a b")
})

test("the Steps and Resources tables can be edited as text, and a table Desk can no longer read is named", async () => {
  const { root, file } = await newCard()
  await update(root, { resource: { identity: "branch:o/r#x" } })
  const fixed = await update(root, { correct: [{ wrong: "| api | — |", right: "| api-change | — |", checked: "the branch name" }] })
  assert.equal(fixed.table_notes, undefined)
  assert.match(await text(file), /\| api-change \| — \|/u)
  const broken = await update(root, { replace_section: { heading: "Steps", markdown: "One step: the API." } })
  assert.deepEqual(broken.table_notes, ["Fix the `## Steps` table with `replace_section`: Desk can't read it, because there is no table under the heading, so it can't say which steps are ready."])
  assert.equal((await update(root, { note: "again" })).table_notes, undefined, "said once, when it breaks")
  const row = (id, state = "pending") => `| ${id} | — | — | ${state} | — |`
  const head = "| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|"
  const steps = (markdown, heading = "Steps") => update(root, { replace_section: { heading, markdown } })
  assert.match((await steps("| Step |\n|---|\n| a |")).table_notes[0], /can't read it, because the table has no Depends on/u, "a failed repair says so")
  assert.match((await steps(`${head}\n${row("a")}\n\n${row("b")}\n${row("c")}`)).table_notes[0], /^Make the `## Steps` table one block again.*misses 2 rows below/u)
  assert.match((await steps(`${head}\n${row("a")}\n\n${row("b")}`)).table_notes[0], /misses 1 row below/u)
  assert.match((await steps(`${head}\n| a | — | — | pending | started | then |`)).table_notes[0], /^Write a `\|` inside a cell as `\\\|`.*"a" has more cells/u)
  assert.equal((await steps(`${head}\n${row("a")}`, "steps")).table_notes, undefined)
  assert.equal((await text(file)).match(/^## steps$/gimu).length, 1, "a heading in another case is the same section")
  const twice = (await text(file)).split("\n").find((line) => line.includes("branch:o/r#x"))
  const both = await update(root, { correct: [{ wrong: twice, right: `${twice}\n${twice}`, checked: "x" }] })
  assert.match(both.table_notes[0], /^Keep one row for each resource.*"branch:o\/r#x" is there more than once/u)
})

test("a table Desk cannot read is not reminded about, and fenced copies and cut cards are ignored", () => {
  assert.equal(readResources("## Resources\n\n| Identity | State |\n|---|---|\n").reason, 'the table has no "Exact resource / generation identity", "Owning task / attempt / generation", "Active writers / consumers", "Intended disposition", "Evidence pointer", "Terminal disposition details" column')
  assert.match(readResources(`## Resources\n\n${HEADER}\n| a |\n`).reason, /no separator row/u)
  assert.match(readResources(`## Resources\n\n${HEADER}\n${SEP}\n| branch:o/r#x | step a | — | — | — |  |\n`, { truncated: true }).reason, /cut at the read limit/u)
  const fenced = `\`\`\`md\n## Resources\n\n${HEADER}\n${SEP}\n| branch:o/r#x | task t/c | — | — | — |  |\n\`\`\`\n`
  assert.equal(readResources(fenced).found, false)
  assert.deepEqual(dueResources(fenced, { status: "done" }), [])
  assert.deepEqual(dueResources("## Resources\n\nwords\n", { status: "done" }), [])
  // Rows with a disposition, an untyped identity or no due reason are skipped; a step the card does not have is not a reason.
  const rows = [
    "| branch:o/r#a | step a | — | — | — | removed-and-absent: gone |",
    "| process:9 | task t/c | — | — | — |  |",
    "| branch:o/r#b | step ghost | — | — | — |  |",
    "| branch:o/r#c | step a | — | — | — |  |",
  ].join("\n")
  const steps = "## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| a | — | — | in progress | — |\n"
  const body = `${steps}\n## Resources\n\n${HEADER}\n${SEP}\n${rows}\n`
  assert.deepEqual(dueResources(body, { status: "processing" }), [])
  assert.deepEqual(dueResources(body, { status: "done" }).map((item) => item.identity), ["branch:o/r#b", "branch:o/r#c"])
})

const unfinished = async (finish) => {
  const { root } = await newCard(undefined, [])
  const where = worktree(`idx-${Math.random().toString(16).slice(2)}`)
  await update(root, { resource: { identity: `worktree:${where}`, step: "api" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/idx" } })
  await finish(root)
  return { root, where }
}
const DONE = { status: "done", evidence: { kind: "steps" }, step: { id: "api", state: "dropped", reason: "not needed" } }
const archivedReminder = { card: "t/chain", due: 1, archived_track: false, archived_task: true }

test("a retained resource waits for its review date or trigger step, independently of its owner and task status", () => {
  const steps = "## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| ship | — | — | delivered | — |\n| review | — | — | in progress | — |\n"
  const identity = "branch:o/r#hold"
  const held = { identity, step: "ship", disposition: "retained-with-trigger", details: "QA needs it | owner Sam", review_on: "2028-02-29", trigger_step: "review" }
  const { body } = applyResource(steps, held, "task_update", "t/c")
  const before = { status: "processing", today: "2028-02-28" }
  assert.deepEqual(openResources(body), [identity])
  assert.deepEqual(dueResources(body, before), [])
  for (const state of ["delivered", "dropped"]) {
    const due = dueResources(body.replace("in progress", state), before)
    assert.deepEqual(due.map(row => row.identity), [identity])
    assert.match(due[0].why, new RegExp(`step review is ${state}`, "u"))
    assert.doesNotMatch(due[0].action, /git branch -d|git push/u)
  }
  for (const today of ["2028-02-29", "2028-03-01"]) {
    const due = dueResources(body, { ...before, today })
    assert.deepEqual(due.map(row => row.identity), [identity])
    assert.match(due[0].why, /2028-02-29/u)
  }
  const dateOnly = applyResource(body, { ...held, trigger_step: undefined }, "task_update", "t/c").body
  assert.deepEqual(dueResources(dateOnly, { ...before, status: "done" }), [])
  const stepOnly = applyResource(body, { ...held, review_on: undefined }, "task_update", "t/c").body
  assert.deepEqual(dueResources(stepOnly, { ...before, today: "2030-01-01" }), [])
  assert.equal(dueResources(stepOnly.replace("in progress", "delivered"), before).length, 1)
  assert.throws(() => applyResource("## Outcome\n\nShip.\n", { ...held, step: undefined, review_on: undefined }, "task_update", "t/c"), { code: "resources_name_a_step_of_this" })
  for (const [change, error] of [
    [{ review_on: "2027-02-29" }, /review_on/u],
    [{ trigger_step: "unknown" }, /trigger_step/u],
    [{ disposition: "named transfer" }, /retained-with-trigger/u],
    [{ evidence: " " }, /evidence/u],
  ]) assert.throws(() => applyResource(steps, { ...held, ...change }, "task_update", "t/c"), error)
})

test("details-only writes preserve a retained schedule, and renewing it keeps the owner's details", () => {
  const identity = "branch:o/r#review"
  const disposition = "retained-with-trigger"
  const write = (body, fields) => applyResource(body, { identity, ...fields }, "task_update", "t/c")
  const first = write("", { disposition, review_on: "2030-01-01" })
  assert.match(first.notes[0], /details/u)
  assert.deepEqual(dueResources(first.body, { status: "done", today: "2029-12-31" }), [])
  const detailed = write(first.body, { details: "QA owns review" })
  assert.deepEqual(dueResources(detailed.body, { status: "done", today: "2029-12-31" }), [])
  const later = write(detailed.body, { disposition, review_on: "2030-02-01" })
  assert.equal(later.row.disposition, "retained-with-trigger: [review_on=2030-02-01] QA owns review")
  for (const details of ["", " \n\t "]) {
    const blank = write(later.body, { details })
    assert.equal(blank.body, later.body)
    assert.deepEqual(dueResources(blank.body, { status: "done", today: "2030-01-31" }), [])
  }
  assert.equal(dueResources(later.body, { status: "done", today: "2030-02-01" }).length, 1)
  assert.equal(write(later.body, { disposition: "" }).row.disposition, "")
  const pending = write(later.body, { disposition: "", details: "Named transfer still unconfirmed" })
  const [review] = dueResources(pending.body, { status: "done" })
  assert.equal(review.identity, identity)
  assert.doesNotMatch(review.action, /git branch -d/u)
})

test("a pending evidence readback keeps an open checkout due through archive until a disposition is recorded", async () => {
  const { root } = await newCard(undefined, [])
  const identity = `worktree:${path.join(scratch, "missing-proof")}`
  const details = "Evidence missing; owning-host check pending"
  await update(root, { resource: { identity } })
  const done = await update(root, { ...DONE, resource: { identity, details } })
  assert.equal(done.cleanup_due?.[0].identity, identity)
  const archive = await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  assert.equal(archive.cleanup_due[0].identity, identity)
  await update(root, { resource: { identity, details: "Waiting for registration readback" } })
  assert.equal((await activeTasks(root)).cleanup.items, 1)
  const settled = await update(root, { resource: { identity, disposition: "removed-and-absent", details: "Owner confirmed path and registration absent; evidence missing." } })
  assert.match(settled.resource.disposition, /^removed-and-absent: Owner confirmed/u)
  assert.equal((await activeTasks(root)).cleanup, undefined)
})

test("renaming a task then its track carries archived reminders without dropping same-named cards", async () => {
  const root = await mkTempDeskRoot()
  const resource = { identity: "branch:o/r#hold", disposition: "retained-with-trigger", details: "QA owns the review", review_on: "2000-01-01" }
  const raw = `---\nstatus: done\n---\n${applyResource("", resource, "task_update", "t/chain").body}`
  for (const folder of ["t/_archive/chain", "_archive/t/chain", "t/second", "_archive/t/second"]) {
    await fs.mkdir(path.join(root, folder), { recursive: true })
    await fs.writeFile(path.join(root, folder, "task.md"), raw)
    recordCleanupCard(root, folder, true)
  }
  await fs.writeFile(path.join(root, "t/track.md"), "---\ntitle: Test\n---\n")
  const listing = async () => (await activeTasks(root)).cleanup.finished.map(row => `${row.card} ${row.archived_track} ${row.archived_task}`).sort()
  await moveTask({ deskRoot: root, input: { track: "t", slug: "chain", to_slug: "renamed" } })
  assert.deepEqual(await listing(), ["t/chain true false", "t/renamed false true", "t/second false false", "t/second true false"])
  await renameTrack({ deskRoot: root, input: { track: "t", to: "release" } })
  recordCleanupCard(root, "other/prune", false)
  assert.deepEqual(await listing(), ["release/renamed false true", "release/second false false", "t/chain true false", "t/second true false"])
  const settled = await task_update({ deskRoot: root, input: { track: "release", slug: "renamed", archived_track: false, archived_task: true, resource: { identity: resource.identity, disposition: "named transfer", details: "QA acknowledged" } } })
  assert.equal(settled.path, "release/_archive/renamed/task.md")
  assert.equal(await text(path.join(root, "_archive/t/chain/task.md")), raw)
  assert.equal((await activeTasks(root)).cleanup.items, 3)
})

test("a shipped card closes with evidence and a future review, then boot finds the archived row when due", async (t) => {
  const { root, file } = await newCard()
  const where = worktree("shipped")
  const identity = `worktree:${where}`
  const retained = { identity, disposition: "retained-with-trigger", details: "Owner Sam; cleanup on hold", review_on: "2999-12-30" }
  await update(root, { status: "validating", step: { id: "api", evidence: PR }, resource: { identity, step: "api" } })
  const validating = formatBootText({ status: "ready", active_tasks: await activeTasks(root) })
  assert.match(validating, /t\/chain.*retained-with-trigger/u)
  assert.match(validating, /desk_status.*detail: true/u)
  await fs.writeFile(path.join(path.dirname(file), "proof.md"), "Read back the release.")
  const done = await update(root, {
    status: "done", evidence: { kind: "steps" },
    resource: { ...retained, evidence: "./proof.md" },
  })
  assert.equal(done.status, "updated")
  assert.equal(done.cleanup_due, undefined)
  assert.match(await text(file), /^status: done$/mu)
  assert.deepEqual(await readCleanupIndex(root), ["t/chain"])
  assert.equal((await activeTasks(root)).cleanup, undefined)
  const archived = await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  assert.equal(archived.cleanup_due, undefined)
  const history = path.join(root, archived.path)
  const before = await text(history)
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2999-12-29T23:59:59.999Z") })
  assert.equal((await activeTasks(root)).cleanup, undefined)
  t.mock.timers.tick(1)
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [archivedReminder])
  assert.equal(await text(history), before)
  t.mock.timers.reset()
  await update(root, { resource: { ...retained, review_on: "2001-01-01" } })
  assert.equal(await text(history), before.replace("2999-12-30", "2001-01-01"))
  assert.equal(readResources(before).rows[0].evidence, "./proof.md")
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [archivedReminder])
  await update(root, { resource: { identity, disposition: "named transfer", details: "QA acknowledged ownership" } })
  assert.deepEqual(await readCleanupIndex(root), [])
  assert.equal((await activeTasks(root)).cleanup, undefined)
  assert.equal(existsSync(where), true)
})

test("finishing or archiving a card restores a missing local reminder without rewriting the retained row", async () => {
  const resource = { identity: "branch:o/widgets#old", disposition: "retained-with-trigger", details: "Owner QA; keep until release", review_on: "2001-01-01" }
  const { root } = await newCard(applyResource("## Outcome\n\nShip\n", resource, "task_update", "t/chain").body, [])
  assert.deepEqual(await readCleanupIndex(root), [])
  await update(root, DONE)
  assert.equal((await activeTasks(root)).cleanup.items, 1)
  await fs.writeFile(cleanupIndexPath(root), JSON.stringify({ cards: [] }))
  await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [archivedReminder])
})

test("archive uses the step it just verified to trigger review even before the fallback date", async () => {
  const { root } = await newCard()
  const resource = { identity: "branch:o/widgets#api", disposition: "retained-with-trigger", details: "QA needs the branch until shipment", trigger_step: "api", review_on: "2999-12-30" }
  const open = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", step: { id: "api", evidence: PR }, resource }, fetchFn: IN_REVIEW })
  assert.equal(open.cleanup_due, undefined)
  const archive = await task_archive({ deskRoot: root, input: { track: "t", slug: "chain", evidence: { kind: "steps" } }, fetchFn: RELEASED })
  assert.equal(archive.cleanup_due[0].why, "step api is delivered")
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [archivedReminder])
})

test("a missing retained checkout prompts an owner check now and reports only the evidence it can verify", async () => {
  const { root, file } = await newCard()
  const folder = path.dirname(file)
  await fs.writeFile(path.join(folder, "saved.md"), "Review findings")
  const rows = [
    ["./saved.md", "verified"],
    ["./absent.md", "missing"],
    ["https://example.invalid/proof", "unknown"],
    ["../elsewhere.md", "unknown"],
    [undefined, "unknown"],
  ].map(([evidence, status], index) => ({
    resource: { identity: `worktree:${path.join(scratch, `gone-${index}`)}`, evidence, disposition: "retained-with-trigger", details: "Sam; verify on build host", review_on: "2999-12-30" },
    status,
  }))
  const answer = await update(root, { status: "validating", resources: rows.map(row => row.resource) })
  assert.deepEqual(answer.cleanup_due.map(row => row.evidence_status), rows.map(row => row.status))
  for (const item of answer.cleanup_due) {
    assert.equal(item.stale, true)
    assert.match(item.action, /owning host/u)
    assert.match(item.action, /evidence/iu)
    assert.doesNotMatch(item.action, /git worktree remove/u)
  }
  const listing = await activeTasks(root)
  assert.equal(listing.cleanup.items, rows.length)
  const boot = formatBootText({ status: "ready", active_tasks: listing })
  assert.match(boot, /1 verified, 1 missing, 3 unknown/u)
  assert.doesNotMatch(boot, /saved\.md|gone-0|example\.invalid/u)
  const first = answer.cleanup_due[0]
  await update(root, { resource: { identity: first.identity, disposition: "removed-and-absent", details: `Owning host: path and registration absent; evidence ${first.evidence_status} at ./saved.md` } })
  const saved = readResources(await text(file)).rows[0]
  assert.match(saved.terminal, /registration absent; evidence verified/u)
  assert.equal(saved.evidence, "./saved.md")
  assert.equal((await activeTasks(root)).cleanup.items, rows.length - 1)
})

test("unverifiable checkouts and ambiguous evidence never imply absence, proof or permission to remove", async () => {
  const cardDir = worktree("evidence")
  await fs.mkdir(path.join(cardDir, "proof"))
  await fs.writeFile(path.join(cardDir, "proof", "copy.md"), "Readback")
  await fs.writeFile(path.join(cardDir, "empty"), "")
  const gone = path.join(scratch, "missing")
  const check = (where, evidence) => {
    const { body } = applyResource("", { identity: `worktree:${where}`, evidence }, "task_update", "t/c")
    return dueResources(body, { status: "done", cardDir })[0]
  }
  for (const where of ["//example.invalid/checkout", path.join(cardDir, "empty"), `${gone}\0`]) {
    const item = check(where)
    assert.equal(item.stale, false)
    assert.match(item.action, /cannot verify/u)
    assert.doesNotMatch(item.action, /git worktree remove/u)
  }
  assert.equal(check(gone, "./proof/copy.md").evidence_status, "verified")
  assert.equal(check(gone, path.join(gone, "only-copy.md")).evidence_status, "missing")
  for (const pointer of ["./empty", "./empty/note", "./proof", "./../proof", "./task.md", "./a\\b"]) {
    assert.equal(check(gone, pointer).evidence_status, "unknown", pointer)
  }
})

test("a checkout lost after archival surfaces the surviving evidence and renewing its review changes only the disposition", async () => {
  const root = await mkTempDeskRoot()
  const folder = path.join(root, "t", "_archive", "chain")
  const identity = `worktree:${path.join(scratch, "no-longer-here")}`
  const terminal = "retained-with-trigger: [review_on=2999-12-30] QA needs the checkout"
  const raw = `---\nstatus: done\n---\n\n## Resources\n\n${HEADER}\n${SEP}\n| ${identity} | task t/chain |  none  | keep |   ./proof.md  | ${terminal} |\n`
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, "proof.md"), "QA evidence")
  await fs.writeFile(path.join(folder, "task.md"), raw)
  recordCleanupCard(root, "t/chain", true)
  const boot = formatBootText({ status: "ready", active_tasks: await activeTasks(root) })
  assert.match(boot, /t\/chain .*archived_task: true.*1 due.*1 verified/u)
  assert.doesNotMatch(boot, /no-longer-here|proof\.md/u)
  const resource = { identity, disposition: "retained-with-trigger", details: "QA checking registration; proof remains", review_on: "2999-12-31" }
  const answer = await update(root, { resource })
  assert.equal(answer.cleanup_due[0].evidence_status, "verified")
  assert.equal(await text(path.join(folder, "task.md")), raw.replace(terminal, answer.resource.disposition))
  const corrected = await update(root, { resource: { identity, details: "QA still checking" } })
  assert.equal(corrected.resource.disposition, "retained-with-trigger: [review_on=2999-12-31] QA still checking")
  const snapshot = await text(path.join(folder, "task.md"))
  assert.equal(snapshot, raw.replace(terminal, corrected.resource.disposition))
  await fs.writeFile(cleanupIndexPath(root), JSON.stringify({ cards: [] }))
  const again = await update(root, { resource: { identity, details: "QA still checking" } })
  assert.equal(again.status, "unchanged")
  assert.equal(again.cleanup_due[0].evidence_status, "verified")
  assert.deepEqual(await readCleanupIndex(root), ["t/chain"])
  assert.equal(await text(path.join(folder, "task.md")), snapshot)
  const updated = await update(root, { resource: { identity, evidence: "./other" } })
  assert.equal(updated.path, "t/_archive/chain/task.md")
  assert.equal(updated.cleanup_due[0].evidence_status, "missing")
  assert.equal(readResources(await text(path.join(folder, "task.md"))).rows[0].terminal, corrected.resource.disposition)
})

test("a retained checkout confirmed on another host waits for its next review there or here", async () => {
  const root = await mkTempDeskRoot()
  const folder = path.join(root, "t", "_archive", "chain")
  const identity = `worktree:${path.join(scratch, "missing-on-this-host")}`
  const resource = { identity, disposition: "retained-with-trigger", review_on: "2999-12-31", details: "QA checked the path and registration on build-2; hold still applies" }
  await fs.mkdir(folder, { recursive: true })
  const file = path.join(folder, "task.md")
  await fs.writeFile(file, `---\nstatus: done\n---\n${applyResource("", resource, "task_update", "t/chain").body}`)
  recordCleanupCard(root, "t/chain", true)
  assert.equal((await activeTasks(root)).cleanup.items, 1)
  const renewed = await update(root, { resource: { ...resource, checkout_host: "build-2" } })
  assert.equal(renewed.cleanup_due, undefined)
  assert.deepEqual(await readCleanupIndex(root), ["t/chain"])
  assert.equal((await activeTasks(root)).cleanup, undefined)
  const body = await text(file)
  const other = { status: "done", hostname: "build-1", exists: () => assert.fail("must not inspect a foreign path") }
  assert.deepEqual(dueResources(body, other), [])
  const [review] = dueResources(body, { ...other, today: "2999-12-31" })
  assert.equal(review.stale, false)
  assert.match(review.why, /2999-12-31/u)
  assert.doesNotMatch(review.action, /git worktree remove/u)
  assert.equal(dueResources(body, { status: "done", hostname: "BUILD-2", exists: () => false })[0].stale, true)
  for (const fields of [{ checkout_host: "" }, { checkout_host: "not a host" }, { checkout_host: "build-2", disposition: "named transfer", review_on: undefined }, { checkout_host: "build-2", identity: "branch:o/r#x" }]) {
    assert.throws(() => applyResource("", { ...resource, ...fields }, "task_update", "t/c"), /checkout_host/u)
  }
})

test("a retained row follows an archived track through pruning, review and owner updates in the right desk", async () => {
  const root = await mkTempDeskRoot()
  const resource = { identity: "branch:o/widgets#old", disposition: "retained-with-trigger", details: "QA owns review", review_on: "2001-01-01" }
  const raw = `---\nstatus: done\n---\n${applyResource("", resource, "task_update", "t/chain").body}`
  for (const [base, subfolder] of [["", "_archive"], ["desks/qa/", ""]]) {
    const folder = path.join(root, base, "t", subfolder, "chain")
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(path.join(folder, "task.md"), raw)
    recordCleanupCard(root, `${base}t/chain`, true)
    await fs.mkdir(path.join(root, base, "_archive"), { recursive: true })
    await fs.rename(path.join(root, base, "t"), path.join(root, base, "_archive", "t"))
  }
  recordCleanupCard(root, "other/card", false)
  assert.deepEqual(await readCleanupIndex(root), ["desks/qa/t/chain", "t/chain"])
  const memberReminder = { card: "desks/qa/t/chain", archived_track: true, archived_task: false, due: 1 }
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [memberReminder, { ...archivedReminder, archived_track: true }])
  const renewed = await update(root, { resource: { ...resource, review_on: "2999-12-31" } })
  assert.equal(renewed.path, "_archive/t/_archive/chain/task.md")
  assert.deepEqual(await readCleanupIndex(root), ["t/chain", "desks/qa/t/chain"])
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [memberReminder])
  const release = { identity: resource.identity, disposition: "named transfer", details: "QA acknowledged" }
  await assert.rejects(update(root, { resource: release, status: "processing" }), { code: "task_update_task_is_archived" })
  const member = await task_update({ deskRoot: root, person: "qa", input: { track: "t", slug: "chain", archived_track: true, resource: release } })
  assert.equal(member.path, "desks/qa/_archive/t/chain/task.md")
  assert.deepEqual(await readCleanupIndex(root), ["t/chain"])
  await update(root, { resource: release })
  assert.deepEqual(await readCleanupIndex(root), [])
})

test("reusing a track and slug keeps each checkout review until its own disposition, in either order", async () => {
  for (const oldFirst of [false, true]) {
    const root = await mkTempDeskRoot()
    const track = "t", slug = "chain"
    const identity = `worktree:${worktree("reused-" + oldFirst)}`
    const resource = { identity, disposition: "retained-with-trigger", details: "Sam owns review", review_on: "2000-01-01" }
    const settle = { identity, disposition: "named transfer", details: "QA acknowledged" }
    const old = path.join(root, "_archive", track, "_archive", slug, "task.md")
    const current = path.join(root, track, slug, "task.md")
    await fs.mkdir(path.dirname(old), { recursive: true })
    await fs.writeFile(old, `---\nstatus: done\n---\n${applyResource("", resource, "task_update", "t/chain").body}`)
    recordCleanupCard(root, "t/chain", true)
    await task_create({ deskRoot: root, input: { track, slug, title: "Same name, new work", status: "processing" } })
    const previous = { ...archivedReminder, archived_track: true }
    const latest = { ...archivedReminder, archived_task: oldFirst }
    assert.deepEqual((await activeTasks(root)).cleanup?.finished, [previous])
    await update(root, { archived_track: false, resource })
    assert.deepEqual((await activeTasks(root)).cleanup, { items: 2, cards: 2, finished: [previous], more: 0 })
    await update(root, { status: "cancelled" })
    if (oldFirst) await task_archive({ deskRoot: root, input: { track, slug } })
    const both = await activeTasks(root)
    assert.deepEqual(both.cleanup.finished, [latest, previous])
    assert.match(formatBootText({ status: "ready", active_tasks: both }), /t\/chain.*archived_track: true/u)
    const otherFile = oldFirst ? path.join(root, track, "_archive", slug, "task.md") : old
    const before = await text(otherFile)
    await assert.rejects(update(root, { archived_track: true, resource: settle, status: "processing" }), { code: "task_update_task_is_archived" })
    await assert.rejects(update(root, { archived_track: true, note: "do not write" }), /archived_track/u)
    await assert.rejects(update(root, { archived_track: "true", resource: settle }), /archived_track/u)
    const close = archived => update(root, { archived_track: archived, resource: settle })
    const first = await close(oldFirst)
    assert.equal(path.join(root, first.path), oldFirst ? old : current)
    assert.equal(await text(otherFile), before)
    assert.deepEqual((await activeTasks(root)).cleanup.finished, [oldFirst ? latest : previous])
    const last = await close(!oldFirst)
    assert.equal(path.join(root, last.path), otherFile)
    assert.deepEqual(await readCleanupIndex(root), [])
    assert.equal((await activeTasks(root)).cleanup, undefined)
  }
})

test("a rename beside an archived task cannot redirect a disposition or create a row on the new card", async () => {
  const root = await mkTempDeskRoot()
  const identity = "branch:o/widgets#retained"
  const held = { identity, disposition: "retained-with-trigger", details: "Sam owns the hold", review_on: "2000-01-01" }
  const resource = { identity, disposition: "named transfer", details: "QA acknowledged" }
  const old = path.join(root, "t", "_archive", "chain", "task.md")
  const live = path.join(root, "t", "chain", "task.md")
  await fs.mkdir(path.dirname(old), { recursive: true })
  const history = `---\nstatus: done\n---\n${applyResource("", held, "task_update", "t/chain").body}`
  await fs.writeFile(old, history)
  recordCleanupCard(root, "t/_archive/chain", true)
  await task_create({ deskRoot: root, input: { track: "t", slug: "other", title: "New task" } })
  await moveTask({ deskRoot: root, input: { track: "t", slug: "other", to_slug: "chain" }, schedulePush: () => {} })
  const before = await text(live)
  await assert.rejects(update(root, { resource }), /archived_task/u)
  assert.equal(await text(live), before)
  assert.equal(await text(old), history)
  const [target] = (await activeTasks(root)).cleanup.finished
  assert.deepEqual(target, archivedReminder)
  await assert.rejects(update(root, { archived_track: false, archived_task: true, resource, log: "QA handoff" }), { code: "task_update_resource_log_target" })
  assert.equal(existsSync(path.join(path.dirname(live), "log.md")), false)
  assert.equal(await text(old), history)
  const answer = await update(root, { archived_track: target.archived_track, archived_task: target.archived_task, resource })
  assert.equal(answer.path, "t/_archive/chain/task.md")
  assert.equal(await text(live), before)
  assert.equal((await activeTasks(root)).cleanup, undefined)
})

test("a live namesake appearing during log preparation cannot receive an archived resource readback", async (t) => {
  const root = await mkTempDeskRoot()
  const folder = path.join(root, "t", "_archive", "chain")
  const old = path.join(folder, "task.md")
  const live = path.join(root, "t", "chain")
  const identity = "branch:o/widgets#handoff"
  const raw = `---\nstatus: done\n---\n${applyResource("", { identity }, "task_update", "t/chain").body}`
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(old, raw)
  const access = fs.access
  let created = false
  t.mock.method(fs, "access", async (file, ...args) => {
    const result = await access(file, ...args)
    if (!created && file === old) {
      created = true
      await fs.mkdir(live, { recursive: true })
      await fs.writeFile(path.join(live, "task.md"), "---\nstatus: processing\n---\nNew task.\n")
    }
    return result
  })
  const input = { archived_track: false, archived_task: true, resource: { identity, disposition: "named transfer", details: "QA acknowledged" }, log: "Old task readback" }
  const answer = await update(root, input)
  assert.equal(created, true)
  assert.equal(answer.log.path, "t/_archive/chain/log.md")
  assert.equal(existsSync(path.join(live, "log.md")), false)
  assert.match(await text(path.join(folder, "log.md")), /Old task readback/u)
})

test("identical resources at all four archive locations are independently addressable without fallback", async () => {
  const root = await mkTempDeskRoot()
  const identity = "branch:o/widgets#shared"
  const held = { identity, disposition: "retained-with-trigger", details: "Owner QA", review_on: "2000-01-01" }
  const resource = { identity, disposition: "named transfer", details: "QA acknowledged" }
  const paths = ["t/chain", "t/_archive/chain", "_archive/t/chain", "_archive/t/_archive/chain"]
  for (const folder of paths) {
    await fs.mkdir(path.join(root, folder), { recursive: true })
    await fs.writeFile(path.join(root, folder, "task.md"), `---\nstatus: done\n---\n${applyResource("", held, "task_update", "t/chain").body}`)
  }
  recordCleanupCard(root, "t/chain", true)
  for (const fields of [{}, { archived_track: true }, { archived_task: true }, { archived_task: false }, { archived_task: "false" }]) {
    await assert.rejects(update(root, { ...fields, resource }), /archived_task/u)
  }
  const { finished } = (await activeTasks(root)).cleanup
  assert.equal(finished.length, 4)
  for (const index of [3, 1, 0, 2]) {
    const { archived_track, archived_task } = finished[index]
    const answer = await update(root, { archived_track, archived_task, resources: [resource] })
    assert.equal(answer.path, `${paths[index]}/task.md`)
    assert.match(await text(path.join(root, answer.path)), /named transfer/u)
  }
  assert.deepEqual(await readCleanupIndex(root), [])
})

test("unarchiving with a disposition cannot settle an archived namesake at the destination", async () => {
  const root = await mkTempDeskRoot()
  const identity = "branch:o/widgets#shared"
  const oldFile = slug => path.join(root, "t", "_archive", slug, "task.md")
  for (const slug of ["source", "other"]) {
    const held = { identity, disposition: "retained-with-trigger", details: `QA holds ${slug}`, review_on: "2000-01-01" }
    await fs.mkdir(path.dirname(oldFile(slug)), { recursive: true })
    await fs.writeFile(oldFile(slug), `---\nstatus: done\n---\n${applyResource("", held, "task_update", `t/${slug}`).body}`)
    recordCleanupCard(root, `t/${slug}`, true)
  }
  const source = await text(oldFile("source"))
  const other = await text(oldFile("other"))
  const resource = { identity, disposition: "named transfer", details: "QA acknowledged" }
  const move = fields => moveTaskWith(task_update, { deskRoot: root, input: { track: "t", slug: "source", to_slug: "other", unarchive: true, ...fields } })
  await assert.rejects(move({ archived_task: true, resource }), /archive flags/u)
  await assert.rejects(move({ archived_track: true, resources: [resource] }), /archive flags/u)
  assert.equal(await text(oldFile("source")), source)
  assert.equal(await text(oldFile("other")), other)
  const moved = await move({ resource })
  assert.equal(moved.update.path, "t/other/task.md")
  assert.match(await text(path.join(root, moved.update.path)), /named transfer: QA acknowledged/u)
  assert.equal(await text(oldFile("other")), other)
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [{ ...archivedReminder, card: "t/other" }])
})

test("an explicit archived-track disposition never falls back to a same-named current card", async () => {
  const { root, file } = await newCard()
  const before = await text(file)
  const resource = { identity: "branch:o/r#x", disposition: "named transfer", details: "QA acknowledged" }
  await assert.rejects(update(root, { archived_track: true, resource }), /archived track/u)
  await assert.rejects(update(root, { archived_track: false, archived_task: true, resource }), /archived task/u)
  assert.equal(await text(file), before)
})

test("a prose trigger on an archived card without frontmatter stays due after its write", async () => {
  const root = await mkTempDeskRoot()
  const folder = path.join(root, "t", "_archive", "chain")
  const identity = "branch:o/widgets#held"
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, "task.md"), applyResource("", { identity }, "task_update", "t/chain").body)
  const answer = await update(root, { resource: { identity, disposition: "retained-with-trigger", details: "Owner QA; review when testing ends" } })
  assert.equal(answer.cleanup_due.length, 1)
  assert.deepEqual((await activeTasks(root)).cleanup?.finished, [archivedReminder])
  assert.doesNotMatch(await text(path.join(folder, "task.md")), /^---/u)
})

test("a finished card still reminds, whether it stays in its folder or is archived, until its rows are dealt with", async () => {
  const { root, where } = await unfinished((root) => update(root, DONE))
  const live = (await activeTasks(root))
  assert.deepEqual(live.cleanup, { items: 2, cards: 1, finished: [{ ...archivedReminder, archived_task: false, due: 2 }], more: 0 })
  assert.match(formatBootText({ status: "ready", active_tasks: live }), /\nCleanup due: 2 items on 1 card \(see the task lines\)\n- t\/chain .*archived_track: false, archived_task: false.*: 2 due\n/u)
  const archived = await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  assert.deepEqual(archived.cleanup_due.map((item) => item.identity), [`worktree:${where}`, "branch:o/widgets#feat/idx"])
  assert.match(archived.cleanup_note, /Desk removes nothing/u)
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [{ ...archivedReminder, due: 2 }])
  // The reminder is closed by recording each row, which reaches the archived card.
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "gone" } })
  assert.equal((await activeTasks(root)).cleanup.items, 1)
  await update(root, { resource: { identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "deleted" } })
  assert.equal("cleanup" in (await activeTasks(root)), false)
  assert.equal(JSON.parse(await fs.readFile(cleanupIndexPath(root), "utf8")).cards.length, 0)
  // Any other change is an ordinary update of the archived card, and a row it adds is counted like any other.
  assert.match((await update(root, { resource: { identity: "branch:o/widgets#feat/other" }, note: "x" })).archived_note, /stays there/u)
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [archivedReminder])
})

test("a live card that is not finished is counted once, from the scan, though it is indexed", async () => {
  const { root } = await unfinished(() => {})
  await update(root, { step: { id: "api", state: "dropped", reason: "no" } })
  assert.deepEqual((await activeTasks(root)).cleanup, { items: 1, cards: 1, finished: [], more: 0 })
})

test("finishing the card lists every due row, not only the newly due ones", async () => {
  const { root, where } = await unfinished((root) => update(root, { step: { id: "api", state: "dropped", reason: "no" } }))
  const answer = await update(root, DONE)
  assert.equal(answer.cleanup_due.length, 2)
  assert.equal(answer.cleanup_due[0].identity, `worktree:${where}`)
})

test("the cleanup index is per desk root and per machine: only listed cards are read, odd entries and files are ignored, and a card with nothing open or gone is dropped", async () => {
  const { root } = await unfinished((root) => update(root, DONE))
  const file = cleanupIndexPath(root)
  assert.deepEqual((await readCleanupIndex(root)), ["t/chain"])
  await fs.writeFile(file, JSON.stringify({ cards: ["../x", "/abs", "", 7, "t/ghost", "t/chain"] }))
  assert.deepEqual((await readCleanupIndex(root)), ["t/ghost", "t/chain"])
  assert.deepEqual((await activeTasks(root)).cleanup.finished, [{ ...archivedReminder, archived_task: false, due: 2 }])
  for (const junk of ["not json", "{}", "null"]) {
    await fs.writeFile(file, junk)
    assert.deepEqual((await readCleanupIndex(root)), [])
  }
  await fs.rm(file)
  assert.equal("cleanup" in (await activeTasks(root, { env: { ...process.env, XDG_STATE_HOME: path.join(scratch, "other-state") } })), false)
  // A write starts again from a broken file, drops a gone card, and keeps the newest first.
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ cards: ["t/ghost", "t/chain"] }))
  await update(root, { resource: { identity: "branch:o/widgets#feat/more" } })
  assert.deepEqual((await readCleanupIndex(root)), ["t/chain"])
  await fs.writeFile(file, "garbage")
  await update(root, { resource: { identity: "branch:o/widgets#feat/more2" } })
  assert.deepEqual((await readCleanupIndex(root)), ["t/chain"])
})

test("recording a card keeps the desk spelling with `/` on every platform: an archived card is listed by its live folder, and a backslash spelling is never rewritten as the same card", async () => {
  const root = mkdtempSync(path.join(scratch, "cleanup-spelling-"))
  recordCleanupCard(root, "t/_archive/chain", true)
  assert.deepEqual((await readCleanupIndex(root)), ["t/chain"])
  // A folder spelled with `\` is not the `/` card: a posix split would have to treat it as one name, so it is listed as written, never merged into or replaced by `t/chain`.
  recordCleanupCard(root, "t\\_archive\\other", true)
  assert.deepEqual((await readCleanupIndex(root)), ["t\\_archive\\other"])
})

test("a state folder that cannot be written never fails the card write", async () => {
  const { root } = await newCard()
  const blocked = path.join(scratch, "blocked-state")
  await fs.writeFile(blocked, "a file, not a folder")
  const saved = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = blocked
  try {
    const answer = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", resource: { identity: "branch:o/widgets#feat/x" } }, env: { ...process.env, XDG_STATE_HOME: blocked } })
    assert.equal(answer.resource.identity, "branch:o/widgets#feat/x")
    assert.match(answer.cleanup_warning, /could not update.*reminders/u)
  } finally {
    process.env.XDG_STATE_HOME = saved
  }
})

test("a folder set aside on two machines is two rows, each due when its step or task ends until its own is dealt with (#4118)", async () => {
  const { root, file } = await newCard()
  const where = worktree("old builds")
  const here = `folder:${THIS_MACHINE}:${where}`
  const there = `folder:other-mac:${where}`
  const added = await update(root, { resources: [{ identity: `folder:${os.hostname()}:${where}/`, step: "api" }, { identity: `folder:Other-Mac.local:${where}`, step: "api" }] })
  assert.deepEqual(added.resources.map((row) => row.identity), [here, there])
  assert.equal(added.resource_notes, undefined)
  const answer = await update(root, { step: { id: "api", state: "dropped", reason: "the hold ended" } })
  assert.deepEqual(answer.cleanup_due.map((item) => [item.identity, item.why, item.stale]), [[here, "step api is dropped", undefined], [there, "step api is dropped", undefined]])
  assert.match(answer.cleanup_due[1].action, new RegExp(`^on other-mac: if '${literal(where)}' holds no unsaved work and nothing is using it, remove it;`, "u"))
  await update(root, { resource: { identity: here, disposition: "removed-and-absent", details: "ls finds nothing" } })
  assert.equal((await activeTasks(root)).tracks[0].tasks[0].cleanup_due_count, 1, "session start still counts the other machine's")
  assert.deepEqual(openResources(await text(file)), [there])
})

test("machines that share a first name keep their own rows, and the agent is told they may be one machine (#4118)", () => {
  const add = (body, identity, more = {}) => applyResource(body, { identity, ...more }, "task_update", "t/c")
  const east = "folder:build.east.example.com:/old"
  const west = "folder:build.west.example.com:/old"
  const one = add("", east)
  const two = add(one.body, west)
  assert.deepEqual(two.notes, [`Use ${east} instead if it is the same machine as in ${west}: both rows are now on this card, and each keeps its own reminder until it is settled. Desk can't tell from the names.`])
  for (const more of [{ details: "still copying" }, { disposition: "retained-with-trigger", details: "Sam's", review_on: "2027-01-04" }]) assert.equal(add(add("", east, more).body, west).notes.length, 1, "a row that still reminds is open")
  const cleared = add(two.body, east, { disposition: "removed-and-absent", details: "ls says no such file" })
  assert.deepEqual(cleared.notes, [], "a row already on the card needs no warning")
  const due = (body, machine) => dueResources(body, { status: "done", exists: () => false, hostname: machine })
  assert.deepEqual(due(cleared.body, "build.west.example.com").map((row) => [row.identity, row.stale]), [[west, true]])
  assert.deepEqual(due(one.body, "build.west.example.com").map((row) => row.stale), [false])
  assert.match(due(one.body, "build.west.example.com")[0].action, /^on build\.east\.example\.com: /u)

  assert.deepEqual(add(one.body, "folder:build.west.example.com:/other").notes, [], "another folder")
  assert.deepEqual(add(one.body, "worktree:/old").notes, [])
  assert.deepEqual(add(add("", "worktree:/old").body, east).notes, [])
  assert.deepEqual(add(add("", "vm:build").body, east).notes, [])
  assert.deepEqual(add(add("", "folder:192.0.2.10:/old").body, "folder:192.0.2.11:/old").notes, [], "two addresses are two machines")
  assert.equal(add(add("", "folder:mac-a:/old").body, "folder:mac-a.example.com:/old").notes.length, 1)
})

test("a machine named with two home-network endings is recorded, found stale and cleared under the name it prints (#4118)", () => {
  for (const name of ["nas.home.lan", "mac.home.local", "mac.local.lan"]) {
    const identity = `folder:${name}:/old`
    assert.equal(canonicalIdentity(canonicalIdentity(identity)), canonicalIdentity(identity), name)
    const { body } = applyResource("", { identity }, "task_update", "t/c")
    const due = (text) => dueResources(text, { status: "done", exists: () => false, hostname: name })
    assert.deepEqual(due(body).map((row) => row.stale), [true], name)
    const cleared = applyResource(body, { identity, disposition: "removed-and-absent", details: "ls says no such file" }, "task_update", "t/c")
    assert.equal(cleared.created, false, name)
    assert.deepEqual(due(cleared.body), [], name)
  }
  assert.equal(canonicalIdentity("folder:nas.home.arpa:/old"), "folder:nas.home.arpa:/old")
})

test("a hand-written row for a one-letter machine is not reminded about, and never as a worktree", () => {
  const { body } = applyResource("", { identity: "folder:mac-a:/old" }, "task_update", "t/c")
  assert.deepEqual(dueResources(body.replace("folder:mac-a:", "folder:a.lan:"), { status: "done" }), [])
})

test("only a folder's own machine can say it is gone, and a folder needs a machine and an absolute path", () => {
  const { body } = applyResource("", { identity: "folder:mac-a:/old" }, "task_update", "t/c")
  const stale = (machine) => dueResources(body, { status: "done", exists: () => false, hostname: machine })[0].stale
  for (const own of ["Mac-A.local", "mac-a.lan", "mac-a"]) assert.equal(stale(own), true, own)
  assert.equal(applyResource(body, { identity: "folder:Mac-A.lan:/old", disposition: "removed-and-absent" }, "task_update", "t/c").created, false, "one machine, whatever home network named it")
  assert.equal(stale("mac-b"), false)
  const action = (hostname, exists, text = body) => dueResources(text, { status: "done", exists: () => exists, hostname })[0].action
  assert.match(action("mac-a", false), /^stale row: \/old is missing here, on the machine its row names\..*only once you know it was deleted/u)
  const [missing] = dueResources(body, { status: "processing", exists: () => false, hostname: "mac-a" })
  assert.deepEqual([missing.why, missing.stale, missing.evidence_status], ["the folder is missing here", true, undefined], "session start's checkout advice leaves folders out")
  assert.match(action("mac-a", null), /can't tell whether \/old is still a folder here/u)
  for (const [host, exists] of [["mac-a", true], ["mac-b", null]]) assert.match(action(host, exists), /^on mac-a: if '\/old' holds no unsaved work/u)
  const kept = applyResource(body, { identity: "folder:mac-a:/old", disposition: "retained-with-trigger", details: "Sam's", review_on: "2026-01-01" }, "task_update", "t/c").body
  assert.match(action("mac-a", true, kept), /renew|review/iu, "a folder somebody keeps is reviewed, not removed")
  assert.equal(canonicalIdentity("folder:PC:C:\\old\\"), "folder:pc:C:\\old")
  assert.equal(canonicalIdentity("folder:192.0.2.10:/old"), "folder:192.0.2.10:/old")
  for (const identity of ["folder:/old", "folder:C:\\old", "folder:C:/old", "folder:mac-a:old", "folder:mac-a:/", "folder:a.lan:/old"]) assert.equal(canonicalIdentity(identity), null, identity)
})

test("suggested commands quote paths and branch names, and a branch's action names its clone", () => {
  assert.equal(shellQuote("a b'c"), "'a b'\\''c'")
  const body = applyResource("", { identity: "worktree:/tmp/it's here" }, "task_update", "t/c").body
  const [item] = dueResources(applyResource(body, { identity: "branch:o/r#feat/it's" }, "task_update", "t/c").body, { status: "done", exists: () => true })
  assert.match(item.action, /git worktree remove '\/tmp\/it'\\''s here'/u)
  const [, branch] = dueResources(applyResource(body, { identity: "branch:o/r#feat/it's" }, "task_update", "t/c").body, { status: "done", exists: () => true })
  assert.match(branch.action, /^in your clone of o\/r: .*git branch -d 'feat\/it'\\''s'.*git push origin --delete 'feat\/it'\\''s'/u)
})

test("identities match on their trimmed, trailing-separator-free form, and a branch may name an Azure DevOps org/project/repo", () => {
  const hand = `## Resources\n\n${HEADER}\n${SEP}\n|  worktree:/x/y/  | step a | — | keep | — |  |\n`
  const out = applyResource(hand, { identity: "worktree:/x/y", intended: "now" }, "task_update", "t/c")
  assert.equal(out.created, false)
  assert.match(out.body, /\| worktree:\/x\/y \| step a \| — \| now \| — \|  \|\n$/u)
  assert.deepEqual(openResources(hand), ["worktree:/x/y"])
  assert.equal(canonicalIdentity("branch:org/project/repo#feat/x"), "branch:org/project/repo#feat/x")
  assert.equal(canonicalIdentity("branch:a/b/c/d#x"), null)
  const [item] = dueResources(applyResource("", { identity: "branch:org/project/repo#feat" }, "task_update", "t/c").body, { status: "done" })
  assert.match(item.action, /in your clone of org\/project\/repo/u)
})

test("a write drops listed cards whose rows are all closed or that have no Resources table", async () => {
  const { root, where } = await unfinished(() => {})
  await task_create({ deskRoot: root, input: { track: "t", slug: "plain", title: "P", body: "Nothing.\n" } })
  await task_create({ deskRoot: root, input: { track: "t", slug: "other", title: "O", body: "Nothing.\n" } })
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "gone" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/idx", disposition: "named transfer", details: "ari, acknowledged" } })
  await fs.writeFile(cleanupIndexPath(root), JSON.stringify({ cards: ["t/chain", "t/plain"] }))
  await task_update({ deskRoot: root, input: { track: "t", slug: "other", resource: { identity: "branch:o/widgets#feat/o" } } })
  assert.deepEqual((await readCleanupIndex(root)), ["t/other"])
})

test("a listed finished card with nothing due adds nothing, and a resource call for a card that is nowhere is refused", async () => {
  const { root, where } = await unfinished((root) => update(root, DONE))
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "gone" } })
  await update(root, { resource: { identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "gone" } })
  await fs.writeFile(cleanupIndexPath(root), JSON.stringify({ cards: ["t/chain"] }))
  assert.equal("cleanup" in (await activeTasks(root)), false)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "ghost", resource: { identity: "branch:o/widgets#x" } } }), /task does not exist at t\/ghost/u)
})

test("a call that only records a disposition on an archived card leaves its frontmatter byte for byte and asks for no report or sync", async () => {
  const { root } = await unfinished((root) => update(root, DONE))
  await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  const file = path.join(root, "t", "_archive", "chain", "task.md")
  const front = (raw) => raw.slice(0, raw.indexOf("\n---\n", 4))
  const before = await text(file)
  let finalized = 0
  const call = (resource, more = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", resource, ...more }, finalize: () => { finalized += 1 } })
  const answer = await call({ identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "deleted" })
  assert.deepEqual(answer, { status: "updated", path: "t/_archive/chain/task.md", resource: { identity: "branch:o/widgets#feat/idx", owner: "task t/chain", intended: "—", disposition: "removed-and-absent: deleted" }, archived_note: answer.archived_note })
  assert.match(answer.archived_note, /stays there/u)
  const after = await text(file)
  assert.equal(front(after), front(before))
  assert.deepEqual(after.split("\n").filter((line, index) => line !== before.split("\n")[index]), ["| branch:o/widgets#feat/idx | task t/chain | — | — | — | removed-and-absent: deleted |"])
  assert.equal(finalized, 0)
  const same = { identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "deleted" }
  const again = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", resources: [same, same] } })
  assert.deepEqual([again.status, again.resources.length], ["unchanged", 2])
  await call(same, { display_label: "Chain cleanup" })
  assert.equal(await text(file), after)
  assert.match((await call({ identity: "branch:o/widgets#feat/idx", disposition: "named transfer" })).resource_notes[0], /^Add `details`/u)
  // Anything more is an ordinary update, and the card stays where it is.
  for (const [resource, more, wrote] of [
    [{ identity: "branch:o/widgets#feat/new" }, {}, /\| branch:o\/widgets#feat\/new \|/u],
    [{ identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "x", intended: "y" }, {}, /\| y \|.*removed-and-absent: x \|/u],
    [{ identity: "branch:o/widgets#feat/idx", disposition: "removed-and-absent", details: "x" }, { next_step: "z" }, /\*\*Next step:\*\* z/u],
  ]) {
    assert.equal((await call(resource, more)).path, "t/_archive/chain/task.md")
    assert.match(await text(file), wrote)
  }
})

test("every indexed card with an open row is kept, unfinished cards are skipped before the cap, and finished cards past the cap are counted", async () => {
  const root = await mkTempDeskRoot()
  const row = "| branch:o/r#x | task t/c | — | — | — |  |"
  const card = (status) => `---\nstatus: ${status}\ntitle: c\n---\n\n## Resources\n\n${HEADER}\n${SEP}\n${row}\n`
  const names = []
  for (let index = 0; index < 25; index += 1) {
    await fs.mkdir(path.join(root, "t", `live-${index}`), { recursive: true })
    await fs.writeFile(path.join(root, "t", `live-${index}`, "task.md"), card("processing"))
    names.push(`t/live-${index}`)
  }
  for (let index = 0; index < 22; index += 1) {
    await fs.mkdir(path.join(root, "t", `fin-${index}`), { recursive: true })
    await fs.writeFile(path.join(root, "t", `fin-${index}`, "task.md"), card("done"))
    names.push(`t/fin-${index}`)
  }
  await fs.mkdir(path.dirname(cleanupIndexPath(root)), { recursive: true })
  await fs.writeFile(cleanupIndexPath(root), JSON.stringify({ cards: names }))
  assert.equal((await readCleanupIndex(root)).length, 47)
  const { cleanup } = (await activeTasks(root))
  assert.equal(cleanup.items, 22)
  assert.equal(cleanup.cards, 22)
  assert.equal(cleanup.finished.length, 20)
  assert.equal(cleanup.more, 2)
  assert.match(formatBootText({ status: "ready", active_tasks: (await activeTasks(root)) }), /\n- t\/fin-19 .*: 1 due\n- and 2 more finished cards\n/u)
  await removeTree(path.join(root, "t", "fin-0"))
  assert.match(formatBootText({ status: "ready", active_tasks: (await activeTasks(root)) }), /\n- and 1 more finished card\n/u)
  // A write keeps every card that still has an open row, however many there are.
  await task_create({ deskRoot: root, input: { track: "t", slug: "new", title: "N", body: "x\n" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "new", resource: { identity: "branch:o/r#new" } } })
  assert.equal((await readCleanupIndex(root)).length, 47)
})

test("an archived card without frontmatter or without the row is handled, a state folder that cannot be written does not fail it, and a git desk commits the one cell", async () => {
  const root = await mkTempDeskRoot()
  const row = "| branch:o/r#x | task t/c | — | — | — |  |"
  const archive = async (slug, raw) => {
    await fs.mkdir(path.join(root, "t", "_archive", slug), { recursive: true })
    await fs.writeFile(path.join(root, "t", "_archive", slug, "task.md"), raw)
  }
  await archive("bare", `## Resources\n\n${HEADER}\n${SEP}\n${row}\n`)
  await archive("none", "---\nstatus: done\n---\n\nNo table.\n")
  const call = (slug, extra = {}) => task_update({ deskRoot: root, input: { track: "t", slug, resource: { identity: "branch:o/r#x", disposition: "retained-with-trigger", details: "ari; PR 9" } }, ...extra })
  assert.equal((await call("none")).path, "t/_archive/none/task.md")
  assert.match(await text(path.join(root, "t", "_archive", "none", "task.md")), /\| branch:o\/r#x \|.*retained-with-trigger: ari; PR 9 \|/u)
  const blocked = path.join(scratch, "blocked-state-2")
  await fs.writeFile(blocked, "a file")
  const answer = await call("bare", { env: { ...process.env, XDG_STATE_HOME: blocked } })
  assert.equal(answer.resource.disposition, "retained-with-trigger: ari; PR 9")
  assert.match(await text(path.join(root, "t", "_archive", "bare", "task.md")), /^## Resources[\s\S]*\| retained-with-trigger: ari; PR 9 \|\n$/u)
  // On a git desk the one card is committed; a failed commit comes back in the answer and nothing is thrown.
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "T")
  await archive("tracked", `---\nstatus: done\n---\n\n## Resources\n\n${HEADER}\n${SEP}\n${row}\n`)
  git("add", "-A")
  git("commit", "-qm", "seed")
  let pushes = 0
  const committed = await call("tracked", { schedulePush: () => { pushes += 1 } })
  assert.equal(committed.commit, undefined)
  assert.equal(pushes, 1)
  assert.equal(git("log", "-1", "--format=%s").stdout.trim(), "task_update: t/tracked")
  const failing = (command, args, options) => (args.includes("commit") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  await archive("tracked2", `---\nstatus: done\n---\n\n## Resources\n\n${HEADER}\n${SEP}\n${row}\n`)
  git("add", "-A")
  git("commit", "-qm", "seed2")
  const failed = await call("tracked2", { spawnGit: failing, schedulePush: () => assert.fail("no push for a failed commit") })
  assert.equal(failed.status, "commit_failed")
  assert.equal(failed.commit.status, "failed")
  await archive("tracked3", `---\nstatus: done\n---\n\n## Resources\n\n${HEADER}\n${SEP}\n${row}\n`)
  git("add", "-A")
  git("commit", "-qm", "seed3")
  let cut = false
  const unknown = (command, args, options) => {
    if (args.includes("commit")) {
      cut = true
      return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }
    }
    return cut ? { status: 128, stdout: "", stderr: "cannot read HEAD" } : spawnSync(command, args, options)
  }
  const uncertain = await call("tracked3", { spawnGit: unknown, schedulePush: () => assert.fail("no push for an unknown commit") })
  assert.equal(uncertain.status, "commit_unknown")
  assert.equal(uncertain.commit.status, "unknown")
  assert.match(await text(path.join(root, "t", "_archive", "tracked3", "task.md")), /retained-with-trigger: ari; PR 9/u)
})

test("a step Desk derives as delivered from its PR on a later call makes its rows due, announced once, like one a caller settled", async () => {
  const { root } = await newCard()
  const where = worktree("derived")
  let merged = false
  const github = (address) => merged ? RELEASED(address) : IN_REVIEW(address)
  const later = (input) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...input }, fetchFn: github })
  await later({ resource: { identity: `worktree:${where}`, step: "api" } })
  assert.equal("cleanup_due" in (await later({ step: { id: "api", evidence: PR } })), false, "in review: nothing due yet")
  merged = true
  const answer = await later({ note: "checked" })
  assert.deepEqual(answer.steps_refreshed, ["api: in review -> delivered"])
  assert.deepEqual(answer.cleanup_due.map((item) => [item.identity, item.why]), [[`worktree:${where}`, "step api is delivered"]])
  assert.equal("cleanup_due" in (await later({ note: "again" })), false)
})

test("an archived card's disposition is written through a temporary file: its mode stays and no temporary file is left", { skip: NO_POSIX_MODES }, async () => {
  const { root, where } = await unfinished((root) => update(root, DONE))
  await task_archive({ deskRoot: root, input: { track: "t", slug: "chain" } })
  const file = path.join(root, "t", "_archive", "chain", "task.md")
  await fs.chmod(file, 0o640)
  await update(root, { resource: { identity: `worktree:${where}`, disposition: "removed-and-absent", details: "gone" } })
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640)
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp")), [])
  assert.match(await fs.readFile(file, "utf8"), /removed-and-absent: gone/u)
})

test("a disposition and its details join, whichever comes first", async () => {
  const { root, file } = await newCard()
  const last = async () => /\| ([^|]*) \|$/mu.exec((await text(file)).split("\n").find((line) => line.includes("branch:o/r#x")))[1]
  const write = (fields) => update(root, { resource: { identity: "branch:o/r#x", ...fields } })
  assert.match((await write({ disposition: "removed-and-absent" })).resource_notes[0], /^Add `details`/u)
  assert.equal((await write({ details: "ls: none" })).resource_notes, undefined)
  assert.equal(await last(), "removed-and-absent: ls: none")
  await update(root, { replace_section: { heading: "Steps", markdown: "None yet." } })
  assert.match((await write({ step: "api" })).resource_notes[0], /^Name a step on this card/u, "a card with no steps")
  await write({ details: "gone from the remote too" })
  assert.equal(await last(), "removed-and-absent: gone from the remote too")
  await write({ disposition: "removed-and-absent" })
  assert.equal(await last(), "removed-and-absent: gone from the remote too")
  await write({ disposition: "retained-with-trigger" })
  assert.equal(await last(), "retained-with-trigger", "the old details were about the old disposition")
  await write({ disposition: "" })
  await write({ details: "ls: none" })
  await write({ disposition: "removed-and-absent" })
  assert.equal(await last(), "removed-and-absent: ls: none")
  await write({ disposition: "" })
  await write({ details: "handed over" })
  await write({ details: "handed over" })
  assert.equal(await last(), "[pending] handed over")
  await write({ details: "to Ada" })
  assert.equal(await last(), "[pending] to Ada")
  await write({ details: "to Grace" })
  assert.equal(await last(), "[pending] to Grace")
})

test("table notes are said once, leave another table alone, and the two headings are written as Desk reads them", async () => {
  const { root, file } = await newCard()
  const head = "| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|"
  const row = (id) => `| ${id} | — | — | pending | — |`
  const steps = (markdown, heading = "steps") => update(root, { replace_section: { heading, markdown } })
  await steps(`${head}\n${row("a")}`)
  assert.match(await text(file), /^## Steps$/mu)
  await steps(`${head}\n${row("a")}\n\n| Who | When |\n|---|---|\n| Ada | today |\n\n${row("b")}`).then((answer) => assert.match(answer.table_notes[0], /misses 1 row below/u))
  assert.equal((await update(root, { step: { id: "a", state: "in progress" } })).table_notes, undefined, "said once")
  assert.match((await steps(`${head}\n${row("a")}\n\n${head}\n${row("b")}\n${row("c")}`)).table_notes[0], /misses 2 rows below/u)
  assert.equal((await update(root, { replace_section: { heading: "RESOURCES", markdown: `${HEADER}\n${SEP}` } })).table_notes, undefined)
  assert.match(await text(file), /^## Resources$/mu)
})

test("words somebody wrote in the disposition cell by hand stay with what is added to them", () => {
  const card = (cell) => `# T\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n| --- | --- | --- | --- | --- | --- |\n| branch:o/r#x | task t/c | — | — | — | ${cell} |\n`
  const after = (cell, input) => applyResource(card(cell), { identity: "branch:o/r#x", ...input }, "task_update", "t/c").row.disposition
  assert.equal(after("gone already", { disposition: "removed-and-absent" }), "removed-and-absent: gone already")
  assert.equal(after("gone already", { details: "checked today" }), "gone already: checked today")
  assert.equal(after("gone already", { details: "gone already" }), "gone already")
  assert.equal(after("by hand: gone", { details: "checked today" }), "checked today")
})
