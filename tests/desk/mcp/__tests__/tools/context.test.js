// desk_context — deterministic token-budgeted task context bundler (stolen from GitKB `git-kb context --token-budget`).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { execFileSync } from "node:child_process"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { mkTempDeskRoot } from "./_helpers.js"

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
  assert.match(tiny.task.before_handover, /If it matches, hand it over\.$/u)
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

test("desk_context fits handover, wait and unchecked link guidance in the minimum budget", async (t) => {
  const root = await mkTempDeskRoot()
  const input = { track: "studio", slug: "daily-report" }
  const next = "Wait for #55. Tell Sam to run the first export by hand."
  await task_create({
    deskRoot: root,
    input: {
      ...input,
      title: "Daily report",
      body: `Sam: "Export every report automatically."\n\n${"Notes. ".repeat(200)}\n\n**Next step:** ${next}`,
    },
  })
  const gh = t.mock.fn()
  const { task, budget } = await desk_context({ deskRoot: root, input: { ...input, token_budget: 200 }, gh })
  assert.equal(task.truncated, true)
  assert.equal(gh.mock.callCount(), 0)
  assert.match(task.settled_links.not_checked, /which repository #55 is in/u)
  assert.equal(budget.char_budget, 800)
  assert.ok(budget.used_chars <= 800, `expected used_chars (${budget.used_chars}) <= 800`)
  assert.match(task.content, /Export every report automatically\./u)
  assert.equal(task.next_step, next)
  assert.ok(task.still_waiting)
  assert.match(task.before_handover, /must do any part.*wanted automated.*even once.*setup.*gap/u)
  assert.match(task.before_handover, /start your first message to them with what they asked for and what they get instead/u)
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
