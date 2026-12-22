// desk_ready — ranked ready-queue over active Desk tasks (stolen from GitKB `git-kb ready`).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_ready } from "../../../../../plugins/desk/mcp/src/tools/ready.js"
import { writeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { mkTempDeskRoot } from "./_helpers.js"

async function seedCard(root, track, slug, frontmatter, body = "") {
  const filePath = path.join(root, track, slug, "task.md")
  const data = {
    schema_version: 1,
    title: slug,
    status: "drafting",
    track,
    created: "2026-12-01T00:00:00Z",
    updated: "2026-12-01T00:00:00Z",
    ...frontmatter,
  }
  for (const [k, v] of Object.entries(data)) if (v === undefined) delete data[k]
  await writeMarkdown(filePath, data, body)
}

test("desk_ready ranks by blocking fanout, ready steps, status priority, and recency while skipping blocked/paused/waiting/terminal", async () => {
  const root = await mkTempDeskRoot()

  // Blocker task: drafting, but unblocks TWO other active tasks -> must rank #1!
  await seedCard(root, "core", "schema-foundation", {
    title: "Schema foundation",
    status: "drafting",
    updated: "2026-12-01T10:00:00Z",
  })

  // Dependent tasks waiting on core/schema-foundation -> skipped as waiting_on_dependencies.
  await seedCard(root, "core", "ui-consumer", {
    title: "UI consumer",
    status: "processing",
    depends_on: ["core/schema-foundation"],
    updated: "2026-12-08T10:00:00Z",
  })
  await seedCard(root, "api", "endpoint-consumer", {
    title: "Endpoint consumer",
    status: "processing",
    updated: "2026-12-08T09:00:00Z",
  }, [
    "## Steps",
    "",
    "| Step | Depends on | Repo | State | Evidence |",
    "|---|---|---|---|---|",
    "| wait-schema | — | — | in progress | task:core/schema-foundation |",
  ].join("\n"))

  // Task with two ready steps -> ranks #2.
  await seedCard(root, "api", "has-ready-step", {
    title: "Has ready step",
    status: "drafting",
    updated: "2026-12-02T10:00:00Z",
  }, [
    "## Steps",
    "",
    "| Step | Depends on | Repo | State | Evidence |",
    "|---|---|---|---|---|",
    "| build-it | — | — | pending | — |",
    "| test-it | — | — | pending | — |",
  ].join("\n"))

  // Processing task without steps -> ranks #3 ahead of validating (#4).
  await seedCard(root, "api", "active-work", {
    title: "Active work",
    status: "processing",
    updated: "2026-12-07T10:00:00Z",
  })
  await seedCard(root, "api", "review-work", {
    title: "Review work",
    status: "validating",
    updated: "2026-12-08T10:00:00Z",
  })

  // Skipped states: blocked, paused, all-steps-blocked, done, cancelled.
  await seedCard(root, "api", "blocked-task", { status: "blocked", updated: "2026-12-08T11:00:00Z" })
  await seedCard(root, "api", "paused-task", { status: "paused", updated: "2026-12-08T11:00:00Z" })
  await seedCard(root, "api", "steps-blocked", { status: "processing", updated: "2026-12-08T11:00:00Z" }, [
    "## Steps",
    "",
    "| Step | Depends on | Repo | State | Evidence |",
    "|---|---|---|---|---|",
    "| stuck | — | — | blocked | waiting on credentials |",
  ].join("\n"))
  await seedCard(root, "api", "done-task", { status: "done", updated: "2026-12-08T12:00:00Z" })
  await seedCard(root, "api", "cancelled-task", { status: "cancelled", updated: "2026-12-08T12:00:00Z" })

  const res = await desk_ready({ deskRoot: root, input: {} })
  assert.deepEqual(
    res.ready.map((item) => `${item.track}/${item.slug}`),
    ["core/schema-foundation", "api/has-ready-step", "api/active-work", "api/review-work"],
  )
  assert.equal(res.ready[0].rank, 1)
  assert.equal(res.ready[0].blocks_count, 2)
  assert.deepEqual(res.ready[0].blocks, ["api/endpoint-consumer", "core/ui-consumer"])
  assert.match(res.ready[0].reason, /unblocks 2 tasks/u)
  assert.deepEqual(res.ready[1].ready_steps, ["build-it", "test-it"])
  assert.match(res.ready[1].reason, /2 ready steps/u)
  assert.equal(res.total_ready, 4)
  assert.deepEqual(res.skipped, { blocked: 2, paused: 1, waiting_on_dependencies: 2 })

  // include_paused surfaces paused tasks at the bottom.
  const withPaused = await desk_ready({ deskRoot: root, input: { include_paused: true } })
  assert.equal(withPaused.ready.at(-1).slug, "paused-task")

  // track filter and limit work cleanly.
  const filtered = await desk_ready({ deskRoot: root, input: { track: "api", limit: 2 } })
  assert.equal(filtered.ready.length, 2)
  assert.equal(filtered.total_ready, 3)
  assert.ok(filtered.ready.every((item) => item.track === "api"))
})

test("desk_ready shows redacted pause reasons only for paused tasks, including legacy cards with no reason", async () => {
  const root = await mkTempDeskRoot()
  const create = (slug, fields) => task_create({ deskRoot: root, input: { track: "docs", slug, title: slug, ...fields } })
  const words = { operator_words: { quote: "Please pause this until Friday.", timestamp: "2026-04-15T09:12:00+02:00" } }
  const link = { blocker: { url: "https://example.org/build/42" } }
  await create("guide", { status: "paused", pause_reason: words })
  await create("index", { status: "processing" })
  await task_update({ deskRoot: root, input: { track: "docs", slug: "index", status: "paused", pause_reason: link } })
  await create("translations", {
    status: "paused",
    pause_reason: { blocker: { step: "review-copy" } },
    steps: [{ id: "review-copy", repo: "—", depends_on: [], state: "blocked", reason: "Waiting on review" }],
  })
  await seedCard(root, "docs", "waiting", { status: "paused", pause_reason: words, depends_on: ["active"] })
  await seedCard(root, "docs", "private", { status: "paused", pause_reason: { blocker: { error: "Build failed: abcdefghijklmnop123456" } } })
  await seedCard(root, "docs", "malformed", { status: "paused", pause_reason: { blocker: { hidden: "private notes" } } })
  await seedCard(root, "docs", "legacy", { status: "paused" })
  await task_update({ deskRoot: root, input: { track: "docs", slug: "legacy", note: "Saved a decision." } })
  await seedCard(root, "docs", "untimed", { status: "paused", pause_reason: { operator_words: "Pause for now." } })
  await task_update({ deskRoot: root, input: { track: "docs", slug: "untimed", note: "Still waiting." } })
  await seedCard(root, "docs", "invalid-time", { status: "paused", pause_reason: { operator_words: { quote: "Pause here.", timestamp: "not a date" } } })
  await seedCard(root, "docs", "active", { status: "processing", pause_reason: words })
  const plain = await desk_ready({ deskRoot: root })
  assert.deepEqual(plain.ready.map((item) => item.slug), ["active"])
  assert.equal(plain.ready[0].pause_reason, undefined)
  const { ready } = await desk_ready({ deskRoot: root, input: { include_paused: true } })
  const reasons = Object.fromEntries(ready.map((item) => [item.slug, item.pause_reason]))
  assert.deepEqual(reasons.guide, words)
  assert.deepEqual(reasons.index, link)
  assert.deepEqual(reasons.translations, { blocker: { step: "review-copy" } })
  assert.deepEqual(reasons.waiting, words)
  assert.match(reasons.private.blocker.error, /<redacted segment>/u)
  assert.equal(reasons.malformed, undefined)
  assert.equal(reasons.legacy, undefined)
  assert.deepEqual(reasons.untimed, { operator_words: { quote: "Pause for now.", timestamp: null } })
  assert.equal(reasons["invalid-time"], undefined)
  assert.equal(reasons.active, undefined)
})

test("desk_ready limits pause evidence to the resolved member, even when listing the whole team", async () => {
  const root = await mkTempDeskRoot()
  for (const member of ["sam", "alex"]) {
    await seedCard(root, `desks/${member}/docs`, "review", { status: "paused", pause_reason: { operator_words: { quote: `Pause this until ${member} reviews.`, timestamp: "2026-04-15T09:12:00Z" } } })
  }
  const input = { include_paused: true }
  const own = await desk_ready({ deskRoot: root, input, person: "sam" })
  assert.equal(own.ready[0].pause_reason.operator_words.quote, "Pause this until sam reviews.")
  assert.equal(own.ready.length, 1)
  const team = await desk_ready({ deskRoot: root, input })
  assert.equal(team.ready.length, 2)
  assert.ok(team.ready.every((task) => !Object.hasOwn(task, "pause_reason")))
})

test("desk_ready validates track, limit, and include_paused inputs", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "ops", slug: "sample-task", title: "Sample" } })
  await task_update({ deskRoot: root, input: { track: "ops", slug: "sample-task", status: "processing" } })

  await assert.rejects(() => desk_ready({ deskRoot: root, input: { track: "../escape" } }), (err) => err.code === "desk_ready_invalid_track")
  await assert.rejects(() => desk_ready({ deskRoot: root, input: { track: "" } }), (err) => err.code === "desk_ready_invalid_track")
  await assert.rejects(() => desk_ready({ deskRoot: root, input: { limit: 0 } }), (err) => err.code === "desk_ready_invalid_limit")
  await assert.rejects(() => desk_ready({ deskRoot: root, input: { limit: 101 } }), (err) => err.code === "desk_ready_invalid_limit")
  await assert.rejects(() => desk_ready({ deskRoot: root, input: { include_paused: "yes" } }), (err) => err.code === "desk_ready_invalid_include_paused")
})

test("desk_ready handles object/single-slug/self/settled dependencies, tie-breakers, malformed cards, and Crew desk filtering", async () => {
  const root = await mkTempDeskRoot()
  const { promises: fs } = await import("node:fs")

  // Object, single-slug, self, invalid, and settled step dependencies.
  await seedCard(root, "core", "dep-root", { status: "processing", updated: "2026-12-01T00:00:00Z" })
  await seedCard(root, "core", "tie-a", { status: "processing", updated: "2026-12-01T00:00:00Z" })
  await seedCard(root, "core", "tie-b", { status: "processing", updated: "2026-12-01T00:00:00Z" })
  await seedCard(root, "core", "unknown-status", { status: "custom", updated: undefined })
  await seedCard(root, "core", "untyped-card", { status: undefined, updated: undefined })
  await seedCard(root, "core", "dep-obj", {
    status: "processing",
    depends_on: { track: "core", slug: "dep-root" },
    blocked_by: [42, "a/b/c", "dep-obj"],
  })
  await seedCard(root, "core", "dep-short", {
    status: "processing",
    depends_on: "dep-root",
  })
  await seedCard(root, "core", "one-ready-step", {
    status: "drafting",
    updated: "2026-12-03T00:00:00Z",
  }, [
    "## Steps",
    "",
    "| Step | Depends on | Repo | State | Evidence |",
    "|---|---|---|---|---|",
    "| solo-step | — | — | pending | — |",
  ].join("\n"))
  await seedCard(root, "core", "settled-step", {
    status: "drafting",
    updated: "2026-12-02T00:00:00Z",
  }, [
    "## Steps",
    "",
    "| Step | Depends on | Repo | State | Evidence |",
    "|---|---|---|---|---|",
    "| done-sub | — | — | delivered | task:core/dep-root |",
    "| plain-step | — | — | in progress | no task ref |",
  ].join("\n"))
  // Unparseable card (still listed by activeTasks with malformed frontmatter; readTaskDependencies catches).
  await fs.mkdir(path.join(root, "core", "broken-yaml"), { recursive: true })
  await fs.writeFile(path.join(root, "core", "broken-yaml", "task.md"), "---\n: [bad yaml\n---\nbody\n", "utf8")

  // Crew desks: alex and sam.
  await seedCard(root, "desks/alex/team", "alex-base", { status: "processing", updated: "2026-12-05T00:00:00Z" })
  await seedCard(root, "desks/alex/team", "alex-child", { status: "processing", depends_on: "team/alex-base", updated: "2026-12-05T00:00:00Z" })
  await seedCard(root, "desks/sam/team", "sam-task", { status: "processing", updated: "2026-12-05T00:00:00Z" })

  const allRes = await desk_ready({ deskRoot: root })
  assert.equal(allRes.ready[0].slug, "dep-root")
  assert.equal(allRes.ready[0].blocks_count, 2)
  assert.ok(allRes.ready.some((item) => item.slug === "alex-base" && item.desk === "alex" && item.blocks_count === 1))
  assert.ok(allRes.ready.some((item) => item.slug === "sam-task" && item.desk === "sam"))
  const tieAIdx = allRes.ready.findIndex((item) => item.slug === "tie-a")
  const tieBIdx = allRes.ready.findIndex((item) => item.slug === "tie-b")
  assert.ok(tieAIdx < tieBIdx, "identical status and updated must tie-break by track/slug ascending")

  const alexOnly = await desk_ready({ deskRoot: root, person: "alex", input: {} })
  assert.ok(alexOnly.ready.some((item) => item.slug === "alex-base"))
  assert.ok(!alexOnly.ready.some((item) => item.slug === "sam-task"))
})
