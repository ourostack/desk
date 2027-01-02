// Public search tools go to the session's search engine (src/search/engine.js), or to the files before it starts.
// The indexed backends here rank exact-word results over an index database: the engine's shared file, or a
// disposable corpus read straight from the files (src/search/direct-lexical.js). Meaning-based ranking lives in the
// engine; these rank by BM25, recency, state and the active-iteration pin (util/rank.js).

import { lstatSync, readFileSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { toDeskPath } from "../util/paths.js"
import { describeDesk } from "../util/desk-owner.js"
import { searchRouter } from "../search/files-router.js"
import { readDesks } from "../desk/read-desks.js"
import { fastGitAnswer, gitDirs } from "../runtime/fast-refs.js"
import { runGitRead } from "../runtime/git-read-worker.js"
import { answerWithin, searchFiles } from "../search/read-files.js"
import { readEnv } from "../search/fetched.js"
import { readableFile, taskTrack } from "../indexer/discover.js"
import { fileRevision } from "../util/revision.js"
import { objectInput } from "../util/object-input.js"
import {
  combineScore,
  normalizeBm25,
  recencyDecay,
  stateBias,
} from "../util/rank.js"
import {
  AGING_SNAPSHOT_MULTIPLIER,
  FRESH_SIBLING_MULTIPLIER,
  STALE_SIBLING_MULTIPLIER,
  assessSiblingDraftFreshness,
  assessSnapshotFreshness,
  isDirectTaskSiblingDraft,
  owningTaskDir,
} from "../desk/freshness.js"

const DEFAULT_LIMIT = 10
const LONG_WAIT_MS = 10_000
export const MAX_LIMIT = 50
const SNIPPET_MAX_CHARS = 280

// tool_schema_parity.test.js checks the fields used by these tools and their indexed backends.
export const DESK_SEARCH_FIELDS = ["query", "limit", "filters", "scope", "newest", "desks", "path"]
export const DESK_RECALL_FIELDS = ["topic", "limit", "scope", "desks"]
/**
 * Read `<deskRoot>/_meta/featured.md` and return the first track slug listed
 * (one per line). Returns null when absent or empty.
 */
async function readFeaturedTrack(deskRoot) {
  try {
    const raw = await fs.readFile(
      path.join(deskRoot, "_meta", "featured.md"),
      "utf8",
    )
    for (const line of raw.split("\n")) {
      const trimmed = line.trim()
      if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        return trimmed
      }
    }
    return null
  } catch (err) {
    if (err.code === "ENOENT") return null
    throw err
  }
}

/**
 * Find the active-iteration directory (relative to deskRoot) for the
 * featured track's task(s). Per planning Unit 5: "first featured track's
 * active iteration (the most recent iterations.history[] entry with
 * outcome: in-progress)".
 *
 * Returns a Set of relative-path prefixes such that any chunk whose doc.path
 * starts with one of these strings gets the +0.30 pin bonus.
 */
function computePinPrefixes(db, featuredTrack) {
  if (!featuredTrack) {
    return new Set()
  }

  // Pull all task.md docs in the featured track that have iteration history.
  const taskRows = db
    .prepare(
      "SELECT path, frontmatter FROM docs WHERE track = ? AND kind = 'task'",
    )
    .all(featuredTrack)

  const prefixes = new Set()
  for (const row of taskRows) {
    let fm
    const frontmatter =
      typeof row.frontmatter === "string" && row.frontmatter.length
        ? row.frontmatter
        : "{}"
    try {
      fm = JSON.parse(frontmatter)
    } catch {
      continue
    }
    const history = fm?.iterations?.history
    if (!Array.isArray(history)) continue
    // Walk in reverse — most-recent first — and take the first entry
    // with outcome=in-progress (per Unit 5 spec). Tolerate string variants.
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i]
      if (!entry || typeof entry !== "object") continue
      const outcome =
        typeof entry.outcome === "string" ? entry.outcome.toLowerCase() : ""
      if (outcome !== "in-progress") continue
      if (typeof entry.path !== "string" || !entry.path.length) continue
      // entry.path is relative to the task dir (e.g. "./OrderService/...").
      // Normalize against the task dir so we get a desk-root-relative prefix.
      const taskDir = path.posix.dirname(toDeskPath(row.path))
      let rel = entry.path.replace(/^\.\//, "")
      const combined = path.posix.join(taskDir, toDeskPath(rel))
      prefixes.add(combined)
      break
    }
  }
  return prefixes
}

/** True if `docPath` falls under any of the pin prefixes. */
function isPinned(docPath, pinPrefixes) {
  if (!pinPrefixes.size) {
    return false
  }
  for (const p of pinPrefixes) {
    if (
      docPath === p ||
      docPath.startsWith(p + "/")
    ) {
      return true
    }
  }
  return false
}

/** Trim a chunk text to a snippet, preferring sentence-ish boundaries. */
export function makeSnippet(text, queryTerms) {
  if (!text) return ""
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= SNIPPET_MAX_CHARS) return flat

  // Try to center the snippet around the first match of any query term.
  const terms = Array.isArray(queryTerms) ? queryTerms : []
  if (terms.length) {
    const lower = flat.toLowerCase()
    for (const term of terms) {
      const t = term.toLowerCase().trim()
      if (!t) continue
      const idx = lower.indexOf(t)
      if (idx < 0) continue
      const start = Math.max(0, idx - Math.floor(SNIPPET_MAX_CHARS / 2))
      const end = Math.min(flat.length, start + SNIPPET_MAX_CHARS)
      const prefix = start > 0 ? "..." : ""
      const suffix = end < flat.length ? "..." : ""
      return prefix + flat.slice(start, end) + suffix
    }
  }
  return flat.slice(0, SNIPPET_MAX_CHARS) + "..."
}

/** Clamp limit to [1, MAX_LIMIT] with a sane default. */
function clampLimit(limit) {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
}

/**
 * Split a query string into FTS5-safe tokens. FTS5 MATCH expressions accept
 * a phrase / boolean grammar; for hybrid search we just want OR-ed terms.
 * We strip punctuation that FTS5 treats as operators and join with OR.
 *
 * Returns `{ matchExpr, terms }` where `matchExpr` is what we feed to MATCH
 * and `terms` is the raw token list used for snippet centering.
 */
export function buildFtsQuery(query) {
  const terms = String(query ?? "")
    .split(/[^A-Za-z0-9_]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
  if (!terms.length) return { matchExpr: null, terms: [] }
  // Quote each term to neutralize any residual FTS5 operator interpretation;
  // join with OR for a relaxed lexical match.
  const matchExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ")
  return { matchExpr, terms }
}

// Use the whole section, not the cropped snippet. Two desks' local BM25 ranges say nothing about each other.
export function termCoverage(text, terms) {
  const words = ` ${text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}\p{Co}]+/gu, " ")} `
  let count = 0
  for (const term of terms) if (words.includes(` ${term.replace(/_+/gu, " ").trim()} `)) count++
  return count
}

// A folder match needs a snippet even if the body never mentions its name.
export function matchingSection(chunks, terms, byName) {
  let best, most = 0
  for (const chunk of chunks) {
    const count = termCoverage(chunk.text, terms)
    if (count > most || (byName && !best)) {
      best = chunk
      most = count
      if (most === terms.size) break
    }
  }
  return best
}

// ---------------------------------------------------------------------------
// Shared candidate-gathering helpers.
// ---------------------------------------------------------------------------

/**
 * Resolve the `scope` parameter to a docs-level filter clause.
 *
 * `scope` values:
 *   "active"   — is_archived = 0 (default for desk_search)
 *   "archived" — is_archived = 1
 *   "all"      — no filter (default for desk_recall and the newest-first listing)
 *
 * If the caller passes an unrecognized value, falls back to the toolDefault.
 *
 * @param {string|undefined} scope  caller-supplied value
 * @param {"active"|"archived"|"all"} toolDefault per-tool default
 * @param {string} alias SQL table alias
 * @returns {{sql: string, params: Array}}
 */
function resolveScopeFilter(scope, toolDefault, alias = "d") {
  const resolved = ["active", "archived", "all"].includes(scope)
    ? scope
    : toolDefault
  if (resolved === "all") return { sql: "", params: [] }
  if (resolved === "archived") {
    return { sql: ` AND ${alias}.is_archived = 1`, params: [] }
  }
  // "active" (the default)
  return { sql: ` AND ${alias}.is_archived = 0`, params: [] }
}

/**
 * Build the `WHERE` clause + bind values for the docs-level filter set.
 * Returns `{ sql, params }`. `sql` is empty string when no filters; else
 * starts with " AND ...".
 *
 * Note: `scope` is handled separately by `resolveScopeFilter()` so per-tool
 * defaults can differ. Callers compose the two: `${filterFragment}${scopeFragment}`.
 */
function buildDocsFilter(filters, alias = "d") {
  if (!filters || typeof filters !== "object") return { sql: "", params: [] }
  const clauses = []
  const params = []
  if (filters.track) {
    if (Array.isArray(filters.track)) {
      if (filters.track.length) {
        clauses.push(
          `${alias}.track IN (${filters.track.map(() => "?").join(",")})`,
        )
        params.push(...filters.track)
      }
    } else if (typeof filters.track === "string") {
      clauses.push(`${alias}.track = ?`)
      params.push(filters.track)
    }
  }
  if (filters.status) {
    const arr = Array.isArray(filters.status) ? filters.status : [filters.status]
    const clean = arr.filter((s) => typeof s === "string" && s.length)
    if (clean.length) {
      clauses.push(`${alias}.status IN (${clean.map(() => "?").join(",")})`)
      params.push(...clean)
    }
  }
  if (filters.kind) {
    const arr = Array.isArray(filters.kind) ? filters.kind : [filters.kind]
    const clean = arr.filter((s) => typeof s === "string" && s.length)
    if (clean.length) {
      clauses.push(`${alias}.kind IN (${clean.map(() => "?").join(",")})`)
      params.push(...clean)
    }
  }
  if (filters.since && typeof filters.since === "string") {
    clauses.push(`${alias}.updated_at >= ?`)
    params.push(filters.since)
  }
  if (filters.until && typeof filters.until === "string") {
    clauses.push(`${alias}.updated_at <= ?`)
    params.push(filters.until)
  }
  if (!clauses.length) return { sql: "", params: [] }
  return { sql: " AND " + clauses.join(" AND "), params }
}

// SQLite's BM25 is negative: a lower score ranks higher.
const FTS_MATCHES = `
  SELECT c.id AS chunk_id, c.doc_id AS doc_id, bm25(chunks_fts) AS raw_bm25
  FROM chunks_fts
  JOIN chunks c ON c.id = chunks_fts.rowid
  JOIN docs d ON d.id = c.doc_id
  WHERE chunks_fts MATCH ? `

function gatherFtsCandidates(db, matchExpr, filterFragment, filterParams, candidateLimit) {
  if (!matchExpr) return []
  return db.prepare(`${FTS_MATCHES}${filterFragment} ORDER BY raw_bm25, d.path, c.chunk_index LIMIT ?`)
    .all(matchExpr, ...filterParams, candidateLimit)
}

// A local BM25 cutoff can remove the only full match, or the newest file. Stream all eligible matches
// in bounded batches instead. LIMIT -1 keeps SQLite from flattening the FTS auxiliary function into min/max.
function* orderedMatches(db, matchExpr, filter, params, newestLimit) {
  if (!matchExpr) return
  const sql = FTS_MATCHES + filter
  const bounds = db.prepare(`SELECT min(raw_bm25) AS low, max(raw_bm25) AS high FROM (${sql} LIMIT -1)`).get(matchExpr, ...params)
  const order = newestLimit ? " ORDER BY d.updated_at DESC, d.path, raw_bm25, c.chunk_index" : ""
  const seen = new Set()
  let batch = []
  for (const row of db.prepare(sql + order).iterate(matchExpr, ...params)) {
    if (newestLimit) {
      if (seen.has(row.doc_id)) continue
      seen.add(row.doc_id)
    }
    batch.push(row)
    if (newestLimit && seen.size === newestLimit) break
    if (batch.length === 128) {
      yield { batch, bounds }
      batch = []
    }
  }
  if (batch.length) yield { batch, bounds }
}

function scoreBatch(db, { batch, bounds }) {
  const rows = hydrateChunks(db, batch.map(row => row.chunk_id))
  const raw = batch.map(row => row.raw_bm25)
  if (bounds) raw.push(bounds.low, bounds.high)
  const normalized = normalizeBm25(raw)
  const bm25 = new Map(batch.map((row, i) => [row.chunk_id, normalized[i]]))
  return { rows, bm25, owners: loadTaskContext(db, rows.values()) }
}

/**
 * Hydrate chunk + doc metadata for a set of chunk_ids. Returns a Map
 * chunk_id → row with { doc_path, kind, track, task_slug, status,
 * updated_at, text, heading }.
 */
function hydrateChunks(db, chunkIds) {
  if (!chunkIds.length) return new Map()
  const placeholders = chunkIds.map(() => "?").join(",")
  const rows = db
    .prepare(
      `SELECT c.id AS chunk_id, c.text, c.heading, c.doc_id,
              d.path AS doc_path, d.kind, d.track, d.task_slug,
              d.status, d.updated_at, d.snapshot_date, d.is_archived
       FROM chunks c
       JOIN docs d ON d.id = c.doc_id
       WHERE c.id IN (${placeholders})
       ORDER BY d.path, c.chunk_index`,
    )
    .all(...chunkIds)
  return new Map(rows.map((r) => [r.chunk_id, r]))
}

function parseStoredLogEntries(raw) {
  if (typeof raw !== "string" || !raw.length) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// A plan can be several folders below its card. Only a whole task or track move puts
// `_archive` before the slug; an archived sibling file is not an archived task.
function archivedTaskDir(file) {
  const parts = file.split("/")
  const start = parts[0] === "desks" && parts[1] !== "_archive" ? 2 : 0
  const trackArchived = parts[start] === "_archive"
  const track = trackArchived ? start + 1 : start
  const taskArchived = parts[track + 1] === "_archive"
  if ((!trackArchived && !taskArchived) || parts[track].startsWith("_")) return null
  return parts.slice(0, track + (taskArchived ? 3 : 2)).join("/")
}

/**
 * Batch-load the owning `task.md` and `log.md` metadata for task-folder candidate rows.
 * One indexed IN-lookup over `docs.path`; zero filesystem I/O at query time.
 */
export function loadTaskContext(db, rows) {
  const dirs = new Set()
  for (const row of rows) {
    const dir = row.is_archived ? archivedTaskDir(row.doc_path) : owningTaskDir(row.doc_path, row.track, row.task_slug)
    if (dir) dirs.add(dir)
  }
  const tasks = new Map()
  const logs = new Map()
  if (dirs.size === 0) return { tasks, logs }

  const lookupPaths = []
  for (const dir of dirs) {
    lookupPaths.push(`${dir}/task.md`, `${dir}/log.md`)
  }
  // Meaning search ranks the whole desk. One binding avoids SQLite's variable limit on large archives.
  const ownerRows = db
    .prepare(
      `SELECT path, status, updated_at, log_entries,
              CASE WHEN is_archived AND status = 'cancelled' AND json_valid(frontmatter)
                   THEN json_type(frontmatter, '$.pause_at_cancellation.operator_words') = 'text' END AS held
       FROM docs
       WHERE path IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(lookupPaths))

  for (const owner of ownerRows) {
    const dir = path.posix.dirname(owner.path)
    if (owner.path.endsWith("/task.md")) {
      tasks.set(dir, owner)
    } else {
      logs.set(dir, { ...owner, entries: parseStoredLogEntries(owner.log_entries) })
    }
  }
  return { tasks, logs }
}

/**
 * Derive owning-task metadata, freshness warnings and ranking multiplier for one search row.
 * Shared by `indexedSearch`, `indexedTimeline` and `desk_recall`'s meaning-based ranker.
 */
export function enrichSearchRow({ row, owners, now }) {
  if (row.is_archived) {
    const dir = archivedTaskDir(row.doc_path)
    const log = owners.logs.get(dir)
    // Even a hit in the log itself is only one passage; a later entry can withdraw it.
    const task = owners.tasks.get(dir)
    const extra = log && task ? { task_log: log.path } : {}
    if (task?.held) extra.task_hold = task.path
    return { status: row.status, stateStatus: row.status, multiplier: 1, extra }
  }
  const taskDir = owningTaskDir(row.doc_path, row.track, row.task_slug)
  const ownerTask = taskDir ? owners.tasks.get(taskDir) ?? null : null
  const ownerLog = taskDir ? owners.logs.get(taskDir) ?? null : null
  const isTaskChild = ownerTask !== null && row.doc_path !== ownerTask.path
  const isTaskLog = isTaskChild && path.posix.basename(row.doc_path) === "log.md"

  const status = isTaskChild ? (row.status ?? ownerTask.status) : row.status
  const stateStatus = isTaskLog ? ownerTask.status : row.status
  const extra = {}
  if (isTaskChild) {
    extra.task_status = ownerTask.status
    extra.task_updated_at = ownerTask.updated_at
  }

  let multiplier = 1
  if (isTaskChild && isDirectTaskSiblingDraft(row.doc_path, taskDir)) {
    const siblingStale = ownerLog
      ? assessSiblingDraftFreshness({
          fileUpdatedAt: row.updated_at,
          taskPath: ownerTask.path,
          taskStatus: ownerTask.status,
          logPath: ownerLog.path,
          logUpdatedAt: ownerLog.updated_at,
          logEntries: ownerLog.entries,
        })
      : null
    if (siblingStale) {
      extra.stale = true
      extra.stale_reason = siblingStale.reason
      multiplier = STALE_SIBLING_MULTIPLIER
    } else {
      multiplier = FRESH_SIBLING_MULTIPLIER
    }
  } else if (row.kind === "task-file" && isTaskChild && !isTaskLog) {
    multiplier = FRESH_SIBLING_MULTIPLIER
  }

  if (row.snapshot_date) {
    extra.snapshot_date = row.snapshot_date
    const snapshotStale = assessSnapshotFreshness({
      snapshotDate: row.snapshot_date,
      updatedAt: row.updated_at,
      now,
    })
    if (snapshotStale) {
      extra.stale = true
      extra.stale_reason = snapshotStale.reason
      multiplier = AGING_SNAPSHOT_MULTIPLIER
    }
  }

  return { status, stateStatus, multiplier, extra }
}

/** Re-check a hydrated row against filters. */
function passesFilter(row, filters) {
  if (!filters) return true
  if (filters.track) {
    if (Array.isArray(filters.track)) {
      if (filters.track.length && !filters.track.includes(row.track)) return false
    } else if (row.track !== filters.track) {
      return false
    }
  }
  if (filters.status) {
    const arr = Array.isArray(filters.status) ? filters.status : [filters.status]
    if (arr.length && !arr.includes(row.status)) return false
  }
  if (filters.kind) {
    const arr = Array.isArray(filters.kind) ? filters.kind : [filters.kind]
    if (arr.length && !arr.includes(row.kind)) return false
  }
  if (filters.since && row.updated_at && row.updated_at < filters.since) return false
  if (filters.until && row.updated_at && row.updated_at > filters.until) return false
  return true
}

/** Post-filter a hydrated row by scope. */
export function passesScope(row, scope, toolDefault) {
  const resolved = ["active", "archived", "all"].includes(scope) ? scope : toolDefault
  if (resolved === "all") return true
  const archived = row.is_archived ? true : false
  if (resolved === "archived") return archived
  return !archived
}

function comparableUpdatedAt(row) {
  return typeof row.updated_at === "string" ? row.updated_at : ""
}

function firstChunkText(row) {
  return typeof row.text === "string" ? row.text : ""
}

// ---------------------------------------------------------------------------
// Tool: desk_search
// ---------------------------------------------------------------------------

/**
 * desk_search — exact words (BM25) + recency + state-bias + pin.
 *
 * Input:
 *   { query: string, filters?: {track,status,kind,since,until}, limit?: number }
 *
 * Returns:
 *   { results: [...], search_mode: "lexical", latency_ms: number, query: string }
 */
export async function desk_search(context) {
  const { desks, path: file, ...request } = context.input ?? {}
  if (file !== undefined) return readWhole(context, desks, file)
  // A JSON-string `filters` would otherwise read as no filters at all.
  if (request.filters != null) request.filters = objectInput(request.filters, {
    tool: "desk_search",
    field: "filters",
    effect: "nothing was searched",
    example: '{"track": "desk-plugin", "status": ["implementing", "blocked"]}',
  })
  // No query, or `newest: true`, lists documents by the time they were last updated instead of ranking them; the window is `filters.since` to `filters.until`.
  const newest = request.newest === true || !String(request.query ?? "").trim()
  return acrossDesks(context, desks, newest ? "timeline" : "lexical", request)
}

// Who last changed the file, when, and what they changed; nothing when Git has no commit for it.
function lastChange(root, file, commit = "HEAD") {
  const log = spawnSync("git", ["-C", root, "log", "-1", "--format=%an%x00%aI%x00", "--patch", "--unified=0", "--no-ext-diff", "--no-textconv", commit, "--", `:(literal)${file}`], { encoding: "utf8", windowsHide: true, timeout: 10_000, env: readEnv() })
  const [by, at, diff] = String(log.stdout).split("\0")
  return log.status === 0 && at ? { last_change: { by, at, diff: diff.slice(Math.max(diff.indexOf("\n@@"), 0)).trim() } } : {}
}

const desksToRead = ({ deskRoot, env, person, statusContext }, desks) => readDesks({ deskRoot, env, person, primary: statusContext?.root?.worktree?.primary, desks })

// The refs are looked at on both sides of the file read, and the count runs from the commit checked out before it to the
// upstream seen after it: the commits the answer may lack. Counting between those two commits, not the names, keeps a
// push or a save that lands meanwhile from making it unknown. A missing comparison is never evidence of zero lag.
function deskRefs(target) {
  if (!target.person && !target.kind) return null
  try {
    if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR || process.env.GIT_WORK_TREE) return null
    const dot = lstatSync(path.join(target.path, ".git"), { throwIfNoEntry: false })
    if (!dot || dot.isSymbolicLink()) return null
    const { commonDir, gitDir } = gitDirs(target.path)
    const resolve = ref => fastGitAnswer(target.path, ["rev-parse", "--verify", "-q", ref])?.stdout.trim()
    const shallow = lstatSync(path.join(commonDir, "shallow"), { throwIfNoEntry: false })
    const head = resolve("HEAD") ?? readFileSync(path.join(gitDir, "HEAD"), "utf8").trim()
    const main = shallow ? null : resolve("refs/remotes/origin/main")
    return /^[0-9a-f]{40,64}$/u.test(head) ? { head, target: main } : null
  } catch {
    return null
  }
}

async function countBehind(root, head, target, signal) {
  if (!target) return null
  const result = await runGitRead({
    root, args: ["rev-list", "--count", `${head}..${target}`], timeoutMs: 5000, env: readEnv(),
  }, { signal })
  signal?.throwIfAborted()
  return result.status === 0 && /^\d+\r?\n$/u.test(result.stdout) && Number.isSafeInteger(Number(result.stdout)) ? Number(result.stdout) : null
}

async function versions(targets, signal) {
  const before = new Map()
  await Promise.all(targets.map(async target => {
    const refs = deskRefs(target)
    if (!refs) return
    before.set(target.path, refs)
    if (refs.head !== refs.target) {
      refs.behind = await countBehind(target.path, refs.head, refs.target, signal)
      if (!refs.target) target.fetchedFailed = true
      else if (refs.behind !== 0) target.fetched = refs
    }
  }))
  return before
}

async function deskFreshness(targets, before, signal, note) {
  const checked = targets.filter(target => target.person || before.has(target.path))
  if (!checked.length) return {}
  const freshness = await Promise.all(checked.map(async target => {
    const refs = before.get(target.path)
    let behind = null
    const after = refs && deskRefs(target)
    if (after) {
      behind = after.target === refs.target && refs.behind !== undefined ? refs.behind : await countBehind(target.path, refs.head, after.target, signal)
    }
    return { desk: target.name, behind }
  }))
  const warnings = freshness.filter(row => row.behind !== 0).map(({ desk, behind }) => behind === null
    ? `Freshness for ${desk} is unknown. Check the latest files before relying on these results.`
    : `The local copy of ${desk} is ${behind} commit${behind === 1 ? "" : "s"} behind the last fetch of origin/main.`)
  for (const { name, path, fetched, fetchedFailed, dateWarning } of checked) {
    if (fetchedFailed) {
      const refs = before.get(path)
      warnings.push(`Read only the local files of ${name} based on ${refs.head}. Desk could not verify origin/main${refs.target ? ` at ${refs.target}` : ""}. Check the fetched files and Crew roster before relying on this answer.`)
    } else if (fetched) {
      warnings.push(`Read ${name} at the last fetch of origin/main (${fetched.target}) and local files based on ${fetched.head}.`, dateWarning)
    }
  }
  return { desk_freshness: freshness, ...(warnings.length ? { note: [note, ...warnings].filter(Boolean).join(" ") } : {}) }
}

// One file in full, as a hit names it, with the revision desk_save checks before it replaces the file.
async function readWhole(context, desks, file) {
  const { targets } = desksToRead(context, desks)
  const before = await versions(targets, context.signal)
  for (const target of targets) {
    const found = await readableFile(target.path, file, { person: target.person })
    let fetched
    if (target.fetched) {
      const [page] = await searchFiles([target], { kind: "file", file }, context.signal)
      target.fetchedFailed = page.target.fetchedFailed
      if (page.file) fetched = {
        source: "origin/main", commit: target.fetched.target, content: page.file.content,
        ...lastChange(target.path, file, target.fetched.target),
      }
    }
    if (found !== null) return {
      desk: target.name, path: file, ...(await fileRevision(found)), content: await fs.readFile(found, "utf8"),
      ...((target.fetched || target.fetchedFailed) && { source: "local", fetched }),
      ...lastChange(target.path, file), ...await deskFreshness([target], before, context.signal),
    }
    if (fetched) return { desk: target.name, path: file, ...fetched, ...await deskFreshness([target], before, context.signal) }
  }
  const { note } = await deskFreshness(targets, before, context.signal)
  throw Object.assign(new Error(`desk_search: Pass \`path\` as a search hit names it: no readable Markdown file is at ${JSON.stringify(file)}. Search for its words, or omit \`path\` and \`query\` to list files.${note ? ` ${note}` : ""}`), { code: "desk_search_path_not_found" })
}

async function acrossDesks(context, desks, kind, input) {
  const started = Date.now()
  const { deskRoot, env, person, statusContext, opts, search, queryRouter, signal } = context
  signal?.throwIfAborted()
  const { targets, skipped } = desksToRead(context, desks)
  const before = await versions(targets, signal)
  const current = targets.find(target => target.current && !target.person && !target.fetched && !search?.filesOnly)
  const others = targets.filter(target => target !== current)
  const recall = kind === "recall"
  const timeline = kind === "timeline"
  const request = timeline ? { ...input, from: input.filters?.since, to: input.filters?.until }
    : targets.length > 1 || targets[0]?.fetched ? { ...input, coverageFirst: true } : input
  const answers = []
  const withinMs = answerWithin(statusContext?.waitedMs)
  // The other desks are read on their own thread at the same time. Once this desk can answer, they may not hold it up.
  const stop = new AbortController()
  const readSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  // Desks searched without this one get all the time they need, unless a long wait for Desk to start has used it up.
  const budget = current || statusContext?.waitedMs > LONG_WAIT_MS ? context.othersWithinMs ?? withinMs : undefined
  const reading = others.length ? searchFiles(others, { ...request, kind, now: opts?.now }, readSignal, {
    withinMs: budget,
  }) : null
  reading?.catch(() => {})
  // A slow desk can prevent later desks from starting. Give a quick scan a head start, then look
  // for the named card independently, without moving the answer deadline.
  const slug = kind === "lexical" && String(input.query).trim()
  const cards = reading && budget !== undefined && slug && !/[\s/\\]/u.test(slug)
    ? delay(Math.min(1000, budget / 2), null, { signal: readSignal }).then(() =>
      searchFiles(others, { ...request, kind: "task", now: opts?.now }, readSignal, { withinMs: Math.max(0, withinMs - (Date.now() - started)) }))
    : null
  cards?.catch(() => {})
  if (current) {
    const router = queryRouter ?? searchRouter(search)
    try {
      const result = timeline
        ? await newestDocuments({ ...context, input: request })
        : recall
          ? await router.semantic({ ...request, answerWithinMs: withinMs, deskRoot, opts, signal, kind })
          : await router.lexical({ ...request, deskRoot, now: opts?.now, opts, signal, kind })
      answers.push({ target: current, result })
    } catch (error) {
      stop.abort()
      throw error
    }
  }
  const late = []
  if (reading) {
    for (const [index, { late: tooLate, ...page }] of (await reading).entries()) {
      if (tooLate) late.push(index)
      if (page.reason) skipped.push(page)
      else answers.push(page)
    }
  }
  const partial = []
  if (cards && late.length) {
    const pages = await cards
    for (const index of late) {
      const page = pages[index]
      if (page.target && (page.result.results.length || page.changes?.results.length)) partial.push(page)
    }
  } else if (cards) stop.abort()
  const reply = { ...(answers[0] ?? partial[0])?.result }
  if (answers.length === 1 && !partial.length) {
    const [only] = answers
    reply.desk_searched = only.target.current ? describeDesk(deskRoot) : { root: only.target.path, name: only.target.name }
  }
  if (answers.length === 1 && !reply.results) return reply
  const results = [...answers, ...partial].flatMap(({ target, result, changes }) => {
    const hits = (page, source) => page.results.map((hit, rank) => ({
      hit: { ...hit, desk: target.name, ...(source && { source }) }, rank,
      exact: Boolean(slug && taskTrack(hit.path, slug, target.person)),
    }))
    return changes ? [...hits(result, "origin/main"), ...hits(changes, "local")] : hits(result, target.fetchedFailed && "local")
  })
  if (answers.length > 1 || answers[0]?.changes || partial.length) {
    // Equal dates use SQLite's binary path order here too, so changing the limit cannot reorder a tie.
    if (timeline) results.sort(({ hit: a }, { hit: b }) => comparableUpdatedAt(b).localeCompare(comparableUpdatedAt(a)) || Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    else {
      // Prefer broader evidence, then interleave by local rank. A single matching section has zero local
      // BM25 after normalization, and meaning ranks are on another scale altogether.
      const terms = new Set(buildFtsQuery(recall ? input.topic : input.query).terms.map(term => term.toLowerCase()))
      for (const { hit, rank } of results) {
        const matched = hit.matched_terms ?? termCoverage(hit.snippet, terms)
        hit.score = (matched + 1 / (rank + 1)) / (terms.size + 1)
      }
      results.sort((a, b) => b.exact - a.exact || b.hit.score - a.hit.score || a.hit.path.localeCompare(b.hit.path))
      if (recall && reply.search_mode !== "exact_words") reply.search_mode = "meaning_and_exact_words"
    }
  }
  const files = answers.filter(({ target }) => target !== current)
  if (recall && files.length) {
    reply.note = [reply.note, `Exact words only: ${files.map(({ target }) => target.name).join(", ")}.`].filter(Boolean).join(" ")
  }
  if (late.length) reply.note = [reply.note, `Not read in time: ${late.map(i => others[i].name).join(", ")}; see skipped_desks.`].filter(Boolean).join(" ")
  if (partial.length) reply.note += ` Only exact task folder matches are included from ${partial.map(page => page.target.name).join(", ")}.`
  const page = results.slice(0, clampLimit(input.limit)).map(row => row.hit)
  if (page.some(hit => hit.task_log)) {
    reply.note = [reply.note, "Before asking again, read the archived task's log with desk_search (desks: [hit.desk], path: hit.task_log). Check the owner's dated words, scope and later changes; a card's status is not their answer."].filter(Boolean).join(" ")
  }
  if (page.some(hit => hit.task_hold)) {
    reply.note = [reply.note, "For hits with task_hold, check the hold recorded at cancellation before relying on an earlier approval. Read pause_at_cancellation with desk_search (desks: [hit.desk], path: hit.task_hold)."].filter(Boolean).join(" ")
  }
  const searched = answers.map(({ target }) => target)
  const freshness = await deskFreshness([...searched, ...partial.map(page => page.target)], before, signal, reply.note)
  if (!recall && others.length) reply.latency_ms = Date.now() - started
  return {
    ...reply, results: page,
    desks_searched: searched.map(target => target.name), skipped_desks: skipped,
    ...freshness,
  }
}

// Shared result contract for the engine's index and a fresh in-memory FTS corpus; `db` is either one.
export async function indexedSearch({ deskRoot, input, opts, db, contextOnly, person }) {
  const t0 = Date.now()
  const query = String(input?.query ?? "").trim()
  if (!query) {
    return {
      results: [],
      latency_ms: 0,
      query: "",
      note: "empty query",
    }
  }
  const limit = clampLimit(input?.limit)
  const filters = input?.filters ?? null
  const scope = input?.scope
  const now = opts?.now ?? Date.now()

  const { matchExpr, terms } = buildFtsQuery(query)
  const distinctTerms = new Set(terms.map(term => term.toLowerCase()))
  const filter = buildDocsFilter(filters)
  // desk_search default: active. Day-to-day signal; archive on opt-in.
  const scopeFilter = resolveScopeFilter(scope, "active")

  const where = filter.sql + scopeFilter.sql
  const params = [...filter.params, ...scopeFilter.params]
  // The card's name is its folder, not necessarily a word in its body. A local copy used only for context
  // must not bring back a card that was removed on the fetched branch.
  const exact = []
  const byName = input.kind === "lexical" || input.kind === "task"
  if (byName) {
    const narrowed = buildDocsFilter({ ...filters, track: undefined })
    const named = db.prepare(`
      SELECT d.id, d.path AS doc_path, d.kind, d.status, d.updated_at, d.is_archived
      FROM docs d WHERE d.kind = 'task' AND (d.task_slug = ? OR d.task_slug IS NULL) ${scopeFilter.sql} ${narrowed.sql}
      ORDER BY d.path`)
    // Find the card's own matching section even if other documents exhaust the global BM25 shortlist.
    const passages = db.prepare("SELECT text FROM chunks WHERE doc_id = ? ORDER BY chunk_index")
    for (const row of named.iterate(query, ...narrowed.params)) {
      const track = taskTrack(row.doc_path, query, person)
      if (!track || contextOnly?.has(row.doc_path) || !passesFilter({ ...row, track }, filters)) continue
      const section = matchingSection(passages.iterate(row.id), distinctTerms, true)
      exact.push({ ...row, track, task_slug: query, text: section?.text })
      if (exact.length === limit) break
    }
  }
  const coverageFirst = input.coverageFirst
  // Retain the established single-desk scorer. Multi-desk requests rank every matching section before
  // discarding any document. Only a batch and the best page seen so far need to stay in memory.
  const batches = input.kind === "task" ? [] : coverageFirst
    ? orderedMatches(db, matchExpr, where, params)
    : [{ batch: gatherFtsCandidates(db, matchExpr, where, params, limit * 4) }]
  const featuredTrack = await readFeaturedTrack(deskRoot)
  const pinPrefixes = computePinPrefixes(db, featuredTrack)
  function searchHit(row, owners, bm25, matched) {
    const enriched = enrichSearchRow({ row, owners, now })
    const { score, breakdown } = combineScore({
      bm25,
      recency: recencyDecay(row.updated_at, now),
      state: stateBias(enriched.stateStatus),
      pin: isPinned(row.doc_path, pinPrefixes),
      semanticAvailable: false,
    })
    return {
      path: row.doc_path,
      kind: row.kind,
      track: row.track,
      task_slug: row.task_slug,
      status: enriched.status,
      updated_at: row.updated_at,
      ...enriched.extra,
      snippet: makeSnippet(row.text, terms),
      matched_terms: matched,
      score: score * enriched.multiplier,
      score_breakdown: breakdown,
    }
  }
  const owners = loadTaskContext(db, exact)
  const cards = exact.map(row => searchHit(row, owners, 0, distinctTerms.size))
  const compare = (a, b) => (coverageFirst && b.matched_terms - a.matched_terms) || b.score - a.score || a.path.localeCompare(b.path)
  let results = []
  for (const batch of batches) {
    const { rows, owners, bm25 } = scoreBatch(db, batch)
    const bestByDoc = new Map(results.map(hit => [hit.path, hit]))
    for (const [id, row] of rows) {
      // The name lookup already applied the actual track, including when the index stored "_archive".
      if (byName && taskTrack(row.doc_path, query, person)) continue
      if (!passesFilter(row, filters)) continue
      const hit = searchHit(row, owners, bm25.get(id), termCoverage(row.text, distinctTerms))
      const existing = bestByDoc.get(hit.path)
      if (!existing || compare(hit, existing) < 0) bestByDoc.set(hit.path, hit)
    }
    results = [...bestByDoc.values()].sort(compare).slice(0, limit)
  }

  return {
    query,
    results: [...cards, ...results].slice(0, limit),
    search_mode: "lexical",
    latency_ms: Date.now() - t0,
  }
}

// ---------------------------------------------------------------------------
// Tool: desk_recall
// ---------------------------------------------------------------------------

// desk_recall — "do I remember anything about X", ranked by meaning in the session's search engine
// (src/search/engine.js), which always answers.
export async function desk_recall(context) {
  const { desks, ...input } = context.input ?? {}
  return acrossDesks(context, desks, "recall", input)
}

// ---------------------------------------------------------------------------
// The newest-first listing
// ---------------------------------------------------------------------------

/**
 * The listing behind desk_search's `newest` mode and its empty-query answer. With `query`: exact-word search within the
 * window. Without `query`: bare chronological listing of docs touched in
 * the window.
 *
 * Input: { from: ISO, to: ISO, query?: string, filters?: { track, status, kind }, limit?: number }
 * Returns: { results, search_mode, latency_ms }
 */
export async function newestDocuments({ deskRoot, input, opts, search, queryRouter, signal }) {
  return (queryRouter ?? searchRouter(search)).lexical({
    ...input, deskRoot, now: opts?.now, opts, signal, kind: "timeline",
  })
}

export async function indexedTimeline({ input, opts, db, contextOnly }) {
  const t0 = Date.now()
  const from = String(input?.from ?? "").trim() || null
  const to = String(input?.to ?? "").trim() || null
  const query = String(input?.query ?? "").trim()
  const limit = clampLimit(input?.limit)
  const scope = input?.scope
  const now = opts?.now ?? Date.now()

  // Window filter clauses for the docs table + scope filter.
  // The listing defaults to "all" — timeline is already temporally bounded;
  // archive items in the window are legitimate timeline entries.
  const params = []
  const clauses = []
  if (from) {
    clauses.push("d.updated_at >= ?")
    params.push(from)
  }
  if (to) {
    clauses.push("d.updated_at <= ?")
    params.push(to)
  }
  const scopeFilter = resolveScopeFilter(scope, "all")
  if (!query && contextOnly?.size) {
    clauses.push("d.path NOT IN (SELECT value FROM json_each(?))")
    params.push(JSON.stringify([...contextOnly]))
  }
  // The window is `from` and `to`; filters narrow by track, status and kind only.
  const narrowed = buildDocsFilter(input?.filters ? { ...input.filters, since: undefined, until: undefined } : null)
  const windowSql = (clauses.length ? " AND " + clauses.join(" AND ") : "") + narrowed.sql + scopeFilter.sql
  params.push(...narrowed.params, ...scopeFilter.params)

  let candidateChunks = []
  if (query) {
    // Exact words within the window.
    const { matchExpr, terms } = buildFtsQuery(query)
    for (const page of orderedMatches(db, matchExpr, windowSql, params, limit)) {
      const { rows, owners, bm25 } = scoreBatch(db, page)
      // The database already chose the strongest matching section from each of the newest documents.
      for (const { chunk_id } of page.batch) {
        const row = rows.get(chunk_id)
        const enriched = enrichSearchRow({ row, owners, now })
        const { score, breakdown } = combineScore({
          bm25: bm25.get(chunk_id),
          recency: recencyDecay(row.updated_at, now),
          state: stateBias(enriched.stateStatus),
          pin: false,
          semanticAvailable: false,
        })
        candidateChunks.push({
          path: row.doc_path,
          kind: row.kind,
          track: row.track,
          task_slug: row.task_slug,
          status: enriched.status,
          updated_at: row.updated_at,
          ...enriched.extra,
          snippet: makeSnippet(row.text, terms),
          score: score * enriched.multiplier,
          score_breakdown: breakdown,
        })
      }
    }
  } else {
    // No query — straight chronological listing within the window.
    const rows = db
      .prepare(
        `SELECT d.id AS doc_id, d.path AS doc_path, d.kind, d.track,
                d.task_slug, d.status, d.updated_at, d.snapshot_date, d.is_archived,
                (SELECT text FROM chunks WHERE doc_id = d.id ORDER BY chunk_index LIMIT 1) AS text
         FROM docs d
         WHERE 1=1 ${windowSql}
         ORDER BY d.updated_at DESC, d.path
         LIMIT ?`,
      )
      .all(...params, limit)
    const owners = loadTaskContext(db, rows)
    candidateChunks = rows.map((r) => {
      const enriched = enrichSearchRow({ row: r, owners, now })
      return {
        path: r.doc_path,
        kind: r.kind,
        track: r.track,
        task_slug: r.task_slug,
        status: enriched.status,
        updated_at: r.updated_at,
        ...enriched.extra,
        snippet: makeSnippet(firstChunkText(r), []),
      }
    })
  }

  return {
    from,
    to,
    query: query || null,
    results: candidateChunks,
    search_mode: query ? "lexical" : "temporal",
    latency_ms: Date.now() - t0,
  }
}

export const __searchInternalsForTests = {
  buildDocsFilter,
  buildFtsQuery,
  clampLimit,
  computePinPrefixes,
  gatherFtsCandidates,
  hydrateChunks,
  isPinned,
  makeSnippet,
  passesFilter,
  passesScope,
  readFeaturedTrack,
  resolveScopeFilter,
  comparableUpdatedAt,
  firstChunkText,
  parseStoredLogEntries,
}
