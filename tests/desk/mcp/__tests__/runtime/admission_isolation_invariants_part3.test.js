// Admission-refusal isolation: Wave-4 structural-invariant regressions part 3
// (repairedCommit requalify on >200-commit batch) (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { readPendingIsolations } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  addEmptyCommits,
  commitFiles,
  git,
  instantClock,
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
  let bumped205 = false
  const req205Spawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumped205) {
      bumped205 = true
      writeFileSync(path.join(req205.elsewhere, "bump-205.md"), "bump\n")
      git(req205.elsewhere, ["add", "--", "bump-205.md"])
      git(req205.elsewhere, ["commit", "-q", "-m", "bump 205"])
      git(req205.elsewhere, ["push", "-q", "origin", "main"])
    }
    return reqServer.spawnGit(cmd, args, opts)
  }
  const req205Out = await runPushWorker({ root: req205.desk, env: process.env, clock: instantClock, publicationClock: reqServer.clock, debounceMs: 0, spawnGit: req205Spawn, fileProblem() {} })
  assert.equal(req205Out.result, "ok")
  assert.equal(bumped205, true)
  assert.deepEqual(readPendingIsolations({ root: req205.desk, env: process.env }), [])
})
