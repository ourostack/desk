// Structured admission-guard refusal parsing, task attribution for blocking paths, and shared formatting
// across delivery, `desk_status`, write replies, boot summaries and `sync-push.js` (#2496).
//
// Admission isolation never weakens or guesses past the authoritative guard:
// - Only refusals carrying an explicit authoritative context-admission guard marker (such as
//   `cit.context-guard.tree/1`, `publication-guard: admission:`, or `context admission refused`)
//   and structured `::error::<path>: <reason>` / `::error file=<path>::<reason>` annotations are
//   recognized; auth, network, branch-protection/rules, and arbitrary remote stderr fail closed.
// - Every extracted path must match an exact repo-relative path changed between `onto` and the refused candidate
//   (from `git diff-tree -r --name-only --no-renames --no-relative -z`), never a fuzzy substring or prose regex match.
// - Unknown, truncated or non-changed diagnostics fail closed (`isolatable: false`), and every
//   resulting isolated candidate is revalidated end-to-end by the unchanged authoritative guard.

import { redactCredentialLikeText } from "../util/redact.js"

const MAX_SUMMARY_CHARS = 1000
// Explicit markers emitted by authoritative local context-admission pre-push guards
// (e.g. `cit.context-guard.tree/1` / `publication-guard: admission:`).
const ADMISSION_GUARD_MARKER = /\bcit\.context-guard\.tree\/1\b|publication-guard:\s*admission:|context admission refused/iu
// Auth, network, remote-rejection, or GitHub branch-protection/ruleset refusals must never be treated as path-isolatable admission refusals.
const NON_ADMISSION_REFUSAL = /\bGH0(?:0[1-9]|1[0-9])\b|protected branch|repository rule violations?|Authentication failed|Permission denied \(publickey|HTTP 40[13]|Could not resolve host|Connection (?:refused|timed out|reset)|\[(?:remote )?rejected\]/iu
const REMOTE_STDERR_LINE = /^\s*remote:/iu

const localHookLines = (stderr) => stderr
  .split(/\r?\n/u)
  .filter((line) => !REMOTE_STDERR_LINE.test(line))
  .map((line) => line.trim())
  .filter((line) => line !== "")

const isAnnotationLine = (line) => /(?:^|\s)::error(?:\s+.+?)?::/u.test(line)

// Check auth/network/ruleset/rejected lines ONLY outside local `::error` annotation payloads so a refused path or
// reason containing words like `conflict`, `diverg`, `timed out`, or `protected branch` never suppresses local isolation.
const hasNonAdmissionLine = (stderr) => stderr
  .split(/\r?\n/u)
  .some((raw) => {
    const isRemote = REMOTE_STDERR_LINE.test(raw)
    if (!isRemote && isAnnotationLine(raw)) return false
    return NON_ADMISSION_REFUSAL.test(raw)
  })

const normalizePath = (value) => value.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/^\/+/u, "")

const unescapeAnnotationProperty = (value) => value
  .replace(/%0D/giu, "\r")
  .replace(/%0A/giu, "\n")
  .replace(/%3A/giu, ":")
  .replace(/%2C/giu, ",")
  .replace(/%25/giu, "%")

const isHiddenSegment = (segment) => segment.startsWith("_") || segment.startsWith(".")

/**
 * Attributes a repo-relative path to its owning Desk task (and crew member desk, when under `desks/<alias>/`).
 * Supports live and `_archive` task layouts (`<track>/<slug>/<...>` and `desks/<alias>/<track>/<slug>/<...>`).
 * Returns `task: null` when the path is not inside a task folder — never fabricates attribution.
 */
export function attributeDeskPath(rawPath) {
  const filePath = normalizePath(rawPath)
  const parts = filePath.split("/").filter((part) => part !== "")
  let desk = null
  let rest = parts
  if (parts[0] === "desks" && parts.length >= 2 && !isHiddenSegment(parts[1])) {
    desk = parts[1]
    rest = parts.slice(2)
  } else if (parts[0] === "desks") {
    return { path: filePath, desk: null, track: null, slug: null, task: null, archived: false }
  }

  let archived = false
  let index = 0
  if (rest[index] === "_archive") {
    archived = true
    index += 1
  }
  const track = rest[index]
  if (track === undefined || isHiddenSegment(track)) {
    return { path: filePath, desk, track: null, slug: null, task: null, archived: false }
  }
  index += 1
  if (rest[index] === "_archive") {
    archived = true
    index += 1
  }
  const slug = rest[index]
  // A task folder path must have at least one file segment inside `<track>/<slug>/...`, so a two-segment
  // non-task file such as `notes/shared.md` or `tasks/ship.md` is never misattributed as a task folder.
  if (slug === undefined || isHiddenSegment(slug) || rest.length <= index + 1) {
    return { path: filePath, desk, track: null, slug: null, task: null, archived: false }
  }
  return { path: filePath, desk, track, slug, task: `${track}/${slug}`, archived }
}

// Several commits can be blocked on the same path: one entry for it, with each reason once.
function onePerPath(entries) {
  const byPath = new Map()
  for (const entry of entries) {
    const { reason, ...rest } = entry
    const kept = byPath.get(entry.path) ?? { entry: rest, reasons: new Set() }
    if (reason) kept.reasons.add(reason)
    byPath.set(entry.path, kept)
  }
  return [...byPath.values()].map(({ entry, reasons }) => ({ ...entry, ...(reasons.size > 0 ? { reason: [...reasons].join("; ") } : {}) }))
}

/**
 * Builds normalized blocking entries (`{ path, task, desk?, archived?, reason? }`) from a recorded sync status.
 * Preserves structured `recorded.blocking` entries when present; otherwise derives task attribution from
 * `recorded.paths`, returning `[]` when no entry has task/desk attribution (keeping root-level legacy
 * `paths` status records backward-compatible). Each path is listed once.
 */
export function blockingEntriesFor(recorded) {
  if (recorded === null || typeof recorded !== "object") return []
  const explicit = Array.isArray(recorded.blocking)
    ? recorded.blocking.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.path === "string" && entry.path.trim() !== "")
    : []
  if (explicit.length > 0) {
    return onePerPath(explicit.map((entry) => {
      const attr = attributeDeskPath(entry.path)
      const desk = entry.desk ?? attr.desk
      const reason = typeof entry.reason === "string" && entry.reason.trim() !== "" ? redactCredentialLikeText(entry.reason.trim()) : null
      return {
        path: attr.path,
        task: entry.task ?? attr.task,
        ...(desk ? { desk } : {}),
        ...(entry.archived === true || attr.archived ? { archived: true } : {}),
        ...(reason ? { reason } : {}),
      }
    }))
  }
  const paths = Array.isArray(recorded.paths) ? recorded.paths.filter((p) => typeof p === "string" && p.trim() !== "") : []
  if (paths.length === 0) return []
  const attributed = paths.map((p) => attributeDeskPath(p))
  if (!attributed.some((entry) => entry.task !== null || entry.desk !== null)) return []
  return onePerPath(attributed.map((entry) => ({
    path: entry.path,
    task: entry.task,
    ...(entry.desk ? { desk: entry.desk } : {}),
    ...(entry.archived ? { archived: true } : {}),
  })))
}

/** Every path a recorded block names, also when none of them belongs to a task or a desk. */
export function blockedPathsOf(recorded) {
  const named = blockingEntriesFor(recorded)
  const known = new Set(named.map((entry) => entry.path))
  // A partial delivery lists its withheld files in `blocking`, and a conflict beside them only in `paths`.
  const others = (Array.isArray(recorded?.paths) ? recorded.paths : []).filter((p) => typeof p === "string" && p.trim() !== "" && !known.has(p))
  return [...named, ...blockingEntriesFor({ blocking: others.map((p) => ({ path: p })) })]
}

/** Formats one blocking entry with its full path (never truncated) and owning task/desk attribution. */
function formatBlockingEntry(attr, { includeReason = false }) {
  const owners = []
  if (attr.task) owners.push(`task ${attr.task}${attr.archived ? " (archived)" : ""}`)
  if (attr.desk) owners.push(`desk ${attr.desk}`)
  const ownerText = owners.length > 0 ? ` (${owners.join(", ")})` : ""
  const reasonText = includeReason && typeof attr.reason === "string" && attr.reason.trim() !== "" ? `: ${attr.reason.trim()}` : ""
  return `${attr.path}${ownerText}${reasonText}`
}

/** Formats a list of blocking entries into one readable clause, each path once. */
export function formatBlockingSummary(entries, options = {}) {
  return onePerPath(entries).map((entry) => formatBlockingEntry(entry, options)).join("; ")
}

/** " at <time>" for when a blocked push was last tried, or "" when the record has no time. */
export const failedWhen = (at) => (Number.isNaN(Date.parse(at ?? "")) ? "" : ` at ${at}`)

/** Unique owning task labels for concise remediation instructions. */
export function owningTasksOf(entries) {
  const seen = new Set()
  const out = []
  for (const attr of entries) {
    if (!attr.task) continue
    const label = attr.desk ? `${attr.task} (desk ${attr.desk})` : attr.task
    if (seen.has(label)) continue
    seen.add(label)
    out.push(label)
  }
  return out
}

/** True when `stderr` carries a local authoritative admission-guard refusal marker and structured `::error` annotation(s). */
export function hasStructuredAdmissionRefusal(stderr) {
  if (typeof stderr !== "string" || stderr.trim() === "" || hasNonAdmissionLine(stderr)) return false
  const lines = localHookLines(stderr)
  return lines.some((line) => ADMISSION_GUARD_MARKER.test(line)) && lines.some(isAnnotationLine)
}

function addMatched(byPath, filePath, reason) {
  const cleanReason = redactCredentialLikeText(reason.trim())
  const existing = byPath.get(filePath)
  if (existing === undefined) {
    byPath.set(filePath, { path: filePath, reason: cleanReason })
    return
  }
  if (cleanReason !== "" && !existing.reason.includes(cleanReason)) {
    existing.reason = existing.reason === "" ? cleanReason : `${existing.reason}; ${cleanReason}`
  }
}

/**
 * Parses authoritative local admission-guard refusals from full `git push` stderr against the exact set of
 * repo-relative paths changed between `onto` and the refused candidate (`changedPaths`).
 *
 * Requires non-remote local hook stderr carrying an explicit authoritative admission-guard marker
 * (`cit.context-guard.tree/1`, `publication-guard: admission:`, or `context admission refused`),
 * zero auth/network/rules/remote-rejection lines outside annotations, and structured
 * `::error::<path>: <reason>` or `::error file=<path>::<reason>` annotations whose paths exactly
 * match members of `changedPaths`.
 *
 * Returns `{ recognized, isolatable, protocol?, refusals, unmatched }`:
 * - `refusals`: verified `{ path, reason }` entries where `path` is an exact member of `changedPaths`.
 * - `unmatched`: structured refusal entries whose path did not match any changed path (e.g. truncated
 *   filename, global invariant, or pre-existing path). They are retained for diagnostics and never matched
 *   by guesswork; isolation fails closed when `refusals` is empty, and any isolated candidate built from
 *   `refusals` is still revalidated end-to-end by the unchanged authoritative guard (catching any real
 *   global/unmatched failure on revalidation).
 */
export function parseAdmissionRefusal(stderr, changedPaths) {
  if (typeof stderr !== "string" || stderr.trim() === "" || hasNonAdmissionLine(stderr)) {
    return { recognized: false, isolatable: false, refusals: [], unmatched: [] }
  }
  const rawLines = localHookLines(stderr)
  if (!rawLines.some((line) => ADMISSION_GUARD_MARKER.test(line))) {
    return { recognized: false, isolatable: false, refusals: [], unmatched: [] }
  }
  const changedSet = new Set(changedPaths.map(normalizePath).filter((p) => p !== ""))
  const changedByLenDesc = [...changedSet].sort((a, b) => b.length - a.length)

  const byPath = new Map()
  const unmatched = []
  let protocol = null

  for (const line of rawLines) {
    const protoMatch = /\bcit\.context-guard\.tree\/1\b/iu.exec(line)
    if (protoMatch !== null) protocol ??= protoMatch[0]

    // Form A: `::error file=<path>(,key=val)*::<reason>` (allows single `:` inside property values such as `title=Guard: refused`).
    const fileAnno = /(?:^|\s)::error\s+(.+?)::(.*)$/u.exec(line)
    if (fileAnno !== null) {
      const fileProp = fileAnno[1].split(",").find((prop) => prop.trim().startsWith("file="))
      const msg = redactCredentialLikeText(fileAnno[2].trim())
      if (fileProp !== undefined) {
        const candidate = normalizePath(unescapeAnnotationProperty(fileProp.trim().slice("file=".length)))
        if (changedSet.has(candidate)) addMatched(byPath, candidate, msg)
        else unmatched.push({ path: candidate, reason: msg })
      } else {
        unmatched.push({ raw: msg })
      }
      continue
    }

    // Form B: one or more `::error::<payload>` markers on the line (optionally after a hook prefix).
    const marker = /(?:^|\s)::error::/u.exec(line)
    if (marker === null) continue
    const segments = line.slice(marker.index + marker[0].length).split(/\s+::error::/u)
    for (const rawPayload of segments) {
      const trimmed = rawPayload.trim()
      if (trimmed === "") continue
      const normalizedPayload = normalizePath(trimmed)
      const matched = changedByLenDesc.find((candidate) => normalizedPayload === candidate || normalizedPayload.startsWith(`${candidate}:`))
      if (matched !== undefined) {
        const reason = normalizedPayload.slice(matched.length).replace(/^:\s*/u, "").trim()
        addMatched(byPath, matched, reason)
      } else {
        unmatched.push({ raw: redactCredentialLikeText(trimmed) })
      }
    }
  }

  const refusals = [...byPath.values()]
  return {
    recognized: true,
    isolatable: refusals.length > 0,
    ...(protocol ? { protocol } : {}),
    refusals,
    unmatched,
  }
}

/**
 * Concise, redacted summary of `git push` stderr for presentation in errors without truncating
 * structured admission-refusal paths mid-filename (such as `.html` -> `.htm`).
 */
export function summarizePushFailure(stderr) {
  const nonEmpty = stderr.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "")
  if (nonEmpty.length === 0) return ""
  const local = localHookLines(stderr)
  const structured = local.some((line) => ADMISSION_GUARD_MARKER.test(line))
    ? local.filter(isAnnotationLine)
    : []
  if (structured.length === 0) {
    return redactCredentialLikeText(nonEmpty[0]).slice(0, 200)
  }
  const collected = []
  let length = 0
  for (const line of structured) {
    const clean = redactCredentialLikeText(line)
    if (collected.length > 0 && length + clean.length + 2 > MAX_SUMMARY_CHARS) {
      collected.push(`+${structured.length - collected.length} more refusal(s)`)
      break
    }
    collected.push(clean)
    length += clean.length + 2
  }
  return collected.join("; ")
}
