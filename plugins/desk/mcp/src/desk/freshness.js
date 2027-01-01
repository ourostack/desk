// Shared freshness and staleness rules for Desk search and desk_doctor (#2738).
//
// Both `desk_search` (plus `desk_recall` and newest-first listings) and `desk_doctor`
// import from here so they agree on:
//   1. `updated_at` fallback (frontmatter -> batched git last-commit author date -> mtime)
//   2. Stale sibling `.md` drafts inside active task folders untouched across newer `log.md` revisions
//   3. Declared point-in-time snapshot dates (`as of YYYY-MM-DD`, frontmatter `as_of`/`snapshot_date`)
//      on shared documents whose snapshot date is past the freshness threshold even after later git touches.

import { execFile, spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import * as path from "node:path"
import { promisify } from "node:util"
import { fastGitAnswer, hasGitDir } from "../runtime/fast-refs.js"
import { TERMINAL_STATES } from "./lifecycle.js"

const toPosixPath = (relPath) => String(relPath).replaceAll("\\", "/")

const execFileAsync = promisify(execFile)

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const MAX_TZ_OFFSET_MS = 14 * 60 * 60 * 1000

export const SNAPSHOT_STALE_DAYS = 30
const STALE_SIBLING_AGE_MS = DAY_MS
const STALE_SIBLING_MULTI_ENTRY_AGE_MS = 60 * MINUTE_MS
export const STALE_SIBLING_MULTIPLIER = 0.35
export const FRESH_SIBLING_MULTIPLIER = 0.85
export const AGING_SNAPSHOT_MULTIPLIER = 0.65

export const CANONICAL_TASK_FILES = new Set([
  "task.md",
  "log.md",
  "planning.md",
  "doing.md",
  "feedback.md",
  "merged-task.md",
  "README.md",
])

export const SNAPSHOT_EXCLUDED_SHARED_SEGMENTS = new Set([
  "meetings",
  "_archive",
  "_history",
  "_raw",
])

const TERMINAL_STATUSES = new Set(TERMINAL_STATES)
const SNAPSHOT_FRONTMATTER_KEYS = ["as_of", "snapshot_date", "snapshot", "captured_at", "data_as_of"]
const SNAPSHOT_LEAD_LINES = 25
const SNAPSHOT_PROSE_RE = /\b(?:as\s+of|snapshot(?:\s+date)?|captured(?:\s+on)?)\*{0,2}\s*:?\s*\*{0,2}\s*`?(\d{4}-\d{2}-\d{2})`?\b/giu
const EFFECTIVE_PREFIX_RE = /\beffective\s+$/iu
const LOG_HEADING_RE = /^## (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s*$/u
const FENCE_RE = /^\s*(?:```|~~~)/u

const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const GIT_LOG_MAX_COMMITS = 1000
const GIT_STATUS_PATHSPEC_LIMIT = 100
const CACHE_MAX_ENTRIES = 16

const EMPTY_GIT_CONTEXT = Object.freeze({
  head: null,
  commitTimes: new Map(),
  dirty: new Set(),
})

const commitTimeCache = new Map()

export function clearGitTimestampCache() {
  commitTimeCache.clear()
}

export function isoFromMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

export function isValidIsoDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false
  const ms = Date.parse(`${day}T00:00:00.000Z`)
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day
}

export function extractIsoDay(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? value.toISOString().slice(0, 10) : null
  }
  if (typeof value !== "string") return null
  const match = /^\s*(\d{4}-\d{2}-\d{2})(?:$|[Tt\s])/u.exec(value)
  return match && isValidIsoDay(match[1]) ? match[1] : null
}

/** True when a desk-relative path is an active `_shared/` Markdown file that can carry a point-in-time snapshot. */
export function isSnapshotEligibleSharedPath(relPath) {
  const segments = toPosixPath(relPath).split("/")
  if (segments[0] !== "_shared" || segments.length < 2) return false
  if (!segments.at(-1).endsWith(".md")) return false
  return !segments.slice(1, -1).some((segment) =>
    SNAPSHOT_EXCLUDED_SHARED_SEGMENTS.has(segment) || segment.startsWith("_archive"),
  )
}

/**
 * Extract a declared `YYYY-MM-DD` snapshot date from frontmatter (`as_of`, `snapshot_date`,
 * `snapshot`, `captured_at`, `data_as_of`) or the document's lead prose (first 25 non-blank lines
 * outside fenced code blocks). Returns the newest valid calendar date found, or `null`.
 */
export function extractDeclaredSnapshotDate(frontmatter, body) {
  if (frontmatter && typeof frontmatter === "object") {
    for (const key of SNAPSHOT_FRONTMATTER_KEYS) {
      const found = extractIsoDay(frontmatter[key])
      if (found !== null) return found
    }
  }
  if (typeof body !== "string" || body.length === 0) return null

  let newest = null
  let inFence = false
  let nonBlankLines = 0
  for (const line of body.split(/\r?\n/u)) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (line.trim() === "") continue
    nonBlankLines += 1
    if (nonBlankLines > SNAPSHOT_LEAD_LINES) break
    SNAPSHOT_PROSE_RE.lastIndex = 0
    for (const match of line.matchAll(SNAPSHOT_PROSE_RE)) {
      const before = line.slice(0, match.index)
      if (EFFECTIVE_PREFIX_RE.test(before)) continue
      const day = match[1]
      if (isValidIsoDay(day) && (newest === null || day > newest)) newest = day
    }
  }
  return newest
}

/** Extract dated `## YYYY-MM-DD HH:MM` or `## YYYY-MM-DD` entry headings from a `log.md` body. */
export function parseLogEntryHeadings(body) {
  if (typeof body !== "string" || body.length === 0) return []
  const entries = []
  for (const line of body.split(/\r?\n/u)) {
    const match = LOG_HEADING_RE.exec(line)
    if (match && isValidIsoDay(match[1].slice(0, 10))) entries.push(match[1])
  }
  return entries
}

function parseLogHeadingAsUtcMs(stamp) {
  return stamp.length === 10
    ? Date.parse(`${stamp}T00:00:00.000Z`)
    : Date.parse(`${stamp.replace(" ", "T")}:00.000Z`)
}

function countNewerLogEntries(entries, fileMs, logMs) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  const parsed = entries
    .filter((stamp) => typeof stamp === "string" && isValidIsoDay(stamp.slice(0, 10)))
    .map((stamp) => ({ timed: stamp.length > 10, utcMs: parseLogHeadingAsUtcMs(stamp) }))
  if (parsed.length === 0) return 0

  // `task_update`'s `log` writes `## YYYY-MM-DD HH:MM` in local time. Infer its timezone offset
  // from the newest timed heading against `log.md`'s UTC timestamp so comparisons stay deterministic
  // across machines and CI runners.
  const timed = parsed.filter((item) => item.timed)
  let offsetMs = 0
  if (timed.length > 0) {
    const newestTimed = Math.max(...timed.map((item) => item.utcMs))
    const diff = newestTimed - logMs
    if (Math.abs(diff) <= MAX_TZ_OFFSET_MS) {
      offsetMs = Math.round(diff / (15 * MINUTE_MS)) * (15 * MINUTE_MS)
    }
  }

  let newer = 0
  for (const item of parsed) {
    const adjustedMs = item.timed ? item.utcMs - offsetMs : item.utcMs
    if (adjustedMs > fileMs) newer += 1
  }
  return newer
}

/** Desk-relative task folder path owning `relPath`, preserving any `desks/<alias>/` crew prefix. */
export function owningTaskDir(relPath, track, taskSlug) {
  if (!track || !taskSlug) return null
  const segments = toPosixPath(relPath).split("/")
  if (segments.length >= 5 && segments[0] === "desks" && !segments[2].startsWith("_") && !segments[3].startsWith("_")) {
    return `${segments[0]}/${segments[1]}/${segments[2]}/${segments[3]}`
  }
  if (segments.length >= 3 && segments[0] !== "desks" && !segments[0].startsWith("_") && !segments[1].startsWith("_")) {
    return `${segments[0]}/${segments[1]}`
  }
  return null
}

/** True when `relPath` is a direct non-canonical sibling `.md` file inside `taskDir`. */
export function isDirectTaskSiblingDraft(relPath, taskDir) {
  if (!taskDir) return false
  const posix = toPosixPath(relPath)
  if (path.posix.dirname(posix) !== taskDir) return false
  const base = path.posix.basename(posix)
  return base.endsWith(".md") && !CANONICAL_TASK_FILES.has(base)
}

/**
 * Determine whether a direct sibling `.md` file inside an active task folder has been left behind
 * across newer `log.md` revisions. Returns `null` when fresh or not applicable.
 */
export function assessSiblingDraftFreshness({
  fileUpdatedAt,
  taskPath,
  taskStatus,
  logPath,
  logUpdatedAt,
  logEntries,
}) {
  if (TERMINAL_STATUSES.has(taskStatus)) return null
  const fileMs = Date.parse(fileUpdatedAt ?? "")
  const logMs = Date.parse(logUpdatedAt ?? "")
  if (Number.isNaN(fileMs) || Number.isNaN(logMs) || logMs <= fileMs) return null

  const gapMs = logMs - fileMs
  const stale = gapMs >= STALE_SIBLING_AGE_MS
    || (gapMs >= STALE_SIBLING_MULTI_ENTRY_AGE_MS && countNewerLogEntries(logEntries, fileMs, logMs) >= 2)
  if (!stale) return null

  const fileDate = extractIsoDay(fileUpdatedAt)
  const logDate = extractIsoDay(logUpdatedAt)
  return {
    stale: true,
    fileDate,
    logDate,
    reason: `sibling draft untouched since ${fileDate} while log.md moved on (${logDate}); verify current truth in ${taskPath} and ${logPath}, or archive with task_archive (track, slug, file)`,
  }
}

/**
 * Determine whether a declared `YYYY-MM-DD` snapshot date is past the freshness threshold.
 * Returns `null` when fresh or missing.
 */
export function assessSnapshotFreshness({
  snapshotDate,
  updatedAt,
  now = Date.now(),
  thresholdDays = SNAPSHOT_STALE_DAYS,
}) {
  if (!isValidIsoDay(snapshotDate)) return null
  const snapshotMs = Date.parse(`${snapshotDate}T00:00:00.000Z`)
  const ageDays = Math.floor((now - snapshotMs) / DAY_MS)
  if (ageDays <= thresholdDays) return null

  const updatedDay = extractIsoDay(updatedAt)
  const touchNote = updatedDay && updatedDay > snapshotDate
    ? ` even though the file was touched ${updatedDay}`
    : ""
  return {
    stale: true,
    snapshotDate,
    ageDays,
    thresholdDays,
    reason: `declared snapshot date ${snapshotDate} is ${ageDays} days old (threshold: ${thresholdDays} days)${touchNote}; verify facts before citing`,
  }
}

export function parseGitLogTimestamps(stdout) {
  const times = new Map()
  if (typeof stdout !== "string" || stdout.length === 0) return times
  let currentIso = null
  for (const raw of stdout.split("\0")) {
    if (!raw) continue
    if (raw.startsWith("\x1e")) {
      const ms = Date.parse(raw.slice(1).trim())
      currentIso = Number.isNaN(ms) ? null : new Date(ms).toISOString()
      continue
    }
    if (currentIso === null) continue
    const rel = toPosixPath(raw.replace(/^\r?\n/u, ""))
    if (rel && !times.has(rel)) times.set(rel, currentIso)
  }
  return times
}

export function parseGitDirtyPaths(stdout, prefix = "") {
  const dirty = new Set()
  if (typeof stdout !== "string" || stdout.length === 0) return dirty
  for (const entry of stdout.split("\0")) {
    if (entry.length <= 3) continue
    let rel = toPosixPath(entry.slice(3))
    if (prefix) {
      if (!rel.startsWith(prefix)) continue
      rel = rel.slice(prefix.length)
    }
    if (rel) dirty.add(rel)
  }
  return dirty
}

export function logArgs({ full = false } = {}) {
  return [
    "log",
    "--format=%x1e%aI",
    "--name-only",
    "--diff-filter=d",
    "--no-renames",
    "--relative",
    "-z",
    ...(full ? [] : [`--max-count=${GIT_LOG_MAX_COMMITS}`]),
  ]
}

function statusArgs(candidatePaths) {
  const base = ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]
  if (candidatePaths.length > 0 && candidatePaths.length <= GIT_STATUS_PATHSPEC_LIMIT) {
    return [...base, "--", ...candidatePaths.map((rel) => `:(literal)${rel}`)]
  }
  return base
}

function cacheKey(deskRoot, head) {
  return `${realpathSync(deskRoot)}\0${head}`
}

function saveCachedTimes(key, times) {
  if (commitTimeCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = commitTimeCache.keys().next().value
    commitTimeCache.delete(oldest)
  }
  commitTimeCache.set(key, times)
}

function runGitSync(deskRoot, args, spawnGit) {
  const fast = spawnGit === spawnSync ? fastGitAnswer(deskRoot, args) : null
  if (fast !== null) return fast
  try {
    return spawnGit("git", ["--no-optional-locks", "-C", deskRoot, ...args], {
      windowsHide: true,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    })
  } catch {
    return null
  }
}

async function runGitAsync(deskRoot, args, execGit) {
  const fast = execGit === execFileAsync ? fastGitAnswer(deskRoot, args) : null
  if (fast !== null) return fast
  try {
    const result = await execGit("git", ["--no-optional-locks", "-C", deskRoot, ...args], {
      windowsHide: true,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    })
    return { status: 0, stdout: result.stdout ?? "" }
  } catch {
    return null
  }
}

/**
 * Synchronous batched Git timestamp lookup (used by `desk_doctor` / `organizationFindings`).
 * Returns an empty context with zero Git calls for non-Git desks or empty candidate lists.
 */
export function readGitTimestampContext(deskRoot, candidatePaths = [], { spawnGit = spawnSync } = {}) {
  if (candidatePaths.length === 0 || !hasGitDir(deskRoot)) return EMPTY_GIT_CONTEXT
  const headRes = runGitSync(deskRoot, ["rev-parse", "--verify", "-q", "HEAD"], spawnGit)
  const head = headRes?.status === 0 ? String(headRes.stdout).trim() : ""
  if (!head) return EMPTY_GIT_CONTEXT

  const key = cacheKey(deskRoot, head)
  let commitTimes = commitTimeCache.get(key)
  if (!commitTimes) {
    const logRes = runGitSync(deskRoot, logArgs(), spawnGit)
    if (logRes?.status !== 0) return EMPTY_GIT_CONTEXT
    commitTimes = parseGitLogTimestamps(logRes.stdout)
    saveCachedTimes(key, commitTimes)
  }

  const prefixRes = runGitSync(deskRoot, ["rev-parse", "--show-prefix"], spawnGit)
  const prefix = prefixRes?.status === 0 ? String(prefixRes.stdout).replace(/\r?\n$/u, "") : ""
  const statusRes = runGitSync(deskRoot, statusArgs(candidatePaths), spawnGit)
  if (statusRes?.status !== 0) return EMPTY_GIT_CONTEXT
  return { head, commitTimes, dirty: parseGitDirtyPaths(statusRes.stdout, prefix) }
}

/**
 * Asynchronous batched Git timestamp lookup (used by `discover` so `search.warm()` never blocks
 * the event loop). Shares the `(realRoot, head)` commit-time cache with `readGitTimestampContext`.
 */
export async function readGitTimestampContextAsync(deskRoot, candidatePaths = [], { execGit = execFileAsync, person } = {}) {
  if (candidatePaths.length === 0 || !hasGitDir(deskRoot)) return EMPTY_GIT_CONTEXT
  const headRes = await runGitAsync(deskRoot, ["rev-parse", "--verify", "-q", "HEAD"], execGit)
  const head = headRes?.status === 0 ? String(headRes.stdout).trim() : ""
  if (!head) return EMPTY_GIT_CONTEXT

  // Never let a large Crew query drop its path restriction, or reuse a different member's history.
  const roots = person ? [`desks/${person}`, "_meta", "_shared"] : []
  const key = person ? `${cacheKey(deskRoot, head)}\0${person}` : cacheKey(deskRoot, head)
  let commitTimes = commitTimeCache.get(key)
  if (!commitTimes) {
    const args = logArgs()
    if (person) args.push("--", ...roots.map(root => `:(literal)${root}`))
    const logRes = await runGitAsync(deskRoot, args, execGit)
    if (logRes?.status !== 0) return EMPTY_GIT_CONTEXT
    commitTimes = parseGitLogTimestamps(logRes.stdout)
    saveCachedTimes(key, commitTimes)
  }

  const prefixRes = await runGitAsync(deskRoot, ["rev-parse", "--show-prefix"], execGit)
  const prefix = prefixRes?.status === 0 ? String(prefixRes.stdout).replace(/\r?\n$/u, "") : ""
  const statusRes = await runGitAsync(deskRoot, statusArgs(person ? roots : candidatePaths), execGit)
  if (statusRes?.status !== 0) return EMPTY_GIT_CONTEXT
  return { head, commitTimes, dirty: parseGitDirtyPaths(statusRes.stdout, prefix) }
}

/**
 * Resolve a file's effective `updated_at`: explicit frontmatter first, then its last Git commit
 * author timestamp when cleanly tracked, and finally its filesystem `mtime` as UTC ISO 8601.
 */
export function resolveFileUpdatedAt({ frontmatterUpdated, relPath, mtimeMs, gitContext }) {
  if (frontmatterUpdated != null) return frontmatterUpdated
  const posix = toPosixPath(relPath)
  if (gitContext && !gitContext.dirty.has(posix) && gitContext.commitTimes.has(posix)) {
    return gitContext.commitTimes.get(posix)
  }
  return isoFromMs(mtimeMs)
}
