// discover.test.js — fixture desk with mixed content; assert enumeration +
// skip rules + classification.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import * as os from "node:os"
import { promises as fs } from "node:fs"
import matter from "gray-matter"

import { discover, classify, isIndexable, listFiles, normalizeDate, readablePath } from "../../../../../plugins/desk/mcp/src/indexer/discover.js"
import { mkTempRoot } from "../_temp_roots.js"

async function buildFixture() {
  const root = await mkTempRoot("desk-discover-")

  async function w(rel, body) {
    const abs = path.join(root, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, body, "utf8")
  }

  // Indexable shapes.
  await w(
    "trackA/task-1/task.md",
    "---\nstatus: processing\nschema_version: 1\ncreated: 2026-05-01\n---\n# Task 1\n\nbody",
  )
  await w("trackA/task-1/planning.md", "# Planning")
  await w("trackA/task-1/doing.md", "# Doing")
  await w("trackA/task-1/feedback.md", "# Feedback")
  await w("trackB/task-2/task.md", "---\nstatus: done\n---\n# Task 2")
  await w("_meta/friction.md", "# Friction")
  await w("_meta/tips/some-topic.md", "# Tip")
  await w("trackA/_friction/2026-05-01-flaky.md", "# Friction local")

  // Skips.
  await w("trackA/_archive/old-task/task.md", "should be ignored")
  await w("node_modules/foo/task.md", "ignored")
  await w(".state/leftover.md", "ignored")
  await w("trackA/task-1/notes.md", "# Notes inside the task folder")
  await w("trackA/task-1/notes.txt", "ignored — not markdown")
  await w("trackA/task-1/task.md.bak", "ignored bak")
  try {
    await fs.symlink("trackA/task-1/task.md", path.join(root, "task-link.md"))
  } catch {
    // Some filesystems disallow symlinks; the rest of the fixture remains valid.
  }

  return root
}

test("discover picks up only the indexable shapes", async () => {
  const root = await buildFixture()
  const docs = await discover(root)
  const paths = docs.map((d) => d.path).sort()

  // 1.1: _archive content is included; per-tool search defaults scope it
  // in/out. node_modules/, .state/, .bak files still skipped.
  assert.deepEqual(paths, [
    "_meta/friction.md",
    "_meta/tips/some-topic.md",
    "trackA/_archive/old-task/task.md",
    "trackA/_friction/2026-05-01-flaky.md",
    "trackA/task-1/doing.md",
    "trackA/task-1/feedback.md",
    "trackA/task-1/notes.md",
    "trackA/task-1/planning.md",
    "trackA/task-1/task.md",
    "trackB/task-2/task.md",
  ])
})

test("discover returns an empty list for a missing root", async () => {
  const root = path.join(os.tmpdir(), "desk-discover-missing-root")
  assert.deepEqual(await discover(root), [])
})

test("discover surfaces unexpected directory read errors", async (t) => {
  const root = await buildFixture()
  t.mock.method(fs, "readdir", async () => {
    const err = new Error("blocked")
    err.code = "EACCES"
    throw err
  })

  await assert.rejects(
    discover(root),
    (err) => err.code === "EACCES" && err.message === "blocked",
  )
})

test("discover surfaces an unexpected read error from a folder inside the desk", async (t) => {
  const root = await buildFixture()
  const blocked = path.join(root, "trackA")
  const original = fs.readdir
  let reads = 0
  // The exclusion loader reads every folder first; the walk's own read is the second.
  t.mock.method(fs, "readdir", async (dir, options) => {
    if (dir === blocked && ++reads === 2) {
      const err = new Error("blocked inside")
      err.code = "EACCES"
      throw err
    }
    return original.call(fs, dir, options)
  })

  await assert.rejects(discover(root), (err) => err.code === "EACCES" && err.message === "blocked inside")
  assert.equal(reads, 2)
})

test("discover rejects immediately when startup abort signal is already tripped", async () => {
  const root = await buildFixture()
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(
    discover(root, { signal: controller.signal }),
    (err) => err.name === "AbortError" && err.message === "operation aborted",
  )
})

test("discover propagates aborts tripped while describing a document", async (t) => {
  const root = await buildFixture()
  const controller = new AbortController()
  const readFile = fs.readFile.bind(fs)
  t.mock.method(fs, "readFile", async (...args) => {
    const bytes = await readFile(...args)
    controller.abort()
    return bytes
  })

  await assert.rejects(
    discover(root, { signal: controller.signal }),
    (err) => err.name === "AbortError" && err.message === "operation aborted",
  )
})

test("discover skips documents that become unreadable mid-walk", async (t) => {
  const root = await buildFixture()
  t.mock.method(fs, "readFile", async () => {
    const err = new Error("unreadable")
    err.code = "EACCES"
    throw err
  })

  assert.deepEqual(await discover(root), [])
})

test("discover indexes malformed frontmatter with empty metadata", async () => {
  const root = await mkTempRoot("desk-discover-malformed-")
  await fs.mkdir(path.join(root, "trackA", "bad-task"), { recursive: true })
  await fs.writeFile(
    path.join(root, "trackA", "bad-task", "task.md"),
    "---\n[\n---\nbody after malformed frontmatter",
    "utf8",
  )

  const docs = await discover(root)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].status, null)
  assert.equal(docs[0].schema_version, 0)
  assert.equal(docs[0].body, "---\n[\n---\nbody after malformed frontmatter")
  assert.deepEqual(await discover(root), docs)
  assert.deepEqual(Object.keys(matter.cache), [], "the indexer parses without the cache")
})

test("discover flags _archive docs with is_archived=true", async () => {
  const root = await buildFixture()
  const docs = await discover(root)
  const byPath = Object.fromEntries(docs.map((d) => [d.path, d]))

  // _archive content is flagged
  assert.equal(byPath["trackA/_archive/old-task/task.md"].is_archived, true)

  // Active content is not
  assert.equal(byPath["trackA/task-1/task.md"].is_archived, false)
  assert.equal(byPath["_meta/friction.md"].is_archived, false)
  assert.equal(byPath["trackA/_friction/2026-05-01-flaky.md"].is_archived, false)
})

test("discover classifies each doc correctly + extracts frontmatter", async () => {
  const root = await buildFixture()
  const docs = await discover(root)
  const byPath = Object.fromEntries(docs.map((d) => [d.path, d]))

  assert.equal(byPath["trackA/task-1/task.md"].kind, "task")
  assert.equal(byPath["trackA/task-1/task.md"].track, "trackA")
  assert.equal(byPath["trackA/task-1/task.md"].task_slug, "task-1")
  assert.equal(byPath["trackA/task-1/task.md"].status, "processing")
  assert.equal(byPath["trackA/task-1/task.md"].schema_version, 1)
  assert.equal(byPath["trackA/task-1/task.md"].created_at, "2026-05-01")

  assert.equal(byPath["trackA/task-1/planning.md"].kind, "planning")
  assert.equal(byPath["trackA/task-1/doing.md"].kind, "doing")
  assert.equal(byPath["trackA/task-1/feedback.md"].kind, "feedback")
  assert.equal(byPath["_meta/friction.md"].kind, "friction")
  assert.equal(byPath["_meta/friction.md"].track, null)
  assert.equal(byPath["_meta/tips/some-topic.md"].kind, "lesson")
  assert.equal(byPath["trackA/_friction/2026-05-01-flaky.md"].kind, "friction")
  assert.equal(byPath["trackA/_friction/2026-05-01-flaky.md"].track, "trackA")
})

test("discover returns hash + mtime for dirty-detection", async () => {
  const root = await buildFixture()
  const docs = await discover(root)
  for (const d of docs) {
    assert.equal(typeof d.hash, "string")
    assert.equal(d.hash.length, 64, "expected sha256 hex digest")
    assert.equal(typeof d.mtime, "number")
    assert.ok(d.mtime > 0)
  }
})

test("isIndexable matches the intended set", () => {
  assert.equal(isIndexable("trackA/task-1/task.md"), true)
  assert.equal(isIndexable("trackA/task-1/planning.md"), true)
  assert.equal(isIndexable("trackA/_archive/old-note.md"), true)
  assert.equal(isIndexable("trackA/_archive/old-note.txt"), false)
  assert.equal(isIndexable("_meta/friction.md"), true)
  assert.equal(isIndexable("_meta/friction.txt"), false)
  assert.equal(isIndexable("_meta/tips/x.md"), true)
  assert.equal(isIndexable("tips/x.md"), true)
  assert.equal(isIndexable("trackA/tips/x.md"), true)
  assert.equal(isIndexable("_meta/_friction/foo.md"), true)
  assert.equal(isIndexable("trackA/_friction/foo.md"), true)
  assert.equal(isIndexable("trackA/_friction/foo.txt"), false)
  assert.equal(isIndexable("trackA/notes.md"), true)
  assert.equal(isIndexable("trackA/task-1/random.md"), true)
  assert.equal(isIndexable("trackA/task-1/2026-10-22-iteration/runbook.md"), true)
  assert.equal(isIndexable("trackA/task-1/runbook.txt"), false)
  assert.equal(isIndexable("_meta/notes/x.md"), false)
  // The AGENTS.md files session start prints, where lesson_add records lessons: the desk's and a person's own.
  assert.equal(isIndexable("AGENTS.md"), true)
  assert.equal(isIndexable("desks/ari/AGENTS.md"), true)
  assert.equal(isIndexable("trackA/AGENTS.md"), true)
  // The lessons shelf beside each, where lesson_add moves the lessons AGENTS.md has no room for.
  assert.equal(isIndexable("LESSONS.md"), true)
  assert.equal(isIndexable("desks/ari/LESSONS.md"), true)
  assert.equal(isIndexable("trackA/LESSONS.md"), true)
  // A repository's own top-level files are not notes, but a loose note on a Crew member's desk is.
  assert.equal(isIndexable("README.md"), false)
  assert.equal(isIndexable("desks/ari/reminders.md"), true)
  assert.equal(isIndexable("desks/ari/_scratch/x.md"), false)
  assert.equal(isIndexable(".github/x.md"), false)
})

test("classify calls the AGENTS.md files session start prints instructions", () => {
  for (const rel of ["AGENTS.md", "desks/ari/AGENTS.md"]) assert.deepEqual(classify(rel), { kind: "instructions", track: null, task_slug: null })
  for (const rel of ["LESSONS.md", "desks/ari/LESSONS.md"]) assert.deepEqual(classify(rel), { kind: "lesson", track: null, task_slug: null })
})

test("a track's own card is indexed as kind track, in a track with no tasks too", () => {
  for (const rel of ["errands/track.md", "desks/ari/errands/track.md"]) {
    assert.equal(isIndexable(rel), true)
    assert.deepEqual(classify(rel), { kind: "track", track: "errands", task_slug: null })
  }
  assert.equal(classify("_archive/track.md").kind, "archive")
  assert.equal(classify("_meta/track.md").kind, "other")
  assert.equal(classify("errands/buy-milk/track.md").kind, "task-file")
})

test("classify is purely path-driven", () => {
  assert.deepEqual(classify("trackA/slug/task.md"), {
    kind: "task",
    track: "trackA",
    task_slug: "slug",
  })
  assert.deepEqual(classify("_meta/friction.md"), {
    kind: "friction",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("_meta/tips/topic.md"), {
    kind: "lesson",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("_meta/friction.md"), {
    kind: "friction",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("_meta/_friction/2026-12-22-slow.0123abcd.md"), {
    kind: "friction",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/_friction/local.md"), {
    kind: "friction",
    track: "trackA",
    task_slug: null,
  })
  assert.deepEqual(classify("_shared/landscape/glossary.md"), {
    kind: "shared",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("task.md"), {
    kind: "task",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/_archive/2026-01-planning-old.md"), {
    kind: "planning",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/_archive/doing-old.md"), {
    kind: "doing",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/_archive/feedback-old.md"), {
    kind: "feedback",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/_archive/old-note.md"), {
    kind: "archive",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("misc/notes.md"), {
    kind: "other",
    track: null,
    task_slug: null,
  })
  assert.deepEqual(classify("trackA/task-1/2026-10-22-iteration/runbook.md"), { kind: "task-file", track: "trackA", task_slug: "task-1" })
  assert.deepEqual(classify("trackA/_planning/2026-10-09-plan.md"), { kind: "task-file", track: "trackA", task_slug: null })
})

test("normalizeDate preserves strings and normalizes Date or scalar values", () => {
  assert.equal(normalizeDate(null), null)
  assert.equal(normalizeDate(new Date("2026-06-15T00:00:00.000Z")), "2026-06-15")
  assert.equal(
    normalizeDate(new Date("2026-06-15T12:34:56.000Z")),
    "2026-06-15T12:34:56.000Z",
  )
  assert.equal(normalizeDate("already-text"), "already-text")
  assert.equal(normalizeDate(123), "123")
})

test("a merged duplicate's card is indexed as merged-task, never as a task", async () => {
  const root = await mkTempRoot("desk-discover-merged-")
  const rel = path.posix.join("trackA", "keep-task", "_iterations", "2026-09-01-dup-task", "merged-task.md")
  await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), "---\nstatus: processing\nmerged_into: keep-task\n---\n# The duplicate's goal\n", "utf8")

  assert.equal(isIndexable(rel), true)
  assert.deepEqual(classify(rel), { kind: "merged-task", track: "trackA", task_slug: "2026-09-01-dup-task" })
  const docs = await discover(root)
  assert.deepEqual(docs.map((d) => [d.path, d.kind]), [[rel, "merged-task"]])
  assert.ok(!docs.some((d) => d.kind === "task"))
})

test("looking at one file opens only the folders above it, and still obeys their .gitignore files", async (t) => {
  const root = await mkTempRoot("desk-one-file-")
  for (const [rel, body] of [
    ["work/plan/task.md", "# Plan"], ["work/plan/private.md", "# Private"], ["work/plan/.gitignore", "private.md\n"],
    ["work/other/deep/task.md", "# Other"], ["_archive/old/task.md", "# Old"],
  ]) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  const opened = []
  const readdir = fs.readdir
  t.mock.method(fs, "readdir", (dir, options) => {
    opened.push(path.relative(root, dir).split(path.sep).join("/"))
    return readdir(dir, options)
  })
  const files = await listFiles(root, { changed: ["work/plan/task.md", "work/plan/private.md"] })
  assert.deepEqual(files.map((file) => file.path), ["work/plan/task.md"])
  assert.deepEqual(opened.splice(0), ["", "work", "work/plan"])
  assert.equal(await readablePath(root, "work/plan/task.md", {}), true)
  assert.equal(await readablePath(root, "work/plan/private.md", {}), false)
  assert.ok(!opened.some((dir) => dir.startsWith("_archive") || dir === "work/other"), String(opened))
})

test("active reads prune other members and archives before looking for ignore rules", async () => {
  const root = await mkTempRoot("desk-active-person-")
  const card = "desks/ann/work/plan/task.md"
  const excluded = ["desks/ann/work/_archive/old", "desks/ben/work/plan"]
  await fs.mkdir(path.dirname(path.join(root, card)), { recursive: true })
  await fs.writeFile(path.join(root, card), "# Plan")
  // Entering either folder to read its rules would fail the search.
  for (const dir of excluded) await fs.mkdir(path.join(root, dir, ".gitignore"), { recursive: true })
  for (const changed of [null, [card, ...excluded.map((dir) => `${dir}/task.md`)]]) {
    const files = await listFiles(root, { activeOnly: true, person: "ann", changed })
    assert.deepEqual(files.map((file) => file.path), [card])
  }
})
