// desk_save is Desk's commit path, so the desk's pre-commit hook trusts it; it must therefore never commit a task card (round 12).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTreeSync } from "../_remove_tree.js"

function initGit(root) {
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) {
    assert.equal(spawnSync("git", args, { cwd: root, encoding: "utf8" }).status, 0)
  }
}

test("desk_save refuses a live task card path, and still takes a card's other files", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-save-card-")))
  try {
    mkdirSync(path.join(root, "t", "s"), { recursive: true })
    writeFileSync(path.join(root, "t", "s", "task.md"), "x")
    await assert.rejects(desk_save({ deskRoot: root, input: { paths: ["t/s/task.md"], message: "m" }, spawnGit: () => assert.fail("no git call") }), /remove t\/s\/task\.md from .paths. and write the task card with task_update/u)
    await assert.rejects(desk_save({ deskRoot: root, input: { paths: ["./t/s/TASK.md"], message: "m" } }), /write the task card with task_update/u)
    const calls = []
    const result = await desk_save({ deskRoot: root, input: { paths: ["t/s/notes.md"], message: "m" }, spawnGit: (...args) => (calls.push(args), { status: 1, stdout: "", stderr: "" }) })
    assert.equal(result.status, "nothing_to_commit")
    assert.ok(calls.length > 0, "a non-card path goes on to git")
  } finally {
    removeTreeSync(root)
  }
})

test("desk_save refuses directory and glob paths when they cover a dirty, untracked, or staged live task card (#2680)", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-save-dir-card-")))
  try {
    initGit(root)
    mkdirSync(path.join(root, "t", "s"), { recursive: true })
    writeFileSync(path.join(root, "t", "s", "task.md"), "---\ntitle: T\nstatus: processing\n---\n\nbody\n")
    writeFileSync(path.join(root, "t", "s", "notes.md"), "seed\n")

    // Untracked live task card under directory path is refused before staging anything.
    await assert.rejects(
      desk_save({ deskRoot: root, input: { paths: ["t/s"], message: "sweep" }, schedulePush: () => {} }),
      /Pass only non-card file paths.*t\/s\/task\.md/u,
    )
    assert.equal(spawnSync("git", ["-C", root, "diff", "--cached", "--name-only"], { encoding: "utf8" }).stdout, "")

    // Commit baseline cleanly, then make an out-of-band status: done edit without evidence.
    assert.equal(spawnSync("git", ["-C", root, "add", "."], { encoding: "utf8" }).status, 0)
    assert.equal(spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"], { encoding: "utf8" }).status, 0)
    writeFileSync(path.join(root, "t", "s", "task.md"), "---\ntitle: T\nstatus: done\n---\n\nbody\n")
    await assert.rejects(
      desk_save({ deskRoot: root, input: { paths: ["."], message: "sweep root" }, schedulePush: () => {} }),
      /Pass only non-card file paths.*t\/s\/task\.md/u,
    )
    await assert.rejects(
      desk_save({ deskRoot: root, input: { paths: ["t/s/*"], message: "sweep glob" }, schedulePush: () => {} }),
      /Pass only non-card file paths.*t\/s\/task\.md/u,
    )

    // Already-staged edit to a live card under a listed folder is also refused.
    assert.equal(spawnSync("git", ["-C", root, "add", "--", "t/s/task.md"], { encoding: "utf8" }).status, 0)
    await assert.rejects(
      desk_save({ deskRoot: root, input: { paths: ["t"], message: "staged card" }, schedulePush: () => {} }),
      /Pass only non-card file paths.*t\/s\/task\.md/u,
    )

    // Restore card and edit only notes.md: directory save now succeeds cleanly (both unstaged and pre-staged non-card).
    assert.equal(spawnSync("git", ["-C", root, "reset", "-q", "HEAD", "--", "t/s/task.md"], { encoding: "utf8" }).status, 0)
    assert.equal(spawnSync("git", ["-C", root, "checkout", "--", "t/s/task.md"], { encoding: "utf8" }).status, 0)
    writeFileSync(path.join(root, "t", "s", "notes.md"), "updated notes\n")
    const ok = await desk_save({ deskRoot: root, input: { paths: ["t/s"], message: "save notes" }, schedulePush: () => {} })
    assert.equal(ok.status, "committed")
    writeFileSync(path.join(root, "t", "s", "notes.md"), "staged notes\n")
    assert.equal(spawnSync("git", ["-C", root, "add", "--", "t/s/notes.md"], { encoding: "utf8" }).status, 0)
    const okStaged = await desk_save({ deskRoot: root, input: { paths: ["t/s"], message: "save staged notes" }, schedulePush: () => {} })
    assert.equal(okStaged.status, "committed")

    // Staged deletion of a live card (D) under a directory path passes findCoveredLiveCard.
    assert.equal(spawnSync("git", ["-C", root, "rm", "-q", "--", "t/s/task.md"], { encoding: "utf8" }).status, 0)
    const deleted = await desk_save({ deskRoot: root, input: { paths: ["t/s"], message: "delete card" }, schedulePush: () => {} })
    assert.equal(deleted.status, "committed")

    // Failing diff/staged probes inside findCoveredLiveCard degrade cleanly to downstream checks.
    const failingDiff = (cmd, args, opts) => (args.includes("--name-only") || args.includes("-M") ? { status: 1, stdout: "", stderr: "err" } : spawnSync(cmd, args, opts))
    const failed = await desk_save({ deskRoot: root, input: { paths: ["t/s"], message: "fail probe" }, spawnGit: failingDiff, schedulePush: () => {} })
    assert.equal(failed.status, "nothing_to_commit")
  } finally {
    removeTreeSync(root)
  }
})
