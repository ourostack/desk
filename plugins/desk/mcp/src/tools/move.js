// Cheap moves — task_update, track_update.
//
// Both move a folder (via `git mv` semantics when the desk is a Git
// repository, a plain rename otherwise), touch the small set of frontmatter
// fields that record ownership (`track:` on a moved/reparented task card),
// and best-effort keep each `track.md`'s "## Tasks" table in sync. Neither
// tool rewrites free text elsewhere — they only report, in `mentions`,
// other Markdown files under the desk that still mention the old relative
// path. The one exception is a task move, which repoints whole-path
// citations in the JSON records under `_shared/` and `pages/`. On a Git desk
// they stage every file they write (M4-5 fix round 4) and commit exactly
// the paths they wrote — the moved directory plus any track.md tables it
// edited — right after (M4-6 Part 2); a plain rename with no commit is as
// far as either goes on a non-Git desk.

import { lstatSync, readFileSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { LIFECYCLE_STATES, TERMINAL_STATES } from "../desk/lifecycle.js"
import { moveCleanupCards } from "../desk/cleanup-index.js"
import {
  nowIso,
  parseMarkdownText,
  readCardTextForUpdate,
  readMarkdown,
  serializeMarkdown,
  writeMarkdown,
  assertFrontmatterPatchable,
  patchFrontmatterFields,
  patchMarkdownFrontmatter,
  pathExists,
} from "../util/fm.js"
import { deskRelativePath, resolveWriteTarget, personPrefix } from "../util/paths.js"
import { withCreatedDirs } from "../util/created-dirs.js"
import { isGitRepository, hasUnstagedWork, stagePaths, commitIndexPaths, indexEntries, stagedChanges, repositoryPrefix, withLocksNamed } from "../util/git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { git, same } from "../util/cas-commit.js"
import { afterSteps, commitFailure, commitRoute, withNext } from "../util/route-around.js"
import { deskFailure } from "../runtime/desk-failure.js"
import { prepareMoveEdit, worktreePublication } from "../runtime/worktree-publication.js"
import { deskPushReceipt, schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { assertExpectedRevision, fileRevision, parseExpectedRevision } from "../util/revision.js"
import { pauseNote, shownPauseReason } from "../desk/pause-reason.js"
import { redactCredentialLikeText, redactName } from "../util/redact.js"
import { planCitationRewrites } from "../util/citations.js"
import { focusNote } from "./task-focus.js"
import { assertKnownStatus, assertOneStatus, assertStaysFinished, assertTrackNotArchived } from "./task-card-file.js"
import { commitOwnLog } from "./task-log.js"
import { logPlaces, otherTextState, stagedOnlyState } from "../runtime/log-entries.js"
import { objectInput } from "../util/object-input.js"
import { linkKeepsReferent, prospectiveArchiveDir, resumeStatus } from "./task.js"
import { stageLocked } from "./archive-state.js"
import { readCommittedCard } from "./committed-card.js"
import { resolveTaskHandle, resolveTrackHandle } from "../desk/handles.js"
import {
  validateName,
  validateTrackName,
  operatorNames,
} from "../desk/naming.js"
import { takeName } from "./taken-names.js"

const SKIP_DIRS = new Set(["node_modules", ".git", ".state"])

// Every field task_update/track_update read off `input`, kept next to this
// module so a field added to either handler's reads is a field added here
// in the same diff. __tests__/tool_schema_parity.test.js checks these
// against each tool's declared schema in tool-schemas.js.
const TASK_MOVE_FIELDS = ["track", "slug", "handle", "to_track", "to_slug", "unarchive", "into_task", "allow_dirty"]
// What task_update and track_update add to their own fields for a move or a rename.
export const TASK_UPDATE_MOVE_FIELDS = TASK_MOVE_FIELDS.filter((field) => field !== "track" && field !== "slug")
export const TRACK_UPDATE_RENAME_FIELDS = ["handle", "rename_to", "allow_dirty"]

const given = (values, fields) => fields.some((field) => values?.[field] !== undefined)

// Every other field given: the update that comes with a move or rename.
function otherFields(values, fields) {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== undefined && !fields.includes(key)))
}

// The second half of a call failed after the first was saved, so the error opens with that and the agent sends only the rest again.
async function secondHalf(run, saved, hide) {
  try {
    return hide(await run())
  } catch (error) {
    error.message = `${saved} It failed with: ${hide(error.message)}`
    throw error
  }
}

// The answer of an update, without a folder name that carries a secret's value.
function hideNames(names) {
  const secret = names.filter((name) => typeof name === "string" && redactName(name) !== name)
  if (secret.length === 0) return (value) => value
  const hide = (value) => {
    if (typeof value === "string") return secret.reduce((text, name) => text.replaceAll(name, redactName(name)), value)
    if (Array.isArray(value)) return value.map(hide)
    return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hide(item)])) : value
  }
  return hide
}

/** task_update reads any of these fields as a move or rename of the task. */
export function taskMoveRequested(input) {
  return given(input, TASK_UPDATE_MOVE_FIELDS)
}

/**
 * A move or rename, and any other update in the same call. `update` is task_update's own handler, for the card at its new place; its answer is `update`.
 * Everything that would stop the move is checked before either half is written, and so is the revision the caller last read, because the move itself changes the card.
 */
export async function moveTaskWith(update, args) {
  const { deskRoot, person = null, input } = args
  const { expected_hash: expectedHash, expected_mtime: expectedMtime, ...rest } = otherFields(input, TASK_MOVE_FIELDS)
  const guarded = expectedHash !== undefined || expectedMtime !== undefined
  if (Object.keys(rest).length === 0 && !guarded) return moveTask(args)
  if (given(rest, ["archived_track", "archived_task"])) {
    throw Object.assign(new Error("task_update: Leave out both archive flags when moving a task. The resource update follows the moved card. To change another card, send its resource update separately. Nothing was changed."), { code: "task_update_move_archive_flags" })
  }
  const move = { ...args, input: Object.fromEntries(Object.entries(input).filter(([key]) => TASK_MOVE_FIELDS.includes(key))) }
  const { track, slug } = taskMoveSource(deskRoot, person, input)
  const { to_track: toTrack = track, to_slug: toSlug = slug, into_task: intoTask } = input
  const hide = hideNames([track, slug])
  const guard = { expected_hash: expectedHash, expected_mtime: expectedMtime }
  const inArchive = async () => pathExists(await resolveWriteTarget({ deskRoot, person, segments: [track, "_archive", slug, "task.md"] }))
  // The task is already where the call puts it, so only the update is left.
  if (intoTask === undefined && toTrack === track && toSlug === slug && !(input.unarchive === true && await inArchive())) {
    return hide(await update({ ...args, input: { ...rest, ...guard, track, slug } }))
  }
  const planned = await moveTask({ ...move, checkOnly: true })
  if (guarded) {
    assertExpectedRevision({
      tool: "task_update", target: shownRelPath(deskRoot, planned.file), actual: await fileRevision(planned.file),
      expected: parseExpectedRevision({ tool: "task_update", expectedHash, expectedMtime }),
    })
  }
  if (Object.keys(rest).length === 0) return moveTask(move)
  const frontmatter = objectInput(rest.frontmatter, { tool: "task_update", field: "frontmatter" })
  const status = rest.status ?? frontmatter?.status
  // A namesake can already occupy another archive location at either end of the move.
  const resourceTarget = given(rest, ["resource", "resources"]) ? { archived_track: false, archived_task: planned.staysArchived } : {}
  // A merge leaves the card in the keeper's history, where nothing updates it, so its update comes first.
  if (intoTask !== undefined) {
    if (planned.staysArchived && status !== undefined && LIFECYCLE_STATES.includes(status) && !TERMINAL_STATES.includes(status)) {
      throw Object.assign(new Error(`task_update: Leave out the status, or pass a finished one: the merge puts this archived card in ${intoTask}'s history, where no work carries on, so it can't be ${status}. Nothing was changed. If work is left, set the status of ${intoTask}.`), { code: "task_update_merge_archived_with_live_status" })
    }
    const spawnGit = args.spawnGit ?? spawnSync
    const root = personPrefix(deskRoot, person)
    const edit = { ...args, input: { ...rest, ...resourceTarget, track, slug } }
    const base = defaultBranchForPublication(root, spawnGit)
    move.cardBase = worktreePublication()?.head
    if (base !== null && !move.cardBase) {
      const head = git(spawnGit, root, ["rev-parse", "--verify", "HEAD^{commit}"])
      if (!head.ok || !head.stdout.trim()) throw gitStepFailed("rev-parse", "reading HEAD before the merge", head.stderr || "HEAD has no commit")
      move.cardBase = head.stdout.trim()
    }
    // The card leaves the archive with the merge, so the note that it stays there would be wrong by the time it is read.
    const { archived_note: _stays, ...updated } = hide(await (base === null ? update(edit) : prepareMoveEdit({ head: move.cardBase, base },
      () => update({ ...edit, schedulePush: () => "deferred" }))))
    if (updated.commit?.status) return { ...updated, next: `${updated.next} The merge has not run.` }
    try {
      return { ...hide(await moveTask(move)), update: updated }
    } catch (error) {
      if (error.code === "task_update_merge_interrupted") throw error
      if (!(await pathExists(planned.file)) || await pathExists(planned.destDir)) throw interruptedMerge(deskRoot, planned.destDir, error)
      error.message = `task_update: Send only the merge again: the update is ${base === null ? "saved" : "staged locally"}. It failed with: ${hide(error.message)}`
      throw error
    }
  }
  // Each would stop the update once the move is saved, so they are said first.
  assertOneStatus(rest.status, frontmatter)
  if (status !== undefined) assertKnownStatus(status)
  if (planned.staysArchived) {
    const { data } = await readMarkdown(planned.file)
    assertStaysFinished({ deskRoot, found: { file: planned.file, archived: true }, track, slug, status, current: data.status, code: "task_update_move_archived_with_update" })
    // A live task comes first wherever a task is looked up by name, so the update would land on it.
    const live = await resolveWriteTarget({ deskRoot, person, segments: [toTrack, toSlug, "task.md"] })
    if (await pathExists(live)) {
      throw Object.assign(new Error(`task_update: Choose another name: a live task is already at ${shownRelPath(deskRoot, path.dirname(live))}, and the update would change it instead of the archived one. Nothing was changed.`), { code: "task_update_move_live_task_has_that_name" })
    }
  }
  const moved = await moveTask(move)
  if (moved.commit) return { ...moved, next: `${moved.next} The accompanying update has not run.` }
  const updated = await secondHalf(() => update({ ...args, input: { ...rest, ...resourceTarget, track: toTrack, slug: toSlug } }), `task_update: Send only the update again, for the task at ${moved.to}: the move is saved.`, hide)
  return { ...moved, update: updated }
}

/** track_update reads any of these fields as a rename of the track. */
export function trackRenameRequested(input) {
  return given(input, TRACK_UPDATE_RENAME_FIELDS)
}

/** A rename, and any other update in the same call. `update` is track_update's own handler; its answer is `update`. */
export async function renameTrackWith(update, args) {
  const rest = otherFields(args.input, ["slug", ...TRACK_UPDATE_RENAME_FIELDS])
  const { slug, handle, rename_to: to, allow_dirty } = args.input
  const input = Object.fromEntries(Object.entries({ track: slug, handle, to, allow_dirty }).filter(([, value]) => value !== undefined))
  if (Object.keys(rest).length === 0) return renameTrack({ ...args, input })
  const track = trackRenameSource(args.deskRoot, args.person ?? null, input)
  const hide = hideNames([track])
  if (to === undefined || to === track) return hide(await update({ ...args, input: { ...rest, slug: track } }))
  const renamed = await renameTrack({ ...args, input, updateCard: true })
  if (renamed.commit) return { ...renamed, next: `${renamed.next} The accompanying update has not run.` }
  const updated = await secondHalf(() => update({ ...args, input: { ...rest, slug: to } }), `track_update: Send only the update again, for the track at ${renamed.to}: the rename is saved.`, hide)
  return { ...renamed, update: updated }
}

const TERMINAL_STATUSES = new Set(TERMINAL_STATES)

function relPath(root, absPath) {
  return deskRelativePath(root, absPath)
}

// A path the tool shows (in a result or an error): relative to the desk, with
// forward slashes, and every segment that carries a secret's value replaced by
// the redaction marker, so renaming a credential-like folder by its handle
// never echoes the old name.
function shownPath(relative) {
  return relative.split(/[\\/]/u).map(redactName).join("/")
}

function shownRelPath(root, absPath) {
  return shownPath(relPath(root, absPath))
}

/**
 * Refuses traversal-shaped input (non-string, empty/whitespace-only, `..`,
 * `/`, `\`) before any path-resolution code runs, with a message that names
 * the field but never echoes the candidate. `track`/`slug` may legitimately
 * name a pre-existing item that predates every naming rule (M4-1: "existing
 * names are never rejected on read"), so this only screens out shapes that
 * could never be a real path segment — it is not the fuller name rules
 * `validateName`/`validateTrackName` enforce for a *new* name, and it exists
 * so a move tool's own refusals never fall through to
 * `resolveWriteTarget`'s `validateWriteSegment`, whose message is allowed to
 * quote the segment for tool-misuse debugging.
 */
function rejectTraversalShapedInput(tool, field, value) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    throw Object.assign(new Error(
      `${tool}: Pass \`${field}\` as a non-empty path segment: \`${field}\` must be a non-empty path segment with no ".." or path separators`), { code: "move_pass_as_a_non_empty" })
  }
}

// ── Handles ──────────────────────────────────────────────────────────────
//
// A handle (desk/handles.js) names a folder without its name, so a task or
// track whose name carries a secret's value can be renamed without the caller
// ever reading, passing or seeing the old name. It is resolved inside this
// session's own desk only.

function taskMoveSource(deskRoot, person, values) {
  if (values.handle === undefined) {
    if (!Object.hasOwn(values, "track") || !Object.hasOwn(values, "slug")) {
      throw Object.assign(new Error("task_update: Pass `track` and `slug`, or `handle`: `track` and `slug` are required, or `handle` in their place"), { code: "task_update_move_track_and_slug_are_required" })
    }
    return { track: values.track, slug: values.slug }
  }
  if (Object.hasOwn(values, "track") || Object.hasOwn(values, "slug")) {
    throw Object.assign(new Error("task_update: pass `handle` or `track` and `slug`, not both"), { code: "task_update_move_pass_handle_or_track_and" })
  }
  const source = resolveTaskHandle(deskRoot, personPrefix(deskRoot, person), values.handle)
  if (source === null) throw handleMiss("task_update", "task")
  return source
}

function trackRenameSource(deskRoot, person, values) {
  if (values.handle === undefined) {
    if (!Object.hasOwn(values, "track")) {
      throw Object.assign(new Error("track_update: Pass `slug`, or `handle`: `slug` is required, or `handle` in its place"), { code: "track_update_rename_track_is_required_or_handle" })
    }
    return values.track
  }
  if (Object.hasOwn(values, "track")) {
    throw Object.assign(new Error("track_update: pass `handle` or `slug`, not both"), { code: "track_update_rename_pass_handle_or_track_not" })
  }
  const track = resolveTrackHandle(deskRoot, personPrefix(deskRoot, person), values.handle)
  if (track === null) throw handleMiss("track_update", "track")
  return track
}

function handleMiss(tool, kind) {
  return new Error(deskFailure({
    code: `${tool}_handle_not_found`,
    thing: `${tool}: handle`,
    probably: `no ${kind} in this session's desk has that handle; a handle is \`${kind}-\` and ten hex characters, and it changes when the folder moves`,
    look: "call desk_status (active_tasks) or desk_doctor for a fresh handle",
    keepWorking: "nothing was moved, so keep working and call this tool again with the fresh handle",
    fix: "take a fresh handle from desk_status (active_tasks)",
  }))
}

function gitStepFailed(step, what, stderr) {
  return new Error(redactCredentialLikeText(deskFailure({
    code: `move_git_${step}_failed`,
    thing: `move: git ${step}`,
    probably: `git ${step} failed ${what}: ${stderr}`,
    look: "call desk_doctor, or run `git status` in the desk to see what is staged",
    keepWorking: "the move did not complete, so keep working and retry after the desk's git state is clean",
    fix: "resolve the git error shown, then call the move tool again",
  })))
}

// Whether moving `folder` to `destination` would leave the link `card`, a task.md in it, leading somewhere else: the card is written
// after the move, so that is found first. A folder that is itself a link moves as the link, and what is in it stays where it is.
async function cardLinkWouldChange(folder, card, destination) {
  if (!(await fs.lstat(card)).isSymbolicLink() || (await fs.lstat(folder)).isSymbolicLink()) return false
  return !(await linkKeepsReferent({ file: card, card: path.relative(folder, card),
    realSrcDir: await fs.realpath(folder), realArchiveDir: await prospectiveArchiveDir(destination) }))
}

// The same question for `link`, a task folder that is itself a link, when `moved` (that link, or the track it is in) goes to `destination`.
async function folderLinkWouldChange(moved, link, destination) {
  return !(await linkKeepsReferent({ file: link, card: path.relative(moved, link),
    realSrcDir: path.join(await fs.realpath(path.dirname(moved)), path.basename(moved)), realArchiveDir: await prospectiveArchiveDir(destination) }))
}

function inside(root, file) {
  const rel = path.relative(root, file)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

// Git stages a link itself, not the card it leads to. Only a clean, tracked
// target can be included without taking somebody else's work into this move.
async function linkedCardForMove({ file, root, tool, moved, destination, spawnGit }) {
  if (!isGitRepository(root, spawnGit) || !(await fs.lstat(file)).isSymbolicLink()) return null
  const target = await fs.realpath(file)
  const realRoot = await fs.realpath(root)
  const rel = relPath(realRoot, target)
  const unusable = () => {
    const action = tool === "task_update" ? "moved" : "renamed"
    return Object.assign(new Error(`${tool}: Commit or finish work on the linked card, or replace its link with a real file, then try again. Git could not safely include the linked target: it must be a clean tracked file in this desk's repository with a usable path. Nothing was ${action}`), { code: "move_linked_card_not_clean_or_tracked" })
  }
  const usablePath = (name) => !/[*?[\]\\]|^:/u.test(name)
  const run = (args) => spawnGit("git", ["-C", realRoot, "--literal-pathspecs", ...args, "--", rel],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 })
  const tracked = inside(realRoot, target) && usablePath(rel) ? run(["ls-files", "--error-unmatch"]) : null
  const status = tracked?.status === 0 ? run(["status", "--porcelain=v1", "--untracked-files=all"]) : null
  const entries = status?.status === 0 && status.stdout === "" ? indexEntries(realRoot, [rel], spawnGit) : null
  const text = await readCardTextForUpdate(file)
  const holds = (how) => git(spawnGit, realRoot, ["hash-object", how, "--stdin"], { input: text }).stdout.trim() === entries[0].sha
  if (entries?.length !== 1 || entries[0].stage !== "0") throw unusable()
  // Git may hold Windows line endings as they are, although it would convert them in a new file.
  const asIs = !holds(`--path=${rel}`)
  if (asIs && !holds("--no-filters")) throw unusable()
  const realMoved = await fs.realpath(moved)
  const after = inside(realMoved, target) ? path.join(await prospectiveArchiveDir(destination), path.relative(realMoved, target)) : target
  return { target: after, file: path.join(root, path.relative(realRoot, after)), text, asIs, entry: entries[0], was: rel }
}

// Works out what the card should say now from the text read before the move, so an edit somebody made since then
// is kept in the file but never taken for this move's own: `linked.text` is what gets staged.
async function patchLinkedCard(file, linked, fields) {
  await patchMarkdownFrontmatter(file, fields)
  if (linked === null) return
  const patched = patchFrontmatterFields(linked.text, fields)
  if (patched !== null) {
    linked.text = patched
    return
  }
  const { data, content } = parseMarkdownText(linked.text, file)
  linked.text = serializeMarkdown({ ...data, ...fields }, content)
}

// ── Git plumbing ─────────────────────────────────────────────────────────
//
// `spawnGit` is an injectable seam over `node:child_process`'s `spawnSync`,
// for tests only — real callers never pass it (mirrors `desk/naming.js`'s
// `spawnGitConfig`). The shared helpers live in `util/git-stage.js`.

/**
 * Refuse to touch a path another session may be working in (M4-5 fix rounds
 * 2-4): on a Git desk, the moved folder, or a `track.md` whose tasks table
 * the move would edit, with unstaged changes to tracked files or untracked,
 * non-ignored files is left alone unless the caller passes
 * `allow_dirty: true`. Staged changes don't count: the move tools and the
 * track tools stage everything they write, so a staged change is the
 * current tidy's own work in progress (fix round 4), except in a `log.md`,
 * where Desk can tell its own entries from somebody's draft (#4039). The
 * message names only logs, from the desk's root and without a secret's value.
 */
function assertClean({ tool, deskRoot, root, paths, what, allowDirty, spawnGit }) {
  const shown = (rel) => shownRelPath(deskRoot, path.join(root, rel))
  if (!isGitRepository(root, spawnGit)) return
  const changed = unstagedLogs(root, paths, spawnGit)
  const apart = changed === null ? { rel: null, only: null } : changed.map((rel) => ({ rel, only: stagedOnlyState(root, rel, spawnGit) })).find(({ only }) => only !== false)
  // Moving a folder stages its files as they are, so this change would be gone, whatever the caller allows.
  if (apart?.only === true) {
    throw Object.assign(new Error(`${tool}: Add the staged change in ${shown(apart.rel)} to the file, or unstage it, then move again: Git's index holds a change to that log that the file doesn't show, and the move would drop it. ` +
      "Nothing was moved"), { code: "move_commit_or_finish_that_work" })
  }
  if (apart?.only === "conflict") {
    throw Object.assign(new Error(`${tool}: Fix the conflict in ${shown(apart.rel)} and mark it resolved, then move again: Git still holds that log as an unresolved conflict. Nothing was moved`), { code: "move_commit_or_finish_that_work" })
  }
  if (allowDirty) {
    if (apart === undefined) return
    throw Object.assign(new Error(`${tool}: Run the move again: a Git call failed or was cut off, so Desk can't tell whether ${apart.rel === null ? "a log there" : shown(apart.rel)} has a staged change that the move would drop. Nothing was moved`), { code: "move_commit_or_finish_that_work" })
  }
  if (hasUnstagedWork(root, paths.map((p) => relPath(root, p)), spawnGit)) {
    const logs = (changed ?? []).map((rel) => `, in ${shown(rel)}`).join("")
    throw Object.assign(new Error(
      `${tool}: Commit or finish that work first, or pass allow_dirty: true: ${what} has unstaged changes or untracked files${logs}, so another session may be working there; ` +
        "commit or finish that work first, or pass allow_dirty: true to move it anyway"), { code: "move_commit_or_finish_that_work" })
  }
  const log = otherStagedLog(root, paths, spawnGit)
  if (log === null) return
  const why = log.place
    ? [`the file beside ${shown(log.rel)} that says which chat wrote it can't be committed with it, because Git ignores it, or may, or because it changed`, "let Git track `.desk-place-log-*` files there, or pass allow_dirty: true to move the log without it"]
    : log.other
    ? [`${shown(log.rel)} has staged text that Desk did not write`, "save it with desk_save `paths` if it is yours, or pass allow_dirty: true to commit it with the move"]
    : [`a check failed or was cut off, so Desk can't tell whose text is staged in ${log.rel === null ? "the logs there" : shown(log.rel)}`, "run the move again, or pass allow_dirty: true to commit what is staged there with the move"]
  throw Object.assign(new Error(`${tool}: Commit or finish that work first, or pass allow_dirty: true: ${why.join("; ")}`), { code: "move_commit_or_finish_that_work" })
}

// The logs under `paths` that hold unstaged or untracked text, relative to `root`. Null when Git can't say.
function unstagedLogs(root, paths, spawnGit) {
  const listed = spawnGit("git", ["-C", root, "--literal-pathspecs", "ls-files", "--modified", "--others", "--exclude-standard", "-z", "--", ...paths.map((p) => relPath(root, p))],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 1 << 28 })
  return listed.status === 0 ? [...new Set(listed.stdout.split("\0"))].filter((rel) => path.posix.basename(rel) === "log.md") : null
}

// The first log under `paths` with staged text that is not Desk's own (`other`), or that Git can't tell, or whose place file can't be committed with it (`place`). Null when there is none. A log whose removal is staged,
// as an earlier move leaves at its old place, holds no text to commit.
function otherStagedLog(root, paths, spawnGit) {
  const staged = spawnGit("git", ["-C", root, "--literal-pathspecs", "diff", "--cached", "--no-renames", "--diff-filter=d", "--name-only", "--relative", "-z", "--", ...paths.map((p) => relPath(root, p))],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 1 << 28 })
  if (staged.status !== 0) return { rel: null, other: false }
  for (const rel of staged.stdout.split("\0")) {
    if (path.posix.basename(rel) !== "log.md") continue
    // What would be committed is what is staged, and Git can be told to ignore the file.
    const other = otherTextState(root, rel, spawnGit, { staged: true })
    if (other !== false) return { rel, other }
    if (logPlaces(root, rel, spawnGit) === null) return { rel, place: true }
  }
  return null
}

/**
 * Stage every file a move wrote after its `git mv` (the moved card, the
 * edited `track.md` tables), so a later move in the same tidy sees them as
 * this tidy's work, not another session's. A no-op on a non-Git desk.
 */
function stageWrites({ root, files, spawnGit }) {
  if (files.length === 0 || !isGitRepository(root, spawnGit)) return
  const result = stagePaths(root, files.map((p) => relPath(root, p)), spawnGit)
  if (!result.ok) {
    throw gitStepFailed("add", "staging the move's edits", result.stderr)
  }
}

const branchOf = (root, spawnGit) => git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim()

// Puts the text this move wrote to each linked card in the index, under Git's index lock. The files on disk are never read, so an
// edit somebody else made there stays theirs and uncommitted. A version somebody else staged is never replaced.
// Null when it worked, else why not.
async function stageLinkedCards({ root, linkedCards, spawnGit, began }) {
  if (linkedCards.length === 0) return null
  const before = new Map(), expected = new Map()
  for (const linked of linkedCards) {
    const rel = relPath(root, linked.file)
    const blob = git(spawnGit, root, ["hash-object", "-w", ...(linked.asIs ? ["--no-filters"] : [`--path=${rel}`]), "--stdin"], { input: linked.text })
    if (!blob.ok) return `git hash-object did not store the linked card's new text: ${blob.stderr.trim()}`
    linked.staged = blob.stdout.trim()
    before.set(rel, linked.entry)
    expected.set(rel, { mode: linked.entry.mode, sha: linked.staged })
  }
  // --index-info takes paths from the checkout's top, even from a member's subfolder.
  const prefix = repositoryPrefix(root, spawnGit)
  if (prefix === null) return "git rev-parse --show-prefix failed or was cut off, so Desk can't tell the linked card's path from the repository's top"
  const input = [...expected].map(([rel, { mode, sha }]) => `${mode} ${sha}\t${prefix}${rel}\0`).join("")
  const update = (env) => spawnGit("git", ["-C", root, "update-index", "-z", "--index-info"], { windowsHide: true, encoding: "utf8", timeout: 10_000, input, env })
  const recheck = () => {
    if (branchOf(root, spawnGit) !== began) throw Object.assign(new Error("branch changed"), { reason: "this checkout changed branch while Desk waited for Git's index lock" })
  }
  const result = await stageLocked({ root, scope: [...expected.keys()], spawnGit }, before, expected, update, true, recheck)
    .catch((error) => ({ status: 1, stderr: error.reason ?? `Git's index could not be read or written: ${error.message.split("Git precondition unavailable ").at(-1)}` }))
  if (result === null) return "another writer staged a different version of the linked card"
  if (result.status !== 0) return withLocksNamed(root, result.stderr, spawnGit) || "git update-index was cut off"
  // An entry written this way has no file times yet; the refresh adds them where the file on disk still matches.
  git(spawnGit, root, ["update-index", "-q", "--refresh"])
  return null
}

// What to do when the folder has moved but a linked card could not be staged. The call can't be made again, because the task is already at its
// new place, so the steps stage exactly what Desk wrote and then finish the commit.
function linkedCardFailure({ root, relPaths, left, linkedCards, message, reason, target, spawnGit, deskRoot, began }) {
  const failure = (route) => ({ commit: withNext({ status: "failed", reason: `Desk moved the files but did not commit the move: ${reason}`, route_around: route }) })
  const entries = indexEntries(root, relPaths, spawnGit)
  const prefix = repositoryPrefix(root, spawnGit)
  const head = git(spawnGit, root, ["rev-parse", "--verify", "HEAD"])
  const branch = branchOf(root, spawnGit)
  const names = linkedCards.map(({ file }) => relPath(root, file))
  const look = ["git", "-C", root, "ls-files", "-s", "--", ...names]
  const switched = branch !== began
  if (switched || entries === null || prefix === null || !head.ok || branch === "" || linkedCards.some(({ staged }) => !staged)) {
    const why = switched ? `the checkout left the branch the move began on (${began}), so finishing here would commit the move to the wrong one` : "Git did not answer the reads Desk needs before it can give steps that finish the commit safely"
    const route = commitRoute({ root, paths: relPaths, message, readback: "absent", deskRoot })
    return failure({ ...route, steps: [route.steps[0], { step: `Stop here: change nothing, and report what step 1 showed together with the tool's failure. The files are at their new place, so the same call can't be made again, and ${why}.` }] })
  }
  const wrote = new Map(linkedCards.map(({ entry, staged }, i) => [names[i], `${entry.mode} ${staged}`]))
  const expected = [...entries.filter((entry) => !wrote.has(entry.path)).map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`), ...[...wrote].map(([file, entry]) => `${entry}\t${file}`)].sort()
  const route = commitRoute({ root, paths: relPaths, message, readback: "absent", deskRoot, capture: { before: head.stdout.trim(), branch, expected } })
  const first = [
    { step: `Read which version of the linked card Git has staged. It changes nothing. Go on only if each line starts with what is given here: ${linkedCards.map(({ entry }, i) => `${names[i]}: ${entry.mode} ${entry.sha}`).join("; ")}. If they start with what step 2 stages, it is staged already: skip to step 3. Anything else is another writer's version: leave it staged, stop, and report it together with the tool's failure, because a person has to put the two together.`, argv: look },
    { step: `Stage exactly the text Desk wrote to the linked card. It doesn't read the file on disk, so a later edit there stays uncommitted. If Git says the index is locked, wait until the lock has gone, then start again at step 1.`,
      argv: ["git", "-C", root, "update-index", ...[...wrote].flatMap(([file, entry]) => ["--cacheinfo", `${entry.replace(" ", ",")},${prefix}${file}`])] },
  ]
  const finish = afterSteps(first, route)
  finish.summary = "The files moved, but the linked card's change isn't staged, so nothing was committed. Don't make the same call again. Stage the linked card, then commit exactly this move."
  if (target !== null) {
    // Desk's push worker never publishes a commit on a worktree's own branch.
    finish.steps = finish.steps.map((item) => item.argv?.includes("--debounce-ms") ? { step: `The commit is on the branch ${branch} only. It reaches ${target} when that branch is merged.` } : item)
    // Others may edit the track's notes in the meantime, so only the folders that went away and the linked cards are compared.
    finish.published_when = { argv: [["git", "-C", root, "fetch", "--quiet", "origin", target], ["git", "-C", root, "diff", "--exit-code", "HEAD", "FETCH_HEAD", "--", ...left, ...names]], expect: `after ${branch} is merged into ${target}, both exit 0 and the second prints nothing. If it prints only a later edit to the linked card, the move is there too` }
  }
  return failure(finish)
}

/**
 * Commit everything a move touched (M4-6 Part 2): the moved directories
 * (already staged by `movePath`'s own `git mv`, so they are only named
 * here, never re-`git add`ed — `git add` on an already-fully-staged,
 * now-gone directory fails with "did not match any files", but `git commit
 * -- <pathspec>` still matches the staged rename by index content) plus
 * whatever `stageWrites` staged on top (the patched card, the edited
 * `track.md` tables). A non-Git desk has no publication result. A failure
 * carries `commit`; only a successful Git write reports `published`.
 */
async function commitMove({ root, movedDirs, writtenFiles, message, spawnGit, deskRoot, unarchive, cardBase, linkedCards }) {
  if (!isGitRepository(root, spawnGit)) return {}
  const folders = movedDirs.map((p) => relPath(root, p))
  const relPaths = [...new Set([...folders, ...writtenFiles.map((p) => relPath(root, p))])]
  const target = defaultBranchForPublication(root, spawnGit)
  const began = linkedCards.length > 0 ? branchOf(root, spawnGit) : null
  const notStaged = (reason) => linkedCardFailure({ root, relPaths, left: folders.filter((_, i) => i % 2 === 0), linkedCards, message, reason, target, spawnGit, deskRoot, began })
  const refused = await stageLinkedCards({ root, linkedCards, spawnGit, began })
  if (refused !== null) return notStaged(refused)
  const entries = target === null || linkedCards.length > 0 ? indexEntries(root, relPaths, spawnGit) : null
  let expectedEntries, linkedBefore
  if (linkedCards.length > 0) {
    if (linkedCards.some(({ file, staged }) => entries?.find((item) => item.path === relPath(root, file))?.sha !== staged)) {
      return notStaged("another writer staged a different version of the linked card")
    }
    const prefix = repositoryPrefix(root, spawnGit)
    expectedEntries = entries.map((entry) => `${entry.mode} ${entry.sha}\t${prefix}${entry.path}`).sort()
    linkedBefore = linkedCards.map(({ entry, was }) => `${entry.mode} ${entry.sha}\t${prefix}${was}`)
  }
  // A checkout on another branch (a worktree) publishes to the remote's default branch, as every other card write does; a commit on the worktree's own branch is never published (#1843).
  if (target !== null) {
    const published = publishCardCommit({ root, relPaths, message, defaultBranch: target, spawnGit,
      requireUnchanged: unarchive, movedFolders: unarchive ? null : folders, cardBase, expectedEntries, linkedBefore })
    if (!published.ok) return { commit: commitFailure({ root, paths: relPaths, message, committed: published, deskRoot }) }
    return { published: published.published === true }
  }
  // Commits what the index holds at those paths, through a private index: `git commit -- <paths>` leaves out a file a sparse checkout leaves out
  // (a hosted desk leaves media out), so a moved screenshot would be committed as deleted and never added at its new path.
  const committed = entries === null ? { ok: false, stderr: "git could not read the index", readback: "absent" } : commitIndexPaths(root, relPaths, entries, message, spawnGit)
  return committed.ok ? { published: false } : { commit: commitFailure({ root, paths: relPaths, message, committed, deskRoot }) }
}

/**
 * Move `from` to `to` (both absolute paths under `root`). Stages the move
 * with `git add` (so an uncommitted/untracked source is picked up) then
 * `git mv` when `root` is a Git repository; a plain `fs.rename` otherwise.
 * Never commits.
 */
async function movePath({ root, from, to, spawnGit }) {
  // A move that fails leaves no empty destination folder behind.
  await withCreatedDirs(path.dirname(to), () => moveInto({ root, from, to, spawnGit }))
}

async function moveInto({ root, from, to, spawnGit }) {
  if (!isGitRepository(root, spawnGit)) {
    await fs.rename(from, to)
    return
  }

  const relFrom = relPath(root, from)
  const relTo = relPath(root, to)

  // `--sparse` on both: a folder holding files a sparse checkout leaves out (a hosted desk excludes media) still moves whole, left-out files
  // included. On a full checkout it changes nothing.
  const addResult = spawnGit("git", ["-C", root, "add", "--sparse", "-A", "--", relFrom], { windowsHide: true,
    encoding: "utf8",
  })
  if (addResult.status !== 0) {
    throw gitStepFailed("add", `staging ${shownPath(relFrom)}`, addResult.stderr)
  }

  gitMove(root, relFrom, relTo, spawnGit)
}

function gitMove(root, relFrom, relTo, spawnGit) {
  const mvResult = spawnGit("git", ["-C", root, "mv", "--sparse", "--", relFrom, relTo], { windowsHide: true, encoding: "utf8", timeout: 10000 })
  if (mvResult.status !== 0) {
    throw gitStepFailed("mv", `moving ${shownPath(relFrom)} to ${shownPath(relTo)}`, mvResult.stderr)
  }
}

function interruptedMerge(deskRoot, folder, cause) {
  const files = ["task.md", "merged-task.md"].map(name => path.join(folder, name)).filter(file => lstatSync(file, { throwIfNoEntry: false }))
  const where = (files.length ? files : [folder]).map(file => shownRelPath(deskRoot, file)).join(", ")
  return Object.assign(new Error(`task_update: Check the staged and working copies at ${where} and keep both: Desk stopped because the merge changed the task's location or another writer changed the card. Do not resend the update or the merge.`, { cause }), { code: "task_update_merge_interrupted" })
}

// Reverse the folder move only if the second rename did not happen and neither location changed.
function renameMergedCard({ root, deskRoot, srcDir, destDir, destFile, spawnGit }) {
  const from = relPath(root, srcDir), to = relPath(root, destDir)
  const before = indexEntries(root, [from, to], spawnGit)
  const stat = file => lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const folder = stat(destDir)
  const card = before?.find(entry => entry.path === `${to}/task.md`)
  if (!card || card.stage !== "0" || !["100644", "100755"].includes(card.mode)) throw interruptedMerge(deskRoot, destDir)
  try {
    gitMove(root, `${to}/task.md`, relPath(root, destFile), spawnGit)
    return card
  } catch (error) {
    const current = stat(destDir)
    if (!folder || current?.ino !== folder.ino || current.dev !== folder.dev || stat(srcDir) || stat(destFile) ||
        !same(before, indexEntries(root, [from, to], spawnGit)) ||
        hasUnstagedWork(root, [from, to], spawnGit)) throw interruptedMerge(deskRoot, destDir, error)
    try {
      gitMove(root, to, from, spawnGit)
    } catch (rollback) {
      throw interruptedMerge(deskRoot, destDir, rollback)
    }
    throw error
  }
}

// Stage the bytes we patched, not whatever a later writer left on disk. This also protects a
// merge-only retry, which has no capture from the call that originally staged its note.
function stageMergedCard({ root, deskRoot, destFile, card, text, spawnGit }) {
  const file = relPath(root, destFile)
  const stop = () => interruptedMerge(deskRoot, path.dirname(destFile))
  // --cacheinfo always takes a repository-relative name, even from a member's subfolder.
  const prefix = git(spawnGit, root, ["rev-parse", "--show-prefix"])
  if (!prefix.ok) throw stop()
  const full = `${prefix.stdout.trimEnd()}${file}`
  const blob = git(spawnGit, root, ["hash-object", "-w", "--path", file, "--stdin"], { input: text })
  const sha = blob.stdout.trim()
  if (!blob.ok || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(sha)) throw stop()
  const matches = id => same(indexEntries(root, [file], spawnGit), [{ ...card, path: file, sha: id }]) && readFileSync(destFile, "utf8") === text
  if (!matches(card.sha)) throw stop()
  const staged = git(spawnGit, root, ["update-index", "--cacheinfo", card.mode, sha, full])
  if (!staged.ok || !matches(sha)) throw stop()
}

function blockedRestore(deskRoot, blocker) {
  throw Object.assign(new Error(`task_update: Inspect the path before retrying: ${shownRelPath(deskRoot, blocker)} blocks the restore. For a name conflict, retry with an unused \`to_slug\`.`), { code: "task_update_move_target_already_exists_at" })
}

function checkRestorePath(root, deskRoot, file, source) {
  // Stage and publish take Git pathspecs. A legacy name must not widen one to another task.
  if (/^:|[*?[\\\t\r\n]/u.test(file)) {
    throw Object.assign(new Error(`task_update: Check the name before restoring: Git cannot safely scope this move to ${JSON.stringify(shownPath(file))}`), { code: "task_update_move_unsafe_path" })
  }
  // Even a link pointing inside the desk would make this a move through a different folder.
  let dir = root
  for (const segment of file.split("/").slice(0, -1)) {
    dir = path.join(dir, segment)
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (!info) return
    if (!info.isDirectory()) blockedRestore(deskRoot, dir)
    const marker = path.join(dir, ".git")
    if (lstatSync(marker, { throwIfNoEntry: false })) blockedRestore(deskRoot, marker)
  }
  const leaf = path.join(root, file)
  const info = lstatSync(leaf, { throwIfNoEntry: false })
  if (info && (!source || !info.isFile())) blockedRestore(deskRoot, leaf)
}

// Git treats an existing destination as a parent directory. Only an unarchive can share it, and only by
// moving the archive's tracked leaves. Never add the live folder, even when allow_dirty is set.
function planUnarchive({ root, deskRoot, from, to, exists, spawnGit }) {
  const source = relPath(root, from)
  const target = relPath(root, to)
  // The index alone misses a staged deletion; the filesystem also misses sparse and staged-only entries.
  const paths = [target, source]
  const result = spawnGit("git", ["-C", root, "ls-files", "-z", "--with-tree=HEAD", "--", ...paths.map((file) => `:(literal)${file}`)],
    { windowsHide: true, encoding: "utf8", timeout: 10000 })
  if (result.status !== 0) throw gitStepFailed("ls-files", "checking the archive and live folder", result.stderr)
  const files = result.stdout.split("\0").filter(Boolean)
  const held = files.find((file) => !file.startsWith(`${source}/`) || file.startsWith(`${target}/`))
  if (held) blockedRestore(deskRoot, path.join(root, held))
  if (!files.includes(`${source}/task.md`) || stagedChanges(root, [`:(literal)${source}`], spawnGit)?.length !== 0) {
    throw Object.assign(new Error("task_update: Finish saving the archive before reopening it: the archived card must be tracked with no pending staged changes"), { code: "task_update_move_archive_not_saved" })
  }
  if (!exists) return null

  const parents = new Set([from])
  const moves = []
  for (const file of files) {
    const suffix = file.slice(source.length + 1)
    const dest = `${target}/${suffix}`
    checkRestorePath(root, deskRoot, file, true)
    checkRestorePath(root, deskRoot, dest, false)
    let dir = from
    for (const segment of suffix.split("/").slice(0, -1)) {
      dir = path.join(dir, segment)
      parents.add(dir)
    }
    moves.push({ file, dest })
  }
  return { moves, parents }
}

async function restoreLeaves(root, { moves, parents }, spawnGit) {
  // Name the parent so Git refuses a racing directory at the leaf instead of nesting the file inside it.
  const move = (file, dest) => gitMove(root, file, `${path.posix.dirname(dest)}/`, spawnGit)
  async function restore(index) {
    if (index === moves.length) return
    const { file, dest } = moves[index]
    await withCreatedDirs(path.dirname(path.join(root, dest)), async () => {
      const original = path.join(root, file)
      const live = path.join(root, dest)
      const stat = (name) => lstatSync(name, { bigint: true, throwIfNoEntry: false })
      const before = stat(original)
      try {
        move(file, dest)
        await restore(index + 1)
      } catch (error) {
        // Git can stop between renaming a file and writing the index. Only reverse the file we saw.
        if (!stat(original)) {
          const after = stat(live)
          const held = indexEntries(root, [file, dest], spawnGit)
          if (before?.ino !== after?.ino || before?.dev !== after?.dev || held?.length !== 1) {
            throw Object.assign(new Error(`task_update: Inspect ${shownPath(file)} and ${shownPath(dest)} before retrying: Desk stopped recovery because the file changed identity or the index did not identify exactly one copy`, { cause: error }), { code: "task_update_move_unconfirmed" })
          }
          if (held[0].path === dest) move(dest, file)
          else if (before) {
            // The index still holds the archive path. Isolate the disk-only move before recovery so
            // a writer arriving at the live name while we restore it cannot lose their file.
            const dir = await fs.mkdtemp(path.join(path.dirname(original), ".restore-"))
            const saved = path.join(dir, "file")
            await fs.rename(live, saved)
            const actual = stat(saved)
            const ours = actual.dev === before.dev && actual.ino === before.ino
            await fs.link(saved, ours ? original : live)
            await fs.unlink(saved)
            await fs.rmdir(dir)
          }
        }
        throw error
      }
    })
  }
  await restore(0)
  // Leave ignored companions and any directory that still contains local work in place.
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) await fs.rmdir(dir).catch(() => {})
}

// ── "## Tasks" table maintenance (best-effort — see module doc) ────────────

function findTasksTableBounds(lines) {
  const headingIdx = lines.findIndex((line) => /^##\s+Tasks\s*$/.test(line.trim()))
  if (headingIdx === -1) return null

  let cursor = headingIdx + 1
  while (cursor < lines.length && lines[cursor].trim() === "") cursor += 1
  if (cursor >= lines.length || !lines[cursor].trim().startsWith("|")) return null

  const sepIdx = cursor + 1
  if (sepIdx >= lines.length || !/^\|?[\s:|-]+\|?$/.test(lines[sepIdx].trim())) return null

  let rowEnd = sepIdx + 1
  while (rowEnd < lines.length && lines[rowEnd].trim().startsWith("|")) rowEnd += 1

  return { rowStart: sepIdx + 1, rowEnd }
}

function rowSlugCell(rowLine) {
  const cells = rowLine.split("|")
  return cells[1].trim().replace(/^`/, "").replace(/`$/, "")
}

function findRowIndex(lines, bounds, slug) {
  for (let idx = bounds.rowStart; idx < bounds.rowEnd; idx += 1) {
    if (rowSlugCell(lines[idx]) === slug) return idx
  }
  return -1
}

function renameRowSlug(rowLine, newSlug) {
  const cells = rowLine.split("|")
  const original = cells[1].trim()
  const hadBackticks = original.startsWith("`") && original.endsWith("`")
  cells[1] = ` ${hadBackticks ? `\`${newSlug}\`` : newSlug} `
  return cells.join("|")
}

/**
 * Open `trackMdPath`'s "## Tasks" table, hand its lines + bounds to
 * `mutate`, and persist the result if `mutate` reports a change.
 * No-ops (returns `{ changed: false }`) when the file doesn't exist or has
 * no "## Tasks" pipe table — this is a dashboard convenience, not a source
 * of truth, so a track.md that doesn't follow the recommended template is
 * left untouched rather than corrupted.
 */
async function editTasksTable(trackMdPath, mutate) {
  if (!(await pathExists(trackMdPath))) return { changed: false }
  const existing = await readMarkdown(trackMdPath, { forUpdate: true })
  const lines = existing.content.split("\n")
  const bounds = findTasksTableBounds(lines)
  if (!bounds) return { changed: false }

  const result = mutate(lines, bounds)
  if (!result.changed) return { changed: false }

  const merged = { ...existing.data, updated: nowIso() }
  const body = lines.join("\n")
  worktreePublication()?.moveCapture(trackMdPath, trackMdPath, () => serializeMarkdown(merged, body))
  await writeMarkdown(trackMdPath, merged, body)
  return result
}

// ── Task-card discovery (for track_update) ──────────────────────────────────

async function findTaskCards(dir) {
  const found = []
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(current, entry.name))
        continue
      }
      if (entry.name === "task.md") {
        found.push(path.join(current, entry.name))
      }
    }
  }
  await walk(dir)
  found.sort()
  return found
}

/** The task folders of the track at `dir`, live and archived, that are links; `findTaskCards` doesn't look behind those. */
async function findLinkedTaskFolders(dir) {
  const found = []
  for (const parent of [dir, path.join(dir, "_archive")]) {
    if (!(await pathExists(parent))) continue
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      const folder = path.join(parent, entry.name)
      if (entry.isSymbolicLink() && await pathExists(path.join(folder, "task.md"))) found.push(folder)
    }
  }
  return found
}

// ── Mentions report ─────────────────────────────────────────────────────────

async function readOrNote(root, target, unread, read) {
  try {
    return await read()
  } catch (error) {
    // Gone since it was listed: there is nothing in it left to check.
    if (error.code !== "ENOENT") unread.add(relPath(root, target))
    return undefined
  }
}

/** Names on `result` what couldn't be read after the move or rename (`done`), so nobody takes it for checked. */
function noteUnread(result, unread, done, checkedFor) {
  if (unread.size === 0) return
  result.not_checked = [...unread].sort().map(shownPath)
  result.not_checked_note = `The ${done} is done; don't run it again. The system refused Desk's read of each path in \`not_checked\`, so it wasn't checked for ${checkedFor}. Make those paths readable, then search them for the old path.`
}

/**
 * Other `.md` files under `root` whose text still contains `oldRelPath`
 * (the moved item's pre-move path, relative to `root`, POSIX-separated).
 * Never rewritten — only reported. `exclude` skips the files this move
 * already touched, so a rewritten frontmatter field can't self-report. The move has happened by now, so a file or folder that
 * can't be read is added to `unread` instead of stopping the reply.
 */
async function findMentions({ root, oldRelPath, exclude, unread }) {
  const mentions = []
  async function walk(current) {
    const entries = await readOrNote(root, current, unread, () => fs.readdir(current, { withFileTypes: true }))
    for (const entry of entries ?? []) {
      const abs = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(abs)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue
      if (exclude.has(abs)) continue
      const text = await readOrNote(root, abs, unread, () => fs.readFile(abs, "utf8"))
      if (text?.includes(oldRelPath)) mentions.push(abs)
    }
  }
  await walk(root)
  mentions.sort()
  return mentions.map((abs) => relPath(root, abs))
}

// ── Citations in shared JSON records ───────────────────────────────────────

/**
 * Repoints citations of a moved folder (and, for a merge, its renamed card) in the JSON records under `_shared/` and `pages/`, so the
 * workspace's own record checks keep passing. A record with unstaged work on a Git desk, or one that isn't UTF-8, is left alone and named, and one that can't be read is added to `unread`. Returns
 * `{ files, left }`: absolute paths written, and `[{ file, reason }]`.
 */
async function repointCitations({ root, pairs, spawnGit, unread }) {
  const files = [], left = []
  const git = isGitRepository(root, spawnGit)
  const missed = (file, reason, error) => {
    if (!error) left.push({ file, reason })
    // Gone since it was listed: there is no record left to update.
    else if (error.code !== "ENOENT") unread.add(file)
  }
  for (const cited of await planCitationRewrites({ root, pairs, unread: missed })) {
    if (git && hasUnstagedWork(root, [cited.rel], spawnGit)) {
      left.push({ file: cited.rel, reason: "it has unstaged or untracked changes, so another session may be editing it" })
      continue
    }
    try {
      await fs.writeFile(cited.file, cited.after)
    } catch (error) {
      left.push({ file: cited.rel, reason: `the system refused the write (${error.code}), so it still cites the old path; make it writable, then change that path to the new one` })
      continue
    }
    files.push(cited.file)
  }
  return { files, left }
}

// ── task_update ────────────────────────────────────────────────────────────

/**
 * A new "## Tasks" row for `slug`, shaped by the table's header row: the
 * slug in backticks, `state` in the second column when there is one, and
 * every other cell empty.
 */
function buildRow(headerLine, slug, state) {
  const columns = headerLine.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").length
  const cells = [`\`${slug}\``, state, ...Array(Math.max(columns - 2, 0)).fill("")].slice(0, columns)
  return `| ${cells.join(" | ")} |`
}

/** The date an iteration folder is named after: the card's `created` day, or today. */
function iterationDate(created) {
  const parsed = created instanceof Date ? created : new Date(String(created))
  return Number.isNaN(parsed.getTime()) ? nowIso().slice(0, 10) : parsed.toISOString().slice(0, 10)
}

function trueOrAbsent(tool, field, value) {
  if (value !== undefined && typeof value !== "boolean") {
    throw Object.assign(new Error(`${tool}: Pass \`${field}\` as true or false: \`${field}\` must be true or false`), { code: "move_pass_as_true_or_false" })
  }
  return value === true
}

/**
 * task_update
 *
 * Input: { track, slug, to_track?, to_slug?, unarchive?, into_task?, allow_dirty? }
 *
 * Moves `<track>/<slug>/` (or, if the task is archived,
 * `<track>/_archive/<slug>/`) to `<to_track ?? track>/<to_slug ?? slug>/`
 * (staying archived if it started archived). Refuses an occupied target
 * (unarchive can share folders with disjoint local files on Git desks), a `to_slug` that cannot be a folder (`takeName`, which notes
 * a name that could be clearer), or a `to_track` that doesn't already exist (its `track.md` must
 * be present — a move never creates a track implicitly). Sets `track:` on
 * the moved card, and best-effort moves its row between the two `track.md`
 * "## Tasks" tables (or renames the row in place, for a same-track rename).
 *
 * `unarchive: true` (M4-5) reopens an archived task: it moves
 * `<track>/_archive/<slug>/` back to a live `<to_track ?? track>/<to_slug ??
 * slug>/` and makes sure the destination table has a row for it — the
 * source row moved or renamed when there is one, a new row (slug and the
 * card's status) otherwise. It never changes the card's status.
 *
 * On a Git desk it refuses a source folder, or a `track.md` whose tasks
 * table it would edit, with unstaged changes or untracked, non-ignored files
 * (another session may be working there) unless `allow_dirty: true` (M4-5),
 * and it stages every file it writes, so its own earlier edits never block
 * a later move in the same tidy. Merging a live task into a done or cancelled
 * one goes ahead, and `merge_note` says that no active task carries the work.
 *
 * `into_task: "<keeper>"` (M4-5) merges a duplicate task into the task that
 * keeps the job: it moves the task folder to
 * `<to_track ?? track>/<keeper>/_iterations/<created-date>-<slug>/`, renames
 * its card to `merged-task.md` there (so it is history, not a second task
 * card), records `merged_into:` on it, and drops its row from the source
 * table. Nothing is deleted. It cannot be combined with `to_slug` or
 * `unarchive`.
 *
 * On a Git desk it also commits exactly the paths it wrote — the moved
 * directory and any `track.md` tables it edited — right after staging them
 * (M4-6 Part 2). A commit failure never loses the move: it comes back as
 * `commit: { status: "failed", reason }` on the result, omitted entirely on
 * a normal, silent success or on a non-Git desk.
 *
 * Returns: { status, from, to, updated_files, mentions, not_checked?, not_checked_note?, name_note?, merge_note?, commit?, desk_push? }
 */
export async function moveTask({ deskRoot, input, checkOnly = false, cardBase, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  const { track, slug } = taskMoveSource(deskRoot, person, values)
  rejectTraversalShapedInput("task_update", "track", track)
  rejectTraversalShapedInput("task_update", "slug", slug)
  const unarchive = trueOrAbsent("task_update", "unarchive", values.unarchive)
  const allowDirty = trueOrAbsent("task_update", "allow_dirty", values.allow_dirty)
  const intoTask = values.into_task
  if (intoTask !== undefined) {
    rejectTraversalShapedInput("task_update", "into_task", intoTask)
    if (values.to_slug !== undefined || unarchive) {
      throw Object.assign(new Error("task_update: Drop `to_slug` and `unarchive`, or drop `into_task`: `into_task` cannot be combined with `to_slug` or `unarchive`"), { code: "task_update_move_into_task_cannot_be_combined" })
    }
  }

  const toTrack = values.to_track ?? track
  const toSlug = values.to_slug ?? slug

  if (intoTask === slug && toTrack === track) {
    throw Object.assign(new Error("task_update: Name a different task in `into_task`: a task cannot be merged into itself"), { code: "task_update_move_a_task_cannot_be_merged" })
  }

  const nameNote = values.to_slug === undefined ? undefined
    : takeName({ tool: "task_update", field: "to_slug", name: toSlug, result: validateName(toSlug), rename: "task_update `to_slug`", where: [track, slug] })

  const target = (segments) => resolveWriteTarget({ deskRoot, person, segments })

  let destTrackMd = null
  if (values.to_track !== undefined) {
    rejectTraversalShapedInput("task_update", "to_track", toTrack)
    destTrackMd = await target([toTrack, "track.md"])
    if (!(await pathExists(destTrackMd))) {
      throw Object.assign(new Error(
        "task_update: Create the track with track_create first: the destination track doesn't exist; create it first with track_create"), { code: "task_update_move_the_destination_track_doesn_t" })
    }
  }

  const liveSrcFile = await target([track, slug, "task.md"])
  const archivedSrcFile = await target([track, "_archive", slug, "task.md"])

  let archived
  if (unarchive) {
    if (!(await pathExists(archivedSrcFile))) {
      await assertTrackNotArchived({ deskRoot, person, track, slug })
      throw Object.assign(new Error(
        `task_update: Check the track and slug, then try again: no archived task to unarchive at ${shownRelPath(deskRoot, path.dirname(archivedSrcFile))}`), { code: "task_update_move_no_archived_task_to_unarchive" })
    }
    archived = true
  } else if (await pathExists(liveSrcFile)) {
    archived = false
  } else if (await pathExists(archivedSrcFile)) {
    archived = true
  } else {
    await assertTrackNotArchived({ deskRoot, person, track, slug })
    throw Object.assign(new Error(
      `task_update: Check the track and slug, then try again: task does not exist at ${shownRelPath(deskRoot, path.dirname(liveSrcFile))}`), { code: "task_update_move_task_does_not_exist_at" })
  }

  const srcSegments = archived ? [track, "_archive", slug] : [track, slug]
  const srcDir = await target(srcSegments)
  const srcFile = path.join(srcDir, "task.md")
  const source = await readCardTextForUpdate(srcFile)
  const srcCard = parseMarkdownText(source, srcFile)

  let destSegments, mergeNote
  if (intoTask !== undefined) {
    if (!(await pathExists(await target([toTrack, intoTask, "task.md"])))) {
      throw Object.assign(new Error(
        `task_update: Check the track and slug, then try again: the task to merge into doesn't exist at ${shownRelPath(deskRoot, await target([toTrack, intoTask]))}`), { code: "task_update_move_the_task_to_merge_into" })
    }
    // Through a link, the merge would rename the kept task's own card and leave no task.
    if (await fs.realpath(srcFile) === await fs.realpath(await target([toTrack, intoTask, "task.md"]))) {
      throw Object.assign(new Error(`task_update: Name a different task in \`into_task\`: ${shownRelPath(deskRoot, srcDir)} links to that task's own card, so it would be merged into itself. Nothing was moved`), { code: "task_update_move_a_task_cannot_be_merged" })
    }
    const keeper = await readMarkdown(await target([toTrack, intoTask, "task.md"]))
    if (!TERMINAL_STATUSES.has(srcCard.data.status) && TERMINAL_STATUSES.has(keeper.data.status)) {
      mergeNote = `Use task_update to reopen the task you merged into if work is left. It is ${keeper.data.status} and the task merged into it was still live, so nothing on the active list carries that work now.`
    }
    destSegments = [toTrack, intoTask, "_iterations", `${iterationDate(srcCard.data.created)}-${slug}`]
  } else {
    destSegments = archived && !unarchive ? [toTrack, "_archive", toSlug] : [toTrack, toSlug]
  }
  const destDir = await target(destSegments)
  const cardName = intoTask === undefined ? "task.md" : "merged-task.md"
  const destFile = await target([...destSegments, cardName])

  const effectiveRoot = path.resolve(personPrefix(deskRoot, person))
  const exists = await pathExists(destDir)
  const restore = unarchive && isGitRepository(effectiveRoot, spawnGit)
    ? planUnarchive({ root: effectiveRoot, deskRoot, from: srcDir, to: destDir, exists, spawnGit }) : null
  if (exists && !restore) {
    throw Object.assign(new Error(`task_update: Choose another name: target already exists at ${shownRelPath(deskRoot, destDir)}`), { code: "task_update_move_target_already_exists_at" })
  }

  if (lstatSync(srcDir).isSymbolicLink()) {
    // Git stages nothing behind a link, so the card's new fields could never be committed with the move.
    const reason = isGitRepository(effectiveRoot, spawnGit) ? "A linked task folder can't be moved on a Git desk"
      : await folderLinkWouldChange(srcDir, srcDir, destDir) ? `The link would no longer lead to the same folder from ${shownRelPath(deskRoot, destDir)}` : null
    if (reason !== null) {
      throw Object.assign(new Error(`task_update: Use a real folder instead of the symlink at ${shownRelPath(deskRoot, srcDir)}: replace the link with the folder it leads to, then move again. ${reason}. Nothing was moved`), { code: "task_update_move_linked_task_folder" })
    }
  }
  if (isGitRepository(effectiveRoot, spawnGit)) {
    // Git can't hold files behind a link either: it would drop the link from its index to add them.
    for (let depth = 1; depth < destSegments.length; depth += 1) {
      const parent = await target(destSegments.slice(0, depth))
      if (!lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) continue
      throw Object.assign(new Error(`task_update: Use a real folder instead of the symlink at ${shownRelPath(deskRoot, parent)}: replace the link with the folder it leads to, then move again. Nothing can be moved into a linked folder on a Git desk. Nothing was moved`), { code: "task_update_move_into_linked_folder" })
    }
  }
  if (await cardLinkWouldChange(srcDir, srcFile, destDir)) {
    throw Object.assign(new Error(`task_update: Use a real file instead of the symlink at ${shownRelPath(deskRoot, srcFile)}: replace the link with a copy of the file it leads to, then move again. The link would no longer lead to the same card from ${shownRelPath(deskRoot, destDir)}. Nothing was moved`), { code: "task_update_move_task_md_link_would_change" })
  }
  // A merge on a Git desk renames the card's own file in Git's index, which holds only the link.
  if (intoTask !== undefined && isGitRepository(effectiveRoot, spawnGit) && lstatSync(srcFile).isSymbolicLink()) {
    throw Object.assign(new Error(`task_update: Use a real file instead of the symlink at ${shownRelPath(deskRoot, srcFile)}: replace the link with a copy of the file it leads to, then merge again. A linked card can't be merged on a Git desk. Nothing was moved`), { code: "task_update_move_linked_card_cannot_be_merged" })
  }

  const linked = await linkedCardForMove({ file: srcFile, root: effectiveRoot, tool: "task_update", moved: srcDir, destination: destDir, spawnGit })
  const srcTrackMd = await target([track, "track.md"])
  destTrackMd ??= await target([toTrack, "track.md"])
  commitOwnLog(deskRoot, srcDir, spawnGit, env)
  assertClean({ tool: "task_update", deskRoot, root: effectiveRoot, paths: [srcDir], what: "the source", allowDirty, spawnGit })
  assertClean({
    tool: "task_update",
    deskRoot,
    root: effectiveRoot,
    paths: [srcTrackMd, destTrackMd],
    what: "a track.md this move would edit",
    allowDirty,
    spawnGit,
  })
  // The tasks tables are edited after the folder moves, so a track card the edit would refuse is found here,
  // while nothing has changed yet.
  for (const trackMd of new Set([srcTrackMd, destTrackMd])) {
    if (!(await pathExists(trackMd))) continue
    try {
      await readMarkdown(trackMd, { forUpdate: true })
    } catch (error) {
      const card = error.code === "fm_invalid_utf8" ? shownRelPath(deskRoot, trackMd) : "a track card"
      throw Object.assign(new Error(`task_update: Fix the card, then try again: nothing was moved, because ${card} cannot be updated: ${error.message}`, { cause: error }), { code: "task_update_move_nothing_was_moved_because_a" })
    }
  }
  if (checkOnly) return { file: srcFile, destDir, staysArchived: archived && !unarchive }
  const gitMerge = intoTask !== undefined && isGitRepository(effectiveRoot, spawnGit)
  if (restore) await restoreLeaves(effectiveRoot, restore, spawnGit)
  else if (gitMerge && !allowDirty) {
    await withCreatedDirs(path.dirname(destDir), () => gitMove(effectiveRoot, relPath(effectiveRoot, srcDir), relPath(effectiveRoot, destDir), spawnGit))
  } else await movePath({ root: effectiveRoot, from: srcDir, to: destDir, spawnGit })
  const cleanup = intoTask === undefined ? moveCleanupCards(deskRoot, relPath(deskRoot, srcDir), relPath(deskRoot, destDir), env) : {}
  let mergedCard
  if (intoTask !== undefined) {
    if (gitMerge) mergedCard = renameMergedCard({ root: effectiveRoot, deskRoot, srcDir, destDir, destFile, spawnGit })
    else await fs.rename(path.join(destDir, "task.md"), destFile)
  }

  // `movePath` above already relocated the file with its original bytes
  // intact; patch only the fields this move actually changes so every other
  // byte — quoting, date formats, block scalars, key order — survives.
  const patchFields = { track: toTrack, updated: nowIso() }
  let mergedText
  if (intoTask !== undefined) {
    patchFields.merged_into = intoTask
    if (!readFileSync(destFile).equals(Buffer.from(source))) throw interruptedMerge(deskRoot, destDir)
    mergedText = patchFrontmatterFields(source, patchFields) ?? serializeMarkdown({ ...srcCard.data, ...patchFields }, srcCard.content)
    const lane = worktreePublication()
    lane?.moveCapture(srcFile, destFile, () => mergedText, source)
    lane?.moveCapture(path.join(srcDir, "log.md"), path.join(destDir, "log.md"))
    await fs.writeFile(destFile, mergedText, "utf8")
  } else await patchLinkedCard(destFile, linked, patchFields)

  const updatedFiles = [relPath(deskRoot, destFile)]
  const touched = new Set([destFile])

  touched.add(srcTrackMd)
  touched.add(destTrackMd)

  if (intoTask !== undefined) {
    const removed = await editTasksTable(srcTrackMd, (lines, bounds) => {
      const idx = findRowIndex(lines, bounds, slug)
      if (idx === -1) return { changed: false }
      lines.splice(idx, 1)
      return { changed: true }
    })
    if (removed.changed) updatedFiles.push(relPath(deskRoot, srcTrackMd))
  } else if (track === toTrack) {
    // A same-track move that isn't an unarchive is a rename: reaching here
    // with `toSlug === slug` would mean destDir === srcDir, which the
    // target-exists check above already refused.
    const result = await editTasksTable(srcTrackMd, (lines, bounds) => {
      const idx = findRowIndex(lines, bounds, slug)
      if (idx !== -1) {
        if (toSlug === slug) return { changed: false }
        lines[idx] = renameRowSlug(lines[idx], toSlug)
        return { changed: true }
      }
      if (!unarchive) return { changed: false }
      lines.splice(bounds.rowEnd, 0, buildRow(lines[bounds.rowStart - 2], toSlug, srcCard.data.status))
      return { changed: true }
    })
    if (result.changed) updatedFiles.push(relPath(deskRoot, srcTrackMd))
  } else {
    let row = null
    const removed = await editTasksTable(srcTrackMd, (lines, bounds) => {
      const idx = findRowIndex(lines, bounds, slug)
      if (idx === -1) return { changed: false }
      const [rowLine] = lines.splice(idx, 1)
      return { changed: true, row: rowLine }
    })
    if (removed.changed) {
      row = removed.row
      updatedFiles.push(relPath(deskRoot, srcTrackMd))
    }
    if (row !== null || unarchive) {
      const inserted = await editTasksTable(destTrackMd, (lines, bounds) => {
        const newRow = row === null
          ? buildRow(lines[bounds.rowStart - 2], toSlug, srcCard.data.status)
          : renameRowSlug(row, toSlug)
        lines.splice(bounds.rowEnd, 0, newRow)
        return { changed: true }
      })
      if (inserted.changed) updatedFiles.push(relPath(deskRoot, destTrackMd))
    }
  }

  const pairs = intoTask === undefined ? [] : [[`${relPath(effectiveRoot, srcDir)}/task.md`, relPath(effectiveRoot, destFile)]]
  pairs.push([relPath(effectiveRoot, srcDir), relPath(effectiveRoot, destDir)])
  const unread = new Set()
  const cited = await repointCitations({ root: effectiveRoot, pairs, spawnGit, unread })
  for (const file of cited.files) updatedFiles.push(relPath(deskRoot, file))

  const writtenFiles = updatedFiles.map((p) => path.join(deskRoot, p))
  if (linked !== null) writtenFiles.push(linked.file)
  if (mergedCard) stageMergedCard({ root: effectiveRoot, deskRoot, destFile, card: mergedCard, text: mergedText, spawnGit })
  stageWrites({
    root: effectiveRoot,
    files: writtenFiles.filter(file => (!mergedCard || file !== destFile) && (linked === null || file !== linked.file)),
    spawnGit,
  })
  const { commit, published } = await commitMove({
    root: effectiveRoot,
    movedDirs: restore ? restore.moves.flatMap(({ file, dest }) => [path.join(effectiveRoot, file), path.join(effectiveRoot, dest)]) : [srcDir, destDir],
    unarchive,
    cardBase,
    writtenFiles,
    message: `task_update: ${slug} → ${toTrack}`,
    spawnGit,
    deskRoot,
    linkedCards: linked === null ? [] : [linked],
  })
  const receipt = published === undefined ? null : deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, published,
    note: "Desk committed the move and queued a background push.", publishedNote: "Desk published the move to the remote's default branch." })

  const mentions = await findMentions({
    root: effectiveRoot,
    oldRelPath: relPath(effectiveRoot, srcDir),
    exclude: touched,
    unread,
  })

  search?.noteChange(relPath(deskRoot, srcDir), { folder: true })
  for (const changed of updatedFiles) search?.noteChange(changed)

  const result = {
    status: commit ? commit.status === "unknown" ? "commit_unknown" : "commit_failed" : "updated",
    ...receipt,
    ...cleanup,
    from: shownRelPath(deskRoot, srcDir),
    to: shownRelPath(deskRoot, destDir),
    updated_files: updatedFiles.map(shownPath),
    mentions: mentions.map(shownPath),
  }
  noteUnread(result, unread, "move", "mentions of the old path or for records to update")
  if (cited.left.length > 0) result.citations_not_repointed = cited.left.map((entry) => ({ ...entry, file: shownPath(entry.file) }))
  if (nameNote !== undefined) result.name_note = nameNote
  if (mergeNote !== undefined) result.merge_note = mergeNote
  if (commit) result.commit = hideNames([track, slug])(commit)
  if (intoTask === undefined && srcCard.data.status === "paused" && shownPauseReason(srcCard.data.pause_reason) === undefined)
    result.pause_note = pauseNote("the card has no reason for the pause", { track: toTrack, slug: toSlug, resume: resumeStatus(srcCard.data, readCommittedCard(destFile, spawnGit)) })
  // The held focus follows the card it names (a merge follows into the card that keeps the job); with nothing
  // focused, a task tool call carries the no-focus hint until the session declares. A different focus is left alone.
  const focus = statusContext.focus
  const current = focus?.get() ?? null
  if (current !== null && current.track === track && current.slug === slug) {
    focus.set({ track: toTrack, slug: intoTask ?? toSlug })
  } else {
    const note = focusNote(statusContext)
    if (note !== undefined) result.focus_note = note
  }
  return withNext(result)
}

// ── track_update ─────────────────────────────────────────────────────────

/**
 * track_update
 *
 * Input: { track, to, allow_dirty? }
 *
 * Moves `<track>/` to `<to>/`. Refuses if the target already exists, or if
 * `to` cannot be a folder (`takeName`), or, on a Git
 * desk, if the track has unstaged changes or untracked, non-ignored files,
 * unless `allow_dirty: true`. Rewrites `track:` in every `task.md` under the
 * moved tree, live and archived, and stages those edits on a Git desk, then
 * commits exactly the paths it wrote — the moved directory and every
 * rewritten task.md — right after (M4-6 Part 2). A commit failure never
 * loses the rename: it comes back as `commit: { status: "failed", reason }`
 * on the result, omitted entirely on a normal, silent success or on a
 * non-Git desk.
 *
 * Returns: { from, to, updated_files, mentions, not_checked?, not_checked_note?, name_note?, commit? }
 */
export async function renameTrack({ deskRoot, input, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault, updateCard = false }) {
  const values = input ?? {}
  if (!Object.hasOwn(values, "to")) {
    throw Object.assign(new Error("track_update: Pass `rename_to`, with `slug` or `handle`: `rename_to` is required, with `slug` or `handle`"), { code: "track_update_rename_to_is_required_with_track" })
  }
  const { to } = values
  const track = trackRenameSource(deskRoot, person, values)
  rejectTraversalShapedInput("track_update", "slug", track)
  const allowDirty = trueOrAbsent("track_update", "allow_dirty", values.allow_dirty)

  const nameNote = takeName({ tool: "track_update", field: "rename_to", name: to, result: validateTrackName(to, { operatorNames: operatorNames(deskRoot) }), rename: "track_update `rename_to`", where: [track] })

  const target = (segments) => resolveWriteTarget({ deskRoot, person, segments })
  const srcTrackMd = await target([track, "track.md"])
  const srcDir = await target([track])
  const destDir = await target([to])

  if (!(await pathExists(srcTrackMd))) {
    throw Object.assign(new Error(`track_update: Check the track and slug, then try again: track does not exist at ${shownRelPath(deskRoot, srcDir)}`), { code: "track_update_rename_track_does_not_exist_at" })
  }
  if (await pathExists(destDir)) {
    throw Object.assign(new Error(`track_update: Choose another name: target already exists at ${shownRelPath(deskRoot, destDir)}`), { code: "track_update_rename_target_already_exists_at" })
  }

  // Every card is patched after the folder moves, so a card the patch would
  // refuse is found here, while nothing has changed yet.
  if (updateCard) await readMarkdown(srcTrackMd, { forUpdate: true })
  const effectiveRoot = path.resolve(personPrefix(deskRoot, person))
  const linkedCards = new Map()
  const linkedTargets = new Map()
  for (const file of await findTaskCards(srcDir)) {
    try {
      await assertFrontmatterPatchable(file, { track: to, updated: nowIso() })
    } catch (error) {
      const card = error.code === "fm_invalid_utf8" ? shownRelPath(deskRoot, file) : "a task card"
      throw Object.assign(new Error(`track_update: Fix the card, then try again: nothing was renamed, because ${card} cannot be updated: ${error.message}`, { cause: error }), { code: "track_update_rename_nothing_was_renamed_because_a" })
    }
    if (await cardLinkWouldChange(srcDir, file, destDir)) {
      throw Object.assign(new Error(`track_update: Use a real file instead of the symlink at ${shownRelPath(deskRoot, file)}: replace the link with a copy of the file it leads to, then rename again. The link would no longer lead to the same card under the new name. Nothing was renamed`), { code: "track_update_rename_task_md_link_would_change" })
    }
    const linked = await linkedCardForMove({ file, root: effectiveRoot, tool: "track_update", moved: srcDir, destination: destDir, spawnGit })
    if (linked !== null) {
      if (!linkedTargets.has(linked.target)) linkedTargets.set(linked.target, linked)
      linkedCards.set(path.relative(srcDir, file), linkedTargets.get(linked.target))
    }
  }
  for (const folder of await findLinkedTaskFolders(srcDir)) {
    if (await folderLinkWouldChange(srcDir, folder, destDir)) {
      throw Object.assign(new Error(`track_update: Use a real folder instead of the symlink at ${shownRelPath(deskRoot, folder)}: replace the link with the folder it leads to, then rename again. The link would no longer lead to the same folder under the new name. Nothing was renamed`), { code: "track_update_rename_linked_task_folder" })
    }
  }

  assertClean({ tool: "track_update", deskRoot, root: effectiveRoot, paths: [srcDir], what: "the source", allowDirty, spawnGit })
  await movePath({ root: effectiveRoot, from: srcDir, to: destDir, spawnGit })
  const cleanup = moveCleanupCards(deskRoot, relPath(deskRoot, srcDir), relPath(deskRoot, destDir), env)

  const taskFiles = await findTaskCards(destDir)
  const updatedFiles = []
  for (const file of taskFiles) {
    // Patch only `track:`/`updated:` in place: every other byte of each
    // card — quoting, date formats, block scalars, key order — survives.
    const linked = linkedCards.get(path.relative(destDir, file)) ?? (linkedTargets.size ? linkedTargets.get(await fs.realpath(file)) : null) ?? null
    await patchLinkedCard(file, linked, { track: to, updated: nowIso() })
    updatedFiles.push(relPath(deskRoot, file))
  }
  const writtenFiles = [...taskFiles, ...[...linkedTargets.values()].map(({ file }) => file)]
  stageWrites({ root: effectiveRoot, files: taskFiles.filter(file => ![...linkedTargets.values()].some(linked => linked.file === file)), spawnGit })
  const { commit } = await commitMove({
    root: effectiveRoot,
    movedDirs: [srcDir, destDir],
    writtenFiles,
    message: `track_update: ${track} → ${to}`,
    spawnGit,
    deskRoot,
    linkedCards: [...linkedTargets.values()],
  })
  if (commit === undefined && isGitRepository(effectiveRoot, spawnGit)) schedulePush({ root: deskRoot })

  const unread = new Set()
  const mentions = await findMentions({
    root: effectiveRoot,
    oldRelPath: relPath(effectiveRoot, srcDir),
    exclude: new Set([path.join(destDir, "track.md"), ...taskFiles]),
    unread,
  })

  search?.noteChange(relPath(deskRoot, srcDir), { folder: true })
  for (const changed of updatedFiles) search?.noteChange(changed)

  const result = {
    ...cleanup,
    from: shownRelPath(deskRoot, srcDir),
    to: shownRelPath(deskRoot, destDir),
    updated_files: updatedFiles.map(shownPath),
    mentions: mentions.map(shownPath),
  }
  noteUnread(result, unread, "rename", "mentions of the old path")
  if (nameNote !== undefined) result.name_note = nameNote
  if (commit) result.commit = hideNames([track])(commit)
  const current = statusContext.focus?.get() ?? null
  if (current !== null && current.track === track) statusContext.focus.set({ track: to, slug: current.slug })
  return withNext(result)
}
