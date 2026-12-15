// Unit tests for shared freshness, git/mtime timestamps, stale sibling draft, and snapshot rules (#2738).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { promises as fs } from "node:fs"
import * as path from "node:path"

import {
  SNAPSHOT_STALE_DAYS,
  assessSiblingDraftFreshness,
  assessSnapshotFreshness,
  clearGitTimestampCache,
  extractDeclaredSnapshotDate,
  extractIsoDay,
  isDirectTaskSiblingDraft,
  isSnapshotEligibleSharedPath,
  isValidIsoDay,
  isoFromMs,
  owningTaskDir,
  parseGitDirtyPaths,
  parseGitLogTimestamps,
  parseLogEntryHeadings,
  readGitTimestampContext,
  readGitTimestampContextAsync,
  resolveFileUpdatedAt,
} from "../../../../../plugins/desk/mcp/src/desk/freshness.js"
import { mkTempRoot } from "../_temp_roots.js"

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

test("date helpers validate ISO days and format epoch timestamps", () => {
  assert.equal(isoFromMs(Date.parse("2026-10-15T12:00:00Z")), "2026-10-15T12:00:00.000Z")
  assert.equal(isoFromMs(Number.NaN), null)
  assert.equal(isoFromMs("2026-10-15"), null)

  assert.equal(isValidIsoDay("2026-10-15"), true)
  assert.equal(isValidIsoDay("2026-02-30"), false)
  assert.equal(isValidIsoDay("2026-13-01"), false)
  assert.equal(isValidIsoDay("not-a-date"), false)
  assert.equal(isValidIsoDay(null), false)

  assert.equal(extractIsoDay(new Date("2026-10-15T08:30:00Z")), "2026-10-15")
  assert.equal(extractIsoDay(new Date("invalid")), null)
  assert.equal(extractIsoDay(" 2026-10-15T08:30:00Z"), "2026-10-15")
  assert.equal(extractIsoDay("2026-10-15"), "2026-10-15")
  assert.equal(extractIsoDay("2026-02-30"), null)
  assert.equal(extractIsoDay("no date"), null)
  assert.equal(extractIsoDay(12345), null)
})

test("isSnapshotEligibleSharedPath includes active shared landscape docs and skips meetings and archives", () => {
  assert.equal(isSnapshotEligibleSharedPath("_shared/landscape/services.md"), true)
  assert.equal(isSnapshotEligibleSharedPath("_shared\\landscape\\services.md"), true)
  assert.equal(isSnapshotEligibleSharedPath("_shared/overview.md"), true)
  assert.equal(isSnapshotEligibleSharedPath("_shared/meetings/2026-08-01-sync/README.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared/_archive/old.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared/landscape/_archive-2025/old.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared/landscape/_history/old.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared/landscape/_raw/dump.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared/landscape/data.json"), false)
  assert.equal(isSnapshotEligibleSharedPath("track/task/notes.md"), false)
  assert.equal(isSnapshotEligibleSharedPath("_shared"), false)
})

test("extractDeclaredSnapshotDate reads frontmatter first, then lead prose, skipping code fences, effective dates, and deep prose", () => {
  assert.equal(extractDeclaredSnapshotDate({ as_of: "2026-08-01" }, "As of 2026-09-01"), "2026-08-01")
  assert.equal(extractDeclaredSnapshotDate({ snapshot_date: new Date("2026-07-15T00:00:00Z") }, ""), "2026-07-15")
  assert.equal(extractDeclaredSnapshotDate({ snapshot: "2026-06-20" }, ""), "2026-06-20")
  assert.equal(extractDeclaredSnapshotDate({ captured_at: "2026-06-10T14:00:00Z" }, ""), "2026-06-10")
  assert.equal(extractDeclaredSnapshotDate({ data_as_of: "2026-06-05" }, ""), "2026-06-05")
  assert.equal(extractDeclaredSnapshotDate(null, ""), null)
  assert.equal(extractDeclaredSnapshotDate({}, null), null)

  // Picks the newest valid lead declaration, ignores fenced code blocks, invalid calendar dates, and "effective as of".
  const leadBody = [
    "# Landscape",
    "",
    "```markdown",
    "As of 2026-12-31",
    "```",
    "~~~",
    "Snapshot: 2026-12-30",
    "~~~",
    "Policy effective as of 2026-11-01.",
    "> **As of:** `2026-08-01` — initial capture; bogus as of 2026-02-30.",
    "Refreshed Snapshot date: 2026-08-15 and Captured on 2026-08-10.",
  ].join("\n")
  assert.equal(extractDeclaredSnapshotDate({}, leadBody), "2026-08-15")

  // An incidental date deep in prose (past the 25 non-blank lead lines) is not treated as a document snapshot.
  const filler = Array.from({ length: 26 }, (_, i) => `Line ${i + 1} of normal overview prose.`).join("\n")
  assert.equal(extractDeclaredSnapshotDate({}, `${filler}\nHistorically, as of 2022-01-01 the old service existed.\n`), null)
})

test("parseLogEntryHeadings extracts dated log.md headings and ignores malformed lines", () => {
  assert.deepEqual(parseLogEntryHeadings(null), [])
  assert.deepEqual(parseLogEntryHeadings(""), [])
  const log = [
    "# Log: track/task",
    "## 2026-10-01 09:30",
    "Initial notes",
    "## 2026-10-02",
    "Date-only heading",
    "## 2026-02-30 10:00",
    "## Not a date",
  ].join("\n")
  assert.deepEqual(parseLogEntryHeadings(log), ["2026-10-01 09:30", "2026-10-02"])
})

test("owningTaskDir and isDirectTaskSiblingDraft resolve solo, crew, nested, and canonical paths", () => {
  assert.equal(owningTaskDir("track/task/old-draft.md", "track", "task"), "track/task")
  assert.equal(owningTaskDir("track/task/repo/iter/doing.md", "track", "iter"), "track/task")
  assert.equal(owningTaskDir("desks/ari/track/task/repo/doing.md", "track", "repo"), "desks/ari/track/task")
  assert.equal(owningTaskDir("desks/ari/_planning/plan.md", "_planning", "x"), null)
  assert.equal(owningTaskDir("track/_planning/plan.md", "track", null), null)
  assert.equal(owningTaskDir("track/task.md", "track", "task"), null)
  assert.equal(owningTaskDir("_shared/landscape/x.md", null, null), null)

  assert.equal(isDirectTaskSiblingDraft("track/task/old-script-draft.md", "track/task"), true)
  assert.equal(isDirectTaskSiblingDraft("track\\task\\old-script-draft.md", "track/task"), true)
  assert.equal(isDirectTaskSiblingDraft("track/task/task.md", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/log.md", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/planning.md", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/README.md", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/notes.txt", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/handoffs/brief.md", "track/task"), false)
  assert.equal(isDirectTaskSiblingDraft("track/task/old.md", null), false)
})

test("assessSiblingDraftFreshness flags drafts untouched across newer log.md revisions without flagging fresh drafts", () => {
  // Multi-day gap (>= 24h) -> stale.
  const multiDay = assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-01T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T14:00:00.000Z",
    logEntries: ["2026-10-05 14:00"],
  })
  assert.equal(multiDay.stale, true)
  assert.equal(multiDay.fileDate, "2026-10-01")
  assert.equal(multiDay.logDate, "2026-10-05")
  assert.match(multiDay.reason, /track\/task\/task\.md.*track\/task\/log\.md.*task_archive/u)

  // Same-day pivot (>= 1h gap and >= 2 newer log entries, even when headings were written in UTC-8 local time).
  const sameDayPivot = assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T16:00:00.000Z", // 08:00 PST
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T22:00:00.000Z", // 14:00 PST
    logEntries: ["2026-10-05 07:30", "2026-10-05 10:00", "2026-10-05 14:00"],
  })
  assert.equal(sameDayPivot.stale, true)

  // Same-day pivot with date-only headings (no timed headings) and headings whose diff exceeds 14h timezone window.
  const largeOffsetFallback = assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T08:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T10:00:00.000Z",
    logEntries: ["2026-10-06", "2026-10-07 12:00"],
  })
  assert.equal(largeOffsetFallback.stale, true)

  // Same-session fresh draft (only 1 newer log entry 5 min later) -> NOT stale.
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T10:05:00.000Z",
    logEntries: ["2026-10-05 10:05"],
  }), null)

  // Gap >= 1h but no valid entries / empty entries -> NOT stale.
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T12:00:00.000Z",
    logEntries: [],
  }), null)
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T12:00:00.000Z",
    logEntries: [null, "bad-date"],
  }), null)
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T12:00:00.000Z",
    logEntries: ["2026-10-04"],
  }), null)

  // Terminal tasks, invalid timestamps, or sibling newer than log.md -> NOT stale.
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-01T10:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "done",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T14:00:00.000Z",
    logEntries: ["2026-10-05 14:00"],
  }), null)
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: null,
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T14:00:00.000Z",
    logEntries: [],
  }), null)
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-05T14:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: null,
    logEntries: [],
  }), null)
  assert.equal(assessSiblingDraftFreshness({
    fileUpdatedAt: "2026-10-06T14:00:00.000Z",
    taskPath: "track/task/task.md",
    taskStatus: "processing",
    logPath: "track/task/log.md",
    logUpdatedAt: "2026-10-05T14:00:00.000Z",
    logEntries: [],
  }), null)
})

test("assessSnapshotFreshness flags aging snapshots past threshold and notes later file touches", () => {
  const now = Date.parse("2026-10-15T12:00:00Z")
  const aged = assessSnapshotFreshness({
    snapshotDate: "2026-08-01",
    updatedAt: "2026-10-14T10:00:00.000Z",
    now,
  })
  assert.equal(aged.stale, true)
  assert.equal(aged.ageDays, 75)
  assert.equal(aged.thresholdDays, SNAPSHOT_STALE_DAYS)
  assert.match(aged.reason, /even though the file was touched 2026-10-14/u)

  const agedSameDay = assessSnapshotFreshness({
    snapshotDate: "2026-08-01",
    updatedAt: "2026-08-01T10:00:00.000Z",
    now,
  })
  assert.equal(agedSameDay.stale, true)
  assert.doesNotMatch(agedSameDay.reason, /even though/u)

  // Exactly at threshold (30 days) -> fresh.
  assert.equal(assessSnapshotFreshness({
    snapshotDate: "2026-09-15",
    updatedAt: "2026-10-15T00:00:00.000Z",
    now,
  }), null)
  assert.equal(assessSnapshotFreshness({ snapshotDate: "invalid", updatedAt: null, now }), null)
  // Default `now` uses wall clock.
  assert.equal(assessSnapshotFreshness({ snapshotDate: "2000-01-01" }).stale, true)
})

test("git log and status parsers handle multi-file commits, empty commits, invalid dates, and repo prefixes", () => {
  assert.equal(parseGitLogTimestamps("").size, 0)
  assert.equal(parseGitLogTimestamps(null).size, 0)
  const rawLog = [
    "\x1e2026-10-15T10:00:00-07:00",
    "\ntrack/task/log.md",
    "track/task/new.md",
    "\x1ebad-date",
    "\nignored.md",
    "\x1e2026-10-01T12:00:00Z",
    "\ntrack/task/old.md",
    "track/task/log.md",
    "",
  ].join("\0")
  const parsed = parseGitLogTimestamps(rawLog)
  assert.equal(parsed.get("track/task/log.md"), "2026-10-15T17:00:00.000Z")
  assert.equal(parsed.get("track/task/new.md"), "2026-10-15T17:00:00.000Z")
  assert.equal(parsed.get("track/task/old.md"), "2026-10-01T12:00:00.000Z")
  assert.equal(parsed.has("ignored.md"), false)

  assert.equal(parseGitDirtyPaths("").size, 0)
  assert.equal(parseGitDirtyPaths(null).size, 0)
  const rawStatus = [" M sub/a.md", "?? sub/b.md", " M other/c.md", "?? sub/", " M", ""].join("\0")
  const dirty = parseGitDirtyPaths(rawStatus, "sub/")
  assert.deepEqual([...dirty].sort(), ["a.md", "b.md"])
  assert.deepEqual([...parseGitDirtyPaths(" M top.md\0")], ["top.md"])
})

test("readGitTimestampContext and Async read real Git commit times, detect dirty files, cache by HEAD, and degrade cleanly", async () => {
  clearGitTimestampCache()
  const nonGit = await mkTempRoot("desk-fresh-nongit-")
  assert.equal(readGitTimestampContext(nonGit, ["a.md"]).head, null)
  assert.equal((await readGitTimestampContextAsync(nonGit, ["a.md"])).head, null)
  assert.equal(readGitTimestampContext(nonGit, []).head, null)
  assert.equal((await readGitTimestampContextAsync(nonGit, [])).head, null)
  assert.equal(readGitTimestampContext(nonGit).head, null)
  assert.equal((await readGitTimestampContextAsync(nonGit)).head, null)

  const repo = await mkTempRoot("desk-fresh-git-")
  git(repo, ["init", "-q", "-b", "main"])
  git(repo, ["config", "user.name", "Test"])
  git(repo, ["config", "user.email", "test@example.com"])

  // Unborn repo (no commits yet) degrades cleanly to empty context.
  assert.equal(readGitTimestampContext(repo, ["a.md"]).head, null)
  assert.equal((await readGitTimestampContextAsync(repo, ["a.md"])).head, null)

  await fs.mkdir(path.join(repo, "sub"), { recursive: true })
  await fs.writeFile(path.join(repo, "sub", "clean.md"), "old draft\n", "utf8")
  git(repo, ["add", "sub/clean.md"])
  git(repo, ["commit", "-q", "-m", "old draft"], {
    GIT_AUTHOR_DATE: "2026-10-01T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-10-01T12:00:00Z",
  })

  await fs.writeFile(path.join(repo, "sub", "dirty.md"), "v1\n", "utf8")
  git(repo, ["add", "sub/dirty.md"])
  git(repo, ["commit", "-q", "-m", "v1"], {
    GIT_AUTHOR_DATE: "2026-10-02T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-10-02T12:00:00Z",
  })
  // Modify dirty.md in working tree and add an untracked file.
  await fs.writeFile(path.join(repo, "sub", "dirty.md"), "v2 uncommitted\n", "utf8")
  await fs.writeFile(path.join(repo, "sub", "untracked.md"), "new\n", "utf8")

  // Touch clean.md mtime to a much newer timestamp (like a fresh clone) — Git commit date must still win.
  const newerMs = Date.parse("2026-10-20T00:00:00Z")
  await fs.utimes(path.join(repo, "sub", "clean.md"), new Date(newerMs), new Date(newerMs))

  const asyncCtx = await readGitTimestampContextAsync(repo, ["sub/clean.md", "sub/dirty.md", "sub/untracked.md"])
  assert.ok(asyncCtx.head)
  assert.equal(resolveFileUpdatedAt({ frontmatterUpdated: "2026-09-01", relPath: "sub/clean.md", mtimeMs: newerMs, gitContext: asyncCtx }), "2026-09-01")
  assert.equal(resolveFileUpdatedAt({ frontmatterUpdated: null, relPath: "sub/clean.md", mtimeMs: newerMs, gitContext: asyncCtx }), "2026-10-01T12:00:00.000Z")
  assert.equal(resolveFileUpdatedAt({ frontmatterUpdated: null, relPath: "sub/dirty.md", mtimeMs: newerMs, gitContext: asyncCtx }), "2026-10-20T00:00:00.000Z")
  assert.equal(resolveFileUpdatedAt({ frontmatterUpdated: null, relPath: "sub/untracked.md", mtimeMs: newerMs, gitContext: asyncCtx }), "2026-10-20T00:00:00.000Z")

  // Sync reader hits the shared (realRoot, head) cache and also works on a nested deskRoot subdirectory.
  const syncCtx = readGitTimestampContext(repo, ["sub/clean.md"])
  assert.equal(syncCtx.commitTimes.get("sub/clean.md"), "2026-10-01T12:00:00.000Z")
  const subCtx = readGitTimestampContext(path.join(repo, "sub"), ["clean.md", "dirty.md"])
  assert.equal(subCtx.commitTimes.get("clean.md"), "2026-10-01T12:00:00.000Z")
  assert.equal(subCtx.dirty.has("dirty.md"), true)

  // >100 candidate paths runs unscoped status cleanly.
  const manyPaths = Array.from({ length: 105 }, (_, i) => `sub/f-${i}.md`)
  const manyCtx = await readGitTimestampContextAsync(repo, manyPaths)
  assert.equal(manyCtx.dirty.has("sub/dirty.md"), true)

  // Degraded / failing git seams fall back cleanly without throwing.
  clearGitTimestampCache()
  assert.equal(readGitTimestampContext(repo, ["sub/clean.md"], { spawnGit: () => { throw new Error("boom") } }).head, null)
  assert.equal((await readGitTimestampContextAsync(repo, ["sub/clean.md"], { execGit: async () => { throw new Error("boom") } })).head, null)

  // Failing git log and failing git status both degrade to empty context.
  const failOn = (cmd) => (_bin, args) => {
    if (args.includes(cmd)) return { status: 1, stdout: "" }
    if (args.includes("HEAD")) return { status: 0, stdout: "deadbeef\n" }
    if (args.includes("--show-prefix")) return { status: 1, stdout: "" }
    return { status: 0, stdout: "" }
  }
  assert.equal(readGitTimestampContext(repo, ["sub/clean.md"], { spawnGit: failOn("log") }).head, null)
  assert.equal(readGitTimestampContext(repo, ["sub/clean.md"], { spawnGit: failOn("status") }).head, null)

  const failOnAsync = (cmd) => async (_bin, args) => {
    if (args.includes(cmd)) throw new Error("fail")
    if (args.includes("HEAD")) return { stdout: "cafebabe\n" }
    if (args.includes("--show-prefix")) throw new Error("no prefix")
    return { stdout: undefined }
  }
  clearGitTimestampCache()
  assert.equal((await readGitTimestampContextAsync(repo, ["sub/clean.md"], { execGit: failOnAsync("log") })).head, null)
  clearGitTimestampCache()
  assert.equal((await readGitTimestampContextAsync(repo, ["sub/clean.md"], { execGit: failOnAsync("status") })).head, null)

  // Prefix failure with working status still resolves cleanly; cache evicts oldest entry past 16.
  const okWithNoPrefix = async (_bin, args) => {
    if (args.includes("HEAD")) return { stdout: "a".repeat(40) }
    if (args.includes("--show-prefix")) throw new Error("no prefix")
    return { stdout: "" }
  }
  clearGitTimestampCache()
  assert.equal((await readGitTimestampContextAsync(repo, ["sub/clean.md"], { execGit: okWithNoPrefix })).head, "a".repeat(40))
  for (let i = 0; i < 18; i += 1) {
    const sha = String(i).padStart(40, "0")
    readGitTimestampContext(repo, ["sub/clean.md"], {
      spawnGit: (_bin, args) => {
        if (args.includes("HEAD")) return { status: 0, stdout: `${sha}\n` }
        return { status: 0, stdout: "" }
      },
    })
  }
  // Unresolvable path falls back to path.resolve in cacheKey.
  const ghost = path.join(repo, "nonexistent-sub")
  assert.equal(readGitTimestampContext(ghost, ["x.md"]).head, null)
})
