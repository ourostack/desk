// Runtime CRUD tools for `track.md` cards — track_create, track_update.
//
// On-disk layout: `<root>/<slug>/track.md`. Schema documented in
// `plugins/desk/skills/track-card-format/SKILL.md` (schema_version 1).

import * as path from "node:path"
import { spawnSync } from "node:child_process"
import {
  serializeMarkdown,
  nowIso,
  readMarkdown,
  writeMarkdown,
  pathExists,
} from "../util/fm.js"
import { deskRelativePath, resolveWriteTarget } from "../util/paths.js"
import { objectInput } from "../util/object-input.js"
import { isGitRepository, hasUnstagedWork, stagePaths, commitPaths } from "../util/git-stage.js"
import { commitFailure, commitRoute, withNext } from "../util/route-around.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { asPublished, beforeWrite } from "../util/newer-text.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import {
  validateTrackName,
  operatorNames,
} from "../desk/naming.js"
import { takeName, takeScope } from "./taken-names.js"
import { chatPlace, savePlace } from "../desk/record-place.js"

// Optional fields a caller may supply at create time.
const OPTIONAL_TRACK_FIELDS = [
  "predecessor",
  "adopted_from",
  "planning",
]

// Every field track_create/track_update read off `input`, kept next to each
// handler so a field added to its destructuring or to OPTIONAL_TRACK_FIELDS
// is a field added here in the same diff. __tests__/tool_schema_parity.test.js
// checks these against the tool's declared schema in tool-schemas.js.
export const TRACK_CREATE_FIELDS = ["slug", "title", "scope", "status", "body", ...OPTIONAL_TRACK_FIELDS]
export const TRACK_UPDATE_FIELDS = ["slug", "frontmatter", "body_append"]

function relPath(deskRoot, absPath) {
  return deskRelativePath(deskRoot, absPath)
}

// On a Git desk, a track tool stages the track.md it writes (M4-5 fix round
// 4), so the move tools treat that write as the current tidy's work in
// progress rather than another session's. It stages only a file that held
// no unstaged changes before the write, so it never adopts another
// session's edit. A branch with its own commits stays behind what it
// publishes, so its track.md differs from HEAD with nothing unsaved in it.
// Staging is best-effort: if `git add` fails the write still stands, and a
// later move refuses that track.md, which is the safe side.
// `spawnGit` is a test-only seam over `spawnSync`.
function stagingAllowed(filePath, spawnGit) {
  const dir = path.dirname(filePath)
  return isGitRepository(dir, spawnGit) && (!hasUnstagedWork(dir, [path.basename(filePath)], spawnGit) || asPublished(filePath, spawnGit))
}

// After staging, commits exactly the one file staged (M4-6 Part 2: every
// write tool commits its own paths synchronously; push is a later part).
// A stage failure (e.g. a concurrent call holding .git/index.lock) leaves
// nothing to commit, and neither it nor a commit failure ever throws away
// the write or the tool's own result — either comes back as this
// function's return value, which a caller attaches to its result under
// `commit` only on failure, so a normal, silent success stays byte-identical
// to today's response shape.
function stageAndCommitTrackCard(filePath, message, spawnGit, deskRoot, companions = []) {
  const dir = path.dirname(filePath)
  const paths = [path.basename(filePath), ...companions]
  const staged = stagePaths(dir, paths, spawnGit)
  if (!staged.ok) return { status: "failed", reason: staged.stderr, route_around: commitRoute({ root: dir, paths, message, readback: "absent", deskRoot, reason: staged.stderr }) }
  const committed = commitPaths(dir, paths, message, spawnGit)
  return committed.ok ? { merge_note: committed.merge_note } : commitFailure({ root: dir, paths, message, committed, deskRoot })
}

/**
 * track_create
 *
 * Input:
 *   {
 *     slug: string,        // required — validated, see Errors
 *     title: string,       // required
 *     scope: string,       // required — one line, at most 240 characters,
 *                          // in the form "<what belongs>; not <what doesn't>"
 *     status?: string,     // default "active"
 *     body?: string,
 *     ...optional fields per track-card schema
 *   }
 *
 * Side effects: creates `<root>/<slug>/track.md` (and parent dir), and
 * stages it on a Git desk.
 *
 * Errors:
 *   - refuses if `<root>/<slug>/track.md` already exists.
 *   - refuses a `slug` that can't be a folder name; one that looks like it
 *     holds a secret is shown once first (`taken-names.js`).
 *
 * Returns: { status: "created", path, name_note?, scope_note? }
 */
export async function track_create({ deskRoot, input, person = null, search, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  const { slug, title } = values
  if (!Object.hasOwn(values, "slug")) {
    throw Object.assign(new Error("track_create: Pass `slug` as a string: `slug` is required (string)"), { code: "track_create_slug_is_required_string" })
  }
  if (!title || typeof title !== "string") {
    throw Object.assign(new Error("track_create: Pass `title` as a string: `title` is required (string)"), { code: "track_create_title_is_required_string" })
  }

  const filePath = await resolveWriteTarget({
    deskRoot,
    person,
    segments: [slug, "track.md"],
  })

  // Path/segment/alias safety (above) is a tool-misuse concern and takes
  // precedence over naming/scope content rules, which are business rules
  // evaluated once the target path itself is known-safe.
  const nameResult = validateTrackName(slug, {
    operatorNames: operatorNames(deskRoot),
  })
  const nameNote = takeName({ tool: "track_create", field: "slug", name: slug, result: nameResult, rename: "track_update `rename_to`" })
  const { scope, note: scopeNote } = takeScope({ given: values.scope, slug })

  if (await pathExists(filePath) || worktreePublication()?.listing(filePath)) {
    throw Object.assign(new Error(
      `track_create: Choose another name: track already exists at ${relPath(deskRoot, filePath)}`), { code: "track_create_track_already_exists_at" })
  }

  const ts = nowIso()
  const data = {
    schema_version: 1,
    title,
    status: values.status ?? "active",
    created: ts,
    updated: ts,
    ...(scope !== undefined && { scope }),
  }
  for (const k of OPTIONAL_TRACK_FIELDS) {
    if (values[k] !== undefined) data[k] = values[k]
  }

  const place = await chatPlace(env, deskRoot)
  beforeWrite(filePath, { spawnGit })
  await writeMarkdown(filePath, data, values.body ?? "")
  const companions = savePlace(place, filePath, "track", { lane: worktreePublication() })
  let commit
  if (isGitRepository(path.dirname(filePath), spawnGit)) {
    const saved = stageAndCommitTrackCard(filePath, `track_create: ${slug}`, spawnGit, deskRoot, companions)
    if (saved.status) commit = saved
    if (!commit) schedulePush({ root: deskRoot })
  }
  search?.noteChange(relPath(deskRoot, filePath))
  const result = { status: "created", path: relPath(deskRoot, filePath) }
  if (nameNote !== undefined) result.name_note = nameNote
  if (scopeNote !== undefined) result.scope_note = scopeNote
  if (commit) result.commit = commit
  return withNext(result)
}

/**
 * track_update
 *
 * Input:
 *   {
 *     slug: string,
 *     frontmatter?: object,  // may set `scope` (joined into one line); a
 *                            // JSON-string object is parsed, anything else
 *                            // is refused before the card is touched;
 *                            // `slug` itself is never re-validated, so an
 *                            // update to a track named before these rules
 *                            // existed still works
 *     body_append?: string,
 *   }
 *
 * Side effects: rewrites `<root>/<slug>/track.md` in place, and on a Git
 * desk stages it when it held no unstaged changes before the write.
 *
 * Preserves: `schema_version`, `created`. Always refreshes `updated`.
 *
 * Errors:
 *   - refuses if the track doesn't exist or its card is not UTF-8.
 *
 * Returns: { status: "updated", path, scope_note?, merge_note? }
 */
export async function track_update({ deskRoot, input, person = null, search, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  const { slug, body_append } = values
  if (!Object.hasOwn(values, "slug")) {
    throw Object.assign(new Error("track_update: Pass `slug`: `slug` is required"), { code: "track_update_slug_is_required" })
  }
  let frontmatter = objectInput(values.frontmatter, { tool: "track_update", field: "frontmatter" })

  const filePath = await resolveWriteTarget({
    deskRoot,
    person,
    segments: [slug, "track.md"],
  })
  if (!(await pathExists(filePath))) {
    throw Object.assign(new Error(
      `track_update: Check the track and slug, then try again: track does not exist at ${relPath(deskRoot, filePath)}`), { code: "track_update_track_does_not_exist_at" })
  }

  const existing = await readMarkdown(filePath, { forUpdate: true })
  let scopeNote
  if (frontmatter && Object.hasOwn(frontmatter, "scope")) {
    const taken = takeScope({ given: frontmatter.scope, slug, held: existing.data.scope })
    frontmatter = { ...frontmatter, scope: taken.scope }
    scopeNote = taken.note
  }
  const merged = { ...existing.data, ...(frontmatter ?? {}) }
  if (merged.scope === undefined) delete merged.scope

  if (existing.data.schema_version !== undefined) {
    merged.schema_version = existing.data.schema_version
  } else {
    merged.schema_version = 1
  }
  if (existing.data.created !== undefined) {
    merged.created = existing.data.created
  }
  merged.updated = nowIso()

  let newBody = existing.content
  if (typeof body_append === "string" && body_append.length > 0) {
    const sep = newBody.endsWith("\n\n") || newBody.length === 0 ? "" : "\n\n"
    newBody = `${newBody}${sep}${body_append}`
  }

  // In a linked worktree, refuses here when the card already holds a change this call didn't make, before it is written over.
  worktreePublication()?.capture(filePath, serializeMarkdown(merged, newBody))
  beforeWrite(filePath, { spawnGit, rewrite: true })
  const stage = stagingAllowed(filePath, spawnGit)
  await writeMarkdown(filePath, merged, newBody)
  const saved = stage ? stageAndCommitTrackCard(filePath, `track_update: ${slug}`, spawnGit, deskRoot) : {}
  const commit = saved.status ? saved : undefined
  if (stage && !commit) schedulePush({ root: deskRoot })
  search?.noteChange(relPath(deskRoot, filePath))
  const result = { status: "updated", path: relPath(deskRoot, filePath) }
  if (scopeNote !== undefined) result.scope_note = scopeNote
  if (saved.merge_note !== undefined) result.merge_note = saved.merge_note
  if (commit) result.commit = commit
  return withNext(result)
}
