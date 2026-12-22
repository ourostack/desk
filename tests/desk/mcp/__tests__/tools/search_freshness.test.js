// End-to-end tests for #2738: stale sibling drafts, aging shared snapshots, updated_at fallback,
// owning-task context & ranking in desk_search / desk_recall / desk_doctor, and archiving superseded
// sibling drafts via task_archive({ track, slug, file }).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { promises as fs } from "node:fs"
import * as path from "node:path"

import { createSearchEngine } from "../../../../../plugins/desk/mcp/src/search/engine.js"
import { directLexicalSearch } from "../../../../../plugins/desk/mcp/src/search/direct-lexical.js"
import { loadEmbedder } from "../../../../../plugins/desk/mcp/src/search/embedder.js"
import { desk_search, indexedSearch, indexedTimeline } from "../../../../../plugins/desk/mcp/src/tools/search.js"
import { doctorRuntime } from "../../../../../plugins/desk/mcp/src/tools/doctor.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { organizationFindings } from "../../../../../plugins/desk/mcp/src/desk/organization.js"
import { tidyStatus } from "../../../../../plugins/desk/mcp/src/desk/tidy.js"
import { clearGitTimestampCache } from "../../../../../plugins/desk/mcp/src/desk/freshness.js"
import { buildFixtureIndex, fixtureDb, mkTempDeskRoot, writeFile } from "./_search_helpers.js"
import { fixtureModel } from "../search/_model_fixture.js"

function git(root, args, env = {}) {
  const res = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  })
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`)
  return res.stdout
}

function initGit(root) {
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["config", "user.email", "test@example.com"])
}

test("#2738 repro #1: stale sibling draft gets git updated_at, owner status, ranking penalty, warning, doctor finding, and clean archive path", async (t) => {
  clearGitTimestampCache()
  const now = Date.parse("2026-10-15T15:00:00Z")
  t.mock.method(Date, "now", () => now)
  const root = await mkTempDeskRoot()
  initGit(root)

  // Commit track + initial task + old-script-draft.md on 2026-10-01.
  await writeFile(root, "video-launch/track.md", "---\ntitle: video-launch\nscope: launch video cuts; not docs\n---\n")
  await writeFile(
    root,
    "video-launch/keynote-cut/task.md",
    "---\nschema_version: 1\ntitle: keynote-cut\nstatus: drafting\ncreated: '2026-10-01T10:00:00Z'\nupdated: '2026-10-01T10:00:00Z'\ntrack: video-launch\n---\nInitial keynote script cut.\n",
  )
  await writeFile(
    root,
    "video-launch/keynote-cut/old-script-draft.md",
    "# Old Script Draft\n\nKeynote script keynote script keynote script — abandoned v1 cut and old title.\n",
  )
  await writeFile(
    root,
    "video-launch/keynote-cut/log.md",
    "# Log: video-launch/keynote-cut\n\n## 2026-10-01 10:05\n\nInitial script draft written.\n",
  )
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "initial cut"], {
    GIT_AUTHOR_DATE: "2026-10-01T10:05:00Z",
    GIT_COMMITTER_DATE: "2026-10-01T10:05:00Z",
  })

  // Update task.md, log.md, a fresh sibling notes file, and a nested handoff file on 2026-10-15.
  await writeFile(
    root,
    "video-launch/keynote-cut/task.md",
    "---\nschema_version: 1\ntitle: keynote-cut\nstatus: processing\ncreated: '2026-10-01T10:00:00Z'\nupdated: '2026-10-15T14:00:00Z'\ntrack: video-launch\n---\nCurrent keynote script cut with completely new title.\n",
  )
  await writeFile(
    root,
    "video-launch/keynote-cut/log.md",
    "# Log: video-launch/keynote-cut\n\n## 2026-10-01 10:05\n\nInitial script draft written.\n\n## 2026-10-15 14:00\n\nReplaced keynote script with v2 cut and new title.\n",
  )
  await writeFile(
    root,
    "video-launch/keynote-cut/v2-notes.md",
    "# V2 Notes\n\nFresh keynote script notes matching today's cut.\n",
  )
  await writeFile(
    root,
    "video-launch/keynote-cut/handoffs/reviewer-brief.md",
    "# Handoff\n\nKeynote script handoff for reviewer.\n",
  )
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "v2 cut"], {
    GIT_AUTHOR_DATE: "2026-10-15T14:00:00Z",
    GIT_COMMITTER_DATE: "2026-10-15T14:00:00Z",
  })

  // Simulate a fresh clone where every file's filesystem mtime is today (2026-10-20).
  const cloneTime = new Date("2026-10-20T09:00:00Z")
  for (const rel of [
    "video-launch/keynote-cut/old-script-draft.md",
    "video-launch/keynote-cut/log.md",
    "video-launch/keynote-cut/v2-notes.md",
  ]) {
    await fs.utimes(path.join(root, rel), cloneTime, cloneTime)
  }

  const engine = createSearchEngine({
    deskRoot: root,
    semantic: "unsupported",
    watch: () => ({ close() {} }),
    cleanup: () => ({ removed: false, bytes: 0 }),
  })
  t.after(() => engine.close())

  // 1. desk_search populates updated_at from git, surfaces owning task status & timestamp,
  //    ranks task.md & log.md ahead of old-script-draft.md, and attaches staleness warning ONLY to old-script-draft.md.
  const search = await desk_search({ deskRoot: root, search: engine, input: { query: "keynote script" }, opts: { now } })
  const byPath = Object.fromEntries(search.results.map((r) => [r.path, r]))

  const draft = byPath["video-launch/keynote-cut/old-script-draft.md"]
  const task = byPath["video-launch/keynote-cut/task.md"]
  const log = byPath["video-launch/keynote-cut/log.md"]
  const fresh = byPath["video-launch/keynote-cut/v2-notes.md"]
  const handoff = byPath["video-launch/keynote-cut/handoffs/reviewer-brief.md"]

  assert.equal(draft.updated_at, "2026-10-01T10:05:00.000Z")
  assert.equal(draft.status, "processing")
  assert.equal(draft.task_status, "processing")
  assert.equal(draft.task_updated_at, "2026-10-15T14:00:00Z")
  assert.equal(draft.stale, true)
  assert.match(draft.stale_reason, /2026-10-01.*2026-10-15.*task_archive/u)

  assert.equal(log.updated_at, "2026-10-15T14:00:00.000Z")
  assert.equal(log.status, "processing")
  assert.equal(log.task_status, "processing")
  assert.equal(log.stale, undefined)

  assert.equal(fresh.updated_at, "2026-10-15T14:00:00.000Z")
  assert.equal(fresh.task_status, "processing")
  assert.equal(fresh.stale, undefined)
  assert.equal(handoff.stale, undefined)

  const order = search.results.map((r) => r.path)
  assert.ok(order.indexOf("video-launch/keynote-cut/task.md") < order.indexOf("video-launch/keynote-cut/old-script-draft.md"))
  assert.ok(order.indexOf("video-launch/keynote-cut/log.md") < order.indexOf("video-launch/keynote-cut/old-script-draft.md"))
  assert.ok(task.score > draft.score && log.score > draft.score)

  // Direct lexical search and newest-first timeline match the exact same freshness metadata.
  const direct = await directLexicalSearch({ deskRoot: root, query: "keynote script", now })
  assert.deepEqual(direct.results.map(hit => ({ ...hit, desk: path.basename(root) })), search.results)

  const newest = await desk_search({ deskRoot: root, search: engine, input: { newest: true }, opts: { now } })
  const newestDraft = newest.results.find((r) => r.path === "video-launch/keynote-cut/old-script-draft.md")
  assert.equal(newestDraft.stale, true)
  assert.equal(newestDraft.task_status, "processing")

  // 2. desk_doctor flags stale_sibling_draft; tidyStatus treats it as report-only.
  const doc = doctorRuntime({ deskRoot: root })
  const staleFindings = doc.organization.filter((f) => f.code === "stale_sibling_draft")
  assert.deepEqual(staleFindings.map((f) => f.path), ["video-launch/keynote-cut/old-script-draft.md"])
  assert.match(doc.summary, /stale_sibling_draft: 1/u)
  assert.match(staleFindings[0].hint, /task_archive/u)
  assert.equal(tidyStatus({ deskRoot: root, env: {}, now }).needed, false)

  // 3. Archiving the superseded draft via task_archive({ track, slug, file }) clears doctor and removes it from live search.
  let pushed = 0
  const archived = await task_archive({
    deskRoot: root,
    search: engine,
    input: { track: "video-launch", slug: "keynote-cut", file: "old-script-draft.md" },
    schedulePush: () => { pushed += 1 },
  })
  assert.equal(archived.status, "archived")
  assert.equal(archived.from, "video-launch/keynote-cut/old-script-draft.md")
  assert.equal(archived.to, "video-launch/keynote-cut/_archive/old-script-draft.md")
  assert.equal(archived.desk_pushed, false)
  assert.equal(pushed, 1)
  assert.equal(git(root, ["status", "--short"]).trim(), "")

  // Idempotent repeat.
  const repeated = await task_archive({
    deskRoot: root,
    search: engine,
    input: { track: "video-launch", slug: "keynote-cut", file: "old-script-draft.md" },
    schedulePush: () => { pushed += 1 },
  })
  assert.equal(repeated.status, "already_archived")
  assert.equal(pushed, 1)

  // Doctor is now clean; default search hides the archived draft; archived scope still recalls it without a live staleness flag.
  assert.deepEqual(doctorRuntime({ deskRoot: root }).organization, [])
  const afterActive = await desk_search({ deskRoot: root, search: engine, input: { query: "abandoned v1" }, opts: { now } })
  assert.deepEqual(afterActive.results, [])
  const afterArchived = await desk_search({ deskRoot: root, search: engine, input: { query: "abandoned v1", scope: "archived" }, opts: { now } })
  assert.equal(afterArchived.results.length, 1)
  assert.equal(afterArchived.results[0].path, "video-launch/keynote-cut/_archive/old-script-draft.md")
  assert.equal(afterArchived.results[0].stale, undefined)
})

test("#2738 repro #2: aging shared snapshot touched weeks later is flagged in desk_search, desk_recall, and desk_doctor without false positives", async (t) => {
  clearGitTimestampCache()
  const root = await mkTempDeskRoot()
  initGit(root)

  const filler = Array.from({ length: 28 }, (_, i) => `Overview paragraph line ${i + 1}.`).join("\n")
  await writeFile(
    root,
    "_shared/landscape/services.md",
    "# Service Landscape\n\n> Status as of 2026-08-01\n\nNebula gateway service metrics and team ownership.\n",
  )
  await writeFile(
    root,
    "_shared/landscape/frontmatter-snap.md",
    "---\nas_of: 2026-08-05\n---\nNebula gateway frontmatter snapshot.\n",
  )
  await writeFile(
    root,
    "_shared/landscape/fresh-services.md",
    "# Current Landscape\n\nAs of 2026-10-10\n\nNebula gateway fresh current facts.\n",
  )
  await writeFile(
    root,
    "_shared/landscape/evergreen.md",
    `# Architecture\n\nNebula gateway evergreen guide.\n${filler}\nHistorically, as of 2022-01-01 the legacy cluster existed.\n`,
  )
  await writeFile(
    root,
    "_shared/meetings/2026-07-01-sync/README.md",
    "# Sync\n\nAs of 2026-07-01 we reviewed Nebula gateway.\n",
  )
  await writeFile(
    root,
    "_shared/_archive/old-landscape.md",
    "# Old\n\nAs of 2025-01-01 Nebula gateway snapshot.\n",
  )
  await writeFile(
    root,
    "_shared/decisions/adr-001.md",
    "# ADR 001\n\nEffective as of 2025-01-01 Nebula gateway uses HTTP/2.\n",
  )
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "touch shared docs"], {
    GIT_AUTHOR_DATE: "2026-10-14T16:00:00Z",
    GIT_COMMITTER_DATE: "2026-10-14T16:00:00Z",
  })

  const now = Date.parse("2026-10-15T12:00:00Z")
  const fixture = fixtureModel()
  const engine = createSearchEngine({
    deskRoot: root,
    pauseMs: 0,
    now: () => now,
    watch: () => ({ close() {} }),
    cleanup: () => ({ removed: false, bytes: 0 }),
    loadModel: ({ stateDir }) => loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model }),
  })
  t.after(() => engine.close())
  await engine.reindex()
  await engine.settled()

  const search = await desk_search({ deskRoot: root, search: engine, input: { query: "nebula gateway" }, opts: { now } })
  const byPath = Object.fromEntries(search.results.map((r) => [r.path, r]))

  assert.equal(byPath["_shared/landscape/services.md"].updated_at, "2026-10-14T16:00:00.000Z")
  assert.equal(byPath["_shared/landscape/services.md"].snapshot_date, "2026-08-01")
  assert.equal(byPath["_shared/landscape/services.md"].stale, true)
  assert.match(byPath["_shared/landscape/services.md"].stale_reason, /2026-08-01.*even though the file was touched 2026-10-14/u)

  assert.equal(byPath["_shared/landscape/frontmatter-snap.md"].snapshot_date, "2026-08-05")
  assert.equal(byPath["_shared/landscape/frontmatter-snap.md"].stale, true)

  assert.equal(byPath["_shared/landscape/fresh-services.md"].snapshot_date, "2026-10-10")
  assert.equal(byPath["_shared/landscape/fresh-services.md"].stale, undefined)

  assert.equal(byPath["_shared/landscape/evergreen.md"].snapshot_date, undefined)
  assert.equal(byPath["_shared/landscape/evergreen.md"].stale, undefined)

  assert.equal(byPath["_shared/meetings/2026-07-01-sync/README.md"].stale, undefined)
  assert.equal(byPath["_shared/decisions/adr-001.md"].stale, undefined)

  // Fresh shared doc ranks ahead of the aging snapshot.
  assert.ok(byPath["_shared/landscape/fresh-services.md"].score > byPath["_shared/landscape/services.md"].score)

  // Meaning-based desk_recall carries the same snapshot_date and staleness warning.
  const recall = await engine.semantic({ kind: "recall", topic: "nebula gateway", scope: "active", opts: { now } })
  const recallAged = recall.results.find((r) => r.path === "_shared/landscape/services.md")
  assert.equal(recallAged.snapshot_date, "2026-08-01")
  assert.equal(recallAged.stale, true)

  // desk_doctor / organizationFindings flags ONLY the two aging snapshots.
  const findings = organizationFindings(root, { now })
  assert.deepEqual(
    findings.map((f) => [f.code, f.path]),
    [
      ["aging_snapshot", "_shared/landscape/frontmatter-snap.md"],
      ["aging_snapshot", "_shared/landscape/services.md"],
    ],
  )
  assert.equal(tidyStatus({ deskRoot: root, env: {}, now }).needed, false)
})

test("crew desks resolve owning task.md per person prefix without crossing peers", async () => {
  const root = await mkTempDeskRoot()
  await writeFile(root, "desks/alice/shared-track/same-slug/task.md", "---\nstatus: blocked\nupdated: '2026-10-15T10:00:00Z'\n---\nquartz alice\n")
  await writeFile(root, "desks/bob/shared-track/same-slug/task.md", "---\nstatus: processing\nupdated: '2026-10-15T12:00:00Z'\n---\nquartz bob\n")
  await writeFile(root, "desks/bob/shared-track/same-slug/notes.md", "quartz bob notes\n")
  await buildFixtureIndex(root)

  const res = await indexedSearch({ deskRoot: root, db: fixtureDb(root), input: { query: "quartz" } })
  const bobNotes = res.results.find((r) => r.path === "desks/bob/shared-track/same-slug/notes.md")
  assert.equal(bobNotes.status, "processing")
  assert.equal(bobNotes.task_status, "processing")
  assert.equal(bobNotes.task_updated_at, "2026-10-15T12:00:00Z")
})

test("organizationFindings handles frontmatter updated dates on sibling drafts, unreadable files, and skips dotfiles/non-md in _shared", async (t) => {
  const root = await mkTempDeskRoot()
  await writeFile(root, "track/track.md", "---\ntitle: track\nscope: work; not other\n---\n")
  await writeFile(root, "track/task/task.md", "---\nstatus: processing\nupdated: '2026-10-15T12:00:00Z'\n---\n")
  await writeFile(root, "track/task/log.md", "## 2026-10-15 12:00\n\nNewer log\n")
  await writeFile(root, "track/task/dated-draft.md", "---\nupdated: 2026-10-01\n---\nOld draft with Date frontmatter\n")
  await writeFile(root, "track/task/string-draft.md", "---\nupdated_at: '2026-10-02T00:00:00Z'\n---\nOld draft with string frontmatter\n")
  await writeFile(root, "_shared/.hidden/ignored.md", "As of 2020-01-01\n")
  await writeFile(root, "_shared/landscape/readme.txt", "As of 2020-01-01\n")
  const logTime = new Date("2026-10-15T12:00:00Z")
  await fs.utimes(path.join(root, "track/task/log.md"), logTime, logTime)

  const findings = organizationFindings(root, { now: Date.parse("2026-10-15T12:00:00Z") })
  assert.deepEqual(
    findings.map((f) => [f.code, f.path]),
    [
      ["stale_sibling_draft", "track/task/dated-draft.md"],
      ["stale_sibling_draft", "track/task/string-draft.md"],
    ],
  )

  // Vanishing files between readdir and lstat/readCard are tolerated.
  const fsNative = (await import("node:fs")).default
  const { syncBuiltinESMExports } = await import("node:module")
  const realLstat = fsNative.lstatSync
  t.mock.method(fsNative, "lstatSync", (p, ...rest) => {
    if (String(p).endsWith("log.md")) throw Object.assign(new Error("gone"), { code: "ENOENT" })
    return realLstat(p, ...rest)
  })
  syncBuiltinESMExports()
  assert.deepEqual(organizationFindings(root, { now: Date.parse("2026-10-15T12:00:00Z") }), [])

  t.mock.restoreAll()
  t.mock.method(fsNative, "lstatSync", (p, ...rest) => {
    if (String(p).endsWith("dated-draft.md")) throw Object.assign(new Error("gone"), { code: "ENOENT" })
    return realLstat(p, ...rest)
  })
  syncBuiltinESMExports()
  assert.deepEqual(
    organizationFindings(root, { now: Date.parse("2026-10-15T12:00:00Z") }).map((f) => f.path),
    ["track/task/string-draft.md"],
  )

  t.mock.restoreAll()
  const realOpen = fsNative.openSync
  t.mock.method(fsNative, "openSync", (p, ...rest) => {
    if (String(p).endsWith("log.md") || String(p).endsWith("services.md")) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return realOpen(p, ...rest)
  })
  await writeFile(root, "_shared/landscape/services.md", "As of 2020-01-01\n")
  syncBuiltinESMExports()
  assert.equal(organizationFindings(root, { now: Date.parse("2026-10-15T12:00:00Z") }).filter((f) => f.code === "aging_snapshot").length, 0)
  t.mock.restoreAll()
  syncBuiltinESMExports()
})

test("task_archive with `file` archives tracked, untracked, nested, and non-git sibling files and refuses unsafe inputs", async (t) => {
  // Non-git desk + nested file + refusals.
  const nonGit = await mkTempDeskRoot()
  await writeFile(nonGit, "t/s/task.md", "---\nstatus: processing\n---\n")
  await writeFile(nonGit, "t/s/notes/old-cut.md", "old\n")
  await fs.mkdir(path.join(nonGit, "t/s/folder"), { recursive: true })

  const moved = await task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "notes\\old-cut.md" } })
  assert.deepEqual(moved, {
    status: "archived",
    from: "t/s/notes/old-cut.md",
    to: "t/s/_archive/notes/old-cut.md",
    path: "t/s/_archive/notes/old-cut.md",
  })

  // Refusals: evidence/outcome, invalid path shapes, canonical files, missing task/file, destination exists, non-file.
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "a.md", outcome: "cancelled" } }),
    { code: "task_archive_file_with_task_outcome" },
  )
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "a.md", evidence: { kind: "ci_run", ref: "https://example.com" } } }),
    { code: "task_archive_file_with_task_outcome" },
  )
  for (const bad of ["", "   ", 42, "/abs.md", "C:\\abs.md", "a\0b.md", "a/", "*.md", ":top.md", "a//b.md", "./a.md", "../escape.md"]) {
    await assert.rejects(
      task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: bad } }),
      { code: "task_archive_invalid_file" },
    )
  }
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "_archive/old.md" } }),
    { code: "task_archive_already_under_archive" },
  )
  for (const canonical of ["task.md", "log.md", "sub/task.md"]) {
    await assert.rejects(
      task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: canonical } }),
      { code: "task_archive_canonical_file" },
    )
  }
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "missing-task", file: "draft.md" } }),
    { code: "task_archive_task_does_not_exist_at" },
  )
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "never-existed.md" } }),
    { code: "task_archive_file_not_found" },
  )
  await writeFile(nonGit, "t/s/notes/old-cut.md", "duplicate\n")
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "notes/old-cut.md" } }),
    { code: "task_archive_file_destination_exists" },
  )
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "folder" } }),
    { code: "task_archive_file_not_regular" },
  )
  // Unexpected lstat errors (other than ENOENT) inside statNoFollow propagate cleanly.
  const realLstat = fs.lstat.bind(fs)
  let unreadableCalls = 0
  t.mock.method(fs, "lstat", async (target, ...rest) => {
    const normalized = String(target).replaceAll("\\", "/")
    if (normalized.endsWith("/t/s/unreadable.md") && ++unreadableCalls >= 2) {
      throw Object.assign(new Error("denied"), { code: "EACCES" })
    }
    return realLstat(target, ...rest)
  })
  await assert.rejects(
    task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "unreadable.md" } }),
    { code: "EACCES" },
  )
  t.mock.restoreAll()
  try {
    await fs.symlink(path.join(nonGit, "t/s/task.md"), path.join(nonGit, "t/s/link.md"))
    await assert.rejects(
      task_archive({ deskRoot: nonGit, input: { track: "t", slug: "s", file: "link.md" } }),
      { code: "task_archive_file_not_regular" },
    )
  } catch {
    // Filesystems without symlink support still cover the non-regular branch via `folder`.
  }

  // Git desk: untracked file archives cleanly, and staging/commit failures return route_around + next.
  const gitRoot = await mkTempDeskRoot()
  initGit(gitRoot)
  await writeFile(gitRoot, "t/s/task.md", "---\nstatus: processing\n---\n")
  git(gitRoot, ["add", "-A"])
  git(gitRoot, ["commit", "-q", "-m", "seed"])

  await writeFile(gitRoot, "t/s/untracked-draft.md", "draft\n")
  const untrackedRes = await task_archive({
    deskRoot: gitRoot,
    input: { track: "t", slug: "s", file: "untracked-draft.md" },
    schedulePush: () => {},
  })
  assert.equal(untrackedRes.status, "archived")
  assert.equal(git(gitRoot, ["status", "--short"]).trim(), "")

  // Staging failure returns commit.status=failed with route_around and next.
  await writeFile(gitRoot, "t/s/stage-fail.md", "draft\n")
  const stageFail = await task_archive({
    deskRoot: gitRoot,
    input: { track: "t", slug: "s", file: "stage-fail.md" },
    spawnGit: (_bin, args) => {
      if (args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" }
      if (args.includes("add")) return { status: 1, stdout: "", stderr: "index locked" }
      if (args.includes("symbolic-ref")) return { status: 0, stdout: "main\n", stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    },
    schedulePush: () => {},
  })
  assert.equal(stageFail.commit.status, "failed")
  assert.ok(stageFail.commit.route_around)
  assert.ok(typeof stageFail.next === "string")

  // Commit failure returns commit with route_around and next; null headSha omits desk_commit.
  await writeFile(gitRoot, "t/s/commit-fail.md", "draft\n")
  const commitFail = await task_archive({
    deskRoot: gitRoot,
    input: { track: "t", slug: "s", file: "commit-fail.md" },
    spawnGit: (_bin, args) => {
      if (args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" }
      if (args.includes("commit")) return { status: 1, stdout: "", stderr: "hook refused" }
      if (args.includes("symbolic-ref")) return { status: 0, stdout: "main\n", stderr: "" }
      if (args.includes("rev-parse") && args.includes("HEAD")) return { status: 0, stdout: "a".repeat(40) + "\n", stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    },
    schedulePush: () => {},
  })
  assert.equal(commitFail.commit.status, "failed")
  assert.ok(commitFail.commit.route_around)

  // Null headSha omits desk_commit cleanly.
  await writeFile(gitRoot, "t/s/no-sha.md", "draft\n")
  const noSha = await task_archive({
    deskRoot: gitRoot,
    input: { track: "t", slug: "s", file: "no-sha.md" },
    spawnGit: (_bin, args) => {
      if (args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" }
      if (args.includes("symbolic-ref")) return { status: 0, stdout: "main\n", stderr: "" }
      if (args.includes("--short")) return { status: 1, stdout: "", stderr: "" }
      if (args.includes("rev-parse") && args.includes("HEAD")) return { status: 0, stdout: "a".repeat(40) + "\n", stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    },
    schedulePush: () => {},
  })
  assert.equal(noSha.status, "archived")
  assert.equal(noSha.desk_commit, undefined)

  // Worktree branch-bound publication reports desk_pushed: true.
  const bare = await mkTempDeskRoot()
  git(bare, ["init", "-q", "--bare", "-b", "main"])
  git(gitRoot, ["remote", "add", "origin", bare])
  git(gitRoot, ["push", "-q", "-u", "origin", "main"])
  git(gitRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
  git(gitRoot, ["checkout", "-q", "-b", "feature/other"])
  await writeFile(gitRoot, "t/s/published-draft.md", "draft\n")
  const published = await task_archive({
    deskRoot: gitRoot,
    input: { track: "t", slug: "s", file: "published-draft.md" },
    schedulePush: () => {},
  })
  assert.equal(published.status, "archived")
  assert.equal(published.desk_pushed, true)
})
