// Admission-refusal isolation: Wave-4 structural-invariant regressions part 3
// (repairedCommit requalify on >200-commit batch) (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { readSyncStatus, runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { readPendingIsolations } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  addEmptyCommits,
  bare,
  commitFiles,
  git,
  mkCrewFixture,
  prPublicationServer,
} from "./_admission_isolation_helpers.js"

test("Wave4 C-requalify-205: repairedCommit requalifies cleanly on >200-commit batch when main advances mid-qualification", async () => {
  const req205 = await mkCrewFixture({ prPolicy: true })
  const reqServer = prPublicationServer(req205)
  await commitFiles(req205.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed")
  git(req205.elsewhere, ["push", "-q", "origin", "main"])
  git(req205.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "c1")
  addEmptyCommits(req205.desk, 203)
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "c205")
  const before = bare(req205.origin, ["rev-parse", "main"]).trim()
  const repairedStep = args => args.includes("commit-tree") && args.includes("desk: publish repaired workspace changes")
  let repaired = false
  const superseded = deliver({
    root: req205.desk, env: process.env, publicationClock: reqServer.clock,
    overtaken: () => repaired,
    spawnGit: (cmd, args, opts) => {
      if (repairedStep(args)) repaired = true
      assert.ok(!repaired || !args.includes("push"), "no contribution branch push after a peer published")
      return reqServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(superseded.state, "superseded")
  assert.deepEqual(readPendingIsolations({ root: req205.desk, env: process.env }), [])
  for (const status of [null, 0, 128]) {
    let hits = 0
    const outcome = deliver({
      root: req205.desk, env: process.env, publicationClock: reqServer.clock,
      spawnGit: (cmd, args, opts) => {
        if (cmd !== "git" || !repairedStep(args)) return reqServer.spawnGit(cmd, args, opts)
        hits += 1
        const result = status === 0 ? reqServer.spawnGit(cmd, args, opts) : { stdout: "", stderr: "injected" }
        return { ...result, status, ...(status === 128 ? {} : { error: { code: "ETIMEDOUT" } }) }
      },
    })
    assert.ok(hits > 0, "must reach repaired publication commit")
    assert.equal(outcome.reason, status === 128 ? "replay_failed" : "deadline", JSON.stringify(outcome))
    assert.match(outcome.error, status === 128 ? /Check git user\.name and user\.email/u : /git commit-tree timed out while building repaired publication commit/u)
    assert.equal(bare(req205.origin, ["rev-parse", "main"]).trim(), before)
  }
  let bumped205 = false
  let retry = false
  const req205Spawn = (cmd, args, opts) => {
    if (cmd === "git" && repairedStep(args) && !retry) return { status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumped205) {
      bumped205 = true
      writeFileSync(path.join(req205.elsewhere, "bump-205.md"), "bump\n")
      git(req205.elsewhere, ["add", "--", "bump-205.md"])
      git(req205.elsewhere, ["commit", "-q", "-m", "bump 205"])
      git(req205.elsewhere, ["push", "-q", "origin", "main"])
    }
    return reqServer.spawnGit(cmd, args, opts)
  }
  const req205Out = await runPushWorker({
    root: req205.desk, env: process.env, publicationClock: reqServer.clock, debounceMs: 0, retryDelaysMs: [0], spawnGit: req205Spawn, fileProblem() {},
    clock: {
      sleep: async () => {
        if (readSyncStatus({ root: req205.desk, env: process.env })?.reason !== "deadline") return
        assert.equal(bare(req205.origin, ["rev-parse", "main"]).trim(), before)
        retry = true
      },
    },
  })
  assert.equal(req205Out.result, "ok")
  assert.equal(retry, true)
  assert.equal(bumped205, true)
  assert.equal(bare(req205.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.equal(reqServer.merges.length, 1, "the eligible changes must be published exactly once")
  assert.equal(reqServer.merges[0], bare(req205.origin, ["rev-parse", "main"]).trim())
  assert.deepEqual(readPendingIsolations({ root: req205.desk, env: process.env }), [])
})
