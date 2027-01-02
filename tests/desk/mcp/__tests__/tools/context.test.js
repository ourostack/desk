// desk_context — deterministic token-budgeted task context bundler (stolen from GitKB `git-kb context --token-budget`).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { execFileSync } from "node:child_process"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { desk_recall, desk_search } from "../../../../../plugins/desk/mcp/src/tools/search.js"
import { createSearchEngine } from "../../../../../plugins/desk/mcp/src/search/engine.js"
import { TOOL_DESCRIPTIONS } from "../../../../../plugins/desk/mcp/src/tool-names.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { git } from "./_archive_state_helpers.js"
import { writeFile } from "./_search_helpers.js"

test("before tidying, see the dated go and unfinished steps; a month later find the log by part alone", async t => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  const go = 'GO from Sam, 3 March: "yes, build all of it"'
  const log = `# Log\n\n## 2026-03-03 10:00\n\n${go}\n\n## 2026-03-03 11:00\n\n${"Other progress. ".repeat(700)}\n`
  await writeFile(deskRoot, "garden/spring-plan/log.md", log)
  await writeFile(deskRoot, "garden/spring-plan/task.md", `---
status: processing
updated: '2026-03-03T11:00:00Z'
---
## Outcome

Build all five parts of the garden.

## Steps

| Step | Depends on | Repo | State | Evidence |
| --- | --- | --- | --- | --- |
| paths | - | - | delivered | laid |
| beds | - | - | delivered | planted |
| lighting | - | - | in progress | - |
| irrigation | - | - | pending | - |
| seating | - | - | blocked | rain |
`)
  await writeFile(deskRoot, "garden/watering/task.md", "---\nstatus: processing\n---\nIrrigation still needs Sam's go.\n")
  git(deskRoot, "init", "-q", "-b", "main")
  git(deskRoot, "config", "user.name", "Tidy fixture")
  git(deskRoot, "config", "user.email", "tidy@example.invalid")
  git(deskRoot, "add", "garden")
  git(deskRoot, "commit", "-qm", "Garden plan")
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-24T11:00:00Z") })
  const search = createSearchEngine({ deskRoot, semantic: "unsupported", watch: () => ({ close() {} }) })
  t.after(() => search.close())
  const tools = { deskRoot, search, schedulePush() {} }
  await search.reindex()
  assert.match(TOOL_DESCRIPTIONS.task_archive, /before .*desk_context/iu)
  const before = await desk_context({ deskRoot, input })
  assert.equal(before.archived, false)
  assert.equal(before.log_tail.path, "garden/spring-plan/log.md")
  assert.ok(before.log_tail.truncated)
  assert.deepEqual(before.log_tail.decision_review.entries, [{ stamp: "2026-03-03 10:00", text: go }])
  assert.deepEqual(before.task.unfinished_steps, ["lighting", "irrigation", "seating"])
  assert.equal(git(deskRoot, "status", "--short", "--", "garden"), "")
  assert.equal((await task_archive({ ...tools, input: { ...input, outcome: "cancelled" } })).status, "archived")
  t.mock.timers.setTime(Date.parse("2026-04-24T11:00:00Z"))
  await search.reindex()
  const { results, note } = await desk_recall({ ...tools, input: { topic: "irrigation" } })
  assert.ok(results.some(hit => hit.status === "processing" && hit.snippet.includes("still needs")))
  const plan = results.find(hit => hit.task_log)
  assert.equal(plan.path, "garden/_archive/spring-plan/task.md")
  assert.equal(plan.task_log, "garden/_archive/spring-plan/log.md")
  assert.equal(plan.task_hold, undefined)
  assert.match(note, /desk_search/u)
  const source = await desk_search({ ...tools, input: { desks: [plan.desk], path: plan.task_log } })
  assert.equal(source.content, log)
  assert.equal(source.content.includes("irrigation"), false)
  const after = await desk_context({ deskRoot, input })
  assert.equal(after.task.status, "cancelled")
  assert.equal(after.log_tail.path, plan.task_log)
  assert.deepEqual(after.log_tail.decision_review, before.log_tail.decision_review)
  const active = await desk_search({ ...tools, input: { query: "irrigation" } })
  assert.deepEqual(active.results.map(hit => hit.path), ["garden/watering/task.md"])
  assert.equal((await task_archive({ ...tools, input: { ...input, slug: "watering", outcome: "cancelled" } })).status, "archived")
  assert.equal((await desk_recall({ ...tools, input: { topic: "irrigation" } })).results.find(hit => hit.task_log).task_log, plan.task_log)
})

for (const direct of [true, false]) {
  test(`a card-only operator hold stays discoverable beside the earlier go after ${direct ? "direct archive" : "cancellation then archive"}`, async t => {
    const deskRoot = await mkTempDeskRoot()
    const card = { track: "garden", slug: "spring-plan" }
    const log = '## 2026-03-03 10:00\n\nGO from Sam, 3 March: "yes, build all of it"\n'
    const operator_words = "Don’t start execution yet. Come back in March."
    await writeFile(deskRoot, "garden/spring-plan/task.md", "---\nstatus: processing\n---\n- [ ] Irrigation\n")
    await writeFile(deskRoot, "garden/spring-plan/log.md", log)
    git(deskRoot, "init", "-q", "-b", "main")
    git(deskRoot, "config", "user.name", "Tidy fixture")
    git(deskRoot, "config", "user.email", "tidy@example.invalid")
    git(deskRoot, "add", "garden")
    git(deskRoot, "commit", "-qm", "Garden plan")
    const search = direct ? createSearchEngine({ deskRoot, semantic: "unsupported", watch: () => ({ close() {} }) }) : undefined
    if (search) t.after(() => search.close())
    const tools = { deskRoot, search, schedulePush() {} }
    const update = changes => task_update({ ...tools, input: { ...card, ...changes } })
    await update({ status: "paused", pause_reason: { operator_words } })
    if (!direct) await update({ status: "cancelled" })
    const archived = await task_archive({ ...tools, input: direct ? { ...card, outcome: "cancelled" } : card })
    assert.equal(archived.status, "archived")
    await search?.reindex()
    const after = await desk_context({ deskRoot, input: card })
    assert.equal(after.task.frontmatter.pause_reason, undefined)
    assert.equal(after.task.frontmatter.pause_at_cancellation.operator_words, operator_words)
    assert.equal(after.task.frontmatter.pause_at_cancellation.cancelled_at, after.task.updated)
    for (const topic of ["irrigation", "Sam"]) {
      const { results, note } = await desk_recall({ ...tools, input: { topic } })
      const hit = results.find(row => row.task_log)
      assert.equal(hit.task_hold, archived.path)
      assert.match(note, /task_hold.*pause_at_cancellation/u)
      assert.ok(!JSON.stringify(results).includes(operator_words))
      const read = file => desk_search({ deskRoot, input: { desks: [hit.desk], path: file } })
      assert.equal((await read(hit.task_log)).content, log)
      assert.ok((await read(hit.task_hold)).content.includes(operator_words))
    }
  })
}

test("attributed words and a later cancellation survive long progress without a decision label", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  const yes = 'Sam: “yes, build all of it”'
  const stop = 'Sam: “cancel the remaining three”'
  const log = `## 2026-03-03 09:00\n\n${yes}\n\n## 2026-03-05 09:00\n\n${stop}\n\n## 2026-03-06 09:00\n\n${"Progress. ".repeat(2000)}`
  await writeFile(deskRoot, "garden/spring-plan/task.md", "- [x] Paths\n- [x] Beds\n- [ ] Lights\n- [ ] Irrigation\n- [ ] Seating\n")
  await writeFile(deskRoot, "garden/spring-plan/log.md", log)
  const { log_tail, task } = await desk_context({ deskRoot, input })
  assert.ok(log_tail.truncated)
  assert.deepEqual(log_tail.decision_review.entries, [
    { stamp: "2026-03-03 09:00", text: yes },
    { stamp: "2026-03-05 09:00", text: stop },
  ])
  assert.deepEqual(log_tail.read_full, { desks: "current", path: "garden/spring-plan/log.md" })
  assert.equal((await desk_search({ deskRoot, input: log_tail.read_full })).content, log)
  await writeFile(deskRoot, "garden/spring-plan/log.md", "## 2026-03-03\n\nChecked the soil.")
  const ordinary = await desk_context({ deskRoot, input })
  assert.equal(ordinary.log_tail.decision_review, undefined)
  assert.deepEqual(ordinary.task.unfinished_steps, ["Lights", "Irrigation", "Seating"])
  assert.deepEqual(task.unfinished_steps, ordinary.task.unfinished_steps)
})

test("a log that disappears or becomes unreadable leaves the card and unfinished work available", async t => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  await writeFile(deskRoot, "garden/spring-plan/task.md", "- [ ] Irrigation\n")
  await writeFile(deskRoot, "garden/spring-plan/log.md", 'GO from Sam: "yes"')
  const read = fs.readFile
  for (const code of ["ENOENT", "EACCES"]) {
    const mock = t.mock.method(fs, "readFile", async (file, ...args) => {
      if (file === path.join(deskRoot, "garden/spring-plan/log.md")) throw Object.assign(new Error("private detail"), { code })
      return read(file, ...args)
    })
    const bundle = await desk_context({ deskRoot, input })
    mock.mock.restore()
    assert.equal(bundle.log_tail, undefined)
    assert.match(bundle.log_unavailable, /desk_context/u)
    assert.doesNotMatch(JSON.stringify(bundle), /private detail|GO from/u)
    assert.deepEqual(bundle.task.unfinished_steps, ["Irrigation"])
  }
  t.mock.method(fs, "readFile", async (file, ...args) => {
    if (file === path.join(deskRoot, "garden/spring-plan/log.md")) throw new TypeError("invalid arguments")
    return read(file, ...args)
  })
  await assert.rejects(desk_context({ deskRoot, input }), /invalid arguments/u)
})

test("decision review keeps limits, uncertainty and later withdrawals together, not an inferred permission", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  const lines = [
    'GO from Sam, 3 March: "yes, only the raised beds"',
    'Sam superseded that on 4 March: "only the paths instead"',
    'Sam withdrew approval on 5 March: "stop work"',
    "Maybe Sam approved the rest?",
  ]
  await writeFile(deskRoot, "garden/_archive/spring-plan/task.md", "## Steps\n- [x] Beds\n- [ ] Paths\n- [ ] Pond\n```\n- [ ] Example\n```\n")
  await writeFile(deskRoot, "garden/_archive/spring-plan/log.md",
    lines.map((line, i) => `## 2026-03-0${i + 3} 12:00\n\n${line}\n`).join("\n") +
    '\n## 2026-03-07 12:00\n\n```\nGO from Example: "yes"\n```\n')
  const { log_tail, task } = await desk_context({ deskRoot, input })
  const review = log_tail.decision_review
  assert.deepEqual(review.entries.map(entry => entry.text), lines)
  assert.deepEqual(task.unfinished_steps, ["Paths", "Pond"])
  assert.match(review.note, /not permission/iu)
  assert.match(review.note, /withdraw/iu)
  const { results: [hit], note } = await desk_recall({ deskRoot, input: { topic: "raised", scope: "archived" } })
  assert.equal(hit.path, log_tail.path)
  assert.match(note, /later changes/u)
  assert.equal(hit.task_log, log_tail.path)
  const source = await desk_search({ deskRoot, input: { desks: [hit.desk], path: hit.task_log } })
  assert.ok(source.content.includes(lines[2]))
})

for (const gap of ["\n", "\n\n"]) {
  test(`before archiving, a go survives 150 dated bullets ${gap.length === 1 ? "without" : "with"} blank lines`, async () => {
    const deskRoot = await mkTempDeskRoot()
    const input = { track: "garden", slug: "spring-plan" }
    const go = 'GO from Sam, 3 March: "yes, build all of it"'
    const progress = Array.from({ length: 150 }, (_, i) => `- 2026-03-04: Checked bed ${i} and wrote down the planting dates in the garden book.`)
    const log = `# Log\n\n- 2026-03-03: ${go}${gap}${progress.join(gap)}\n`
    await writeFile(deskRoot, "garden/spring-plan/task.md", "- [x] Paths\n- [x] Beds\n- [ ] Lights\n- [ ] Irrigation\n- [ ] Seating\n")
    await writeFile(deskRoot, "garden/spring-plan/log.md", log)

    const { log_tail, task, budget } = await desk_context({ deskRoot, input })
    assert.deepEqual(log_tail.decision_review.entries, [{ stamp: "2026-03-03", text: go }])
    assert.deepEqual(task.unfinished_steps, ["Lights", "Irrigation", "Seating"])
    assert.ok(log_tail.truncated)
    assert.match(log_tail.entries.at(-1).text, /^Checked bed 149 /u)
    assert.ok(JSON.stringify(log_tail).length <= budget.char_budget)
    assert.deepEqual(log_tail.read_full, { desks: "current", path: "garden/spring-plan/log.md" })
  })
}

test("dated bullets fit the reply budget including field names and escaped text", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan", token_budget: 1200 }
  await writeFile(deskRoot, "garden/spring-plan/task.md", "Check.")
  for (const log of ["- 2026-03-04: x\n".repeat(150), `- 2026-03-04: ${"x\\\\".repeat(2000)}`]) {
    await writeFile(deskRoot, "garden/spring-plan/log.md", log)
    const reply = await desk_context({ deskRoot, input })
    assert.ok(JSON.stringify(reply).length <= reply.budget.char_budget)
    assert.ok(reply.log_tail.truncated)
    assert.ok(reply.log_tail.entries[0].text.startsWith("x"))
    assert.equal(reply.log_tail.decision_review, undefined)
  }
})

test("dated log bullets keep conditions and later withdrawals together without splitting a headed entry", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  const go = 'GO from Sam: "yes, build it"\n  Only after the rain stops.'
  const withdrawn = 'Sam withdrew approval: "stop work"'
  const headed = "Sam approved the beds with this condition:\n- 2026-03-06: Wait for the soil to dry."
  const log = `- 2026-03-03: ${go}\n- 2026-03-04: ${withdrawn}\n\n## 2026-03-05\n\n${headed}`
  await writeFile(deskRoot, "garden/spring-plan/task.md", "Check the plan.")
  await writeFile(deskRoot, "garden/spring-plan/log.md", log)
  const { log_tail } = await desk_context({ deskRoot, input })
  assert.deepEqual(log_tail.decision_review.entries, [
    { stamp: "2026-03-03", text: go },
    { stamp: "2026-03-04", text: withdrawn },
    { stamp: "2026-03-05", text: headed },
  ])
})

test("a legacy log keeps the date in the quote; the budget never cuts off a condition", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  const read = token_budget => desk_context({ deskRoot, input: { ...input, token_budget } })
  await writeFile(deskRoot, "garden/spring-plan/task.md", "Check the original plan.")
  const go = 'GO from Sam, 3 March: "yes, build all of it"'
  await writeFile(deskRoot, "garden/spring-plan/log.md", go)
  const { log_tail: { decision_review: review }, task } = await read()
  assert.deepEqual(review.entries, [{ stamp: null, text: go }])
  assert.equal(task.unfinished_steps, undefined)

  const condition = `## 2026-03-05\n\nSam revoked approval. ${"Details. ".repeat(400)}Only the paths remain in scope.`
  await writeFile(deskRoot, "garden/spring-plan/log.md", `${go}\n\n${condition}`)
  await writeFile(deskRoot, "garden/spring-plan/task.md", `- [ ] ${"Plant trees. ".repeat(200)}`)
  const small = await read(600)
  assert.equal(small.budget.truncated, true)
  assert.ok(small.budget.used_chars <= small.budget.char_budget)
  assert.equal(small.log_tail.decision_review.truncated, true)
  assert.deepEqual(small.log_tail.decision_review.entries, [])
  assert.equal(small.task.unfinished_steps, undefined)
  assert.deepEqual(small.log_tail.entries, [])
  await writeFile(deskRoot, "garden/track.md", "Garden projects and planting dates. ".repeat(8))
  const tiny = await read(200)
  assert.equal(tiny.log_tail.truncated, true)
  assert.equal(tiny.log_tail.path, "garden/spring-plan/log.md")
  assert.equal(tiny.log_tail.decision_review, undefined)
  assert.equal((await read()).log_tail.decision_review.entries.at(-1).stamp, "2026-03-05")
})

test("a go saved with a note stays in view when a long plan pushes it out of the card's excerpt", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  await task_create({ deskRoot, input: { ...input, title: "Garden", status: "processing", body: `## Plan\n\n${"Lay the next path. ".repeat(800)}\n\n\`\`\`text\n\nGO from Example: "yes"\n\`\`\`\n` } })
  await task_update({ deskRoot, input: { ...input, note: 'GO from Sam, 3 March: "yes, check 192.0.2.1 and build all of it"' } })
  const { task, budget } = await desk_context({ deskRoot, input })
  assert.equal(task.truncated, true)
  assert.doesNotMatch(task.content, /GO from Sam/u)
  assert.equal(task.decision_review.entries.length, 1)
  assert.match(task.decision_review.entries[0].text, /GO from Sam, 3 March: "yes, check <redacted segment> and build all of it"/u)
  assert.ok(budget.used_chars <= budget.char_budget)
  const whole = await desk_context({ deskRoot, input: { ...input, token_budget: 32000 } })
  assert.match(whole.task.content, /GO from Sam/u)
  assert.equal(whole.task.decision_review, undefined)
})

test("a decision excerpt does not reveal credential-like text in the quote or unfinished work", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  await writeFile(deskRoot, "garden/spring-plan/task.md", "- [ ] Check 192.0.2.1\n")
  await writeFile(deskRoot, "garden/spring-plan/log.md", '## 2026-03-03 12:00\n\nGO from Sam: "check 192.0.2.1 only"\n')
  const pause_reason = { operator_words: "Hold off on this. Check 192.0.2.1." }
  await task_update({ deskRoot, input: { ...input, status: "paused", pause_reason } })
  const { log_tail, task } = await desk_context({ deskRoot, input })
  assert.deepEqual(task.unfinished_steps, ["Check <redacted segment>"])
  assert.equal(log_tail.decision_review.entries[0].text, 'GO from Sam: "check <redacted segment> only"')
  assert.doesNotMatch(task.frontmatter.pause_reason.operator_words, /192\.0\.2\.1/u)
  await task_archive({ deskRoot, input: { ...input, outcome: "cancelled" } })
  const archived = await desk_context({ deskRoot, input })
  assert.equal(archived.task.frontmatter.pause_at_cancellation.operator_words, "Hold off on this. Check <redacted segment>.")
})

test("an excluded log supplies neither decision excerpts nor a search pointer", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "garden", slug: "spring-plan" }
  await writeFile(deskRoot, "garden/_archive/spring-plan/task.md", "Irrigation\n")
  await writeFile(deskRoot, "garden/_archive/spring-plan/log.md", '## 2026-03-03 10:00\n\nGO from Sam: "not for search"\n')
  await writeFile(deskRoot, ".gitignore", "log.md\n")
  assert.equal((await desk_context({ deskRoot, input })).log_tail, undefined)
  const { results } = await desk_recall({ deskRoot, input: { topic: "irrigation" } })
  assert.equal(results.length, 1)
  assert.equal(results[0].task_log, undefined)
})

test("desk_context bundles card, track scope, log tail, matching lessons, artifacts, and file revision within budget", async () => {
  const root = await mkTempDeskRoot()
  await track_create({
    deskRoot: root,
    input: {
      slug: "interop",
      title: "Interop upgrades",
      scope: "Interoperable Desk tooling and schemas; not hosted infrastructure",
      body: "## Context\n\nTrack details for interop upgrades.",
    },
  })
  await task_create({
    deskRoot: root,
    input: {
      track: "interop",
      slug: "context-bundler",
      title: "Build token-budgeted context bundler",
      artifacts: ["https://github.com/ourostack/desk/pull/1"],
      body: "## Outcome\n\nReturn bounded task context.\n\n**Next step:** Wire MCP tool and tests.",
    },
  })
  await task_update({
    deskRoot: root,
    input: { track: "interop", slug: "context-bundler", log: "Decided on 4 chars per token heuristic." },
  })
  await task_update({
    deskRoot: root,
    input: { track: "interop", slug: "context-bundler", log: "Added revision hash and mtime_ms to output." },
  })

  // Add shelved lessons in Desk's canonical LESSONS.md format and an evidence file inside the task folder.
  await fs.writeFile(
    path.join(root, "LESSONS.md"),
    [
      "# Shelved lessons",
      "",
      "## Lessons",
      "",
      "- **context bundler budget.** Keep desk_context output strictly within the caller token budget. (2026-12-01)",
      "- **unrelated cooking.** Salt pasta water generously. (2026-12-02)",
    ].join("\n"),
    "utf8",
  )
  await fs.mkdir(path.join(root, "interop", "context-bundler", "evidence"), { recursive: true })
  await fs.writeFile(path.join(root, "interop", "context-bundler", "evidence", "notes.md"), "proof\n", "utf8")

  const bundle = await desk_context({
    deskRoot: root,
    input: { track: "interop", slug: "context-bundler" },
  })

  assert.equal(bundle.track, "interop")
  assert.equal(bundle.slug, "context-bundler")
  assert.equal(bundle.archived, false)
  assert.match(bundle.revision.hash, /^[0-9a-f]{64}$/u)
  assert.equal(typeof bundle.revision.mtime_ms, "number")
  assert.equal(bundle.budget.token_budget, 4000)
  assert.ok(bundle.budget.used_chars <= bundle.budget.char_budget)
  assert.equal(bundle.task.title, "Build token-budgeted context bundler")
  assert.equal(bundle.task.next_step, "Wire MCP tool and tests.")
  assert.equal(bundle.track_context.scope, "Interoperable Desk tooling and schemas; not hosted infrastructure")
  assert.equal(bundle.log_tail.total_entries, 2)
  assert.equal(bundle.log_tail.included_entries, 2)
  assert.match(bundle.log_tail.entries[1].text, /Added revision hash/u)
  assert.ok(bundle.lessons.items.some((line) => line.includes("context bundler budget")))
  assert.deepEqual(bundle.artifacts.recorded, ["https://github.com/ourostack/desk/pull/1"])
  assert.deepEqual(bundle.artifacts.files, ["interop/context-bundler/evidence/notes.md"])

  // Returned revision can be passed straight into task_update's expected_hash/expected_mtime guard!
  const updated = await task_update({
    deskRoot: root,
    input: {
      track: "interop",
      slug: "context-bundler",
      status: "processing",
      expected_hash: bundle.revision.hash,
      expected_mtime: bundle.revision.mtime_ms,
    },
  })
  assert.equal(updated.status, "updated")
})

test("desk_context preserves a literal identity marker in an entry's own text", async () => {
  const root = await mkTempDeskRoot()
  const input = { track: "interop", slug: "literal-marker" }
  await task_create({ deskRoot: root, input: { ...input, title: "Literal marker" } })
  const text = "<!-- desk-log-id: 11111111-1111-4111-8111-111111111111 -->\n\nKeep this literal example."
  await task_update({ deskRoot: root, input: { ...input, log: text } })
  const context = await desk_context({ deskRoot: root, input })
  assert.equal(context.log_tail.entries.at(-1).text, text)
  await writeFile(root, "interop/literal-marker/log.md", "# Log\n\n## 2026-03-03 10:00\n\n<!-- desk-log-id: 11111111-1111-4111-8111-111111111111 -->\n\n")
  const emptied = await desk_context({ deskRoot: root, input })
  assert.equal(emptied.log_tail.entries.at(-1).text, "")
})

test("desk_context enforces strict token_budget cap on oversized cards and logs and validates inputs", async () => {
  const root = await mkTempDeskRoot()
  const bigBody = `## Outcome\n\n${"x".repeat(20000)}\n\n**Next step:** Keep moving.`
  await task_create({
    deskRoot: root,
    input: { track: "interop", slug: "huge-card", title: "Huge card", body: bigBody },
  })
  for (let i = 1; i <= 15; i += 1) {
    await task_update({
      deskRoot: root,
      input: { track: "interop", slug: "huge-card", log: `Entry ${i}: ${"detail ".repeat(40)}` },
    })
  }

  const tiny = await desk_context({
    deskRoot: root,
    input: { track: "interop", slug: "huge-card", token_budget: 300 },
  })
  assert.equal(tiny.budget.char_budget, 1200)
  assert.ok(tiny.budget.used_chars <= 1200, `expected used_chars (${tiny.budget.used_chars}) <= 1200`)
  assert.equal(tiny.budget.truncated, true)
  assert.equal(tiny.task.truncated, true)
  assert.match(tiny.task.content, /truncated to fit token budget/u)
  assert.ok(tiny.log_tail.included_entries < 15)
  // The handover reminder is never cut, and it is the same one task_focus gives.
  const focused = await taskFocus({ deskRoot: root, input: { track: "interop", slug: "huge-card" } })
  assert.match(tiny.task.before_handover, /not just in the log\.$/u)
  assert.equal(tiny.task.before_handover, focused.before_handover)

  // With room for some of the log, the newest entries come back whole and the older ones are left out.
  const some = await desk_context({
    deskRoot: root,
    input: { track: "interop", slug: "huge-card", token_budget: 1000 },
  })
  assert.ok(some.log_tail.included_entries > 0 && some.log_tail.included_entries < 15)
  assert.equal(some.log_tail.truncated, true)
  assert.match(some.log_tail.entries.at(-1).text, /^Entry 15: /u)
  assert.ok(some.log_tail.entries.every((entry) => !entry.text.includes("truncated to fit")))

  await assert.rejects(
    () => desk_context({ deskRoot: root, input: { track: "interop", slug: "missing-task" } }),
    (err) => err.code === "desk_context_card_not_found",
  )
  await assert.rejects(
    () => desk_context({ deskRoot: root, input: { track: "interop", slug: "huge-card", token_budget: 50 } }),
    (err) => err.code === "desk_context_invalid_budget",
  )
  await assert.rejects(
    () => desk_context({ deskRoot: root, input: { track: "../bad", slug: "huge-card" } }),
    (err) => err.code === "desk_context_invalid_segment",
  )
  await assert.rejects(
    () => desk_context({ deskRoot: root, input: { track: "", slug: "huge-card" } }),
    (err) => err.code === "desk_context_invalid_segment",
  )
})

test("the smallest desk_context reply still says to name a gap right before the step it leaves the person", async () => {
  const root = await mkTempDeskRoot()
  const next = "Wait for #55. Tell Sam to run the first export by hand."
  const input = { track: "studio", slug: "daily-report" }
  await task_create({
    deskRoot: root,
    input: { ...input, title: "Daily report", body: `Sam: "Export every report automatically."\n\n${"Notes. ".repeat(200)}\n\n**Next step:** ${next}` },
  })
  const { task, budget } = await desk_context({ deskRoot: root, input: { ...input, token_budget: 200 } })
  assert.deepEqual([budget.token_budget, budget.char_budget], [225, 900])
  assert.ok(budget.used_chars <= 900, `expected used_chars (${budget.used_chars}) <= 900`)
  assert.match(task.content, /Export every report automatically\./u)
  assert.equal(task.next_step, next)
  assert.ok(task.still_waiting)
  assert.match(task.before_handover, /read past the quote.*later requests/iu)
  assert.match(task.before_handover, /review first.*wait for them.*automatically/iu)
  assert.match(task.before_handover, /You asked for …; it doesn't do that yet.*say so right before that step, in the same message/u)
})

test("desk_context handles archived tracks, minimal/missing metadata, hidden files, artifact caps, and tiny log budgets", async () => {
  const root = await mkTempDeskRoot()

  // Archived track with unquoted Date updated, evidence, missing title/status, empty track body, oversized single log entry, hidden file, and >40 files.
  const taskDir = path.join(root, "_archive", "old-track", "done-item")
  await fs.mkdir(path.join(taskDir, "sub"), { recursive: true })
  await fs.writeFile(
    path.join(root, "_archive", "old-track", "track.md"),
    "---\nschema_version: 1\n---\n",
    "utf8",
  )
  await fs.writeFile(
    path.join(taskDir, "task.md"),
    "---\nschema_version: 1\nupdated: 2026-12-01T10:00:00Z\nevidence:\n  kind: non_code\n  ref: https://example.com\n---\n\nBody.\n",
    "utf8",
  )
  await fs.writeFile(
    path.join(taskDir, "log.md"),
    `# Log\n\n## 2026-12-01 10:00\n\n${"z".repeat(1200)}\n`,
    "utf8",
  )
  await fs.writeFile(path.join(taskDir, ".hidden"), "ignore\n", "utf8")
  try {
    await fs.symlink(path.join(taskDir, "task.md"), path.join(taskDir, "link-to-card"))
  } catch {
    // Windows runners without symlink privileges skip symlink creation.
  }
  for (let i = 0; i < 42; i += 1) {
    await fs.writeFile(path.join(taskDir, "sub", `artifact-${String(i).padStart(2, "0")}.txt`), "a\n", "utf8")
  }
  await fs.writeFile(
    path.join(root, "LESSONS.md"),
    "# Shelved lessons\n\n## Lessons\n\n- **done item lesson.** " + "word ".repeat(150) + "(2026-12-01)\n- **second lesson.** short note. (2026-12-02)\n",
    "utf8",
  )

  const archived = await desk_context({
    deskRoot: root,
    input: { track: "old-track", slug: "done-item", token_budget: 200 },
  })
  assert.equal(archived.archived, true)
  assert.equal(archived.task.title, null)
  assert.equal(archived.task.status, null)
  assert.equal(archived.task.updated, "2026-12-01T10:00:00.000Z")
  assert.equal(archived.track_context.title, null)
  assert.equal(archived.track_context.scope, null)
  assert.equal(archived.track_context.status, null)
  assert.equal(archived.artifacts.evidence.kind, "non_code")
  assert.equal(archived.artifacts.truncated, true)
  assert.ok(!archived.artifacts.files.some((f) => f.includes(".hidden")))
  assert.equal(archived.log_tail.included_entries, 1)
  assert.equal(archived.log_tail.truncated, true)
  assert.equal(archived.budget.truncated, true)

  // Card with non-string/non-Date updated, long track body truncated to tiny excerptLimit, and empty input default.
  const t2Dir = path.join(root, "t2", "tiny-track")
  await fs.mkdir(t2Dir, { recursive: true })
  await fs.writeFile(
    path.join(root, "t2", "track.md"),
    `---\nschema_version: 1\ntitle: "${"T".repeat(120)}"\nscope: "${"S".repeat(120)}"\nstatus: active\n---\n\n${"body ".repeat(80)}\n`,
    "utf8",
  )
  await fs.writeFile(
    path.join(t2Dir, "task.md"),
    "---\nschema_version: 1\nupdated: 12345\n---\n\n" + "x".repeat(500),
    "utf8",
  )
  const t2 = await desk_context({
    deskRoot: root,
    input: { track: "t2", slug: "tiny-track", token_budget: 200 },
  })
  assert.equal(t2.task.updated, null)
  assert.equal(t2.track_context.truncated, true)

  // Also test tiny truncateText branch (maxChars <= marker.length + 16) via track excerpt.
  await fs.writeFile(
    path.join(root, "t2", "track.md"),
    `---\nschema_version: 1\ntitle: "${"T".repeat(60)}"\nscope: "${"S".repeat(40)}"\nstatus: active\n---\n\n${"body ".repeat(80)}\n`,
    "utf8",
  )
  const t2b = await desk_context({
    deskRoot: root,
    input: { track: "t2", slug: "tiny-track", token_budget: 200 },
  })
  assert.equal(t2b.track_context.truncated, true)

  await assert.rejects(() => desk_context({ deskRoot: root }), (err) => err.code === "desk_context_invalid_segment")
})

test("evidence a hosted desk's sparse checkout leaves off its disk is still listed and still proves a task done", async () => {
  const root = await mkTempDeskRoot()
  await track_create({ deskRoot: root, input: { slug: "ops", title: "Ops", scope: "Operations; not products" } })
  await task_create({ deskRoot: root, input: { track: "ops", slug: "job", title: "A job", body: "## Outcome\n\nDone.\n\n**Next step:** go." } })
  const evidence = path.join(root, "ops", "job", "evidence")
  await fs.mkdir(evidence, { recursive: true })
  await fs.writeFile(path.join(evidence, "notes.md"), "notes\n", "utf8")
  await fs.writeFile(path.join(evidence, "shot.png"), "png", "utf8")
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" })
  git("init", "-q")
  git("add", "-A")
  git("commit", "-q", "-m", "seed")
  git("sparse-checkout", "set", "--no-cone", "/*", "!*.*", "*.md")
  await assert.rejects(fs.access(path.join(evidence, "shot.png")), "left off the disk")
  const { artifacts } = await desk_context({ deskRoot: root, input: { track: "ops", slug: "job" } })
  assert.deepEqual(artifacts.files, ["ops/job/evidence/notes.md", "ops/job/evidence/shot.png"])
  const done = { track: "ops", slug: "job", status: "done", evidence: { kind: "non_code", ref: "ops/job/evidence/shot.png", screenshot: "ops/job/evidence/shot.png" } }
  assert.match((await task_update({ deskRoot: root, input: { ...done, evidence: { ...done.evidence, ref: "ops/job/evidence/none.png" } } })).done_gaps.join(), /can't check this reference/u, "a file the desk doesn't have is still a gap")
  assert.equal((await task_update({ deskRoot: root, input: done })).done_gaps, undefined)
})
