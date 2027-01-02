// organizationFindings — read-only organization checks over a desk subtree.
//
// M4-3 ruling: the doctor reports organization problems in the caller's own
// desk subtree so agents can tidy them; tidying itself is a later task. This
// module only ever reads — it never writes, moves or deletes anything.
//
// Scope: `personPrefix` (an absolute path, already resolved by the caller —
// mirrors `util/paths.js`'s `personPrefix(deskRoot, person)`) is the root of
// the walk. A crew desk's peer subtrees (`desks/<other-alias>/`) are never
// visible here because the caller passes a prefix that excludes them; this
// module additionally never recurses into a `desks/` directory it finds,
// as defense in depth against ever reporting on a peer's desk.
//
// Scope, continued: a desk-root-level `_archive/` (whole archived *tracks*,
// per `directory-structure`) is never scanned either — accepted as of the
// M4-3 fix-round ruling. Once a track is retired to that archive its
// organization is history, not something an agent is actively tidying; this
// keeps the doctor's job to the live desk. A *track's own* `_archive/`
// (archived tasks within a still-live track) is scanned, because
// `track_empty` and the name/staleness checks still meaningfully apply
// there.
//
// Loose-file allow-lists (rulings, 2026-09-25):
//   - desk root: track folders, underscore folders, `desks/` (crew), the
//     shared `artifacts/` folder `directory-structure` defines (M4-5),
//     `AGENTS.md`, `README.md`, `CLAUDE.md`, `agency.toml` (the workspace
//     MCP config MS Desk keeps where Agency finds it), dotfiles.
//   - track root: `track.md`, task folders, underscore folders, declared
//     `operating_files` (immediate entry names, not patterns).
// At the desk root, dotfiles include dot-folders such as `.git/` (M4-5): a
// Git desk always has one, and the tidy's Detect must not fire on every Git
// desk because of it. A dot-folder at a track root is still loose.
// A "track folder" is a directory whose immediate root has a `track.md`; a
// "task folder" is a directory whose immediate root has a `task.md`.
// Anything else is loose.
//
// Name findings (`name_shape`, `name_prompt_like`, `name_credential_like`,
// `track_person_name`, `track_catch_all`) reuse M4-1's `validateName` /
// `validateTrackName` against every existing track/task directory name —
// unlike the CRUD tools, the doctor's job is exactly to surface a
// pre-existing bad name for tidying, not to gate a write.
//
// Redaction (fix round 1, controller ruling): a credential-like path segment
// must never be echoed, in ANY finding whose path or hint touches it, not
// only the one finding that names it directly — a sibling `stale_task` or
// `loose_file` for the very same directory is just as much a leak. Every
// finding path/hint in this module is built through `redactedRelPath` (or
// composed only from other findings' already-redacted paths, as
// `duplicate_job`'s hint is), which independently redacts each path segment
// that `isCredentialLike` flags. Since the M4-5 fix round that check runs on
// the segment's own terms, whatever other rule the segment fails, so a
// prompt-like, over-long or extension-bearing name is redacted too.
//
// `duplicate_job` scans every *non-archived* task card's frontmatter (raw
// text) and the first 200 lines of its body for a pull
// request URL (GitHub/GitHub-Enterprise `/pull/<n>` and Azure DevOps
// `/pullrequest/<n>` shapes, on any host); two or more cards sharing one URL
// are each flagged. Each card is read through a single bounded
// `fs.openSync`/`readSync` of at most its first 64 KiB — enough to hold any
// real card's frontmatter plus far more than 200 body lines — so a card
// with an unusually large body (a pasted log, a long transcript) never
// costs more I/O or memory than that, however large the file actually is.
//
// `stale_task` flags a non-terminal task (`status` not `done`/`cancelled`)
// whose `updated` is more than 30 days before `now`.
//
// Card parsing (M4-5): the Desk MCP parses cards with gray-matter. The
// one-time tidy migration's Detect runs these same checks straight from the
// installed plugin, where no npm dependency is installed, so gray-matter is
// loaded lazily and `frontmatter-lite.js` stands in when it can't be found.
// Pull request URLs are read from the raw frontmatter text, which the
// dependency-free reader extracts on both paths, so they find the same URLs.

import { closeSync, lstatSync, openSync, readSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { parseFrontmatterLite } from "./frontmatter-lite.js"
import { TERMINAL_STATES } from "./lifecycle.js"
import { folderHandle } from "./handles.js"
import { requireFromRuntime } from "./runtime-resolver.js"
import { isCredentialLike, validateName, validateTrackName, validateScope } from "./naming.js"
import { toDeskPath } from "../util/paths.js"
import {
  CANONICAL_TASK_FILES,
  SNAPSHOT_EXCLUDED_SHARED_SEGMENTS,
  assessSiblingDraftFreshness,
  assessSnapshotFreshness,
  extractDeclaredSnapshotDate,
  parseLogEntryHeadings,
  readGitTimestampContext,
  resolveFileUpdatedAt,
} from "./freshness.js"

const requireFromHere = createRequire(import.meta.url)

// Beside the plugin first (the server, a repo checkout); otherwise the runtime
// dependencies a script run from the bare plugin folder restored (see
// `runtime/boot-dependencies.js`).
export function loadGrayMatter(besidePlugin = () => requireFromHere("gray-matter"), restored = requireFromRuntime) {
  try {
    return besidePlugin()
  } catch {
    return restored("gray-matter")
  }
}

/**
 * gray-matter when it can be loaded, the dependency-free reader otherwise.
 * `load` is a test seam; real callers never pass it.
 *
 * gray-matter is always called with options, which is what turns its cache
 * off. Called without them it remembers each text before parsing it, so a
 * card whose YAML throws is answered as a card with no frontmatter from the
 * second parse on, and every caller is handed the same `data` object.
 */
export function loadFrontmatterParser(load = loadGrayMatter) {
  let matter
  try {
    matter = load()
  } catch {
    return parseFrontmatterLite
  }
  return (text) => matter(text, {})
}

const parseFrontmatter = loadFrontmatterParser()

const TERMINAL_STATUSES = new Set(TERMINAL_STATES)

const STALE_MS = 30 * 24 * 60 * 60 * 1000

// `agency.toml` is the workspace MCP config: Agency reads it from the desk root, so it may not move.
const DESK_ROOT_ALLOWED_FILES = new Set(["AGENTS.md", "README.md", "CLAUDE.md", "agency.toml"])

// Plain (non-underscore) folders a desk root may hold besides tracks: the
// shared `artifacts/` folder, which operators use for exports and reports.
const DESK_ROOT_ALLOWED_DIRS = new Set(["artifacts"])

// Desk-root-level loose entries shaped like scratch a tool session dropped
// by accident (Part 6, "Scratch out of the desk") rather than real desk
// content: generic capture extensions, and the literal `undefined` name an
// unexported shell variable's path (or an unrelated tool's output directory)
// produces. Applies to both loose files and loose directories at the desk
// root. Track-root loose entries never go through this — scratch-shaped
// content one level into a track is still just `loose_file` with its
// ordinary hint.
const SCRATCH_EXTENSIONS = new Set([".txt", ".png", ".jpg", ".log"])

function looksLikeScratch(name) {
  return name === "undefined" || SCRATCH_EXTENSIONS.has(path.extname(name).toLowerCase())
}

// The Desk-problem quarantine directory (spec §4): git-ignored, never
// committed, an underscore folder already allowed at the desk root like
// `_meta`/`_archive`. Tidy never deletes anything (M4-3's own ruling), so
// instead of pruning, an entry directly one level under `_cache/` — never
// deeper — older than `STALE_MS` is reported for the operator to review and
// delete themselves. Age is read with `lstatSync` (never following a
// symlink) so a stale entry's own mtime is what's judged, not a target it
// happens to point at.
const CACHE_DIR_NAME = "_cache"

function cacheQuarantineFindings(deskRoot, cacheDirAbs, now) {
  const findings = []
  for (const entry of safeReaddir(cacheDirAbs)) {
    const entryAbs = path.join(cacheDirAbs, entry.name)
    let stat
    try {
      stat = lstatSync(entryAbs)
    } catch {
      continue
    }
    if (now - stat.mtimeMs > STALE_MS) {
      findings.push({ code: "stale_quarantine", path: redactedRelPath(deskRoot, entryAbs), hint: "stale quarantine: review and delete" })
    }
  }
  return findings
}

// A bounded read never costs more than this many bytes per card, whatever
// the file's real size — see the module header.
const MAX_CARD_BYTES = 64 * 1024

// A pull request URL, generic enough to cover github.com, GitHub Enterprise,
// and Azure DevOps: scheme, host+path, then `/pull/<number>` (GitHub-style)
// or `/pullrequest/<number>` (Azure DevOps' `.../pullrequest/<n>`).
const PR_URL_RE = /https?:\/\/[^\s)"'<>]+\/pull(?:request)?\/\d+/g

export const REDACTED_SEGMENT = "<redacted segment>"

function isUnderscoreDir(name) {
  return name.startsWith("_")
}

function isDotfile(name) {
  return name.startsWith(".")
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

// Reads at most `MAX_CARD_BYTES` from the start of `filePath` — a single
// `open`/bounded `read`/`close`, never a full-file `readFileSync`. A
// truncated multi-byte UTF-8 sequence at the boundary decodes to a
// replacement character rather than throwing, and gray-matter tolerates a
// body truncated mid-line; either way the frontmatter (always at the very
// start of the file) is read whole for any real card. Any failure — missing
// file, unreadable, or malformed frontmatter — is treated the same way: the
// doctor skips what it can't make sense of rather than throwing, matching
// `safeReaddir`'s tolerance.
function readCard(filePath) {
  let fd
  try {
    fd = openSync(filePath, "r")
  } catch {
    return null
  }
  try {
    const buffer = Buffer.alloc(MAX_CARD_BYTES)
    const bytesRead = readSync(fd, buffer, 0, MAX_CARD_BYTES, 0)
    const text = buffer.toString("utf8", 0, bytesRead)
    const parsed = parseFrontmatter(text)
    // gray-matter does not reliably keep the raw frontmatter text (a cached
    // parse drops it), so it is always taken from the dependency-free reader.
    return { data: parsed.data, content: parsed.content, matter: parseFrontmatterLite(text).matter }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function firstLines(text, n) {
  return text.split("\n").slice(0, n).join("\n")
}

// `readCard` always hands back a `matter` string (the raw frontmatter) and a
// `content` string (empty ones for a body-less/frontmatter-less file), so
// neither is ever null/undefined here.
function extractPrUrls(parsed) {
  const urls = new Set()
  for (const match of parsed.matter.matchAll(PR_URL_RE)) urls.add(match[0])
  for (const match of firstLines(parsed.content, 200).matchAll(PR_URL_RE)) urls.add(match[0])
  return [...urls]
}

// The one function every finding's `path` is built through: a POSIX-
// separated path relative to `deskRoot`, with each credential-like segment
// replaced by the literal `<redacted segment>` — never the parent-plus-leaf
// special case a single call site used to own. Applying this uniformly,
// directly against the real filesystem path rather than only at the name
// check that first notices a bad name, is what keeps a secret-shaped
// directory name from leaking through a *different* finding for the exact
// same directory (`stale_task`, `track_missing_scope`, `track_empty`,
// `loose_file`, `duplicate_job` all build paths this way too).
export function redactedRelPath(deskRoot, absPath) {
  return path
    .relative(deskRoot, absPath)
    .split(path.sep)
    .map((segment) => (isCredentialLike(segment) ? REDACTED_SEGMENT : segment))
    .join("/")
}

// A loose entry whose own name carries a secret's value is also flagged for
// renaming (M4-5 fix round 3): moving it keeps its name otherwise.
function looseFinding(deskRoot, entryAbs, hint) {
  const rename = isCredentialLike(path.basename(entryAbs))
    ? " — its name looks like it contains a secret's value; give it an outcome name when it moves"
    : ""
  return { code: "loose_file", path: redactedRelPath(deskRoot, entryAbs), hint: `${hint}${rename}` }
}

// Maps an M4-1 validator rejection code to a doctor finding code.
// `shape`/`too_long` are both shape problems from the doctor's point of
// view; `catch_all`/`person` only ever come back from `validateTrackName`
// and already match finding codes the brief defines for tracks.
function nameFindingCode(validatorCode) {
  switch (validatorCode) {
    case "prompt_like":
      return "name_prompt_like"
    case "credential_like":
      return "name_credential_like"
    case "catch_all":
      return "track_catch_all"
    case "person":
      return "track_person_name"
    default:
      return "name_shape"
  }
}

// A name finding carries the folder's handle (./handles.js), so the rename
// can name the folder by handle: a credential-like name is shown redacted and
// must never be recovered by listing the folder.
function nameFinding({ result, deskRoot, absPath, kind, moveHint }) {
  return {
    code: nameFindingCode(result.code),
    path: redactedRelPath(deskRoot, absPath),
    handle: folderHandle(kind, deskRoot, absPath),
    hint: `${result.hint} — ${moveHint}`,
  }
}

function processTaskDir({ taskDirAbs, deskRoot, archived, findings, liveTaskCards, siblingCheckTasks, now }) {
  const slug = path.basename(taskDirAbs)
  const taskMdPath = path.join(taskDirAbs, "task.md")
  const taskDirRel = redactedRelPath(deskRoot, taskDirAbs)

  const nameResult = validateName(slug)
  if (!nameResult.ok) {
    findings.push(
      nameFinding({
        result: nameResult,
        deskRoot,
        absPath: taskDirAbs,
        kind: "task",
        moveHint: "rename with task_update (handle, to_slug)",
      }),
    )
  }

  const parsed = readCard(taskMdPath)
  if (!parsed) return

  const status = parsed.data.status
  const updated = parsed.data.updated
  if (!TERMINAL_STATUSES.has(status) && typeof updated === "string") {
    const updatedMs = Date.parse(updated)
    if (!Number.isNaN(updatedMs) && now - updatedMs > STALE_MS) {
      findings.push({
        code: "stale_task",
        path: `${taskDirRel}/task.md`,
        hint: "no update in 30+ days — review whether this task is still active, or tidy it",
      })
    }
  }

  if (!archived) {
    liveTaskCards.push({ path: taskDirRel, prUrls: extractPrUrls(parsed) })
    if (!TERMINAL_STATUSES.has(status)) {
      const entries = safeReaddir(taskDirAbs)
      let hasLogMd = false
      const siblingNames = []
      for (const entry of entries) {
        if (!entry.isFile()) continue
        if (entry.name === "log.md") hasLogMd = true
        else if (entry.name.endsWith(".md") && !CANONICAL_TASK_FILES.has(entry.name)) {
          siblingNames.push(entry.name)
        }
      }
      if (hasLogMd && siblingNames.length > 0) {
        siblingCheckTasks.push({ taskDirAbs, taskDirRel, taskStatus: status, siblingNames })
      }
    }
  }
}

// A track is empty only when it holds no file anywhere under it besides its
// own `track.md` — a `_meta`/`_planning` file (or any other nested content,
// live or archived) means the track is not empty even when it has no live or
// archived tasks (fix round, 2026-09-28: a track holding only `_meta`/
// `_planning` files, such as a who's-who layer's charter and notes, was
// wrongly reported as empty and archived). A symlink counts as content too,
// whatever it points to or whether that target exists (review fix round,
// 2026-09-28b) — it is never resolved, only counted. Dotfiles (`.gitkeep`
// and the like) never count as content, matching how a dotfile is treated
// everywhere else in this module.
function trackHasContent(trackDirAbs, atRoot = true) {
  for (const entry of safeReaddir(trackDirAbs)) {
    if (isDotfile(entry.name)) continue
    if (entry.isSymbolicLink()) return true
    if (entry.isFile()) {
      if (atRoot && entry.name === "track.md") continue
      return true
    }
    if (entry.isDirectory() && trackHasContent(path.join(trackDirAbs, entry.name), false)) return true
  }
  return false
}

function trackOperatingFiles(parsed, trackDirRel, findings) {
  if (!parsed || !Object.hasOwn(parsed.data, "operating_files")) return new Set()
  const entries = parsed.data.operating_files
  const valid = Array.isArray(entries) && entries.every(entry =>
    typeof entry === "string" && entry.trim() === entry &&
    /^(?!\.{1,2}\/?$)[^/\\:*?"<>|[\]{}\u0000-\u001f]+\/?$/u.test(entry))
  if (!valid) {
    findings.push({
      code: "track_operating_files_invalid",
      path: `${trackDirRel}/track.md`,
      hint: "use track_update frontmatter.operating_files with a list of immediate filenames or folders (for example state/), without nested paths or globs; no exemptions applied",
    })
  }
  return new Set(valid ? entries : [])
}

function walkTrackRoot({ trackDirAbs, deskRoot, findings, liveTaskCards, siblingCheckTasks, now, operatingFiles }) {
  let liveTaskCount = 0
  let archivedTaskCount = 0

  for (const entry of safeReaddir(trackDirAbs)) {
    const entryAbs = path.join(trackDirAbs, entry.name)

    if (entry.isFile()) {
      if (entry.name === "track.md" || isDotfile(entry.name) || operatingFiles.has(entry.name)) continue
      findings.push(looseFinding(deskRoot, entryAbs, "loose at a track root — file it under a task folder or an underscore folder"))
      continue
    }

    if (!entry.isDirectory()) continue

    if (entry.name === "_archive") {
      for (const archivedEntry of safeReaddir(entryAbs)) {
        if (!archivedEntry.isDirectory()) continue
        const archivedTaskDirAbs = path.join(entryAbs, archivedEntry.name)
        const hasTaskMd = safeReaddir(archivedTaskDirAbs).some((e) => e.isFile() && e.name === "task.md")
        if (!hasTaskMd) continue
        archivedTaskCount += 1
        processTaskDir({
          taskDirAbs: archivedTaskDirAbs,
          deskRoot,
          archived: true,
          findings,
          liveTaskCards,
          siblingCheckTasks,
          now,
        })
      }
      continue
    }

    if (isUnderscoreDir(entry.name)) continue

    const hasTaskMd = safeReaddir(entryAbs).some((e) => e.isFile() && e.name === "task.md")
    if (!hasTaskMd) {
      if (operatingFiles.has(entry.name) || operatingFiles.has(`${entry.name}/`)) continue
      findings.push(looseFinding(deskRoot, entryAbs, "loose at a track root — this directory has no task.md; file it under a task folder or an underscore folder"))
      continue
    }

    liveTaskCount += 1
    processTaskDir({
      taskDirAbs: entryAbs,
      deskRoot,
      archived: false,
      findings,
      liveTaskCards,
      siblingCheckTasks,
      now,
    })
  }

  return { liveTaskCount, archivedTaskCount }
}

function processTrackDir({ trackDirAbs, deskRoot, operatorNames, findings, liveTaskCards, siblingCheckTasks, now }) {
  const trackName = path.basename(trackDirAbs)
  const trackMdPath = path.join(trackDirAbs, "track.md")
  const trackDirRel = redactedRelPath(deskRoot, trackDirAbs)

  const nameResult = validateTrackName(trackName, { operatorNames })
  if (!nameResult.ok) {
    findings.push(
      nameFinding({
        result: nameResult,
        deskRoot,
        absPath: trackDirAbs,
        kind: "track",
        moveHint: "rename with track_update (handle, rename_to)",
      }),
    )
  }

  const parsed = readCard(trackMdPath)
  if (parsed) {
    const scopeResult = validateScope(parsed.data.scope)
    if (!scopeResult.ok) {
      findings.push({
        code: "track_missing_scope",
        path: `${trackDirRel}/track.md`,
        hint: `${scopeResult.hint} — set it with track_update`,
      })
    }
  }

  const { liveTaskCount, archivedTaskCount } = walkTrackRoot({
    trackDirAbs,
    deskRoot,
    findings,
    liveTaskCards,
    siblingCheckTasks,
    now,
    operatingFiles: trackOperatingFiles(parsed, trackDirRel, findings),
  })

  if (liveTaskCount === 0 && archivedTaskCount === 0 && !trackHasContent(trackDirAbs)) {
    findings.push({
      code: "track_empty",
      path: trackDirRel,
      hint: "no live or archived tasks under this track",
    })
  }
}

function walkDeskLevel({ scanRoot, deskRoot, operatorNames, findings, liveTaskCards, siblingCheckTasks, now }) {
  for (const entry of safeReaddir(scanRoot)) {
    const entryAbs = path.join(scanRoot, entry.name)

    if (entry.isFile()) {
      if (DESK_ROOT_ALLOWED_FILES.has(entry.name) || isDotfile(entry.name)) continue
      const hint = looksLikeScratch(entry.name)
        ? "loose at the desk root — file it under a track or an underscore folder — probable scratch, not desk content"
        : "loose at the desk root — file it under a track or an underscore folder"
      findings.push(looseFinding(deskRoot, entryAbs, hint))
      continue
    }

    if (!entry.isDirectory()) continue

    // Dot-folders (`.git/`, `.state/`, `.github/`) are allowed like dotfiles.
    if (isDotfile(entry.name)) continue
    // The quarantine directory is never loose; it gets its own stale-entry
    // scan instead of the ordinary underscore-folder skip below.
    if (entry.name === CACHE_DIR_NAME) {
      findings.push(...cacheQuarantineFindings(deskRoot, entryAbs, now))
      continue
    }
    if (isUnderscoreDir(entry.name)) continue
    // Never walk into a crew container — a peer's own desk is theirs.
    if (entry.name === "desks") continue
    if (DESK_ROOT_ALLOWED_DIRS.has(entry.name)) continue

    const hasTrackMd = safeReaddir(entryAbs).some((e) => e.isFile() && e.name === "track.md")
    if (!hasTrackMd) {
      const hint = looksLikeScratch(entry.name)
        ? "loose at the desk root — this directory has no track.md; file it under a track or an underscore folder — probable scratch, not desk content"
        : "loose at the desk root — this directory has no track.md; file it under a track or an underscore folder"
      findings.push(looseFinding(deskRoot, entryAbs, hint))
      continue
    }

    processTrackDir({
      trackDirAbs: entryAbs,
      deskRoot,
      operatorNames,
      findings,
      liveTaskCards,
      siblingCheckTasks,
      now,
    })
  }
}

// Every `path` fed in here already went through `redactedRelPath`, so a
// credential-like task directory's segment is already `<redacted segment>`
// by the time it reaches this function — `path`/`hint` below never need
// (and never get a chance) to re-leak it.
function findDuplicateJobs(liveTaskCards) {
  const byUrl = new Map()
  for (const card of liveTaskCards) {
    for (const url of card.prUrls) {
      if (!byUrl.has(url)) byUrl.set(url, [])
      byUrl.get(url).push(card.path)
    }
  }

  const findings = []
  for (const paths of byUrl.values()) {
    if (paths.length < 2) continue
    for (const taskPath of paths) {
      const others = paths.filter((other) => other !== taskPath)
      findings.push({
        code: "duplicate_job",
        path: `${taskPath}/task.md`,
        hint: `references the same pull request as ${others.join(", ")} — consider consolidating`,
      })
    }
  }
  return findings
}

function frontmatterUpdatedValue(data) {
  const value = data?.updated ?? data?.updated_at ?? null
  if (value instanceof Date) return value.toISOString()
  return typeof value === "string" ? value : null
}

function findStaleSiblingDrafts(deskRoot, siblingCheckTasks) {
  if (siblingCheckTasks.length === 0) return []
  const candidateRelPaths = []
  for (const task of siblingCheckTasks) {
    candidateRelPaths.push(toDeskPath(path.relative(deskRoot, path.join(task.taskDirAbs, "log.md"))))
    for (const name of task.siblingNames) {
      candidateRelPaths.push(toDeskPath(path.relative(deskRoot, path.join(task.taskDirAbs, name))))
    }
  }
  const gitContext = readGitTimestampContext(deskRoot, candidateRelPaths)
  const findings = []

  for (const task of siblingCheckTasks) {
    const logAbs = path.join(task.taskDirAbs, "log.md")
    let logStat
    try {
      logStat = lstatSync(logAbs)
    } catch {
      continue
    }
    const logParsed = readCard(logAbs)
    const logUpdatedAt = resolveFileUpdatedAt({
      frontmatterUpdated: null,
      relPath: toDeskPath(path.relative(deskRoot, logAbs)),
      mtimeMs: logStat.mtimeMs,
      gitContext,
    })
    const logEntries = logParsed ? parseLogEntryHeadings(logParsed.content) : []

    for (const name of task.siblingNames) {
      const siblingAbs = path.join(task.taskDirAbs, name)
      let siblingStat
      try {
        siblingStat = lstatSync(siblingAbs)
      } catch {
        continue
      }
      const siblingParsed = readCard(siblingAbs)
      const fileUpdatedAt = resolveFileUpdatedAt({
        frontmatterUpdated: frontmatterUpdatedValue(siblingParsed?.data),
        relPath: toDeskPath(path.relative(deskRoot, siblingAbs)),
        mtimeMs: siblingStat.mtimeMs,
        gitContext,
      })
      const assessment = assessSiblingDraftFreshness({
        fileUpdatedAt,
        taskPath: `${task.taskDirRel}/task.md`,
        taskStatus: task.taskStatus,
        logPath: `${task.taskDirRel}/log.md`,
        logUpdatedAt,
        logEntries,
      })
      if (assessment) {
        findings.push({
          code: "stale_sibling_draft",
          path: redactedRelPath(deskRoot, siblingAbs),
          hint: `sibling draft untouched since ${assessment.fileDate} while log.md moved on (${assessment.logDate}) — verify against task.md and log.md, or archive with task_archive (track, slug, file)`,
        })
      }
    }
  }
  return findings
}

function findAgingSharedSnapshots(deskRoot, now) {
  const sharedRoot = path.join(deskRoot, "_shared")
  const findings = []
  function walk(dir) {
    for (const entry of safeReaddir(dir)) {
      if (isDotfile(entry.name)) continue
      const entryAbs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SNAPSHOT_EXCLUDED_SHARED_SEGMENTS.has(entry.name) || entry.name.startsWith("_archive")) continue
        walk(entryAbs)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue
      const parsed = readCard(entryAbs)
      if (!parsed) continue
      const snapshotDate = extractDeclaredSnapshotDate(parsed.data, parsed.content)
      if (snapshotDate === null) continue
      const assessment = assessSnapshotFreshness({ snapshotDate, now })
      if (assessment) {
        findings.push({
          code: "aging_snapshot",
          path: redactedRelPath(deskRoot, entryAbs),
          hint: `declared snapshot date ${assessment.snapshotDate} is ${assessment.ageDays} days old (threshold: ${assessment.thresholdDays} days) — refresh the snapshot or archive it`,
        })
      }
    }
  }
  walk(sharedRoot)
  return findings
}

// A single composite key per finding, so the comparator itself is branch-free.
function sortKey(finding) {
  return `${finding.code}\u0000${finding.path}`
}

function sortFindings(findings) {
  return [...findings].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
}

/**
 * organizationFindings(deskRoot, { personPrefix, operatorNames, now }) ->
 *   Array<{ code, path, hint }>
 *
 * Read-only. `personPrefix` is the absolute subtree root to scan (defaults
 * to `deskRoot` — a solo desk); `operatorNames` feeds `track_person_name`;
 * `now` (epoch ms, defaults to `Date.now()`) drives `stale_task` and `aging_snapshot`.
 */
export function organizationFindings(deskRoot, { personPrefix, operatorNames = [], now } = {}) {
  const scanRoot = personPrefix ?? deskRoot
  const effectiveNow = now ?? Date.now()
  const findings = []
  const liveTaskCards = []
  const siblingCheckTasks = []

  walkDeskLevel({
    scanRoot,
    deskRoot,
    operatorNames,
    findings,
    liveTaskCards,
    siblingCheckTasks,
    now: effectiveNow,
  })

  findings.push(...findDuplicateJobs(liveTaskCards))
  findings.push(...findStaleSiblingDrafts(deskRoot, siblingCheckTasks))
  findings.push(...findAgingSharedSnapshots(deskRoot, effectiveNow))

  return sortFindings(findings)
}
