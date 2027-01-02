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

test("desk_ready prefers a next step to a newer edit, then uses recency within each group", async () => {
  const root = await mkTempDeskRoot()
  await seedCard(root, "ops", "a-empty", { status: "processing", updated: "2026-12-01T00:00:03Z" }, "**Next step:**   \n")
  await seedCard(root, "ops", "b-write", { status: "processing", updated: "2026-12-01T00:00:01Z" }, "**Next step:** Write the guide.\n")
  await seedCard(root, "ops", "c-missing", { status: "processing", updated: "2026-12-01T00:00:04Z" })
  await seedCard(root, "ops", "d-read", { status: "processing", updated: "2026-12-01T00:00:02Z" }, "**Next step:** Read the draft.\n")

  const result = await desk_ready({ deskRoot: root })
  assert.deepEqual(result.ready.map((item) => item.slug), ["d-read", "b-write", "c-missing", "a-empty"])
  assert.equal(result.ready[0].next_step, "Read the draft.")

  // A newer track puts its older actionable card ahead of the missing step before comparison.
  await seedCard(root, "docs", "e-publish", { status: "processing", updated: "2026-12-01T00:00:05Z" }, "**Next step:** Publish the guide.\n")
  await seedCard(root, "docs", "f-check", { status: "processing", updated: "2026-12-01T00:00:00Z" }, "**Next step:** Check the examples.\n")
  const newer = await desk_ready({ deskRoot: root })
  assert.deepEqual(newer.ready.map((item) => item.slug), ["e-publish", "d-read", "b-write", "f-check", "c-missing", "a-empty"])
})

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
  assert.deepEqual(res.skipped, { blocked: 2, paused: 1, waiting_on_dependencies: 2, waiting_for_a_date: 0 })

  // include_paused surfaces paused tasks at the bottom.
  const withPaused = await desk_ready({ deskRoot: root, input: { include_paused: true } })
  assert.equal(withPaused.ready.at(-1).slug, "paused-task")

  // track filter and limit work cleanly.
  const filtered = await desk_ready({ deskRoot: root, input: { track: "api", limit: 2 } })
  assert.equal(filtered.ready.length, 2)
  assert.equal(filtered.total_ready, 3)
  assert.ok(filtered.ready.every((item) => item.track === "api"))
})

test("desk_ready gives asked-for cards first and leaves out steps whose date hasn't come", async () => {
  const root = await mkTempDeskRoot()
  const table = (...rows) => ["## Steps", "", "| Step | Depends on | Repo | State | Evidence |", "|---|---|---|---|---|", ...rows].join("\n")
  const later = `Look again by: ${new Date(Date.now() + 86_400_000).toISOString()}`
  await seedCard(root, "shop", "busy", { status: "processing", updated: "2026-12-09T00:00:00Z" })
  await seedCard(root, "shop", "asked", { status: "processing" }, `${"Filler.\n".repeat(10_000)}\n## Asked for\n\n- [x] A blue door\n- [ ] A red roof\n- [ ] A gate\n`)
  await seedCard(root, "shop", "operators", { status: "drafting", initiated_by: "operator", created: "2026-11-01T00:00:00Z" })
  await seedCard(root, "shop", "one-of-two", { status: "validating" }, table(`| wait | — | — | pending | Sent. ${later} |`, "| go | — | — | pending | — |"))
  await seedCard(root, "shop", "all-wait", { status: "processing" }, table(`| wait | — | — | in progress | ${later} |`, "| after | wait | — | pending | — |"))
  await seedCard(root, "shop", "one-came", { status: "drafting", updated: "2026-11-01T00:00:00Z" }, table(`| wait | — | — | in progress | ${later} |`, "| came | — | — | blocked | Waits for 2026-12-02. |"))
  await seedCard(root, "shop", "no-steps", { status: "processing" }, `**Next step:** Read the answer. ${later}\n`)
  await seedCard(root, "shop", "all-settled", { status: "processing" }, `**Next step:** Read the answer. ${later}\n\n${table("| ask | — | — | delivered | — |")}`)
  await seedCard(root, "shop", "date-came", { status: "drafting" }, table("| wait | — | — | blocked | Shop is shut. Waits for 2026-12-02. |"))

  const { ready, skipped } = await desk_ready({ deskRoot: root })
  assert.deepEqual(ready.map(({ slug, ready_steps }) => [slug, ready_steps]), [["asked", []], ["operators", []], ["one-of-two", ["go"]], ["date-came", ["wait"]], ["one-came", ["came"]], ["busy", []]])
  assert.match(ready[0].reason, /2 asked for/u)
  assert.match(ready[1].reason, /part of what was asked for/u)
  assert.equal(skipped.waiting_for_a_date, 3)
})

test("a step handed to another card makes only itself and the steps after it wait", async () => {
  const root = await mkTempDeskRoot()
  const table = (...rows) => ["## Steps", "", "| Step | Depends on | Repo | State | Evidence |", "|---|---|---|---|---|", ...rows].join("\n")
  const later = `Look again by: ${new Date(Date.now() + 86_400_000).toISOString()}`
  const handed = "| handed | — | — | pending | task:shop/other |"
  await seedCard(root, "shop", "other", { status: "processing" }, table("| dig | — | — | pending | — |"))
  await seedCard(root, "shop", "split", { status: "processing" }, table(handed, "| own | — | — | pending | — |", "| after | handed, own | — | pending | — |"))
  await seedCard(root, "shop", "merged", { status: "processing" }, table("| handed | — | — | merged | task:shop/other |", "| ship | handed | — | blocked | Waits for 2026-12-02. |", "| last | ship | — | in progress | — |"))
  await seedCard(root, "shop", "only", { status: "processing" }, table(handed, "| after | handed | — | in progress | — |"))
  await seedCard(root, "shop", "dated", { status: "processing" }, table(handed, `| wait | — | — | in progress | ${later} |`))
  await seedCard(root, "shop", "whole", { status: "processing", blocked_by: "shop/other" }, table("| own | — | — | pending | — |"))
  await seedCard(root, "shop", "finished", { status: "processing" }, table("| handed | — | — | pending | task:shop/done |"))
  await seedCard(root, "shop", "was-blocked", { status: "processing" }, table("| handed | — | — | blocked | task:shop/done |"))
  await seedCard(root, "shop", "busy", { status: "processing" }, table(handed.replace("pending", "blocked"), "| own | — | — | in progress | — |"))
  await seedCard(root, "shop", "asks-too", { status: "processing" }, table("| ask | — | — | blocked | Which colour? |", "| own | — | — | in progress | — |"))
  await seedCard(root, "shop", "done", { status: "done" })

  const { ready, skipped } = await desk_ready({ deskRoot: root })
  assert.deepEqual(ready.map(({ slug, ready_steps, blocks_count }) => [slug, ready_steps, blocks_count]), [["other", ["dig"], 6], ["finished", ["handed"], 0], ["split", ["own"], 0], ["was-blocked", ["handed"], 0], ["asks-too", [], 0], ["busy", [], 0]])
  assert.deepEqual(skipped, { blocked: 0, paused: 0, waiting_on_dependencies: 3, waiting_for_a_date: 1 })
})

test("desk_ready shows redacted pause reasons only for paused tasks, including legacy cards with no reason", async () => {
  const root = await mkTempDeskRoot()
  const create = (slug, fields) => task_create({ deskRoot: root, input: { track: "docs", slug, title: slug, ...fields } })
  const words = { operator_words: "Please pause this until Friday." }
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
  assert.equal(reasons.active, undefined)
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
  await seedCard(root, "desks/alex/team", "alex-child", { status: "processing", initiated_by: "operator", depends_on: "team/alex-base", updated: "2026-12-05T00:00:00Z" })
  await seedCard(root, "desks/sam/team", "sam-task", { status: "processing", created: undefined, updated: "2026-12-05T00:00:00Z" })

  const allRes = await desk_ready({ deskRoot: root })
  // A card somebody asked for waits for it.
  assert.equal(allRes.ready[0].slug, "alex-base")
  assert.equal(allRes.ready[1].slug, "dep-root")
  assert.equal(allRes.ready[1].blocks_count, 2)
  assert.ok(allRes.ready.some((item) => item.slug === "alex-base" && item.desk === "alex" && item.blocks_count === 1))
  assert.ok(allRes.ready.some((item) => item.slug === "sam-task" && item.desk === "sam"))
  const tieAIdx = allRes.ready.findIndex((item) => item.slug === "tie-a")
  const tieBIdx = allRes.ready.findIndex((item) => item.slug === "tie-b")
  assert.ok(tieAIdx < tieBIdx, "identical status and updated must tie-break by track/slug ascending")

  const alexOnly = await desk_ready({ deskRoot: root, person: "alex", input: {} })
  assert.ok(alexOnly.ready.some((item) => item.slug === "alex-base"))
  assert.ok(!alexOnly.ready.some((item) => item.slug === "sam-task"))
})
