// 3-way per-field frontmatter merge utility (mdbase v0.3.0 concurrent-edit semantics)
// and conflict-safe merge inside task_update.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import {
  DESK_FRONTMATTER_MERGE_STRATEGIES,
  mergeFrontmatterThreeWay,
} from "../../../../../plugins/desk/mcp/src/util/frontmatter-merge.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { parseMarkdownText, serializeMarkdown, writeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { mkTempDeskRoot, readFront } from "../tools/_helpers.js"

test("mergeFrontmatterThreeWay resolves non-conflicting edits, union lists, max/min timestamps, and flags status conflicts", () => {
  const base = {
    schema_version: 1,
    title: "Ship interop",
    status: "drafting",
    created: "2026-12-01T10:00:00Z",
    updated: "2026-12-01T10:00:00Z",
    artifacts: ["pr-1"],
    bridge_sessions: ["sess-a"],
    requester: "alice",
  }
  const ours = {
    ...base,
    status: "processing",
    updated: "2026-12-02T12:00:00Z",
    artifacts: ["pr-1", "pr-2"],
    bridge_sessions: ["sess-a", "sess-b"],
  }
  const theirs = {
    ...base,
    title: "Ship interop v2",
    created: "2026-11-30T08:00:00Z",
    updated: "2026-12-03T15:00:00Z",
    artifacts: ["pr-1", "pr-3"],
    bridge_sessions: ["sess-a", "sess-c"],
  }

  const result = mergeFrontmatterThreeWay({ base, ours, theirs })
  assert.equal(result.ok, true)
  assert.deepEqual(result.conflicts, [])
  assert.equal(result.merged.status, "processing", "one-sided ours edit wins")
  assert.equal(result.merged.title, "Ship interop v2", "one-sided theirs edit wins")
  assert.equal(result.merged.created, "2026-11-30T08:00:00Z", "min takes earlier timestamp")
  assert.equal(result.merged.updated, "2026-12-03T15:00:00Z", "max takes newer timestamp")
  assert.deepEqual(result.merged.artifacts, ["pr-1", "pr-3", "pr-2"], "union keeps both additions without duplicates")
  assert.deepEqual(result.merged.bridge_sessions, ["sess-a", "sess-c", "sess-b"])
  assert.equal(result.resolutions.artifacts, "union")
  assert.equal(result.resolutions.updated, "max")
  assert.equal(result.resolutions.created, "min")
})

test("mergeFrontmatterThreeWay reports conflicts on divergent single-valued fields and supports union deletions", () => {
  const base = { status: "drafting", artifacts: ["a", "b"], score: 10 }
  const ours = { status: "processing", artifacts: ["b", "c"], score: 25 }
  const theirs = { status: "blocked", artifacts: ["a", "b", "d"], score: 15 }

  const result = mergeFrontmatterThreeWay({
    base,
    ours,
    theirs,
    strategies: { ...DESK_FRONTMATTER_MERGE_STRATEGIES, score: "max" },
  })
  assert.equal(result.ok, false)
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].field, "status")
  assert.equal(result.conflicts[0].ours, "processing")
  assert.equal(result.conflicts[0].theirs, "blocked")
  assert.deepEqual(result.merged.artifacts, ["b", "d", "c"], "one-sided deletion of 'a' respected while keeping both additions")
  assert.equal(result.merged.score, 25)
})

test("mergeFrontmatterThreeWay handles Date values, identical edits, one-sided fields, and rejects unknown strategies", () => {
  const d1 = new Date("2026-12-01T00:00:00Z")
  const d2 = new Date("2026-12-05T00:00:00Z")
  const merged = mergeFrontmatterThreeWay({
    base: { updated: d1, tags: ["x"] },
    ours: { updated: d2, tags: ["x"], note: "same", addedOurs: 1 },
    theirs: { updated: d1, tags: ["x", "y"], note: "same", addedTheirs: 2 },
    strategies: { updated: "max", tags: "union", note: "conflict", addedOurs: "max", addedTheirs: "min" },
  })
  assert.equal(merged.ok, true)
  assert.equal(merged.merged.updated, d2)
  assert.deepEqual(merged.merged.tags, ["x", "y"])
  assert.equal(merged.merged.note, "same")
  assert.equal(merged.merged.addedOurs, 1)
  assert.equal(merged.merged.addedTheirs, 2)

  assert.throws(
    () => mergeFrontmatterThreeWay({ base: {}, ours: { x: 1 }, theirs: { x: 2 }, strategies: { x: "bogus" } }),
    (error) => error.code === "frontmatter_merge_invalid_strategy",
  )

  // Empty defaults, union one-sided/scalar/duplicate/nested-object cases, string & min/max ties, and deletions.
  assert.deepEqual(mergeFrontmatterThreeWay().merged, {})
  const edge = mergeFrontmatterThreeWay({
    base: {
      removedOurs: "old",
      removedTheirs: "old",
      removedBoth: "old",
      uOurs: ["a"],
      uTheirs: ["a"],
      uScalar: null,
      uObj: [{ k: 1 }],
      sMax: "alpha",
      sMin: "zeta",
      nTie: 5,
      dMin: "2026-12-05T00:00:00Z",
      cDelete: "base",
    },
    ours: {
      removedTheirs: "old",
      uOurs: ["a", "b"],
      uTheirs: ["a"],
      uScalar: "solo-o",
      uObj: [{ k: 1 }, { k: 2 }],
      sMax: "beta",
      sMin: "alpha",
      nTie: 5,
      dMin: "2026-12-01T00:00:00Z",
      cDelete: undefined,
    },
    theirs: {
      removedOurs: "old",
      uOurs: ["a"],
      uTheirs: undefined,
      uScalar: "solo-t",
      uObj: [{ k: 1 }, { k: 2 }, { k: 3 }],
      sMax: "alpha",
      sMin: "beta",
      nTie: 5,
      dMin: "2026-12-03T00:00:00Z",
      cDelete: "changed",
    },
    strategies: {
      uOurs: "union",
      uTheirs: "union",
      uScalar: "union",
      uObj: "union",
      sMax: "max",
      sMin: "min",
      nTie: "max",
      dMin: "min",
      cDelete: "conflict",
    },
  })
  assert.equal(edge.ok, false)
  assert.equal(edge.conflicts[0].field, "cDelete")
  assert.equal("removedOurs" in edge.merged, false)
  assert.equal("removedTheirs" in edge.merged, false)
  assert.equal("removedBoth" in edge.merged, false)
  assert.deepEqual(edge.merged.uOurs, ["a", "b"])
  assert.equal("uTheirs" in edge.merged, false)
  assert.deepEqual(edge.merged.uScalar, ["solo-t", "solo-o"])
  assert.equal(edge.merged.uObj.length, 3)
  assert.equal(edge.merged.sMax, "beta")
  assert.equal(edge.merged.sMin, "alpha")
  assert.equal(edge.merged.dMin, "2026-12-01T00:00:00Z")

  // Cover remaining max/min and deletion conflict branches.
  const more = mergeFrontmatterThreeWay({
    base: { delConflict: "x", uDelOurs: ["a"], minStr: "b", maxStr: "a", maxNum: 1, minNum: 9, badIso: "2026-99-99" },
    ours: { delConflict: "y", uDelOurs: undefined, minStr: "c", maxStr: "a", maxNum: 1, minNum: 9, badIso: "2026-99-98" },
    theirs: { delConflict: undefined, uDelOurs: ["a"], minStr: "a", maxStr: "z", maxNum: 2, minNum: 3, badIso: "2026-99-99" },
    strategies: { uDelOurs: "union", minStr: "min", maxStr: "max", maxNum: "max", minNum: "min", badIso: "max" },
  })
  assert.equal(more.ok, false)
  assert.equal("delConflict" in more.merged, false)
  assert.equal("uDelOurs" in more.merged, false)
  assert.equal(more.merged.minStr, "a")
  assert.equal(more.merged.maxStr, "z")
  assert.equal(more.merged.maxNum, 2)
  assert.equal(more.merged.minNum, 3)
  assert.equal(more.merged.badIso, "2026-99-99")

  // Equal numeric/string sort keys with distinct JS types (Date vs ISO string, number vs string) hit cmp === 0.
  const eqSort = mergeFrontmatterThreeWay({
    base: {},
    ours: { t: new Date("2026-12-01T00:00:00Z"), s: 1 },
    theirs: { t: "2026-12-01T00:00:00Z", s: "1" },
    strategies: { t: "max", s: "min" },
  })
  assert.equal(eqSort.ok, true)
  assert.equal(eqSort.merged.s, 1)

  // Theirs deletes an item from base while ours keeps it and adds a new item -> hits false branch on oursList check.
  const theirsDel = mergeFrontmatterThreeWay({
    base: { artifacts: ["a", "b"] },
    ours: { artifacts: ["a", "b", "c"] },
    theirs: { artifacts: ["b", "d"] },
  })
  assert.deepEqual(theirsDel.merged.artifacts, ["b", "d", "c"])
})

test("task_update uses 3-way frontmatter merge across its refresh window: unions artifacts and fails loudly on conflicting status", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: {
      track: "interop",
      slug: "concurrent-merge",
      title: "Concurrent merge test",
      artifacts: ["pr-1"],
      repos: [{ name: "widgets", local_path: "", mode: "remote" }],
      steps: [{ id: "step-a", repo: "widgets", depends_on: [], evidence: "https://github.com/org/widgets/pull/1" }],
    },
  })
  const cardPath = path.join(root, "interop", "concurrent-merge", "task.md")

  // Simulate another session editing artifacts during the step refresh fetch.
  let concurrentApplied = false
  const mergeFetch = async () => {
    if (!concurrentApplied) {
      concurrentApplied = true
      const current = await readFront(cardPath)
      await writeMarkdown(cardPath, { ...current.data, artifacts: ["pr-1", "pr-concurrent"] }, current.content)
    }
    return { ok: true, status: 200, json: async () => ({ state: "open", merged: false }) }
  }

  const res = await task_update({
    deskRoot: root,
    input: {
      track: "interop",
      slug: "concurrent-merge",
      frontmatter: { artifacts: ["pr-1", "pr-ours"] },
    },
    fetchFn: mergeFetch,
  })
  assert.equal(res.status, "updated")
  const after = await readFront(cardPath)
  assert.deepEqual(after.data.artifacts, ["pr-1", "pr-concurrent", "pr-ours"])

  // Now simulate a conflicting concurrent status change during the refresh fetch.
  let conflictApplied = false
  const conflictFetch = async () => {
    if (!conflictApplied) {
      conflictApplied = true
      const current = await readFront(cardPath)
      await writeMarkdown(cardPath, { ...current.data, status: "blocked" }, current.content)
    }
    return { ok: true, status: 200, json: async () => ({ state: "open", merged: false }) }
  }

  await assert.rejects(
    () => task_update({
      deskRoot: root,
      input: {
        track: "interop",
        slug: "concurrent-merge",
        status: "processing",
      },
      fetchFn: conflictFetch,
    }),
    (error) => error.code === "task_update_frontmatter_conflict" && /status/u.test(error.message),
  )
  const preserved = await readFront(cardPath)
  assert.equal(preserved.data.status, "blocked", "concurrent edit must not be clobbered on conflict")
  assert.ok((await fs.readFile(cardPath, "utf8")).length > 0)
})

test("repeated mergeFrontmatterThreeWay + serializeMarkdown cycles with flow and returns never duplicate created or returns keys (#2464)", () => {
  let base = {
    schema_version: 1,
    title: "Leadership update deck",
    track: "tex-lt-review",
    status: "validating",
    created: "2026-11-30T16:45:41Z",
    updated: "2026-12-01T10:00:00Z",
    flow: { since: "created", rev: 1, reached: "validating", first_validating_at: "2026-12-01T09:00:00Z", first_delivered_at: null, delivered_at: null, deliveries: 0 },
    returns: ["2026-12-01T09:30:00Z | validating -> processing | agent_error"],
    artifacts: ["deck-v1"],
  }
  for (let round = 1; round <= 8; round += 1) {
    const ours = {
      ...base,
      status: "done",
      updated: `2026-12-05T11:36:0${round}Z`,
      flow: { ...base.flow, rev: base.flow.rev + 1, reached: "done", deliveries: base.flow.deliveries + 1 },
      returns: [...base.returns, `2026-12-05T11:36:0${round}Z | done -> processing | changed_ask`],
    }
    const theirs = {
      ...base,
      updated: `2026-12-05T11:35:0${round}Z`,
      artifacts: [...base.artifacts, `deck-v${round + 1}`],
    }
    const outcome = mergeFrontmatterThreeWay({ base, ours, theirs, strategies: DESK_FRONTMATTER_MERGE_STRATEGIES })
    assert.equal(outcome.ok, true)
    const md = serializeMarkdown(outcome.merged, "\n# Body\n")
    assert.equal((md.match(/^created:/gmu) ?? []).length, 1)
    assert.equal((md.match(/^flow:/gmu) ?? []).length, 1)
    assert.equal((md.match(/^returns:/gmu) ?? []).length, 1)
    base = parseMarkdownText(md, "task.md").data
  }
  assert.equal(base.created, "2026-11-30T16:45:41Z")
  assert.equal(base.returns.length, 9)
})
