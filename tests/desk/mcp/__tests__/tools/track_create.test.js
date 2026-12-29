// track_create — happy path + duplicate refusal + optional fields +
// name/scope validation (M4-1).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot, readFront, exists } from "./_helpers.js"
import { assertNextFirst, notCommitted } from "./_route_around.js"

const SCOPE = "europe trip planning and bookings; not day-to-day expenses"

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

function lastCommitFiles(root) {
  const result = spawnSync("git", ["-C", root, "show", "--stat", "--format=", "--name-only", "HEAD"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split("\n").filter(Boolean).sort()
}

test("track_create writes a v1 track.md with required + default fields", async () => {
  const root = await mkTempDeskRoot()
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
  })
  assert.equal(result.status, "created")
  assert.equal(result.path, path.posix.join("europe-trip", "track.md"))

  const filePath = path.join(root, "europe-trip", "track.md")
  assert.ok(await exists(filePath))

  const { data } = await readFront(filePath)
  assert.equal(data.schema_version, 1)
  assert.equal(data.title, "Europe trip 2026")
  assert.equal(data.status, "active")
  assert.equal(data.scope, SCOPE)
  assert.ok(data.created)
  assert.equal(data.created, data.updated)
})

test("track_create refuses to overwrite an existing track", async () => {
  const root = await mkTempDeskRoot()
  await track_create({
    deskRoot: root,
    input: { slug: "first-track", title: "first", scope: SCOPE },
  })
  await assert.rejects(
    () =>
      track_create({
        deskRoot: root,
        input: { slug: "first-track", title: "second", scope: SCOPE },
      }),
    /already exists/,
  )
})

test("track_create accepts optional predecessor + planning fields", async () => {
  const root = await mkTempDeskRoot()
  await track_create({
    deskRoot: root,
    input: {
      slug: "successor-track",
      title: "Successor track",
      status: "active",
      scope: SCOPE,
      predecessor: { slug: "old", title: "Old track", status: "closed" },
      planning: "./_planning/planning.md",
      body: "## Scope\n\nDoing stuff.",
    },
  })
  const filePath = path.join(root, "successor-track", "track.md")
  const { data, content } = await readFront(filePath)
  assert.deepEqual(data.predecessor, {
    slug: "old",
    title: "Old track",
    status: "closed",
  })
  assert.equal(data.planning, "./_planning/planning.md")
  assert.match(content, /## Scope/)
})

test("track_create rejects missing required fields", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    () => track_create({ deskRoot: root }),
    /slug.*required/,
  )
  await assert.rejects(
    () => track_create({ deskRoot: root, input: { title: "x" } }),
    /slug.*required/,
  )
  await assert.rejects(
    () => track_create({ deskRoot: root, input: { slug: "billing-disputes" } }),
    /title.*required/,
  )
  await assert.rejects(
    () =>
      track_create({
        deskRoot: root,
        input: { slug: "billing-disputes", title: 123 },
      }),
    /title.*required/,
  )
})

// ── M4-1: name validation ────────────────────────────────────────────────

test("track_create accepts well-formed outcome names", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["factory-slice-1", "oauth-login-p0-fix"]) {
    const result = await track_create({
      deskRoot: root,
      input: { slug, title: "Title", scope: SCOPE },
    })
    assert.equal(result.status, "created")
  }
})

test("track_create takes a name it would word differently and says why", async () => {
  const root = await mkTempDeskRoot()
  for (const [slug, why] of [["hi-ssh-into-host", /starts like a request/u], ["one-two-three-four-five-six-seven", /longer than six words/u], ["misc", /doesn't say what belongs here/u]]) {
    const result = await track_create({ deskRoot: root, input: { slug, title: "Title", scope: SCOPE } })
    assert.equal(result.status, "created", slug)
    assert.match(result.name_note, /^Use track_update `rename_to` if a clearer name would help/u)
    assert.match(result.name_note, why)
    assert.equal(result.name_note.includes(slug), false, "the note doesn't quote the name")
  }
  assert.equal((await track_create({ deskRoot: root, input: { slug: "billing-disputes", title: "Title", scope: SCOPE } })).name_note, undefined)
})

test("track_create shows a name that looks like a secret once, without echoing it, then takes the same call", async () => {
  const root = await mkTempDeskRoot()
  const create = () => track_create({ deskRoot: root, input: { slug: "setup-user-root-pw-alpine", title: "Title", scope: SCOPE } })
  await assert.rejects(create, (err) => {
    assert.equal(err.code, "name_looks_like_a_secret")
    assert.match(err.message, /Make the same call again to keep this `slug`.*a secret's value/u)
    assert.equal(err.message.includes("setup-user-root-pw-alpine"), false)
    return true
  })
  await assert.rejects(fs.stat(path.join(root, "setup-user-root-pw-alpine")), /ENOENT/u, "nothing was written the first time")
  assert.equal((await create()).status, "created")
})

test("track_create refuses a name that cannot be a folder", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["billing disputes", "billing|disputes", ".hidden", "billing-"]) {
    await assert.rejects(track_create({ deskRoot: root, input: { slug, title: "Title", scope: SCOPE } }), { code: "name_cannot_be_a_folder" }, slug)
  }
})

test("track_create takes a track named after the desk's own git identity and says why another name helps", async () => {
  const root = await mkTempDeskRoot()
  const { execFileSync } = await import("node:child_process")
  execFileSync("git", ["init", "-q", root])
  execFileSync("git", ["-C", root, "config", "user.name", "Ari Mendelow"])
  const result = await track_create({ deskRoot: root, input: { slug: "ari-mendelow", title: "Title", scope: SCOPE }, schedulePush: () => {} })
  assert.match(result.name_note, /a person's name/u)
})

// ── M4-1: scope validation ──────────────────────────────────────────────

test("track_create without a scope creates the track and says how to add one", async () => {
  const root = await mkTempDeskRoot()
  const result = await track_create({ deskRoot: root, input: { slug: "billing-disputes", title: "Title" } })
  assert.equal(result.status, "created")
  assert.match(result.scope_note, /^Use track_update \{"slug":"billing-disputes","frontmatter":\{"scope":"<what belongs>; not <what doesn't>"\}\}/u)
  assert.equal(Object.hasOwn((await readFront(path.join(root, "billing-disputes", "track.md"))).data, "scope"), false)
})

test("track_create joins a scope with line breaks into one line and says so", async () => {
  const root = await mkTempDeskRoot()
  const result = await track_create({ deskRoot: root, input: { slug: "billing-disputes", title: "Title", scope: "line one\nline two" } })
  assert.match(result.scope_note, /had line breaks/u)
  assert.equal((await readFront(path.join(root, "billing-disputes", "track.md"))).data.scope, "line one line two")
})

test("track_create keeps a scope over 240 characters and says why a shorter one helps", async () => {
  const root = await mkTempDeskRoot()
  const result = await track_create({ deskRoot: root, input: { slug: "billing-disputes", title: "Title", scope: "a".repeat(241) } })
  assert.match(result.scope_note, /240 characters or fewer/u)
  assert.equal((await readFront(path.join(root, "billing-disputes", "track.md"))).data.scope, "a".repeat(241))
})

// ── M4-6 Part 2: stage + commit ─────────────────────────────────────────────

test("track_create stages and commits exactly the track.md it wrote", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    schedulePush: () => {},
  })
  assert.equal(result.status, "created")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "track_create: europe-trip")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("europe-trip", "track.md")])
})

test("track_create commits only its own file, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)

  // Simulates another process staging an unrelated path in the window
  // between track_create's write and its own stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    schedulePush: () => {},
  })

  assert.equal(result.commit, undefined, "track_create's own commit succeeded")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("europe-trip", "track.md")])
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

test("track_create reports a commit failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    spawnGit,
    schedulePush,
  })
  assert.equal(result.status, "created", "the write itself is never lost to a commit failure")
  assert.ok(await exists(path.join(root, "europe-trip", "track.md")))
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assertNextFirst(result)
  assert.deepEqual(calls, [], "a push is never scheduled when the commit itself failed")
})

test("track_create reports a staging failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add")) return { status: 1, stdout: "", stderr: "add boom" }
    return spawnSync(cmd, args, opts)
  }
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    spawnGit,
  })
  assert.equal(result.status, "created", "the write itself is never lost to a staging failure")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "add boom" }, "a stage failure is reported, not swallowed as a silent success")
  assert.ok(await exists(path.join(root, "europe-trip", "track.md")))
})

test("track_create skips staging and committing silently on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    schedulePush,
  })
  assert.equal(result.status, "created")
  assert.equal(result.commit, undefined)
  assert.deepEqual(calls, [], "a push is never scheduled on a non-Git desk")
})

// ── M4-6 Part 3: schedule push ──────────────────────────────────────────────

test("track_create schedules a push exactly once after a successful, silent commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await track_create({
    deskRoot: root,
    input: { slug: "europe-trip", title: "Europe trip 2026", scope: SCOPE },
    schedulePush,
  })
  assert.equal(result.status, "created")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.deepEqual(calls, [{ root }])
})

for (const linked of [false, true]) test(`a track whose name starts with a space is committed${linked ? " and published from a worktree" : ""}, and so are its tasks`, async () => {
  const outer = await mkTempDeskRoot()
  const git = (cwd, ...args) => {
    const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true })
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`)
    return run.stdout.trim()
  }
  const origin = path.join(outer, "origin.git")
  const main = path.join(outer, "main")
  await fs.mkdir(main)
  await fs.mkdir(origin)
  git(origin, "init", "-q", "--bare", "-b", "main")
  git(main, "init", "-q", "-b", "main")
  git(main, "config", "user.email", "test@example.com")
  git(main, "config", "user.name", "Test")
  await fs.writeFile(path.join(main, "README.md"), "A desk\n")
  git(main, "add", ".")
  git(main, "commit", "-qm", "Start")
  git(main, "remote", "add", "origin", origin)
  git(main, "push", "-q", "-u", "origin", "main")
  git(main, "remote", "set-head", "origin", "main")
  const root = linked ? path.join(outer, "linked") : main
  if (linked) git(main, "worktree", "add", "-q", "-b", "feature", root)
  const [where, commit] = linked ? [origin, "main"] : [main, "HEAD"]

  const track = await track_create({ deskRoot: root, input: { slug: " spaced", title: "Spaced" }, schedulePush() {} })
  assert.equal(track.commit?.status ?? "committed", "committed", JSON.stringify(track.commit))
  assert.match(git(where, "show", `${commit}: spaced/track.md`), /title: Spaced/u)
  const task = await task_create({ deskRoot: root, input: { track: " spaced", slug: "one", title: "One" }, schedulePush() {} })
  assert.equal(task.commit?.status ?? "committed", "committed", JSON.stringify(task.commit))
  assert.match(git(where, "show", `${commit}: spaced/one/task.md`), /title: One/u)
})
