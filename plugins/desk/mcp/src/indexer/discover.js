// discover.js — walk a desk root and enumerate the .md files that get indexed.
//
// Per planning Unit 4 + desk-search-design §2 + 1.1 archive-search amendment:
//   In scope: task.md, planning.md, doing.md, feedback.md, friction notes
//             (cross-cutting at _meta/friction.md + track-local under
//             _friction/*.md), lesson notes at _meta/tips/*.md, and the
//             AGENTS.md session start prints (the desk's and a person's
//             desks/<alias>/AGENTS.md), where lesson_add records lessons, and the
//             LESSONS.md shelf beside each, where it moves older ones. Docs under
//             any _archive/ ancestor ARE indexed too, but flagged
//             `is_archived: true` so search tools can scope them in or out.
//   Skipped: node_modules/, .state/, .git/, and .bak files.
//
// 1.1 rationale: archive = preserve for future recall, not delete. The
// reason we move things to _archive/ is precisely so we can come back to
// them later — making them searchable is the whole point. v1.0 erroneously
// skipped archive at index time, which made historical recall impossible.
// 1.1 indexes everything; per-tool defaults in search.js decide whether
// archive is included by default (desk_recall: yes, desk_search: no).
//
// For each match we compute kind/track/task_slug from the path shape, parse
// frontmatter (tolerant — falls back to {} on parse failure), hash the
// contents (sha256) for dirty-detection, and capture mtime as a fast first
// pass.

import { promises as fs } from "node:fs"
import { createHash } from "node:crypto"
import * as path from "node:path"
import matter from "gray-matter"
import { toDeskPath } from "../util/paths.js"
import {
  exclusionForPath,
  hasGitignoreNegation,
  loadExclusionRules,
} from "./exclusions.js"
import {
  extractDeclaredSnapshotDate,
  isSnapshotEligibleSharedPath,
  parseLogEntryHeadings,
  readGitTimestampContextAsync,
  resolveFileUpdatedAt,
} from "../desk/freshness.js"

/**
 * Filenames we always pick up regardless of where they sit in the tree.
 * `merged-task.md` is the card of a duplicate task merged into the task that
 * keeps the job (`task_update` with `into_task`, M4-5). It is indexed with the
 * kind `merged-task`, never `task`, so its content stays searchable without
 * counting as a live task.
 */
const TASK_DOC_BASENAMES = new Set([
  "task.md",
  "planning.md",
  "doing.md",
  "feedback.md",
  "merged-task.md",
])

/** The desk's own instructions, at its root or at a person's `desks/<alias>/`. */
const AGENTS_MD = "AGENTS.md"
// The lessons shelf beside it, where lesson_add moves the lessons AGENTS.md has no room for.
const LESSONS_MD = "LESSONS.md"

/** Directory names that short-circuit recursion (we never descend in). */
const SKIP_DIRS = new Set([
  "node_modules",
  ".state",
  ".git",
])

/**
 * Shared-workspace transparency: under the `--person <alias>` write-prefix,
 * docs live at `desks/<alias>/<rest…>`. Strip the two leading `desks/<alias>`
 * segments so isIndexable/classify operate on the same path shapes they always
 * have. A bare `desks/` with nothing after the alias is left untouched (no
 * meaningful doc lives directly at `desks/<alias>`). Pure + idempotent —
 * top-level (OFF-mode) paths pass through unchanged because they don't start
 * with `desks/`.
 *
 * Exposed for tests.
 */
function stripPersonPrefix(relPath) {
  const segments = toDeskPath(relPath).split("/")
  if (segments.length > 2 && segments[0] === "desks") {
    return segments.slice(2).join("/")
  }
  return toDeskPath(relPath)
}

/**
 * Walk `deskRoot` and return an array of indexable doc descriptors.
 *
 * @param {string} deskRoot — absolute path to desk workspace.
 * @returns {Promise<Array<DocDescriptor>>}
 *
 * Each descriptor: { path (relative), absPath, kind, track, task_slug,
 *                    status, schema_version, created_at, updated_at,
 *                    hash, mtime, frontmatter, body }
 */
// `cache` (from createDiscoverCache), kept by a long-lived caller, lets a file whose size and modification time are
// unchanged be reused without reading it again, and lets `rediscover` update the list from changed paths alone.
export function createDiscoverCache() {
  return { docs: new Map(), rules: null }
}

// rebuildIndex calls discover itself, and its source is pinned by the shared artifacts' source hash, so a caller that
// reaches discover through it hands over its cache here, just before that call; the next discover of `deskRoot` in the
// same turn takes it. With `changed` (after a full run with that cache) it rereads only those paths.
let handOver = null

export function useForNextDiscover(deskRoot, cache, changed, { strict = false } = {}) {
  handOver = deskRoot === null ? null : { deskRoot, cache, changed, strict }
}

// Recovery needs a complete fresh corpus: strict reads reject omissions instead of reusing cache or skipping failures.
export async function discover(deskRoot, { signal, cache = null, strict = false } = {}) {
  const handed = handOver?.deskRoot === deskRoot ? handOver : null
  if (handed) handOver = null
  strict ||= handed?.strict === true
  if (handed?.changed && !strict) return rediscover(deskRoot, { cache: handed.cache, changed: handed.changed, signal })
  cache = strict ? null : handed?.cache ?? cache
  throwIfAborted(signal)
  const results = []
  const exclusionRules = await loadExclusionRules({ deskRoot })
  await walk(deskRoot, deskRoot, results, signal, exclusionRules, cache?.docs ?? null, strict)
  throwIfAborted(signal)
  await populateFileUpdatedAt(deskRoot, results, signal)
  throwIfAborted(signal)
  if (cache) {
    cache.rules = exclusionRules
    const found = new Set(results.map((doc) => doc.path))
    for (const rel of cache.docs.keys()) if (!found.has(rel)) cache.docs.delete(rel)
  }
  // Stable ordering — easier to reason about in tests and in CLI output.
  results.sort((a, b) => a.path.localeCompare(b.path))
  return results
}

async function walk(deskRoot, dir, out, signal, exclusionRules, cache, strict) {
  throwIfAborted(signal)
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    if (err.code === "ENOENT" && !strict) return
    throw err
  }
  throwIfAborted(signal)
  for (const ent of entries) {
    throwIfAborted(signal)
    const name = ent.name
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      // 1.1: archive dirs DO get walked. Docs under them are flagged
      // is_archived=true in describeDoc and per-tool search defaults
      // decide whether to include them.
      const sub = path.join(dir, name)
      const relDir = toDeskPath(path.relative(deskRoot, sub))
      if (shouldSkipDirectory(relDir, exclusionRules)) continue
      await walk(deskRoot, sub, out, signal, exclusionRules, cache, strict)
      continue
    }
    if (!ent.isFile()) continue
    if (name.endsWith(".bak")) continue
    if (!name.endsWith(".md")) continue

    const abs = path.join(dir, name)
    const rel = toDeskPath(path.relative(deskRoot, abs))
    if (isExcluded(rel, exclusionRules)) continue
    if (!isIndexable(rel)) continue

    const desc = cache ? await describeCached(deskRoot, abs, rel, signal, cache) : await describeDoc(deskRoot, abs, rel, signal, strict)
    if (desc) out.push(desc)
  }
}

async function describeCached(deskRoot, abs, rel, signal, cache) {
  let stat
  try {
    stat = await fs.stat(abs)
  } catch {
    return null
  }
  const hit = cache.get(rel)
  if (hit?.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.desc
  const desc = await describeDoc(deskRoot, abs, rel, signal)
  if (desc) cache.set(rel, { mtimeMs: stat.mtimeMs, size: stat.size, desc })
  return desc
}

/** After a full `discover` with `cache`: the same list, rereading only the desk-relative `.md` paths in `changed`. */
async function rediscover(deskRoot, { cache, changed, signal }) {
  const reread = []
  for (const rel of changed) {
    const desc = inScope(rel, cache.rules) ? await describeCached(deskRoot, path.join(deskRoot, ...rel.split("/")), rel, signal, cache.docs) : null
    if (desc === null) cache.docs.delete(rel)
    else reread.push(desc)
  }
  await populateFileUpdatedAt(deskRoot, reread, signal)
  return [...cache.docs.values()].map((entry) => entry.desc).sort((a, b) => a.path.localeCompare(b.path))
}

async function populateFileUpdatedAt(deskRoot, docs, signal) {
  const needingFallback = docs.filter((doc) => doc.frontmatter_updated === null)
  if (needingFallback.length === 0) return
  throwIfAborted(signal)
  const gitContext = await readGitTimestampContextAsync(
    deskRoot,
    needingFallback.map((doc) => doc.path),
  )
  throwIfAborted(signal)
  for (const doc of needingFallback) {
    doc.updated_at = resolveFileUpdatedAt({
      frontmatterUpdated: null,
      relPath: doc.path,
      mtimeMs: doc.mtime,
      gitContext,
    })
  }
}

// Whether a walk reaches and keeps `rel`.
function inScope(rel, rules) {
  const parts = rel.split("/")
  for (let i = 1; i < parts.length; i++) {
    if (SKIP_DIRS.has(parts[i - 1]) || shouldSkipDirectory(parts.slice(0, i).join("/"), rules)) return false
  }
  return rel.endsWith(".md") && !isExcluded(rel, rules) && isIndexable(rel)
}

function isExcluded(relPath, rules) {
  return exclusionForPath(relPath, rules).excluded
}

function shouldSkipDirectory(relPath, rules) {
  const decision = exclusionForPath(relPath, rules)
  if (!decision.excluded) return false
  if (decision.reason !== "gitignore") return true
  return !hasGitignoreNegation(rules)
}

/**
 * Decide whether a relative path is one of the doc shapes we index. Exposed
 * for tests.
 *
 * 1.1 amendment: any `.md` file under any `_archive/` ancestor is indexable
 * regardless of basename. Migrated archive content preserves legacy filenames
 * (`<date>-<slug>-planning-<topic>.md`) that don't match the new shape grammar
 * but is still semantically valuable for historical recall.
 */
export function isIndexable(relPath) {
  // Shared-workspace read-across: every `.md` under `_shared/` (the
  // team-neutral facts in `_shared/landscape/`, agreed decisions in
  // `_shared/decisions/`, initiatives in `_shared/tracks/`, and shared
  // meetings in `_shared/meetings/`) is indexable regardless of filename. These docs
  // have arbitrary names (`glossary.md`, `nova-and-twa.md`) that don't match
  // the task-doc vocabulary, but they're the shared brain every agent reads —
  // so `desk_search` must span them. Behavior-preserving: single-desk
  // workspaces have no `_shared/` dir, so this is purely additive. Checked
  // against the raw relPath (NOT the person-stripped remainder) because
  // `_shared/` always lives at the repo root, never under `desks/<alias>/`.
  const rawSegments = toDeskPath(relPath).split("/")
  if (
    rawSegments[0] === "_shared" &&
    rawSegments.length > 1 &&
    rawSegments[rawSegments.length - 1].endsWith(".md")
  ) {
    return true
  }

  // Remap-transparency: classify the desk-relative remainder, ignoring any
  // leading `desks/<alias>/` write-prefix.
  const segments = stripPersonPrefix(relPath).split("/")
  const base = segments[segments.length - 1]
  if (TASK_DOC_BASENAMES.has(base)) return true

  // The AGENTS.md session start prints: lesson_add writes lessons there, so search must find them.
  if (segments.length === 1 && (base === AGENTS_MD || base === LESSONS_MD)) return true

  // 1.1: any .md file under an _archive/ ancestor counts. Archived = preserved
  // for future recall, the whole point is searchability.
  const underArchive = segments
    .slice(0, -1)
    .some((s) => s === "_archive" || s.startsWith("_archive"))
  if (underArchive && base.endsWith(".md")) return true

  // Lessons: _meta/tips/<topic>.md (any depth under _meta/tips ok)
  const tipsIdx = segments.indexOf("tips")
  if (
    tipsIdx > 0 &&
    segments[tipsIdx - 1] === "_meta" &&
    base.endsWith(".md")
  ) {
    return true
  }

  // Cross-cutting friction register: _meta/friction.md
  if (segments.length === 2 && segments[0] === "_meta" && base === "friction.md") {
    return true
  }

  // Track-local friction: <track>/_friction/<file>.md
  const fricIdx = segments.indexOf("_friction")
  if (fricIdx >= 0 && base.endsWith(".md")) {
    return true
  }

  // A track's own card, so a track with no tasks is still found.
  if (isTrackCard(segments)) return true

  // Every other Markdown file inside a track (a task's runbook, notes or evidence, at any depth) is desk context too.
  if (inTrack(segments) && base.endsWith(".md")) return true

  return false
}

/**
 * Classify a relative path. Pure function — exposed for tests.
 *
 * @returns {{ kind: string, track: string|null, task_slug: string|null }}
 */
export function classify(relPath) {
  // Shared-workspace facts/decisions: `_shared/**.md` is team-neutral content
  // (read by everyone, owned by no single desk). Report kind=shared,
  // track-less. Checked against the raw relPath because `_shared/` lives at
  // the repo root, not under any `desks/<alias>/` prefix.
  const rawSegments = toDeskPath(relPath).split("/")
  if (rawSegments[0] === "_shared" && rawSegments.length > 1) {
    return { kind: "shared", track: null, task_slug: null }
  }

  // Remap-transparency: attribute against the desk-relative remainder, so a
  // doc at `desks/<alias>/<track>/<slug>/task.md` reports track=<track>, not
  // "desks". OFF-mode top-level paths pass through unchanged.
  const segments = stripPersonPrefix(relPath).split("/")
  const base = segments[segments.length - 1]

  if (TASK_DOC_BASENAMES.has(base)) {
    // task docs always live at <track>/<slug>/<base>.
    if (segments.length >= 3) {
      const track = segments[0]
      const task_slug = segments[segments.length - 2]
      const kind = base.replace(/\.md$/, "")
      return { kind, track, task_slug }
    }
    return { kind: base.replace(/\.md$/, ""), track: null, task_slug: null }
  }

  if (segments.length === 1 && base === AGENTS_MD) return { kind: "instructions", track: null, task_slug: null }
  if (segments.length === 1 && base === LESSONS_MD) return { kind: "lesson", track: null, task_slug: null }

  // 1.1: archived legacy filenames. Infer kind from the basename pattern
  // (`<date>-planning-<topic>.md`, `<date>-doing-<topic>.md`); fall back to
  // `archive` for anything else.
  const underArchive = segments.some((s) => s === "_archive" || s.startsWith("_archive"))
  if (underArchive && base.endsWith(".md")) {
    const stem = base.replace(/\.md$/, "")
    let kind = "archive"
    if (/-planning-/.test(stem) || stem.startsWith("planning-")) kind = "planning"
    else if (/-doing-/.test(stem) || stem.startsWith("doing-")) kind = "doing"
    else if (/-feedback-/.test(stem) || stem.startsWith("feedback-")) kind = "feedback"
    return { kind, track: null, task_slug: null }
  }

  // Lessons under _meta/tips/.
  if (segments.includes("_meta") && segments.includes("tips")) {
    return { kind: "lesson", track: null, task_slug: null }
  }

  // Cross-cutting friction: _meta/friction.md.
  if (segments[0] === "_meta" && base === "friction.md") {
    return { kind: "friction", track: null, task_slug: null }
  }

  // Track-local friction: <track>/_friction/<file>.md.
  const fricIdx = segments.indexOf("_friction")
  if (fricIdx > 0) {
    return { kind: "friction", track: segments[0], task_slug: null }
  }

  if (isTrackCard(segments)) return { kind: "track", track: segments[0], task_slug: null }

  if (inTrack(segments)) return { kind: "task-file", track: segments[0], task_slug: segments[1].startsWith("_") ? null : segments[1] }

  return { kind: "other", track: null, task_slug: null }
}

// `<track>/track.md`, outside the desk's reserved `_` and `.` folders.
const isTrackCard = (segments) => segments.length === 2 && segments[1] === "track.md" && !/^[_.]/u.test(segments[0])

// `<track>/<folder>/…/<file>`: below a track's own folder, outside the desk's reserved `_` and `.` folders.
const inTrack = (segments) => segments.length >= 3 && !/^[_.]/u.test(segments[0])

async function describeDoc(deskRoot, abs, rel, signal, strict = false) {
  throwIfAborted(signal)
  let raw
  let stat
  try {
    raw = await fs.readFile(abs, "utf8")
    throwIfAborted(signal)
    stat = await fs.stat(abs)
  } catch (err) {
    if (strict || err.name === "AbortError") throw err
    // File vanished or unreadable mid-walk; skip silently.
    return null
  }
  throwIfAborted(signal)
  let parsed
  try {
    parsed = matter(raw, {})
  } catch {
    // Malformed frontmatter — index anyway, just with empty metadata.
    parsed = { data: {}, content: raw }
  }
  const fm = parsed.data
  const body = parsed.content
  const hash = createHash("sha256").update(raw).digest("hex")
  const { kind, track, task_slug } = classify(rel)
  // is_archived: any ancestor directory in the path is named `_archive`
  // (or starts with `_archive`). Matches the v1.0 skip predicate but
  // now stored as a flag instead of an exclusion.
  const segments = rel.split("/")
  const is_archived = segments
    .slice(0, -1) // exclude the filename itself
    .some((s) => s === "_archive" || s.startsWith("_archive"))

  const frontmatterUpdated = normalizeDate(fm.updated ?? fm.updated_at ?? null)
  const snapshot_date = kind === "shared" && !is_archived && isSnapshotEligibleSharedPath(rel)
    ? extractDeclaredSnapshotDate(fm, body)
    : null
  const log_entries = kind === "task-file" && !is_archived && task_slug !== null && path.posix.basename(rel) === "log.md"
    ? parseLogEntryHeadings(body)
    : null

  return {
    path: rel,
    absPath: abs,
    kind,
    track,
    task_slug,
    status: typeof fm.status === "string" ? fm.status : null,
    schema_version:
      typeof fm.schema_version === "number" ? fm.schema_version : 0,
    created_at: normalizeDate(fm.created ?? fm.created_at ?? null),
    frontmatter_updated: frontmatterUpdated,
    updated_at: frontmatterUpdated,
    snapshot_date,
    log_entries,
    hash,
    mtime: Math.floor(stat.mtimeMs),
    is_archived,
    frontmatter: fm,
    body,
    raw,
  }
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return
  const err = new Error("operation aborted")
  err.name = "AbortError"
  throw err
}

/**
 * Normalize a frontmatter date value to a string. gray-matter (via js-yaml)
 * eagerly parses unquoted ISO-shaped dates (e.g. `2026-05-01`) into Date
 * objects; we want the on-disk representation as a string so SQLite stores a
 * stable TEXT value and downstream comparisons stay string-based.
 *
 * Exposed for tests.
 */
export function normalizeDate(value) {
  if (value == null) return null
  if (value instanceof Date) {
    // YYYY-MM-DD when the original looked date-only (midnight UTC), else
    // full ISO. The heuristic: if time component is exactly midnight UTC,
    // emit YYYY-MM-DD; gray-matter parses bare date-only strings to that.
    const iso = value.toISOString()
    if (iso.endsWith("T00:00:00.000Z")) return iso.slice(0, 10)
    return iso
  }
  if (typeof value === "string") return value
  return String(value)
}
