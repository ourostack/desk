// discover.js — walk a desk root and enumerate the .md files that get indexed.
//
// Per planning Unit 4 + desk-search-design §2 + 1.1 archive-search amendment:
//   In scope: task.md, planning.md, doing.md, feedback.md, friction notes
//             (_meta/_friction/*.md, the older _meta/friction.md and a track's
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
// Strict reads reject anything unreadable instead of leaving it out.
export async function discover(deskRoot, { signal, strict = false, person } = {}) {
  const results = await describeFiles(deskRoot, await listFiles(deskRoot, { signal, strict, person }), { signal, strict, person })
  // Stable ordering — easier to reason about in tests and in CLI output.
  return results.sort((a, b) => a.path.localeCompare(b.path))
}

/** The folders of a Crew workspace a member's reads cover: their own desk and what everyone shares. */
export const memberRoots = (person) => [`desks/${person}`, "_meta", "_shared"]

// Whether a member's read may enter or keep a path; null when no member scopes it.
export function memberReads(person) {
  if (!person) return null
  const roots = memberRoots(person)
  return (rel) => rel === "desks" || roots.some((root) => rel === root || rel.startsWith(`${root}/`))
}

// A task.md inside a note or attachment is searchable text, but its parent isn't a card.
// Only strip a Crew prefix on a member's desk: a solo track can itself be called "desks".
export function taskTrack(file, slug, person) {
  if (person && !file.startsWith(`desks/${person}/`)) return null
  const rel = person ? file.slice(`desks/${person}/`.length) : file
  const match = /^(?:_archive\/)?([^._/][^/]*)\/(?:_archive\/)?([^._/][^/]*)\/task\.md$/u.exec(rel)
  return match && match[2] === slug ? match[1] : null
}

/** The absolute path of `rel` when these reads may open it: a real file inside the desk (or the member's folders), through no link and not excluded. Null otherwise. */
export async function readableFile(deskRoot, rel, { person }) {
  if (!(await readablePath(deskRoot, rel, { person }))) return null
  const file = path.join(deskRoot, rel)
  // The real path has every link followed and each name as the disk spells it, so a link or another spelling of an excluded file differs here.
  if (await fs.realpath(file).catch(() => null) !== path.join(await fs.realpath(deskRoot), rel)) return null
  const stat = await fs.lstat(file)
  return stat.isFile() && stat.nlink === 1 ? file : null
}

/** Whether these reads would open a file at `rel`, going by its name alone: desk_save asks before it writes a shared file nobody could read back. */
export async function readablePath(deskRoot, rel, { person }) {
  const parts = rel.split("/")
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) return false
  const allowed = memberReads(person)
  return (!allowed || allowed(rel)) && inWalk(parts, rel, await rulesAbove(deskRoot, [rel]))
}

// The `.gitignore` rules that can reach `paths`: those of the folders above them. A look through every folder of the desk for one saved file kept its search waiting until the whole desk was read.
function rulesAbove(deskRoot, paths) {
  const above = new Set(paths.flatMap((rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))
  return loadExclusionRules({ deskRoot, allowed: (dir) => above.has(dir) })
}

/** The indexable files of the desk, or only those among the desk-relative paths in `changed`, each `{ path, absPath, mtimeMs, size }`. Nothing is read. */
export async function listFiles(deskRoot, { signal, strict, changed = null, person, activeOnly, descend }) {
  throwIfAborted(signal)
  // Prune before either walk, including .gitignore discovery.
  const allowed = memberReads(person)
  let paths = []
  if (changed === null) {
    const enter = (dir) => (!allowed || allowed(dir)) && (!activeOnly || !isArchived(`${dir}/`)) && (!descend || descend(dir))
    const rules = await loadExclusionRules({ deskRoot, allowed: enter })
    await walk(deskRoot, deskRoot, paths, signal, rules, strict, allowed, enter)
  } else {
    const named = [...changed].filter((rel) => (!allowed || allowed(rel)) && (!activeOnly || !isArchived(rel)))
    const rules = await rulesAbove(deskRoot, named)
    paths = named.filter((rel) => inScope(rel, rules))
  }
  const files = []
  for (const rel of paths) {
    throwIfAborted(signal)
    const absPath = path.join(deskRoot, ...rel.split("/"))
    try {
      const stat = person === undefined ? await fs.stat(absPath) : await fs.lstat(absPath)
      if (stat.isFile() && stat.nlink === 1) files.push({ path: rel, absPath, mtimeMs: stat.mtimeMs, size: stat.size })
    } catch (error) {
      if (strict) throw error
    }
  }
  return files
}

/** Reads and describes `files` from listFiles. A file that cannot be read is left out. */
export async function describeFiles(deskRoot, files, { signal, strict, person, gitContext, includeRaw, taskSlug }) {
  const results = []
  for (const file of files) {
    const desc = await describeDoc(file, signal, strict, includeRaw)
    if (desc) results.push(desc)
  }
  // A folder lookup needs the log's presence, not its history.
  await populateFileUpdatedAt(deskRoot, taskSlug ? results.filter(doc => doc.kind === "task") : results, signal, { person, gitContext })
  throwIfAborted(signal)
  return results
}

async function walk(deskRoot, dir, out, signal, exclusionRules, strict, allowed, enter) {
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
      if (!enter(relDir)) continue
      if (shouldSkipDirectory(relDir, exclusionRules)) continue
      await walk(deskRoot, sub, out, signal, exclusionRules, strict, allowed, enter)
      continue
    }
    if (!ent.isFile()) continue
    if (name.endsWith(".bak")) continue
    if (!name.endsWith(".md")) continue

    const rel = toDeskPath(path.relative(deskRoot, path.join(dir, name)))
    if (allowed && !allowed(rel)) continue
    if (isExcluded(rel, exclusionRules)) continue
    if (!isIndexable(rel) && !(allowed && rel.startsWith("_meta/"))) continue
    out.push(rel)
  }
}

/** Whether `rel` lies under a folder whose name starts with `_archive`. */
export const isArchived = (rel) => rel.split("/").slice(0, -1).some((s) => s.startsWith("_archive"))

/** Sets `updated_at` on each of `docs` whose frontmatter gives none: its last commit's time, or its modification time while it has changes Git does not hold. */
export async function populateFileUpdatedAt(deskRoot, docs, signal, { person, gitContext } = {}) {
  const needingFallback = docs.filter((doc) => doc.frontmatter_updated === null)
  if (needingFallback.length === 0) return
  throwIfAborted(signal)
  if (typeof gitContext === "function") gitContext = await gitContext()
  gitContext ??= await readGitTimestampContextAsync(
    deskRoot,
    needingFallback.map((doc) => doc.path),
    { person },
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
  return inWalk(rel.split("/"), rel, rules) && isIndexable(rel)
}

export function inWalk(parts, rel, rules) {
  for (let i = 1; i < parts.length; i++) {
    if (SKIP_DIRS.has(parts[i - 1]) || shouldSkipDirectory(parts.slice(0, i).join("/"), rules)) return false
  }
  return rel.endsWith(".md") && !isExcluded(rel, rules)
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
  if (segments[0] === "_planning" && base.endsWith(".md")) return true
  if (TASK_DOC_BASENAMES.has(base)) return true

  // The AGENTS.md session start prints: lesson_add writes lessons there, so search must find them.
  if (segments.length === 1 && (base === AGENTS_MD || base === LESSONS_MD)) return true

  // 1.1: any .md file under an _archive/ ancestor counts. Archived = preserved
  // for future recall, the whole point is searchability.
  if (isArchived(segments.join("/")) && base.endsWith(".md")) return true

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

  // Friction, one file per entry: _meta/_friction/<file>.md or <track>/_friction/<file>.md
  const fricIdx = segments.indexOf("_friction")
  if (fricIdx >= 0 && base.endsWith(".md")) {
    return true
  }

  // A track's own card, so a track with no tasks is still found.
  if (isTrackCard(segments)) return true

  // Every other Markdown file a person keeps is desk context too: a task's runbook or evidence at any depth, or a plain note in no track
  // (`notes/dentist.md`). Loose files count on a Crew member's own desk, but not at a repository's root, where a README lives.
  return base.endsWith(".md") && !/^[_.]/u.test(segments[0]) && (segments.length > 1 || (rawSegments[0] === "desks" && rawSegments.length > 2))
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

  // Friction, one file per entry: _meta/_friction/<file>.md or <track>/_friction/<file>.md.
  const fricIdx = segments.indexOf("_friction")
  if (fricIdx > 0) {
    return { kind: "friction", track: segments[0] === "_meta" ? null : segments[0], task_slug: null }
  }

  if (isTrackCard(segments)) return { kind: "track", track: segments[0], task_slug: null }

  if (inTrack(segments)) return { kind: "task-file", track: segments[0], task_slug: segments[1].startsWith("_") ? null : segments[1] }

  return { kind: "other", track: null, task_slug: null }
}

// `<track>/track.md`, outside the desk's reserved `_` and `.` folders.
const isTrackCard = (segments) => segments.length === 2 && segments[1] === "track.md" && !/^[_.]/u.test(segments[0])

// `<track>/<folder>/…/<file>`: below a track's own folder, outside the desk's reserved `_` and `.` folders.
const inTrack = (segments) => segments.length >= 3 && !/^[_.]/u.test(segments[0])

async function describeDoc({ path: rel, absPath, mtimeMs, size, content }, signal, strict, includeRaw) {
  throwIfAborted(signal)
  let raw
  try {
    raw = content ?? await fs.readFile(absPath, "utf8")
  } catch (err) {
    if (strict) throw err
    // File vanished or unreadable mid-walk; skip silently.
    return null
  }
  throwIfAborted(signal)
  if (includeRaw && !includeRaw(rel, raw)) return null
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
  const is_archived = isArchived(rel)

  const frontmatterUpdated = normalizeDate(fm.updated ?? fm.updated_at ?? null)
  const snapshot_date = kind === "shared" && !is_archived && isSnapshotEligibleSharedPath(rel)
    ? extractDeclaredSnapshotDate(fm, body)
    : null
  const log_entries = kind === "task-file" && !is_archived && task_slug !== null && path.posix.basename(rel) === "log.md"
    ? parseLogEntryHeadings(body)
    : null

  return {
    path: rel,
    absPath,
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
    mtime: mtimeMs,
    size,
    is_archived,
    frontmatter: fm,
    body,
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
