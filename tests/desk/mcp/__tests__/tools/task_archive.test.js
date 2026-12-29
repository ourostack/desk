// task_archive — happy path moves dir, bumps status to done (given
// evidence) or cancelled (given outcome: "cancelled"), idempotent on
// already-archived; refuses if neither source nor archive exists, and
// refuses to bump a non-terminal task to done without evidence (the
// invented-completion finding: see the "Evidence/outcome gate" section).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import fsSync, { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import {
  task_create,
  task_archive,
  task_update,
} from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { FINISHED_NEXT_STEP, REOPENED_NEXT_STEP, finishNextStep } from "../../../../../plugins/desk/mcp/src/tools/task-body.js"
import { taskSignoff } from "../../../../../plugins/desk/mcp/src/tools/task-signoff.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { writeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { clean, gapped, mkTempDeskRoot, readFront, exists } from "./_helpers.js"
import { beforeLanding } from "../_index_commit_seam.js"

const DONE_EVIDENCE = { kind: "pr", ref: "https://github.com/example-org/example-repo/pull/1" }

function initGit(root) {
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  run(["init", "-q"])
  run(["config", "user.email", "test@example.com"])
  run(["config", "user.name", "Test"])
}

function gitStatus(root) {
  const result = spawnSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function lastCommitMessage(root) {
  const result = spawnSync("git", ["-C", root, "log", "-1", "--format=%s"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

// `--no-renames` keeps this deterministic across git versions and content
// sizes: without it, whether `git show` reports a moved-and-edited task.md
// as one collapsed rename or as a separate delete + add depends on git's
// own content-similarity heuristic, which an archive bump's own byte count
// (an added `evidence:` block, say) can tip either way on a small fixture
// card. The move always touches exactly the old and new paths regardless;
// this only fixes how git's own report of that renders.
function lastCommitFiles(root) {
  const result = spawnSync("git", ["-C", root, "show", "--stat", "--format=", "--name-only", "--no-renames", "HEAD"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split("\n").filter(Boolean).sort()
}

test("task_archive refuses a non-UTF-8 task before moving it to patch its status", async () => {
  const root = await mkTempDeskRoot()
  const input = { track: "t", slug: "book-flights" }
  await task_create({ deskRoot: root, input: { ...input, title: "Some task" } })
  const file = path.join(root, "t", "book-flights", "task.md")
  await fs.appendFile(file, Buffer.from([0xe9]))
  const before = await fs.readFile(file)
  await assert.rejects(task_archive({ deskRoot: root, input: { ...input, outcome: "cancelled" } }), /task\.md.*UTF-8/u)
  assert.deepEqual(await fs.readFile(file), before)
  assert.equal(await exists(path.join(root, "t", "_archive", "book-flights")), false)
})

test("task_archive moves the dir into _archive/ and marks status=done", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "Some task" },
  })
  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE },
  })
  assert.equal(result.status, "archived")

  const srcExists = await exists(path.join(root, "t", "book-flights"))
  assert.equal(srcExists, false, "source dir should be gone")
  const archived = path.join(root, "t", "_archive", "book-flights", "task.md")
  assert.ok(await exists(archived), "archived task.md should exist")

  const { data } = await readFront(archived)
  assert.equal(data.status, "done")
  assert.equal(data.evidence.kind, DONE_EVIDENCE.kind)
  assert.equal(data.evidence.ref, DONE_EVIDENCE.ref)
  assert.equal(data.evidence.recorded_at, data.updated)
})

test("task_archive preserves an already-terminal status", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: {
      track: "t",
      slug: "book-flights",
      title: "Done already",
      status: "cancelled",
    },
  })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights" } })
  const { data } = await readFront(
    path.join(root, "t", "_archive", "book-flights", "task.md"),
  )
  assert.equal(data.status, "cancelled", "terminal status preserved")
})

test("task_archive is idempotent when source already archived", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T" },
  })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE } })
  const second = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights" },
  })
  assert.equal(second.status, "already_archived")
  assert.equal(
    second.path,
    path.posix.join("t", "_archive", "book-flights", "task.md"),
  )
})

test("task_archive throws when neither source nor archive exists", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    () =>
      task_archive({
        deskRoot: root,
        input: { track: "ghost", slug: "phantom" },
      }),
    /does not exist/,
  )
})

test("task_archive refuses an existing archive destination while the source exists", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T" },
  })
  await fs.mkdir(path.join(root, "t", "_archive", "book-flights"), { recursive: true })

  await assert.rejects(
    task_archive({
      deskRoot: root,
      input: { track: "t", slug: "book-flights" },
    }),
    /archive destination already exists/i,
  )
})

test("task_archive requires both task identifiers", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    task_archive({ deskRoot: root }),
    /track.*slug.*required/,
  )
  await assert.rejects(
    task_archive({ deskRoot: root, input: { slug: "book-flights" } }),
    /track.*slug.*required/,
  )
  await assert.rejects(
    task_archive({ deskRoot: root, input: { track: "t" } }),
    /track.*slug.*required/,
  )
})

test("task_archive moves a task directory even when its task card is absent", async () => {
  const root = await mkTempDeskRoot()
  await fs.mkdir(path.join(root, "t", "s"), { recursive: true })

  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "s" },
  })

  assert.equal(result.status, "archived")
  assert.equal(await exists(path.join(root, "t", "s")), false)
  assert.equal(await exists(path.join(root, "t", "_archive", "s")), true)
})

test("task_archive creates _archive/ dir if missing", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "fresh", slug: "task-one", title: "T" },
  })
  // No _archive dir exists yet — the tool must create it.
  await task_archive({
    deskRoot: root,
    input: { track: "fresh", slug: "task-one", evidence: DONE_EVIDENCE },
  })
  const stat = await fs.stat(path.join(root, "fresh", "_archive"))
  assert.ok(stat.isDirectory())
})

test("task_archive's status bump preserves every other frontmatter byte untouched: a date-only value, a long single-line scalar, quoted and unquoted values, and a note: | block", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "byte-preserve", title: "Byte preserve" },
  })
  const filePath = path.join(root, "t", "byte-preserve", "task.md")
  const handWritten = [
    "---",
    "schema_version: 1",
    "title: Byte preserve",
    "track: t",
    "status: processing",
    "created: 2026-05-26",
    "requester: \"ari\"",
    "reviewer: ari",
    "purpose: A long single-line scalar describing the task in one uninterrupted run of prose, with no wrapping at all.",
    "note: |",
    "  first literal line",
    "  second literal line",
    "updated: \"2026-09-20T10:00:00Z\"",
    "---",
    "",
    "# Byte preserve",
    "",
    "Body text.",
    "",
  ].join("\n")
  await fs.writeFile(filePath, handWritten, "utf8")

  await task_archive({ deskRoot: root, input: { track: "t", slug: "byte-preserve", evidence: DONE_EVIDENCE } })

  const archivedPath = path.join(root, "t", "_archive", "byte-preserve", "task.md")
  const raw = await fs.readFile(archivedPath, "utf8")
  assert.match(raw, /\nstatus: done\n/u, "status is bumped to done")
  assert.doesNotMatch(raw, /updated: "2026-09-20T10:00:00Z"/u, "updated is refreshed")
  assert.match(raw, /\ncreated: 2026-05-26\n/u, "the date-only created value is untouched")
  assert.match(raw, /\nrequester: "ari"\n/u, "the quoted requester value is untouched")
  assert.match(raw, /\nreviewer: ari\n/u, "the unquoted reviewer value is untouched")
  assert.match(
    raw,
    /\npurpose: A long single-line scalar describing the task in one uninterrupted run of prose, with no wrapping at all\.\n/u,
    "the long single-line purpose scalar is untouched",
  )
  assert.match(raw, /\nnote: \|\n {2}first literal line\n {2}second literal line\n/u, "the note: | block is untouched")
})

// ── M4-6 Part 2: stage + commit ─────────────────────────────────────────────

test("task_archive stages and commits exactly the moved paths", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE }, schedulePush: () => {} })

  assert.equal(result.status, "archived")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "task_archive: t/book-flights")
  assert.deepEqual(
    lastCommitFiles(root),
    [path.posix.join("t", "_archive", "book-flights", "task.md"), path.posix.join("t", "book-flights", "task.md")].sort(),
  )
})

test("task_archive moves a tracked file a .gitignore pattern matches, as `git mv` does, in one commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "logs", title: "Logs" }, schedulePush: () => {} })
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  await fs.writeFile(path.join(root, "t", "logs", "run.log"), "tracked before the ignore rule\n")
  await fs.writeFile(path.join(root, ".gitignore"), "*.log\n")
  git("add", "-f", "--", ".gitignore", "t/logs/run.log")
  git("commit", "-q", "-m", "seed")

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "logs", outcome: "cancelled" }, schedulePush: () => {} })

  assert.equal(result.status, "archived")
  assert.equal(gitStatus(root), "")
  assert.deepEqual(lastCommitFiles(root), ["t/_archive/logs/run.log", "t/_archive/logs/task.md", "t/logs/run.log", "t/logs/task.md"])
})

test("task_archive of a big folder hashes only the card it rewrites, so its Git work does not grow with the folder", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "big", title: "Big" }, schedulePush: () => {} })
  await fs.mkdir(path.join(root, "t", "big", "data"))
  for (let i = 0; i < 40; i++) await fs.writeFile(path.join(root, "t", "big", "data", `f${i}.txt`), `file ${i}\n`)
  spawnSync("git", ["-C", root, "add", "-A"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"])
  const calls = []
  // Not the real spawnSync, so every Git command really runs and is counted.
  const spawnGit = (cmd, args, options) => { calls.push(args[2]); return spawnSync(cmd, args, options) }

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "big", outcome: "cancelled" }, spawnGit, schedulePush: () => {} })

  assert.equal(result.status, "archived")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitFiles(root).length, 82)
  assert.ok(calls.filter((name) => name === "hash-object").length <= 2, `hash-object ran ${calls.filter((name) => name === "hash-object").length} times`)
  assert.equal(calls.filter((name) => name === "add").length, 0, "no git add: one index update moves the folder")
})

test("task_archive archives a task whose screenshot a sparse checkout leaves out (a hosted desk), commits it at the archive path and leaves it out again", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })
  await fs.mkdir(path.join(root, "t", "book-flights", "evidence"))
  await fs.writeFile(path.join(root, "t", "book-flights", "evidence", "shot.png"), "png")
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  git("add", "--", "t/book-flights/evidence/shot.png")
  git("commit", "-q", "-m", "evidence")
  assert.equal(git("sparse-checkout", "set", "--no-cone", "/*", "!*.png").status, 0)
  assert.equal(await exists(path.join(root, "t", "book-flights", "evidence", "shot.png")), false)

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE }, schedulePush: () => {} })

  assert.equal(result.status, "archived")
  assert.equal(result.commit, undefined)
  assert.deepEqual(git("ls-tree", "-r", "--name-only", "HEAD").stdout.split("\n").filter((file) => file.endsWith(".png")), ["t/_archive/book-flights/evidence/shot.png"])
  assert.equal(await exists(path.join(root, "t", "_archive", "book-flights", "evidence", "shot.png")), false, "the screenshot is left out again")
  assert.equal(gitStatus(root), "")
})

test("task_archive finishes on retry an archive left pending on a sparse checkout, its left-out screenshot included", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "shot-task", title: "T", status: "cancelled" }, schedulePush: () => {} })
  await fs.mkdir(path.join(root, "t", "shot-task", "evidence"))
  await fs.writeFile(path.join(root, "t", "shot-task", "evidence", "shot.png"), "png")
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  git("add", "-A")
  git("commit", "-q", "-m", "seed")
  git("sparse-checkout", "set", "--no-cone", "/*", "!*.png")
  const hooks = path.join(root, ".git", "hooks")
  await fs.mkdir(hooks, { recursive: true })
  await fs.writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })

  const first = await task_archive({ deskRoot: root, input: { track: "t", slug: "shot-task" }, schedulePush: () => {} })
  assert.equal(first.status, "archive_pending")
  await fs.rename(path.join(hooks, "pre-commit"), path.join(hooks, "pre-commit.off"))
  const retry = await task_archive({ deskRoot: root, input: { track: "t", slug: "shot-task" }, schedulePush: () => {} })

  assert.equal(retry.status, "archived")
  assert.deepEqual(git("ls-tree", "-r", "--name-only", "HEAD").stdout.split("\n").filter((file) => file.endsWith(".png")), ["t/_archive/shot-task/evidence/shot.png"])
  assert.equal(git("sparse-checkout", "list").stdout, "/*\n!*.png\n", "the patterns are back as they were")
})

test("task_archive calls schedulePush exactly once with { root: deskRoot } on a successful commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })

  const calls = []
  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE },
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "archived")
  assert.deepEqual(calls, [{ root }], "schedulePush is called exactly once, with the desk root")
})

test("task_archive commits only its own paths, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })

  // Simulates another process staging an unrelated path in the window
  // between task_archive's move and its own stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE }, schedulePush: () => {} })

  assert.equal(result.commit, undefined, "task_archive's own commit succeeded")
  assert.deepEqual(
    lastCommitFiles(root),
    [path.posix.join("t", "_archive", "book-flights", "task.md"), path.posix.join("t", "book-flights", "task.md")].sort(),
  )
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

test("task_archive reports a commit failure without losing the move", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })
  // The archive commits from a temporary index, refused here before it lands: its pre-commit step (#632 commits without `git commit`).
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit") || beforeLanding(args)) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }

  const calls = []
  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE },
    spawnGit,
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "archive_pending", "the retained move is not reported as published")
  assert.equal(result.path, "t/_archive/book-flights/task.md")
  assert.equal(result.publication.status, "pending")
  assert.ok(await exists(path.join(root, "t", "_archive", "book-flights", "task.md")))
  assert.deepEqual(result.commit, { status: "failed", reason: "nothing was committed: the repository's pre-commit hook refused the commit: commit boom" })
  assert.equal(calls.length, 0, "schedulePush is never called when the commit fails")
})

test("task_archive reports a staging failure without losing the move", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("--index-info")) return { status: 1, stdout: "", stderr: "add boom" }
    return spawnSync(cmd, args, opts)
  }

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE }, spawnGit })

  assert.equal(result.status, "archive_pending", "the retained move is not reported as published")
  assert.equal(result.path, "t/_archive/book-flights/task.md")
  assert.equal(result.publication.status, "pending")
  assert.deepEqual(result.commit, { status: "failed", reason: "add boom" }, "a stage failure is reported, not swallowed as a silent success")
  assert.ok(await exists(path.join(root, "t", "_archive", "book-flights", "task.md")))
})

test("task_archive skips staging and committing silently on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" } })
  const calls = []
  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE },
    schedulePush: (opts) => calls.push(opts),
  })
  assert.equal(result.status, "archived")
  assert.equal(result.commit, undefined)
  assert.equal(calls.length, 0, "schedulePush is never called on a non-Git desk")
})

test("already_archived stages and commits nothing", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "Some task" }, schedulePush: () => {} })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", evidence: DONE_EVIDENCE }, schedulePush: () => {} })

  const before = lastCommitMessage(root)
  const calls = []
  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights" },
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "already_archived")
  assert.equal(result.commit, undefined)
  assert.equal(lastCommitMessage(root), before, "nothing changed, so nothing was committed")
  assert.equal(gitStatus(root), "")
  assert.equal(calls.length, 0, "schedulePush is never called on the idempotent already_archived path")
})

// ── Evidence and outcome on the archive bump (the invented-completion finding) ──

test("task_archive finishes and archives a task with neither evidence nor outcome, and says no evidence was given and how to bring it back", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })
  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights" } })
  gapped(result, /no evidence was given/u)
  assert.match(result.done_gaps_note, /task_update \{"track":"t","slug":"book-flights","unarchive":true\}/u)
  assert.equal(result.signoff_packet[1], "Delivered: no evidence was given")
  const { data } = await readFront(path.join(root, "t", "_archive", "book-flights", "task.md"))
  assert.deepEqual([data.status, data.evidence_gaps, data.signoff.state], ["done", ["no evidence was given"], "delivered_unsigned"])
})

test("task_archive records evidence given for a card already at done, and leaves an accepted delivery accepted", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "t", slug: "late-proof" }
  const ref = "https://github.com/acme/widgets/pull/3"
  await task_create({ deskRoot: root, input: { ...task, title: "T", status: "processing" } })
  await task_update({ deskRoot: root, input: { ...task, status: "done" } })
  await taskSignoff({ deskRoot: root, input: { ...task, outcome: "accepted" }, schedulePush: () => {} })
  const result = await task_archive({ deskRoot: root, input: { ...task, evidence: { kind: "pr", ref } } })
  assert.deepEqual([result.done_gaps, result.signoff_packet], [undefined, undefined])
  const { data } = await readFront(path.join(root, "t", "_archive", "late-proof", "task.md"))
  assert.deepEqual([data.evidence.ref, data.evidence_gaps, data.flow.deliveries, data.signoff.state], [ref, undefined, 1, "accepted"])
})

test("task_archive refuses an `outcome` other than \"cancelled\", naming the bad value", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })

  await assert.rejects(
    task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights", outcome: "abandoned" } }),
    /task_archive: Omit `outcome`, or pass "cancelled": `outcome`, when given, must be "cancelled" \(got "abandoned"\)/,
  )

  assert.equal(await exists(path.join(root, "t", "book-flights")), true, "the source directory is untouched")
})

test('task_archive accepts `outcome: "cancelled"` for a non-terminal task, archiving it as cancelled with no evidence recorded', async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })

  const result = await task_archive({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", outcome: "cancelled" },
  })
  assert.equal(result.status, "archived")

  const { data } = await readFront(path.join(root, "t", "_archive", "book-flights", "task.md"))
  assert.equal(data.status, "cancelled")
  assert.equal(data.evidence, undefined, "an outcome: cancelled archive records no evidence")
})

test("task_archive archives an already-`done` task with no evidence or outcome, unchanged", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "done" },
  })

  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "book-flights" } })
  assert.equal(result.status, "archived")

  const { data } = await readFront(path.join(root, "t", "_archive", "book-flights", "task.md"))
  assert.equal(data.status, "done")
})

test("task_archive records evidence Desk can't check, and says a person has to, the same as task_update", async () => {
  const root = await mkTempDeskRoot()
  for (const [slug, evidence, pattern] of [
    ["of-no-known-kind", { kind: "vibes", ref: "trust me" }, /can't check this reference, so a person has to/],
    ["not-a-url", { kind: "pr", ref: "not a url" }, /can't check this reference.*For pr, give a PR URL/],
  ]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: "processing" } })
    gapped(await task_archive({ deskRoot: root, input: { track: "t", slug, evidence } }), pattern, slug)
    const { data } = await readFront(path.join(root, "t", "_archive", slug, "task.md"))
    assert.deepEqual([data.status, data.evidence.ref], ["done", evidence.ref])
  }
})

// ── the delivery record and the sign-off packet ─────────────────────────────

test("task_archive that finishes a task marks it delivered_unsigned and answers with the packet", async () => {
  const root = await mkTempDeskRoot()
  const SENTINEL = "SENTINEL-card-body-text"
  await task_create({ deskRoot: root, input: { track: "t", slug: "finish-me", title: "Write the report", body: `${SENTINEL}\n` } })
  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "finish-me", evidence: DONE_EVIDENCE } })
  assert.equal(result.signoff, "delivered_unsigned")
  assert.deepEqual(result.signoff_packet, ["Asked: Write the report", `Delivered: ${DONE_EVIDENCE.ref}`, "Accept or send back?"])
  assert.match(result.signoff_note, /^This task is delivered, not accepted\./)
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  const file = path.join(root, "t", "_archive", "finish-me", "task.md")
  const { data } = await readFront(file)
  assert.deepEqual(data.signoff, { state: "delivered_unsigned", at: null, reason: null })
  assert.equal(data.flow.since, "created")
  assert.equal(data.flow.rev, 1)
  assert.equal(data.flow.deliveries, 1)
  assert.equal(data.flow.delivered_at, data.updated)
  assert.equal(data.flow.first_delivered_at, data.updated)
  assert.equal(data.flow.first_validating_at, data.updated)
  assert.equal(data.evidence.ref, DONE_EVIDENCE.ref)
})

test("task_archive of a legacy card with no flow marks it adopted and keeps a returns list", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "legacy-finish", title: "Unique title legacy-finish" } })
  const file = path.join(root, "t", "legacy-finish", "task.md")
  const card = await readFront(file)
  delete card.data.flow
  card.data.returns = ["processing, 2026-10-05T10:00:00Z, agent_error"]
  await writeMarkdown(file, card.data, card.content)
  await task_archive({ deskRoot: root, input: { track: "t", slug: "legacy-finish", evidence: DONE_EVIDENCE } })
  const { data } = await readFront(path.join(root, "t", "_archive", "legacy-finish", "task.md"))
  assert.equal(data.flow.since, "adopted")
  assert.equal(data.flow.deliveries, 1)
  assert.deepEqual(data.returns, ["processing, 2026-10-05T10:00:00Z, agent_error"])
})

test("task_archive of a task cancelled writes no signoff", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "drop-me", title: "T" } })
  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "drop-me", outcome: "cancelled" } })
  assert.equal(result.signoff, undefined)
  assert.equal(result.signoff_packet, undefined)
  const { data } = await readFront(path.join(root, "t", "_archive", "drop-me", "task.md"))
  assert.equal(data.status, "cancelled")
  assert.equal(data.signoff, undefined)
  assert.equal(data.flow.deliveries, 0)
})

test("task_archive preserves an unsigned delivery packet without adding a delivery or changing its record", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "kept-record", title: "T" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "kept-record", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  const before = (await readFront(path.join(root, "t", "kept-record", "task.md"))).data
  const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "kept-record" } })
  assert.deepEqual(result.signoff_packet, ["Asked: T", `Delivered: ${DONE_EVIDENCE.ref}`, "Accept or send back?"])
  const { data } = await readFront(path.join(root, "t", "_archive", "kept-record", "task.md"))
  assert.deepEqual(data.signoff, before.signoff)
  assert.deepEqual(data.flow, before.flow)
  const again = await task_archive({ deskRoot: root, input: { track: "t", slug: "kept-record" } })
  assert.equal(again.status, "already_archived")
  assert.deepEqual(again.signoff_packet, result.signoff_packet)
  assert.deepEqual((await readFront(path.join(root, "t", "_archive", "kept-record", "task.md"))).data, data)
})

test("archive shows no pending packet for an accepted delivery, and shows what is missing for a card created done", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["accepted", "no-proof"]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: slug === "no-proof" ? "done" : "drafting" } })
    if (slug === "accepted") {
      await task_update({ deskRoot: root, input: { track: "t", slug, status: "done", evidence: DONE_EVIDENCE } })
      const file = path.join(root, "t", slug, "task.md")
      const card = await readFront(file)
      card.data.signoff.state = "accepted"
      await writeMarkdown(file, card.data, card.content)
    }
    const result = await task_archive({ deskRoot: root, input: { track: "t", slug } })
    const packet = slug === "accepted" ? undefined : ["Asked: no-proof", "Delivered: no evidence was given", "Accept or send back?"]
    assert.deepEqual(result.signoff_packet, packet)
    assert.deepEqual((await task_archive({ deskRoot: root, input: { track: "t", slug } })).signoff_packet, packet)
  }
})

test("task_archive with outcome cancelled on a card already done is not a move out of done: the card stays done and keeps its record", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "done-then-cancel", title: "T" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "done-then-cancel", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  const before = await readFront(path.join(root, "t", "done-then-cancel", "task.md"))
  await task_archive({ deskRoot: root, input: { track: "t", slug: "done-then-cancel", outcome: "cancelled" } })
  const { data } = await readFront(path.join(root, "t", "_archive", "done-then-cancel", "task.md"))
  assert.equal(data.status, "done")
  assert.deepEqual(data.signoff, before.data.signoff)
  assert.deepEqual(data.flow, before.data.flow)
  assert.equal(data.returns, undefined)
})

test("task_archive that finishes a card paused after review goes through the same record move as task_update", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "paused-finish", title: "T", status: "validating" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "paused-finish", frontmatter: { status: "paused" }, pause_reason: { operator_words: "Pause this." } } })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "paused-finish", evidence: DONE_EVIDENCE } })
  const { data } = await readFront(path.join(root, "t", "_archive", "paused-finish", "task.md"))
  assert.equal(data.pause_reason, undefined)
  assert.equal(data.flow.reached, "done")
  assert.equal(data.flow.deliveries, 1)
  assert.equal(typeof data.flow.first_validating_at, "string")
  assert.equal(data.returns, undefined)
})

// ── archive, bring back, move back: the same reason rule as task_update ─────

async function archivedValidating(root, slug, { withFlow }) {
  await task_create({ deskRoot: root, input: { track: "t", slug, title: `Unique title ${slug}`, status: "validating" } })
  const file = path.join(root, "t", slug, "task.md")
  if (!withFlow) {
    const card = await readFront(file)
    delete card.data.flow
    await writeMarkdown(file, card.data, card.content)
  }
}
const unarchive = (root, slug) => moveTask({ deskRoot: root, input: { track: "t", slug, unarchive: true } })
const back = (root, slug, extra = {}) => task_update({ deskRoot: root, input: { track: "t", slug, frontmatter: { status: "processing" }, ...extra }, finalize: async () => {} })

for (const withFlow of [true, false]) {
  test(`a validating card (${withFlow ? "with" : "without"} a flow record) cancelled by archive, brought back and moved to processing records one return`, async () => {
    const root = await mkTempDeskRoot()
    const slug = `cancel-back-${withFlow}`
    await archivedValidating(root, slug, { withFlow })
    await task_archive({ deskRoot: root, input: { track: "t", slug, outcome: "cancelled" } })
    assert.equal((await readFront(path.join(root, "t", "_archive", slug, "task.md"))).data.flow.reached, "validating")
    await unarchive(root, slug)
    const file = path.join(root, "t", slug, "task.md")
    const result = await back(root, slug, { return_reason: "changed_ask" })
    assert.equal(result.return_recorded, "cancelled to processing, changed_ask, caught at_review")
    assert.equal((await readFront(file)).data.returns.length, 1)
  })
}

test("a validating card delivered by archive, brought back and moved to processing records one return after delivery", async () => {
  const root = await mkTempDeskRoot()
  await archivedValidating(root, "deliver-back", { withFlow: true })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "deliver-back", evidence: DONE_EVIDENCE } })
  await unarchive(root, "deliver-back")
  const file = path.join(root, "t", "deliver-back", "task.md")
  const result = await back(root, "deliver-back", { return_reason: "new_information" })
  assert.equal(result.return_recorded, "done to processing, new_information, caught after_delivery")
  assert.equal((await readFront(file)).data.returns.length, 1)
})

test("task_archive cancels a hand-damaged card, taking the last status in its record as where it moves from", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "damaged", title: "Damaged" } })
  const file = path.join(root, "t", "damaged", "task.md")
  await task_update({ deskRoot: root, input: { track: "t", slug: "damaged", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  // A hand edit: the status is no longer one of the statuses, and the record says the task reached done.
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^status: done$/mu, "status: weird"))
  assert.equal((await task_archive({ deskRoot: root, input: { track: "t", slug: "damaged", outcome: "cancelled" } })).status, "archived")
  const { data } = await readFront(path.join(root, "t", "_archive", "damaged", "task.md"))
  assert.equal(data.status, "cancelled")
  assert.match(data.returns[0], / done cancelled unknown after_delivery$/u)
})

test("task_archive compares against committed HEAD status so a done written by hand is still checked, on the card's own evidence when the call gives none (#2680)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "uncommitted-done", title: "Uncommitted", status: "processing" }, schedulePush: () => {} })
  const file = path.join(root, "t", "uncommitted-done", "task.md")
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^status: processing$/mu, "status: done"), "utf8")

  // Archiving without evidence or outcome goes ahead and says what is missing, unless the card already names evidence.
  for (const [slug, own] of [["bare-done", ""], ["own-evidence", "\nevidence:\n  kind: pr\n  ref: https://github.com/acme/widgets/pull/1"]]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: "processing" }, schedulePush: () => {} })
    const byHand = path.join(root, "t", slug, "task.md")
    await fs.writeFile(byHand, (await fs.readFile(byHand, "utf8")).replace(/^status: processing$/mu, `status: done${own}`), "utf8")
    const result = await task_archive({ deskRoot: root, input: { track: "t", slug }, schedulePush: () => {} })
    if (own === "") gapped(result, /no evidence was given/)
    else assert.equal(clean(result).signoff_packet[1], "Delivered: https://github.com/acme/widgets/pull/1")
  }

  // Archiving with valid evidence runs the done gate, writes evidence, and archives cleanly.
  const doneRes = await task_archive({ deskRoot: root, input: { track: "t", slug: "uncommitted-done", evidence: DONE_EVIDENCE }, schedulePush: () => {} })
  assert.equal(doneRes.status, "archived")
  const archived = await readFront(path.join(root, "t", "_archive", "uncommitted-done", "task.md"))
  assert.equal(archived.data.status, "done")
  assert.equal(archived.data.evidence.ref, DONE_EVIDENCE.ref)
  assert.equal(archived.data.flow.deliveries, 1)

  // Archiving an untracked status: done card with outcome: "cancelled" clears forged evidence and sets status: cancelled.
  const cancelFile = path.join(root, "t", "cancel-untracked", "task.md")
  await fs.mkdir(path.dirname(cancelFile), { recursive: true })
  await fs.writeFile(cancelFile, "---\nschema_version: 1\ntitle: Cancel me\nstatus: done\nevidence:\n  kind: pr\n  ref: https://github.com/bogus/fake/pull/1\n---\n\nBody\n", "utf8")
  const cancelRes = await task_archive({ deskRoot: root, input: { track: "t", slug: "cancel-untracked", outcome: "cancelled" }, schedulePush: () => {} })
  assert.equal(cancelRes.status, "archived")
  const cancelled = await readFront(path.join(root, "t", "_archive", "cancel-untracked", "task.md"))
  assert.equal(cancelled.data.status, "cancelled")
  assert.equal(cancelled.data.evidence, undefined)

  // A card already committed as legacy status: done at HEAD still archives with no evidence.
  const legacyFile = path.join(root, "t", "legacy-done", "task.md")
  await fs.mkdir(path.dirname(legacyFile), { recursive: true })
  await fs.writeFile(legacyFile, "---\nschema_version: 1\ntitle: Legacy\nstatus: done\n---\n\nBody\n", "utf8")
  spawnSync("git", ["-C", root, "add", "--", "t/legacy-done/task.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed legacy done"], { encoding: "utf8" })
  const legacyRes = await task_archive({ deskRoot: root, input: { track: "t", slug: "legacy-done" }, schedulePush: () => {} })
  assert.equal(legacyRes.status, "archived")
})

test("finishing a card replaces a next step that waited on someone, and the answer hands the old one back", async () => {
  const wait = "Waiting for Alex to accept or send back."
  const card = (root, ...rest) => fs.readFile(path.join(root, "t", ...rest, "task.md"), "utf8")

  // task_update moves it to done.
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "parked", title: "T", body: `Intro\n\n**Next step:** ${wait}` } })
  const updated = await task_update({ deskRoot: root, input: { track: "t", slug: "parked", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  assert.equal(updated.replaced_next_step, wait)
  assert.match(updated.replaced_next_step_note, /create a task for it/u)
  assert.match(await card(root, "parked"), /\*\*Next step:\*\* None\. This task is done and waits on nobody\./u)
  assert.doesNotMatch(await card(root, "parked"), /Waiting for Alex/u)

  // task_archive finishes it.
  await task_create({ deskRoot: root, input: { track: "t", slug: "straight", title: "T", body: `**Next step:** ${wait}` } })
  const archived = await task_archive({ deskRoot: root, input: { track: "t", slug: "straight", evidence: DONE_EVIDENCE } })
  assert.equal(archived.replaced_next_step, wait)
  assert.match(await card(root, "_archive", "straight"), /\*\*Next step:\*\* None\. This task is done and waits on nobody\./u)

  // A next step given in the same call stands, and a card without one gets none.
  await task_create({ deskRoot: root, input: { track: "t", slug: "given", title: "T", body: `**Next step:** ${wait}` } })
  const given = await task_update({ deskRoot: root, input: { track: "t", slug: "given", next_step: "Nothing.", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  assert.equal(given.replaced_next_step, undefined)
  assert.match(await card(root, "given"), /\*\*Next step:\*\* Nothing\./u)
  await task_create({ deskRoot: root, input: { track: "t", slug: "bare", title: "T", body: "Intro" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "bare", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  assert.doesNotMatch(await card(root, "bare"), /Next step/u)

  // A cancelled card keeps its own.
  await task_create({ deskRoot: root, input: { track: "t", slug: "dropped", title: "T", body: `**Next step:** ${wait}` } })
  await task_archive({ deskRoot: root, input: { track: "t", slug: "dropped", outcome: "cancelled" } })
  assert.match(await card(root, "_archive", "dropped"), /Waiting for Alex/u)
})

test("task_update finishing on steps keeps all 15 progress notes immediately after the next step", async () => {
  const deskRoot = await mkTempDeskRoot()
  const card = { track: "t", slug: "count-boxes" }
  const history = Array.from({ length: 15 }, (_, i) => `- 2026-11-${10 + i}: Counted box ${i + 1}.`).join("\n")
  const body = `## Progress log\n\n- 2026-11-01: Started.\n\n**Next step:** Count the boxes.\n${history}\n`
  await task_create({ deskRoot, input: { ...card, title: "Count boxes", body, steps: [{ id: "count", depends_on: [], repo: "—" }] } })
  const wait = "Confirm the total."
  const step = { id: "count", state: "delivered", evidence: "All boxes accounted for." }
  await task_update({ deskRoot, input: { ...card, next_step: wait, step } })
  const file = path.join(deskRoot, "t", "count-boxes", "task.md")
  const before = (await readFront(file)).content
  assert.ok(before.endsWith(`**Next step:** ${wait}\n${history}\n`))

  const result = await task_update({ deskRoot, input: { ...card, status: "done", evidence: { kind: "steps" } } })
  const after = await readFront(file)
  assert.equal(after.data.status, "done")
  assert.equal(after.data.evidence.kind, "steps")
  assert.equal(after.content, before.replace(wait, FINISHED_NEXT_STEP))
  assert.equal(result.replaced_next_step, wait)
})

test("task_archive keeps a note that task_update appended directly below a new next step", async () => {
  const deskRoot = await mkTempDeskRoot()
  const card = { track: "t", slug: "check-order" }
  await task_create({ deskRoot, input: { ...card, title: "Check order", body: "## Progress log\n\n- 2026-11-01: Ordered.\n" } })
  const wait = "Wait for the parcel."
  await task_update({ deskRoot, input: { ...card, next_step: wait, note: "Received the parcel." } })
  const before = (await readFront(path.join(deskRoot, "t", "check-order", "task.md"))).content
  assert.match(before, /\*\*Next step:\*\* Wait for the parcel\.\n- \d{4}-\d\d-\d\d: Received the parcel\./u)

  const result = await task_archive({ deskRoot, input: { ...card, evidence: DONE_EVIDENCE } })
  const after = await readFront(path.join(deskRoot, "t", "_archive", "check-order", "task.md"))
  assert.equal(after.content, before.replace(wait, FINISHED_NEXT_STEP))
  assert.equal(result.replaced_next_step, wait)
})

for (const marker of ["-", "*", "+", "1.", "1)"]) {
  test(`finishing clears a multiline wait and its list up to the first dated ${marker} entry`, () => {
    const wait = `Waiting for Alex\r\nto check:\r\n${marker} the count`
    const history = `${marker} 2026-11-12: Checked it.\r\n  The counts match.\r\n- 2026-11-13: Confirmed.\r\n`
    const finished = `**Next step:** ${FINISHED_NEXT_STEP}\r\n${history}`
    assert.deepEqual(finishNextStep(`**Next step:** ${wait}\r\n${history}`), { body: finished, replaced: `Waiting for Alex to check: ${marker} the count` })
    assert.deepEqual(finishNextStep(finished), { body: finished, replaced: null })
  })
}

test("a finished card loses the list under its next step, keeps a fenced example and CRLF, and a card that was already done is archived unchanged", async () => {
  const body = "```\r\n**Next step:** an example\r\n```\r\n\r\n**Next step:** Waiting for Alex to:\r\n- accept the page\r\n- say so\r\n\r\nAfter"
  const { body: finished, replaced } = finishNextStep(body)
  assert.equal(finished, `\`\`\`\r\n**Next step:** an example\r\n\`\`\`\r\n\r\n**Next step:** ${FINISHED_NEXT_STEP}\r\n\r\nAfter`)
  assert.equal(replaced, "Waiting for Alex to: - accept the page - say so")
  assert.deepEqual(finishNextStep(finished), { body: finished, replaced: null })
  // A card that carries two keeps one finished line, and hands both old steps back.
  const twice = finishNextStep("**Next step:** Ask Alex.\n\nMiddle\n\n**Next step:** Ask Sam.\n")
  assert.equal(twice.body, `**Next step:** ${FINISHED_NEXT_STEP}\n\nMiddle\n\n`)
  assert.equal(twice.replaced, "Ask Alex. Ask Sam.")

  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "older", title: "T", body: "**Next step:** x" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "older", frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  const file = path.join(root, "t", "older", "task.md")
  const before = (await fs.readFile(file, "utf8")).replace(FINISHED_NEXT_STEP, "Waiting for Alex.")
  await fs.writeFile(file, before)
  const archived = await task_archive({ deskRoot: root, input: { track: "t", slug: "older" } })
  assert.equal(archived.replaced_next_step, undefined)
  assert.equal(await fs.readFile(path.join(root, "t", "_archive", "older", "task.md"), "utf8"), before)
})

test("an edit that lands while an archive replaces the next step is kept, and the archive says to call again", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "raced", title: "T", body: "**Next step:** Waiting for Alex." } })
  const file = path.join(root, "t", "_archive", "raced", "task.md")
  let edited = false
  const search = {
    noteChange(changed) {
      if (edited || !changed.endsWith("_archive/raced/task.md")) return
      edited = true
      fsSync.appendFileSync(file, "\nSam's edit.\n")
    },
  }
  await assert.rejects(
    task_archive({ deskRoot: root, input: { track: "t", slug: "raced", evidence: DONE_EVIDENCE }, search }),
    { code: "task_archive_card_changed_during_next_step" },
  )
  assert.equal(edited, true)
  const kept = await fs.readFile(file, "utf8")
  assert.match(kept, /Sam's edit\./u)
  assert.match(kept, /Waiting for Alex/u)
  const again = await task_archive({ deskRoot: root, input: { track: "t", slug: "raced" } })
  assert.equal(again.status, "already_archived")
  assert.match(await fs.readFile(file, "utf8"), /Sam's edit\./u)
})

test("a finished card that is sent back no longer says it is done", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["moved", "refused"]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: "T", body: "**Next step:** x" } })
    await task_update({ deskRoot: root, input: { track: "t", slug, frontmatter: { status: "done" }, evidence: DONE_EVIDENCE } })
  }
  const moved = await task_update({ deskRoot: root, input: { track: "t", slug: "moved", frontmatter: { status: "processing" }, return_reason: "agent_error" } })
  assert.doesNotMatch(moved.report_as, /waits on nobody/u)
  await taskSignoff({ deskRoot: root, input: { track: "t", slug: "refused", outcome: "refused", reason: "defect", return_reason: "agent_error" } })
  for (const slug of ["moved", "refused"]) {
    const text = await fs.readFile(path.join(root, "t", slug, "task.md"), "utf8")
    assert.ok(text.includes(`**Next step:** ${REOPENED_NEXT_STEP}`), slug)
  }
})
