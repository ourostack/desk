// Optimistic revision conflict checks (expected_hash / expected_mtime) on task_update and desk_save.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import {
  assertExpectedRevision,
  fileRevision,
  parseExpectedRevision,
} from "../../../../../plugins/desk/mcp/src/util/revision.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { mkTempDeskRoot, readFront } from "../tools/_helpers.js"

function initGit(root) {
  for (const args of [["init", "-q"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"]]) {
    const res = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(res.status, 0, res.stderr)
  }
}

test("parseExpectedRevision and assertExpectedRevision validate shapes and detect mismatches", async () => {
  const root = await mkTempDeskRoot()
  const file = path.join(root, "sample.md")
  assert.equal(await fileRevision(file), null)

  await fs.writeFile(file, "hello world\n", "utf8")
  const rev = await fileRevision(file)
  assert.match(rev.hash, /^[0-9a-f]{64}$/u)
  assert.equal(typeof rev.mtime_ms, "number")

  // Prefix hash and matching mtime pass.
  const okExpected = parseExpectedRevision({ tool: "task_update", expectedHash: rev.hash.slice(0, 12).toUpperCase(), expectedMtime: rev.mtime_ms })
  assertExpectedRevision({ tool: "task_update", target: "sample.md", expected: okExpected, actual: rev })

  // Invalid inputs reject with stable codes.
  assert.throws(
    () => parseExpectedRevision({ tool: "task_update", expectedHash: "not-hex!" }),
    (err) => err.code === "invalid_expected_hash",
  )
  assert.throws(
    () => parseExpectedRevision({ tool: "desk_save", expectedMtime: -5 }),
    (err) => err.code === "invalid_expected_mtime",
  )

  // Missing file rejects with revision conflict (hash, mtime, and both), and empty expectation is a no-op.
  assertExpectedRevision({ tool: "desk_save", target: "any.md", expected: { hash: undefined, mtime_ms: undefined }, actual: null })
  assert.throws(
    () => assertExpectedRevision({ tool: "desk_save", target: "missing.md", expected: { hash: "deadbeef", mtime_ms: undefined }, actual: null }),
    (err) => err.code === "revision_conflict",
  )
  assert.throws(
    () => assertExpectedRevision({ tool: "desk_save", target: "missing.md", expected: { hash: undefined, mtime_ms: 12345 }, actual: null }),
    (err) => err.code === "revision_conflict",
  )
  assert.throws(
    () => assertExpectedRevision({ tool: "desk_save", target: "missing.md", expected: { hash: "deadbeef", mtime_ms: 12345 }, actual: null }),
    (err) => err.code === "revision_conflict",
  )
  // Non-ENOENT filesystem errors (such as passing a directory) rethrow.
  await assert.rejects(() => fileRevision(root), (err) => err.code === "EISDIR")
})

test("task_update honors expected_hash and expected_mtime and fails loudly on concurrent edits", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "interop", slug: "rev-guard", title: "Revision guard" },
  })
  const cardPath = path.join(root, "interop", "rev-guard", "task.md")
  const rev1 = await fileRevision(cardPath)

  // Matching expected_hash and expected_mtime succeed.
  const ok = await task_update({
    deskRoot: root,
    input: {
      track: "interop",
      slug: "rev-guard",
      status: "processing",
      expected_hash: rev1.hash,
      expected_mtime: rev1.mtime_ms,
    },
  })
  assert.equal(ok.status, "updated")

  // Reusing the stale hash fails loudly without overwriting the card.
  await assert.rejects(
    () => task_update({
      deskRoot: root,
      input: {
        track: "interop",
        slug: "rev-guard",
        status: "blocked",
        expected_hash: rev1.hash,
      },
    }),
    (err) => err.code === "revision_conflict" && /Read /u.test(err.message),
  )

  // Stale expected_mtime also fails loudly.
  await assert.rejects(
    () => task_update({
      deskRoot: root,
      input: {
        track: "interop",
        slug: "rev-guard",
        status: "blocked",
        expected_mtime: rev1.mtime_ms - 5000,
      },
    }),
    (err) => err.code === "revision_conflict",
  )

  const after = await readFront(cardPath)
  assert.equal(after.data.status, "processing")
})

test("desk_save honors top-level and per-file expected_hash/expected_mtime and refuses partial writes on conflict", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const docA = path.join(root, "notes", "a.md")
  const docB = path.join(root, "notes", "b.md")
  await fs.mkdir(path.dirname(docA), { recursive: true })
  await fs.writeFile(docA, "v1\n", "utf8")
  await fs.writeFile(docB, "b1\n", "utf8")
  const revA = await fileRevision(docA)
  const revB = await fileRevision(docB)

  // Top-level expected_hash with a single file succeeds.
  const saved = await desk_save({
    deskRoot: root,
    input: {
      files: [{ path: "notes/a.md", content: "v2\n" }],
      expected_hash: revA.hash,
      expected_mtime: revA.mtime_ms,
      message: "update a",
    },
  })
  assert.equal(saved.status, "committed")
  assert.equal(await fs.readFile(docA, "utf8"), "v2\n")

  // Top-level expected_hash with multiple targets is refused cleanly.
  await assert.rejects(
    () => desk_save({
      deskRoot: root,
      input: {
        paths: ["notes/a.md", "notes/b.md"],
        expected_hash: revA.hash,
        message: "bad multi",
      },
    }),
    (err) => err.code === "desk_save_expected_revision_single_path",
  )

  // Per-file conflict refuses the ENTIRE call before writing any file.
  await assert.rejects(
    () => desk_save({
      deskRoot: root,
      input: {
        files: [
          { path: "notes/b.md", content: "b2\n", expected_hash: revB.hash },
          { path: "notes/a.md", content: "v3\n", expected_hash: revA.hash }, // stale!
        ],
        message: "atomic check",
      },
    }),
    (err) => err.code === "revision_conflict",
  )
  assert.equal(await fs.readFile(docB, "utf8"), "b1\n", "first file must remain untouched when second entry conflicts")
  assert.equal(await fs.readFile(docA, "utf8"), "v2\n")

  // Per-file expected_mtime alone succeeds when current.
  const mtimeOnly = await desk_save({
    deskRoot: root,
    input: {
      files: [{ path: "notes/b.md", content: "b2\n", expected_mtime: revB.mtime_ms }],
      message: "update b with mtime",
    },
  })
  assert.equal(mtimeOnly.status, "committed")
  assert.equal(await fs.readFile(docB, "utf8"), "b2\n")
})
