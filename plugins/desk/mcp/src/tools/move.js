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

import { accessSync, closeSync, constants, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as path from "node:path"
import { LIFECYCLE_STATES, TERMINAL_STATES } from "../desk/lifecycle.js"
import { moveCleanupCards } from "../desk/cleanup-index.js"
import { readResources } from "../desk/resources.js"
import { readSteps } from "../desk/steps.js"
import {
  nowIso,
  parseMarkdownText,
  readCardTextForUpdate,
  assertCardUtf8,
  readMarkdown,
  serializeMarkdown,
  assertFrontmatterPatchable,
  patchFrontmatterFields,
  patchedMarkdown,
  pathExists,
} from "../util/fm.js"
import { deskRelativePath, isPathContained, resolveWriteTarget, personPrefix } from "../util/paths.js"
import { withCreatedDirs } from "../util/created-dirs.js"
import { copyIndex, lockIndex } from "../util/index-lock.js"
import { removeWithRetry } from "../util/remove-retry.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { isGitRepository, gitRepositoryState, hasUnstagedWork, stagePaths, commitIndexPaths, indexEntries, stagedChanges, changedBetween, setIndexEntries, repositoryPrefix, headOf, literalPath, entryLines, withLocksNamed } from "../util/git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { git, same, treeLines, indexMerge } from "../util/cas-commit.js"
import { afterSteps, commitFailure, commitRoute, withNext } from "../util/route-around.js"
import { deskFailure } from "../runtime/desk-failure.js"
import { prepareMoveEdit, worktreePublication } from "../runtime/worktree-publication.js"
import { deskPushReceipt, schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { stepsFor, stepWords, wordsOf } from "./task-log.js"
import { assertExpectedRevision, fileRevision, parseExpectedRevision } from "../util/revision.js"
import { pauseNote, shownPauseReason } from "../desk/pause-reason.js"
import { redactCredentialLikeText, redactName, redactTitle } from "../util/redact.js"
import { planCitationRewrites } from "../util/citations.js"
import { focusNote } from "./task-focus.js"
import { askedAgainStep } from "./task-body.js"
import { nextStepText } from "../desk/card-text.js"
import { fileHash } from "../runtime/save-receipt.js"
import { assertKnownStatus, assertOneStatus, assertStaysFinished, assertTrackNotArchived } from "./task-card-file.js"
import { commitOwnLog } from "./task-log.js"
import { checkoutOf, logPlaces, otherTextState, stagedOnlyState } from "../runtime/log-entries.js"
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
export const TASK_MOVE_FIELDS = ["track", "slug", "handle", "to_track", "to_slug", "unarchive", "into_task", "allow_dirty"]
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

const WORDS_CHARS = 3000
// What every card has, so a fold needn't say it stays behind.
const ORDINARY_FIELDS = ["schema_version", "title", "status", "created", "updated", "track", "flow"]

/** What a fold leaves on the folded card alone, as one sentence, so nothing the new card or the call said goes missing unseen. */
function stayedBehind({ card, words, rest, goesBack, status, where, into }) {
  const moved = ["step", "status", "next_step", "log", "content_home", "expected_hash", "expected_mtime", "return_reason", ...(status !== undefined ? ["pause_reason"] : [])]
  const left = [
    ...(words.length > WORDS_CHARS ? ["the end of its text"] : []),
    ...(readResources(card.content).rows?.length > 0 ? ["its `## Resources` rows"] : []),
    ...new Set([...Object.keys(card.data).filter((field) => !ORDINARY_FIELDS.includes(field)), ...Object.keys(rest).filter((field) => !moved.includes(field))].map((field) => `\`${field}\``)),
  ]
  return {
    ...(left.length > 0 && { stayed_behind: `Only on the folded card, at ${where}: ${left.join(", ")}. Send ${into} what should count there with task_update.` }),
    ...(rest.return_reason !== undefined && !goesBack && { return_note: "`return_reason` was not used: that task was still open, so nothing went back." }),
  }
}

/** For a fold sent again: the kept card's status when it isn't what the earlier send set, or nothing. */
export function keptStatus({ into, now, status }) {
  if (!TERMINAL_STATUSES.has(now) && (status === undefined || now === status)) return {}
  return { kept_status: now, kept_status_note: `Send ${into} a status with task_update if \`kept_status\` is wrong: an earlier send of this same call had set it, somebody changed it since, and Desk left theirs.` }
}

// A commit that Desk makes later by itself gets its own advice (util/route-around.js), which must not hide that more is left of this call.
export const stillToDo = (answer, text, why = "the card hasn't moved yet") => ({
  ...answer, next: `${answer.next} ${text}`,
  ...(answer.commit.retry_queued && { still_to_do: `Once desk_status no longer lists the file, send exactly this call again: ${why}. That finishes the call and writes nothing twice.` }),
})

/** What a fold sent again left out of the card that stays, because Desk can't tell whether an earlier send wrote it, or nothing. */
export function notWritten(into, names = []) {
  return names.length === 0 ? {} : { not_written: names, not_written_note: `Read ${into}, and send it what is missing of \`not_written\` with task_update: an earlier send of this same call was cut off and somebody has edited that card since, so Desk can't tell whether these were written, and left them out.` }
}

/**
 * A live card folded into another takes its work along: its words and date go on the card that stays, and its steps if that one has none. That card says it was asked for again, and comes back if it was finished or archived.
 * That card is written first, so a call that stops halfway leaves the new card where it was and can be sent again.
 */
async function carryOver(update, call, { planned, rest, status, hide }) {
  // The save record has one line for all of this, because the same call sent again does it again and adds only what is missing.
  const { saveReceipt, ...args } = call
  const { deskRoot, person = null, input } = args
  const { track, slug } = taskMoveSource(deskRoot, person, input)
  const target = { track: input.to_track ?? track, slug: input.into_task }
  const { card, keeper } = planned
  const history = `_iterations/${path.basename(planned.destDir)}/merged-task.md`
  const logged = await fs.readFile(path.join(path.dirname(keeper.file), "log.md"), "utf8").catch(() => "")
  const told = logged.includes(hide(history))
  // `told` only says the log has its entry: the card's own save can have been refused after it. So the steps and next step go by the card as it is.
  const stepsOn = { ...(args.statusContext?.desk !== undefined && { desk: args.statusContext.desk }), track: target.track, slug: target.slug }
  // One the call itself puts on the kept card needs no mention.
  const came = (readSteps(card.content).rows ?? []).filter(({ id }) => id !== rest.step?.id)
  const all = stepsFor(keeper.card.content, came, stepsOn)
  // Sent again, a step of the same name is either the one that was carried or the older card's own. Nothing tells which, so a different one is only said to differ.
  const mine = new Map(told && !(all.told && logged.includes(hide(all.told))) ? readSteps(keeper.card.content).rows?.map((step) => [step.id, stepWords(step)]) : [])
  const notAdded = stepsFor(keeper.card.content, came.filter(({ id }) => !mine.has(id)), stepsOn)
  const differ = came.filter((step) => mine.has(step.id) && mine.get(step.id) !== stepWords(step)).map((step) => `${stepWords(step)} on the folded card, ${mine.get(step.id)} here`)
  if (differ.length > 0) {
    const line = `Steps that differ: ${differ.join("; ")}.`
    notAdded.told = [notAdded.told, line].filter(Boolean).join(" ")
    notAdded.answer = { ...notAdded.answer, steps_differ: `${line} If one failed, put it back with \`step\`.` }
  }
  const words = wordsOf(card.content)
  const entry = [
    `"${redactTitle(String(card.data.title ?? slug))}", asked ${iterationDate(card.data.created)}, was folded into this task. Its own card is ${history}.`,
    words.length <= WORDS_CHARS ? words : `${words.slice(0, WORDS_CHARS).trimEnd()}… (the rest is in that card)`, notAdded.told, rest.log,
  ].filter(Boolean).join("\n\n")
  const oldNext = nextStepText(keeper.card.content)
  const nextStep = rest.next_step === undefined || rest.next_step?.trim?.() ? askedAgainStep(rest.next_step ?? oldNext, iterationDate(card.data.created)) : rest.next_step
  // The same call again finds the older card already back, where a reason alone would be a save with nothing in it.
  const goesBack = TERMINAL_STATUSES.has(keeper.card.data.status) || rest.step !== undefined
  const left = hide(stayedBehind({ card, words, rest, goesBack, status, where: shownRelPath(deskRoot, path.join(planned.destDir, "merged-task.md")), into: input.into_task }))
  // When an earlier send of this same call put its status, step and next step on the kept card, what is there now is as new or newer, so it stays.
  // `sent` says it is known to have done so. `unsure` says that somebody has edited the card since, and nothing tells whether it did.
  const earlier = saveReceipt?.prior?.steps.findLast(({ part }) => part === "kept_card")
  const at = earlier?.card && fileHash(keeper.file)
  // A card that came back from the archive can be edited before the fold writes it. Coming back changes the file itself, so this looks at what the fold would set.
  const wouldSet = JSON.stringify([keeper.card.data.status, keeper.card.data.pause_reason, oldNext, readSteps(keeper.card.content).rows?.map(stepWords)])
  const changed = earlier?.card ? at !== earlier.card.before : earlier?.back !== undefined && earlier.back !== wouldSet
  // Once unsure, it stays so: a later send writes only the older card's steps and log, which the card's hash then shows.
  const sent = earlier?.unsure !== true && (earlier?.sent === true || (earlier?.card !== undefined && at === earlier.card.after))
  const unsure = !sent && (earlier?.unsure === true || changed)
  const now = keeper.card.data.status
  if (sent) Object.assign(left, keptStatus({ into: input.into_task, now, status }))
  let names = []
  if (unsure) {
    const there = { status: status === now, next_step: nextStep === oldNext }
    names = ["status", "next_step", "step", "pause_reason", "return_reason"].filter((name) => (name === "status" ? status : rest[name]) !== undefined && !there[name])
    Object.assign(left, notWritten(input.into_task, names))
  }
  const begin = () => saveReceipt?.begin({ part: "kept_card", file: keeper.file, ...((keeper.archived || earlier?.back !== undefined) && { back: wouldSet }), ...(sent && { sent }), ...(unsure && { unsure, not_written: names }) })
  const always = {
    ...(rest.content_home !== undefined && { content_home: rest.content_home }),
    ...(told ? notAdded.told && !logged.includes(hide(notAdded.told)) && { log: hide(notAdded.told) } : { log: hide(entry) }),
  }
  const wanted = sent || unsure ? always : {
    ...always,
    ...(TERMINAL_STATUSES.has(keeper.card.data.status) && { status: "processing" }),
    ...(status !== undefined && { status }),
    ...Object.fromEntries(["step", ...(status !== undefined ? ["pause_reason"] : []), ...(goesBack ? ["return_reason"] : [])].filter((field) => rest[field] !== undefined).map((field) => [field, rest[field]])),
    ...(nextStep !== oldNext && { next_step: nextStep }),
  }
  const stopped = (answer) => stillToDo(answer, `Then send the same call again: ${hide(slug)} is still a card of its own.`)
  // What the kept card's own update says of itself goes in that one line, so a resend can commit it when this server dies first.
  const nested = saveReceipt && {
    begin: (...steps) => saveReceipt.note("kept_card", Object.fromEntries(steps.map((one) => [one.part, one.part === "card" ? { file: one.file, before: one.before, after: one.after } : { file: one.file }]))),
    // Carrying the older card's steps settles nothing about what an earlier send wrote.
    wrote: (part) => { if (part === "card" && !unsure) saveReceipt.note("kept_card", { sent: true }) },
    step: (text) => saveReceipt.step(text), landed: () => false,
  }
  try {
    if (keeper.archived) {
      begin()
      const back = await moveTask({ ...args, input: { ...target, unarchive: true, ...(input.allow_dirty !== undefined && { allow_dirty: input.allow_dirty }) } })
      if (back.commit?.status) return { stopped: stopped(back) }
    }
    if (Object.keys(wanted).every((field) => field === "content_home") && notAdded.steps.length === 0) {
      // The next send must still know that this was written.
      if (earlier && !keeper.archived) begin()
      if (earlier) saveReceipt.wrote("kept_card", "folding the card")
      return { left, kept: notAdded.answer }
    }
    if (!keeper.archived) begin()
    const kept = hide(await update({ ...args, input: { ...target, ...wanted }, carriedSteps: notAdded.steps, saveReceipt: nested }))
    if (kept.commit?.status) return { stopped: stopped(kept) }
    saveReceipt?.wrote("kept_card", "folding the card")
    return { left, kept: { ...kept, ...notAdded.answer } }
  } catch (error) {
    error.message = `task_update: Put this right, then send the same call again; ${hide(slug)} is still a card of its own. ${hide(error.message)}`
    throw error
  }
}

/**
 * A move or rename, and any other update in the same call. `update` is task_update's own handler, for the card at its new place; its answer is `update`.
 * Everything that would stop the move is checked before either half is written, and so is the revision the caller last read, because the move itself changes the card.
 */
export async function moveTaskWith(update, args) {
  const { carried = false } = args
  const { deskRoot, person = null, input } = args
  const { expected_hash: expectedHash, expected_mtime: expectedMtime, ...rest } = otherFields(input, TASK_MOVE_FIELDS)
  const guarded = expectedHash !== undefined || expectedMtime !== undefined
  if (Object.keys(rest).length === 0 && !guarded && (input.into_task === undefined || carried)) return moveTask(args)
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
  const frontmatter = objectInput(rest.frontmatter, { tool: "task_update", field: "frontmatter" })
  const status = rest.status ?? frontmatter?.status
  if (intoTask !== undefined && !carried && !planned.staysArchived && ![planned.card.data.status, status].some((value) => TERMINAL_STATUSES.has(value))) {
    assertOneStatus(rest.status, frontmatter)
    if (status !== undefined) assertKnownStatus(status)
    const { kept, stopped, left } = await carryOver(update, args, { planned, rest, status, hide })
    if (stopped) return stopped
    const { step: _step, status: _status, return_reason: _reason, next_step: _next, ...own } = input
    if (status !== undefined) delete own.pause_reason
    try {
      return { ...await moveTaskWith(update, { ...args, input: own, carried: true }), ...(kept && { kept_task: kept }), ...left }
    } catch (error) {
      if (error.code !== "task_update_merge_interrupted" && !error.mergeOnly) error.message = `task_update: Send the same call again once this is put right: ${intoTask} has the work, but ${hide(slug)} is still a card of its own. ${hide(error.message)}`
      throw error
    }
  }
  if (Object.keys(rest).length === 0) return moveTask(move)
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
    if (updated.commit?.status) return stillToDo(updated, "The merge has not run.")
    try {
      return { ...hide(await moveTask(move)), update: updated }
    } catch (error) {
      if (error.code === "task_update_merge_interrupted") throw error
      if (!(await pathExists(planned.file)) || await pathExists(planned.destDir)) throw interruptedMerge(deskRoot, planned.destDir, error)
      error.mergeOnly = true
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
  if (moved.commit) return stillToDo(moved, "The accompanying update has not run.", "the rest of it hasn't been written yet")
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

export function shownRelPath(root, absPath) {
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

// Git stages a link itself, not the card it leads to. Only a clean, tracked
// target can be included without taking somebody else's work into this move.
async function linkedCardForMove({ file, root, tool, moved, destination, tables = [], spawnGit }) {
  if (!lstatSync(file).isSymbolicLink()) return null
  const repository = gitRepositoryState(root, spawnGit)
  if (repository.state === "not_git") return null
  const target = await fs.realpath(file)
  const realRoot = await fs.realpath(root)
  const rel = relPath(realRoot, target)
  const unusable = () => {
    const action = tool === "task_update" ? "moved" : "renamed"
    return Object.assign(new Error(`${tool}: Commit or finish work on the linked card at ${shownRelPath(root, file)}, or replace its link with a real file, then try again. Git could not safely include the linked target: it must be a clean tracked file in this desk's repository, separate from the track table this move edits. Nothing was ${action}`), { code: "move_linked_card_not_clean_or_tracked" })
  }
  if (repository.state !== "git" || !isPathContained(realRoot, target) || literalPath(rel) !== rel) throw unusable()
  for (const table of new Set(tables)) if (await pathExists(table) && await fs.realpath(table) === target) throw unusable()
  const status = git(spawnGit, realRoot, ["--literal-pathspecs", "status", "--porcelain=v1", "--untracked-files=all", "--", rel])
  const entries = status.ok && status.stdout === "" ? indexEntries(realRoot, [rel], spawnGit) : null
  if (entries?.length !== 1 || entries[0].stage !== "0") throw unusable()
  const text = await readCardTextForUpdate(file)
  const holds = (how) => git(spawnGit, realRoot, ["hash-object", how, "--stdin"], { input: text }).stdout.trim() === entries[0].sha
  // Git may hold Windows line endings as they are, although it would convert them in a new file.
  const asIs = !holds(`--path=${rel}`)
  if (asIs && !holds("--no-filters")) throw unusable()
  const realMoved = await fs.realpath(moved)
  const after = isPathContained(realMoved, target) ? path.join(await prospectiveArchiveDir(destination), path.relative(realMoved, target)) : target
  return { target: after, file: path.join(root, path.relative(realRoot, after)), text, asIs, entry: entries[0], was: rel }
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
 * message names logs and spelling conflicts from the desk's root, without a secret's value.
 */
function assertClean({ tool, deskRoot, root, paths, what, allowDirty, move, spawnGit }) {
  const shown = (rel) => shownRelPath(deskRoot, path.join(root, rel))
  if (move.head === undefined) return
  const files = unstagedFiles(root, paths, spawnGit)
  // Git can list a tracked card as untracked under another spelling (École and école). Even `add -A` would keep both.
  if (move.entries && files?.length) {
    const tracked = new Map(move.entries.map((entry) => [fold(entry.path), entry.path]))
    for (const file of files) {
      const other = tracked.get(fold(file))
      if (other && other !== file && gitSpelling(root, file, [{ path: other }]) === other) {
        throw refusedMeanwhile(`${tool}: Match the spelling on disk to ${shown(other)}, then run the move again: Git would save ${shown(file)} as a second copy. Nothing was moved`)
      }
    }
  }
  const changed = files?.filter((rel) => path.posix.basename(rel) === "log.md") ?? null
  const apart = changed === null ? { rel: null, only: null } : changed.map((rel) => ({ rel, only: stagedOnlyState(root, rel, spawnGit) })).find(({ only }) => only !== false)
  // Moving a folder stages its files as they are, so this change would be gone, whatever the caller allows.
  if (apart?.only === true) {
    throw Object.assign(new Error(`${tool}: Add the staged change in ${shown(apart.rel)} to the file, or unstage it, then move again: Git's index holds a change to that log that the file doesn't show, and the move would drop it. ` +
      "Nothing was moved"), { code: "move_commit_or_finish_that_work" })
  }
  if (apart?.only === "conflict") {
    throw Object.assign(new Error(`${tool}: Fix the conflict in ${shown(apart.rel)} and mark it resolved, then move again: Git still holds that log as an unresolved conflict. Nothing was moved`), { code: "move_commit_or_finish_that_work" })
  }
  if (move.stale) throw refusedMeanwhile(`${tool}: Compare ${shown(move.stale)} with HEAD. Keep your edits, bring the committed changes into the file and stage the combined version before retrying. The index still holds the version from before the competing commit. Nothing was moved`)
  if (allowDirty) {
    if (apart === undefined) {
      const linked = move.linkedCards.find(({ was }) => files.includes(was))
      if (linked) throw refusedMeanwhile(`${tool}: Commit or finish work on the linked card at ${shown(linked.was)}, then try again: it changed during the move check. Nothing was moved`)
      for (const file of files) move.dirty.set(file, fileVersion(path.join(root, file)))
      return
    }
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

// The files under `paths` that hold unstaged or untracked text, relative to `root`. Null when Git can't say.
function unstagedFiles(root, paths, spawnGit) {
  const listed = spawnGit("git", ["-C", root, "--literal-pathspecs", "ls-files", "--modified", "--others", "--exclude-standard", "-z", "--", ...paths.map((p) => relPath(root, p))],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 1 << 28 })
  return listed.status === 0 ? [...new Set(listed.stdout.split("\0"))].filter(Boolean) : null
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

// ── What another session does while a move runs (#4234) ───────────────────
//
// The check above is right only for the moment it ran. So the move keeps what Git held then and commits that, on the HEAD it read then: a draft
// that lands later travels with the folder and stays unstaged. When a commit changed the folder meanwhile, or somebody edited a card Desk is about
// to rewrite, the move is put back and refused.

// Reads the index at a path however Git spells it: a disk that ignores case can call a folder `big` that Git holds as `Big`, and a Mac spells an accent in two ways.
const anySpelling = (rel) => `:(icase,literal)${rel}`
const fold = (rel) => rel.normalize("NFC").toLowerCase()
const inodeOf = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ino
function fileVersion(file) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
}

/** `rel` as Git spells it in `entries`, as far as they hold its folders. Two names are one only when the disk says so. */
function gitSpelling(root, rel, entries) {
  const parts = rel.split("/")
  for (let depth = parts.length; depth > 0; depth -= 1) {
    const at = parts.slice(0, depth).join("/")
    const names = new Set(entries.map((entry) => entry.path.split("/").slice(0, depth).join("/")))
    const inode = inodeOf(path.join(root, at))
    const name = names.has(at) ? at : [...names].find((other) => fold(other) === fold(at) && inode !== undefined && inodeOf(path.join(root, other)) === inode)
    if (name !== undefined) return [name, ...parts.slice(depth)].join("/")
  }
  return rel
}

// Where `file` is, with the moved folder as Git spells it.
const relIn = (root, move, file) => movedPath(relPath(root, file), [[relPath(root, move.from), move.git.from], [relPath(root, move.to), move.git.to]])

/**
 * What Git holds before a move, including cards outside the folder that the move may edit. `before` keeps the original index for rollback with
 * `allow_dirty`. `moves` fills with each `[from, to]` made, and `git` is both folders as Git spells them.
 */
function beforeMove({ root, from, to, cards = [], linkedCards, allowDirty, spawnGit, plannedHead }) {
  const move = { from, to, linkedCards, git: { from: relPath(root, from), to: relPath(root, to) }, entries: null, before: [], moves: [], stillStaged: false, dirty: new Map(), installed: new Map() }
  if (!isGitRepository(root, spawnGit)) {
    move.unknown = checkoutOf(root) !== null
    return move
  }
  // HEAD first: a commit made between the two reads is then one made after it, and not one the index lacks.
  Object.assign(move, { head: plannedHead === undefined ? headOf(root, spawnGit) : plannedHead, prefix: repositoryPrefix(root, spawnGit) })
  if (linkedCards.length) {
    move.branch = branchOf(root, spawnGit)
    cards = [...cards, ...linkedCards.map(({ was }) => path.join(root, was))]
  }
  const held = indexEntries(root, [from, to, ...cards].map((file) => anySpelling(relPath(root, file))), spawnGit)
  move.unknown = [move.head, move.prefix, held].includes(null) || (move.head === "" && defaultBranchForPublication(root, spawnGit) !== null)
  if (move.unknown) return move
  if (linkedCards.length && (!same(entryLines(linkedCards.map(({ entry }) => entry)), treeLines(spawnGit, root, move.head, linkedCards.map(({ was }) => was))) ||
      linkedCards.some(({ entry }) => !held.some(item => same(item, entry))))) {
    throw refusedMeanwhile("Commit or finish work on the linked card, then try again: its staged version changed. Nothing was moved")
  }
  move.git = { from: gitSpelling(root, move.git.from, held), to: gitSpelling(root, move.git.to, held) }
  const under = (dir) => held.filter((entry) => entry.path.startsWith(`${dir}/`))
  move.occupied = under(move.git.to).length > 0
  if (allowDirty) move.before = under(move.git.from)
  move.entries = held
  move.original = entryLines(held)
  // A private commit can leave a new file looking exactly like an intentional staged
  // deletion. Compare against the actual parent of the refused move, not a guess from the file name.
  move.retryRef = `refs/worktree/desk-move-from/${createHash("sha256").update(move.prefix + move.git.from).digest("hex")}`
  const prior = git(spawnGit, root, ["rev-parse", "--verify", "--quiet", move.retryRef])
  if (prior.ok) {
    move.prior = prior.stdout.trim()
    const scope = [move.git.from, move.git.to, ...cards.map((file) => gitSpelling(root, relPath(root, file), held))]
    const saved = git(spawnGit, root, ["cat-file", "blob", move.prior])
    if (!saved.ok) move.unknown = true
    else {
      const { head, index } = JSON.parse(saved.stdout)
      const changed = changedBetween(root, scope, head, move.head, move.original, spawnGit)
      if (changed === null) move.unknown = true
      else {
        const byName = (lines) => new Map(lines.map((line) => [line.slice(line.indexOf("\t") + 1), line]))
        const was = byName(index), now = byName(move.original)
        move.stale = changed.find((file) => was.get(file) === now.get(file))
      }
    }
  } else if (prior.status !== 1) move.unknown = true
  return move
}

/** Refuses a move when Git couldn't say what it holds, or holds files at the new place that a sparse checkout or an unstaged deletion leaves off the disk. It runs after `assertClean`, whose refusals say more. An unarchive may share the live folder and checks that itself. */
function assertHeldKnown({ tool, deskRoot, move, restore }) {
  if (move.unknown) throw refusedMeanwhile(`${tool}: Run the move again: a Git call failed or was cut off, so Desk can't tell what Git holds there. Nothing was moved`)
  if (!restore && move.occupied) {
    throw Object.assign(new Error(`${tool}: Choose another name: target already exists at ${shownRelPath(deskRoot, move.to)}, where Git holds files that aren't on disk`), tool === "task_update" ? { code: "task_update_move_target_already_exists_at" } : { code: "track_update_rename_target_already_exists_at" })
  }
}

const movedPath = (file, moves) => moves.reduce((at, [from, to]) => at === from || at.startsWith(`${from}/`) ? `${to}${at.slice(from.length)}` : at, file)
const movedEntries = (entries, moves) => entries.map((entry) => ({ ...entry, path: movedPath(entry.path, moves) }))

// `text` is a string or a Buffer.
function holdsText(file, text) {
  try {
    return readFileSync(file).equals(Buffer.from(text))
  } catch {
    return false
  }
}

// Check the displaced file, not just the one we saw before the rename. An exclusive link
// keeps a writer who takes the empty name from being overwritten, even during rollback.
function replaceText(file, before, text) {
  if (!holdsText(file, before)) return false
  const target = realpathSync(file)
  accessSync(target, constants.W_OK)
  const dir = mkdtempSync(path.join(path.dirname(target), ".move-"))
  const saved = path.join(dir, "original")
  const next = path.join(dir, "next")
  try {
    writeFileSync(next, text, { mode: lstatSync(target).mode })
    renameSync(target, saved)
    const unchanged = holdsText(saved, before)
    try {
      linkSync(unchanged ? next : saved, target)
    } catch (error) {
      throw refusedMeanwhile(`Keep the copy in ${path.basename(dir)}/original beside ${shownPath(path.basename(target))}: the system refused to link the file into place (${error.code}). Check both paths before retrying`)
    }
    // An editor that already had the original open can append through its descriptor
    // even after the rename. Read our descriptor after unlinking the last name.
    const fd = openSync(saved, "r")
    try {
      unlinkSync(saved)
      const last = readFileSync(fd)
      if (unchanged && !last.equals(Buffer.from(before))) {
        writeFileSync(saved, last, { flag: "wx", mode: 0o600 })
        throw refusedMeanwhile(`Keep the edit in ${path.basename(dir)}/original beside ${shownPath(path.basename(target))}: the file changed during replacement. Combine both copies before retrying`)
      }
    } finally {
      closeSync(fd)
    }
    return unchanged
  } finally {
    removeWithRetry(next, { force: true })
    if (!lstatSync(saved, { throwIfNoEntry: false })) rmdirSync(dir)
  }
}

/**
 * Puts a move back: the files Desk `written`, the folders, then what the index held for those files (`old`, null when Desk has staged nothing).
 * False when it can't without losing somebody's text, or Git refused. When only the index couldn't be put back, `move.stillStaged` is set.
 */
async function putBack({ root, move, written, old, spawnGit }) {
  const at = (rel) => path.join(root, rel)
  if (move.moves.some(([from]) => lstatSync(at(from), { throwIfNoEntry: false }))) return false
  // The texts go back first: what somebody writes from here on travels with the folder.
  const restored = []
  const undone = []
  const keepMove = () => {
    for (const { file, before, text } of restored.reverse()) {
      const now = at(movedPath(relIn(root, move, file), undone))
      replaceText(now, before, text)
    }
    return false
  }
  // Newest first, because two linked cards can lead to one file.
  for (const edit of written.toReversed()) {
    if (!replaceText(edit.file, edit.text, edit.before)) return keepMove()
    restored.push(edit)
  }
  const back = move.moves.map(([from, to]) => [to, from]).reverse()
  try {
    for (const [now, before] of back) {
      await fs.mkdir(path.dirname(at(before)), { recursive: true })
      const source = inodeOf(at(now))
      gitMove(root, now, before, spawnGit)
      if (inodeOf(at(before)) !== source) {
        const nested = `${before}/${path.posix.basename(now)}`
        if (inodeOf(at(nested)) === source) {
          move.nested = nested
          gitMove(root, nested, now, spawnGit)
          delete move.nested
        }
        return keepMove()
      }
      undone.push([now, before])
      // Only the empty folders the move leaves behind go.
      for (let dir = path.dirname(at(now)); dir !== root; dir = path.dirname(dir)) {
        if (!(await fs.rmdir(dir).then(() => true, () => false))) break
      }
    }
  } catch {
    if (move.nested) throw refusedMeanwhile(`Look in ${shownPath(move.nested)} and keep the files there: Git moved them inside a recreated folder and refused to move them back. Check \`git status\` before retrying. Nothing was committed`)
    return keepMove()
  }
  const files = old === null ? [] : [...written, ...move.linkedCards].map(({ file }) => movedPath(gitSpelling(root, relIn(root, move, file), old), back))
  const was = movedEntries(old ?? [], back)
  const folder = move.git.from
  move.stillStaged = !restoreIndex(move.stagedDirty
    ? { root, move, saved: [...was.filter((entry) => !entry.path.startsWith(`${folder}/`)), ...move.before], paths: [folder, ...files], spawnGit }
    : { root, move, saved: was, paths: files, spawnGit })
  move.restoreReminders?.()
  return true
}

const deletedEntry = (entry) => ({ ...entry, mode: "0", sha: "0".repeat(entry.sha.length), stage: "0" })

/**
 * Sets the index at `paths` back to the entries `saved`, and takes out what it didn't hold then. False when Git can't.
 * An entry that is as it was is left alone: writing it again would clear the mark of a file a sparse checkout leaves out, and Git would see that file as deleted.
 */
function restoreIndex({ root, move, saved, paths, spawnGit }) {
  // With no path, Git would list every file.
  if (paths.length === 0) return true
  return changeIndex(root, move, paths, spawnGit, (now) => {
    const key = (entry) => `${entry.mode} ${entry.sha} ${entry.stage} ${entry.path}`
    const [held, kept] = [now, saved].map((entries) => new Set(entries.map(key)))
    const indexed = new Set(now.map((entry) => entry.path))
    const ours = (file) => {
      const installed = move.installed.get(file)
      return installed && (installed.mode === "0" ? !indexed.has(file) : held.has(key(installed)))
    }
    const changed = saved.filter((entry) => !held.has(key(entry)) && ours(entry.path))
    // Remove a replacement before reinstating the conflict stages it displaced.
    const gone = now.filter((entry) => !kept.has(key(entry)) && ours(entry.path)).map(deletedEntry)
    return [...gone, ...changed]
  })
}

// How a refusal ends once the move is put back.
const putBackWords = (move) => move.stillStaged ? "The files are back where they were, but Git still holds what Desk staged: look at `git diff --cached` before you commit" : "Nothing was moved"

// Index entries with their paths from the repository's top, which a member's desk is below.
const fromTop = (move, entries) => entries.map((entry) => ({ ...entry, path: `${move.prefix}${entry.path}` }))

/** Points this machine's cleanup reminders at the moved cards, and back again when the move is put back. */
function moveReminders({ deskRoot, move, env }) {
  const [from, to] = [move.from, move.to].map((dir) => relPath(deskRoot, dir))
  move.restoreReminders = () => moveCleanupCards(deskRoot, to, from, env)
  return moveCleanupCards(deskRoot, from, to, env)
}

const refusedMeanwhile = (message) => Object.assign(new Error(message), { code: "move_commit_or_finish_that_work" })

/** Puts the move back and refuses it, because somebody changed `file` since the check, or, with `file` null, because Git can't say whether anybody did. */
async function refuseChanged({ tool, deskRoot, root, move, written, spawnGit }, file) {
  const why = (shown) => shown === null ? "a Git call failed or was cut off, so Desk can't tell whether somebody changed a card during this move" : `somebody changed ${shown} during this move`
  const first = file === null ? "Run the move again" : "Commit or finish that work, then run the move again"
  if (await putBack({ root, move, written, old: null, spawnGit })) {
    const back = file && path.join(root, movedPath(relIn(root, move, file), move.moves.map(([from, to]) => [to, from]).reverse()))
    throw refusedMeanwhile(`${tool}: ${first}: ${why(back && shownRelPath(deskRoot, back))}. ${putBackWords(move)}`)
  }
  const [from, to] = [move.from, move.to].map((dir) => shownRelPath(deskRoot, dir))
  throw refusedMeanwhile(`${tool}: Look at ${to} and keep that work: ${why(file && shownRelPath(deskRoot, file))}. Restoring ${from} stopped because the files changed or Git refused the move. Nothing was committed`)
}

/** The files a move is about to rewrite, as they are now, with what `rewrite` needs. One that changed since the check holds somebody's text, so the move is refused. */
async function takeTexts({ files, ...at }) {
  const { root, move, spawnGit } = at
  const edits = { texts: new Map(), written: [] }
  for (const file of new Set(files)) if (await pathExists(file)) edits.texts.set(file, await fs.readFile(file))
  if (move.entries === null || edits.texts.size === 0) return edits
  edits.refuse = (file) => refuseChanged({ ...at, written: edits.written }, file)
  const taken = [...edits.texts.keys()]
  const checked = movedEntries(move.entries, move.moves)
  const changed = unstagedFiles(root, taken.map((file) => path.join(root, gitSpelling(root, relIn(root, move, file), checked))), spawnGit)
  if (!changed) await edits.refuse(null)
  for (const rel of changed) {
    if (!move.dirty.has(rel) || move.dirty.get(rel) !== fileVersion(path.join(root, rel))) await edits.refuse(path.join(root, rel))
  }
  // Somebody's text that is staged as well as written leaves nothing unstaged, but what Git holds is no longer what was checked.
  const held = indexEntries(root, taken.map((file) => anySpelling(relIn(root, move, file))), spawnGit)
  if (held === null) await edits.refuse(null)
  const staged = taken.find((file) => {
    const rel = gitSpelling(root, relIn(root, move, file), [...checked, ...held])
    return !same(...[checked, held].map((entries) => entryLines(entries.filter((entry) => entry.path === rel))))
  })
  if (staged !== undefined) await edits.refuse(staged)
  return edits
}

/**
 * Writes `edit(text)` over `file`, unless `edit` gives null, and only while the file still holds the text it was given.
 * Text somebody added since is refused, or edited along with the rest where the move takes the folder as it is. Text Desk wrote through another card's link is edited again.
 */
async function rewrite(file, edit, { texts, written, refuse }) {
  for (let before = texts.get(file); ; before = readFileSync(file)) {
    const text = edit(before)
    if (text === null) return
    worktreePublication()?.moveCapture(file, file, () => text)
    if (replaceText(file, before, text)) {
      written.push({ file, before, text })
      return
    }
    if (!written.some((edit) => holdsText(file, edit.text))) await refuse?.(file)
  }
}

const inIndex = (spawnGit, index) => (command, args, options) => spawnGit(command, args, {
  ...options, windowsHide: true, env: { ...process.env, ...options.env, GIT_INDEX_FILE: index },
})

// `add` must neither replace a concurrent staging nor pick it up after the command returns.
// Let Git apply its filters to a private copy, then compare under the real index lock.
function captureAdd(root, paths, spawnGit, { all = false, linkedMove = false }) {
  if (!paths.length) return []
  const index = path.join(checkoutOf(root).dir, "index")
  const dir = mkdtempSync(`${index}.move-`)
  const copy = path.join(dir, "index")
  try {
    if (lstatSync(index, { throwIfNoEntry: false })) copyIndex(index, copy)
    const isolated = inIndex(spawnGit, copy)
    const result = stagePaths(root, paths, isolated, undefined, { all })
    if (!result.ok && linkedMove) return { error: deskFailure({
      code: "move_linked_card_add_failed",
      thing: "linked card move",
      probably: `Git moved the files but refused to stage the edits (git add): ${redactCredentialLikeText(result.stderr)}`,
      look: "compare the staged and unstaged files at their new paths",
      keepWorking: "preserve both versions and report the difference",
      fix: "keep the files at their new location and do not repeat the move",
    }) }
    if (!result.ok) throw gitStepFailed("add", "staging the move's edits", result.stderr)
    return indexEntries(root, paths, isolated)
  } finally {
    removeWithRetry(dir, { recursive: true, force: true })
  }
}

// Like an archive, update a copy of the latest index while holding its lock. Only
// change entries that are still as we found them. Git mv carries the others along.
function changeIndex(root, move, paths, spawnGit, changes) {
  const index = path.join(checkoutOf(root).dir, "index")
  const prepared = `${index}.desk-${process.pid}`
  if (lockIndex(index, "archiving in this checkout") !== "locked") return false
  try {
    const now = indexEntries(root, paths.map(literalPath), spawnGit)
    if (!now) return false
    const apply = changes(now)
    if (!apply.length) return true
    if (lstatSync(index, { throwIfNoEntry: false })) copyIndex(index, prepared)
    if (!setIndexEntries(root, fromTop(move, apply), inIndex(spawnGit, prepared))) return false
    renameWithRetry(prepared, index)
    return true
  } finally {
    try { removeWithRetry(prepared, { force: true }) }
    finally { removeWithRetry(`${index}.lock`, { force: true }) }
  }
}

function keepStaging(root, move, before, wanted, spawnGit) {
  if (!wanted.length) return
  const byPath = (entries) => new Map(entries.map((entry) => [entry.path, entry]))
  const was = byPath(before)
  const back = move.moves.map(([from, to]) => [to, from]).reverse()
  const updated = changeIndex(root, move, wanted.map((entry) => entry.path), spawnGit, (now) => {
    const current = byPath(now)
    const apply = wanted.filter((entry) => same(current.get(entry.path), was.get(entry.path)))
    for (const entry of movedEntries(apply, back)) move.installed.set(entry.path, entry)
    return apply
  })
  if (!updated) throw gitStepFailed("add", "staging the move's edits", "Git refused the index update")
}

const isBlobOf = (sha, bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === sha

/**
 * Git may have read a later draft. Replace that blob in the capture with Desk's own text.
 */
function ownEntries({ root, move, written, held, checkedBefore, spawnGit }) {
  const own = []
  for (const [file, text] of new Map(written.map((edit) => [edit.file, Buffer.from(edit.text)]))) {
    const rel = gitSpelling(root, relIn(root, move, file), held)
    // Git moved the original link. A replacement in the private add is a later draft.
    const original = checkedBefore.find(entry => entry.path === rel)
    const added = held.find(entry => entry.path === rel)
    const staged = original && (original.mode === "120000" || original.mode !== added?.mode) ? original : added
    if (staged?.mode === "120000" || isBlobOf(staged?.sha, text)) {
      own.push(staged)
      continue
    }
    const blob = git(spawnGit, root, ["hash-object", "-w", "--path", rel, "--stdin"], { input: text })
    if (!blob.ok) throw gitStepFailed("add", `staging ${shownPath(rel)}`, blob.stderr)
    const entry = { mode: "100644", ...staged, stage: "0", path: rel, sha: blob.stdout.trim() }
    own.push(entry)
  }
  return own
}

const branchOf = (root, spawnGit) => git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim()

// Puts the text this move wrote to each linked card in the index, under Git's index lock. The files on disk are never read, so an
// edit somebody else made there stays theirs and uncommitted. A version somebody else staged is never replaced.
// Null when it worked, else why not.
async function stageLinkedCards({ root, move, spawnGit }) {
  const { linkedCards, prefix, branch: began } = move
  const before = new Map(), expected = new Map()
  for (const linked of linkedCards) {
    const rel = relIn(root, move, linked.file)
    const blob = git(spawnGit, root, ["hash-object", "-w", ...(linked.asIs ? ["--no-filters"] : [`--path=${rel}`]), "--stdin"], { input: linked.text })
    if (!blob.ok) return `git hash-object did not store the linked card's new text: ${blob.stderr.trim()}`
    linked.staged = blob.stdout.trim()
    before.set(rel, linked.entry)
    expected.set(rel, { mode: linked.entry.mode, sha: linked.staged })
  }
  // --index-info takes paths from the checkout's top, even from a member's subfolder.
  const input = [...expected].map(([rel, { mode, sha }]) => `${mode} ${sha}\t${prefix}${rel}\0`).join("")
  const update = (env) => spawnGit("git", ["-C", root, "update-index", "-z", "--index-info"], { windowsHide: true, encoding: "utf8", timeout: 10_000, input, env })
  const recheck = () => {
    if (branchOf(root, spawnGit) !== began) throw Object.assign(new Error("branch changed"), { reason: "this checkout changed branch during the move" })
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
function linkedCardFailure({ root, relPaths, move, captured, message, reason, target, spawnGit, deskRoot }) {
  const failure = (route) => ({ commit: withNext({ status: "failed", reason: `Desk moved the files but did not commit the move: ${reason}`, route_around: route }) })
  const { linkedCards, branch: began, head, prefix } = move
  const branch = branchOf(root, spawnGit)
  const names = linkedCards.map(({ file }) => relIn(root, move, file))
  const look = ["git", "-C", root, "ls-files", "-s", "--", ...names]
  const switched = branch !== began
  const entries = (after) => linkedCards.map(({ entry, staged }, i) => `${entry.mode} ${after ? staged : entry.sha}\t${prefix}${names[i]}`)
  const stage = linkedCards.some(({ staged }) => !staged) ? null : indexMerge(spawnGit, root, entries(false), entries(true))
  if (switched || branch === "" || !stage) {
    const why = switched ? `the checkout left the branch the move began on (${began}), so finishing here would commit the move to the wrong one` : "Git did not answer the reads Desk needs before it can give steps that finish the commit safely"
    const route = commitRoute({ root, paths: relPaths, message, readback: "absent", deskRoot })
    return failure({ ...route, steps: [route.steps[0], { step: `Stop here: change nothing, and report what step 1 showed together with the tool's failure. The files are at their new place, so the same call can't be made again, and ${why}.` }] })
  }
  const expected = entryLines([...captured, ...linkedCards.map(({ entry, staged }, i) => ({ ...entry, path: names[i], sha: staged }))])
  const route = commitRoute({ root, paths: relPaths, message, readback: "absent", deskRoot, capture: { before: head, branch, expected } })
  const first = [
    { step: `Read the staged linked cards. It changes nothing. Check that this checkout is still on ${branch} and each line starts with the original or updated entry: ${linkedCards.map(({ entry, staged }, i) => `${names[i]}: ${entry.mode} ${entry.sha} or ${entry.mode} ${staged}`).join("; ")}. Otherwise stop and leave the staged work alone.`, argv: look },
    { step: "Stage only the linked changes Desk captured. If Git says the index is locked, wait for the lock to clear and start at step 1. On any other failure, stop and preserve the staged work.",
      argv: ["git", "-C", root, ...stage] },
  ]
  const finish = afterSteps(first, route)
  finish.summary = "Check the linked card before committing the move. The files moved, but the index check or update failed. Nothing was committed. Don't make the same call again."
  if (target !== null) {
    // Desk's push worker never publishes a commit on a worktree's own branch.
    finish.steps = finish.steps.map((item) => item.argv?.includes("--debounce-ms") ? { step: `The commit is on the branch ${branch} only. It reaches ${target} when that branch is merged.` } : item)
    const cards = captured.filter(entry => entry.path.endsWith("/task.md")).map(entry => entry.path)
    finish.published_when = { argv: [["git", "-C", root, "fetch", "--quiet", "origin", target], ["git", "-C", root, "diff", "--exit-code", "HEAD", "FETCH_HEAD", "--", move.git.from, ...cards, ...names]], expect: `after ${branch} is merged into ${target}, both exit 0 and the second prints nothing. If it shows differences, inspect the destination cards and the linked files before claiming publication` }
  }
  return failure(finish)
}

/**
 * Commit everything a move touched (M4-6 Part 2): the moved directories
 * (already staged by the move's own `git mv`, so they are only named
 * here, never re-`git add`ed — `git add` on an already-fully-staged,
 * now-gone directory fails with "did not match any files", but `git commit
 * -- <pathspec>` still matches the staged rename by index content) plus
 * whatever `captureAdd` staged on top (the patched card, the edited
 * `track.md` tables). A non-Git desk has no publication result. A failure
 * carries `commit`; only a successful Git write reports `published`. `ready` is called once only the commit is missing, with what `finishMove` needs to make it.
 */
async function commitMove({ tool, root, move, movedDirs, written, mergedCard, message, spawnGit, deskRoot, unarchive, cardBase, ready = () => {} }) {
  if (!move.entries) {
    ready({})
    return {}
  }
  const { linkedCards } = move
  const linkedNames = new Set(linkedCards.map(({ file }) => relIn(root, move, file)))
  const ordinary = written.filter(({ file }) => !linkedNames.has(relIn(root, move, file)))
  const folders = movedDirs.map((dir) => relIn(root, move, dir))
  const spelled = (entries) => [...ordinary, ...linkedCards].map(({ file }) => gitSpelling(root, relIn(root, move, file), entries))
  const failed = (committed, relPaths = [...new Set([...folders, ...spelled([])])]) => {
    const commit = commitFailure({ root, paths: relPaths, message, committed, deskRoot })
    if (linkedCards.length && commit.route_around.held) {
      commit.route_around.steps = [commit.route_around.steps[0], { step: "Keep the files at their new paths. Do not repeat the move. Report the comparison from step 1 together with the failure." }]
    }
    return { commit }
  }
  const unreadableIndex = () => failed({ ok: false, stderr: "git ls-files failed or timed out while reading the index", readback: "absent" })
  // What happened meanwhile, in words: `what` somebody did, or null when Git can't say.
  const meanwhile = (what) => {
    const where = `a change in ${shownRelPath(deskRoot, move.from)}, or to a file this move edits, while Desk was moving it`
    return what === null ? `a Git call failed or was cut off, so Desk can't tell whether somebody saved ${where}` : `somebody ${what} ${where}`
  }
  // Nothing was committed. It returns only when the move could not be put back.
  const refuse = async (what, old) => {
    if (what !== "staged") {
      // The checked index can already hold a draft. Record its object IDs alongside
      // HEAD even if the comparison failed: either may be older than the winning commit.
      const input = JSON.stringify({ head: move.head, index: move.original })
      const before = git(spawnGit, root, ["hash-object", "-w", "--stdin"], { input })
      if (!before.ok || !git(spawnGit, root, ["update-ref", move.retryRef, before.stdout.trim(), move.prior ?? ""]).ok) {
        throw refusedMeanwhile(`${tool}: Check the move at ${shownRelPath(deskRoot, move.to)} against HEAD before retrying. Git refused to record the version Desk checked. Nothing was committed`)
      }
    }
    if (await putBack({ root, move, written, old, spawnGit })) throw refusedMeanwhile(`${tool}: Run the move again: ${meanwhile(what)}. ${putBackWords(move)}`)
  }
  const old = written.length === 0 ? [] : indexEntries(root, spelled([]).map(anySpelling), spawnGit)
  if (old === null) {
    await refuse(null, null)
    return unreadableIndex()
  }
  const merged = mergedCard && stageMergedCard({ root, deskRoot, move, ...mergedCard, spawnGit })
  const staging = spelled(old).filter((file) => !linkedNames.has(file) && (!mergedCard || file !== relIn(root, move, mergedCard.destFile)))
  const captured = captureAdd(root, staging.map(literalPath), spawnGit, { linkedMove: linkedCards.length > 0 })
  if (captured?.error) return failed({ ok: false, stderr: captured.error, readback: "absent" })
  if (!captured) return unreadableIndex()
  if (merged) {
    captured.push(merged)
    move.installed.set(`${move.git.from}/task.md`, { ...merged, path: `${move.git.from}/task.md` })
  }
  const checkedBefore = movedEntries(move.entries, move.moves)
  const own = ownEntries({ root, move, written: ordinary, held: captured, checkedBefore, spawnGit })
  keepStaging(root, move, checkedBefore, own.filter((entry) => staging.includes(entry.path)), spawnGit)
  const target = defaultBranchForPublication(root, spawnGit)
  const others = (entries, files) => entries.filter((entry) => !files.includes(entry.path) && folders.some((folder) => entry.path === folder || entry.path.startsWith(`${folder}/`)))
  const notStaged = (reason) => {
    const files = spelled(old)
    const captured = [...others(checkedBefore, files), ...own.filter(entry => !linkedNames.has(entry.path))]
    return linkedCardFailure({ root, relPaths: [...new Set([...folders, ...files])], move, captured, message, reason, target, spawnGit, deskRoot })
  }
  if (linkedCards.length) {
    const refused = await stageLinkedCards({ root, move, spawnGit })
    if (refused !== null) return notStaged(refused)
    for (const linked of linkedCards) {
      const entry = { ...linked.entry, sha: linked.staged }
      move.installed.set(linked.was, entry)
      own.push({ ...entry, path: relIn(root, move, linked.file) })
    }
  }
  // Commits what the index holds at those paths, through a private index: `git commit -- <paths>` leaves out a file a sparse checkout leaves out
  // (a hosted desk leaves media out), so a moved screenshot would be committed as deleted and never added at its new path.
  const held = indexEntries(root, [...folders, ...spelled([])].map(anySpelling), spawnGit)
  if (held === null) return unreadableIndex()
  if (linkedCards.some(({ file, staged, entry }) => !held.some(item => item.path === relIn(root, move, file) && item.sha === staged && item.mode === entry.mode))) {
    return notStaged("another writer staged a different version of the linked card")
  }
  const files = spelled(held)
  const relPaths = [...new Set([...folders, ...files])]
  // Somebody can stage a draft at any of these paths meanwhile, so the commit is what was checked in the folder, with the texts Desk wrote.
  const checked = others(checkedBefore, files)
  const entries = [...checked, ...own]
  if (move.prior) {
    // A failed compare-and-delete can mean another move recorded a newer comparison. Leave it alone.
    if (!git(spawnGit, root, ["update-ref", "-d", move.retryRef, move.prior]).ok) {
      if (await putBack({ root, move, written, old, spawnGit })) throw refusedMeanwhile(`${tool}: Run the move again: Git refused to clear the previous move's comparison point. ${putBackWords(move)}`)
      return failed({ ok: false, stderr: "Git refused to clear the previous move's comparison point", readback: "absent" })
    }
    delete move.prior
  }
  // A track card that was checked and not written isn't part of the move. Listed here without its text, it would be committed as deleted.
  const moving = new Set(entries.map((entry) => entry.path))
  const before = move.entries.map((entry) => entry.path).filter((file) => moving.has(file) || folders.some((folder) => file.startsWith(`${folder}/`)))
  const planned = { root, deskRoot, relPaths, folders, entries, before, top: fromTop(move, entries), head: move.head, message, unarchive, cardBase: cardBase ?? move.head,
    linkedBefore: entryLines(fromTop(move, linkedCards.map(({ entry }) => entry))), branch: move.branch }
  ready(planned)
  // A checkout on another branch (a worktree) publishes to the remote's default branch, as every other card write does; a commit on the worktree's own branch is never published (#1843).
  if (target !== null) {
    const now = headOf(root, spawnGit)
    let what = same(entryLines(checked), entryLines(others(held, files))) ? undefined : "staged"
    if (now !== move.head) {
      const [theirs, before] = [now, move.head].map((commit) => commit && treeLines(spawnGit, root, commit, relPaths))
      if (!theirs || !before) what = null
      else if (!same(theirs, before)) what = "committed"
    }
    if (what !== undefined) {
      await refuse(what, old)
      return failed({ ok: false, stderr: `nothing was published: ${meanwhile(what)}. The files changed or Git refused the reverse move. Check both locations before retrying`, readback: "unknown" }, relPaths)
    }
    const observed = [...others(held, files), ...held.filter((entry) => files.includes(entry.path))]
    const published = publishMove(planned, target, spawnGit, entryLines(fromTop(move, observed)))
    if (!published.ok) return failed(published, relPaths)
    return { published: published.published === true }
  }
  const committed = commitIndexPaths(root, relPaths, entries, message, spawnGit, move.branch, { head: move.head })
  if (committed.ok) return { published: false }
  if (committed.overtaken || committed.comparisonFailed) await refuse(committed.overtaken ? "committed" : null, old)
  return failed(committed, relPaths)
}

const moveReceipt = ({ deskRoot, env, spawnGit, schedulePush, published }) => published === undefined ? null : deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, published,
  note: "Desk committed the move and queued a background push.", publishedNote: "Desk published the move to the remote's default branch." })

function publishMove({ root, relPaths, folders, top, message, unarchive, cardBase, linkedBefore, branch }, defaultBranch, spawnGit, expectedEntries) {
  return publishCardCommit({ root, relPaths, message, defaultBranch, spawnGit, requireUnchanged: unarchive, movedFolders: unarchive ? null : folders, cardBase, linkedBefore, moveBranch: branch, expectedEntries, capturedEntries: top })
}

/**
 * What commits since the move's own base did with it in `ref`: `in` when all of it got there, whatever happened at those paths afterwards, and `partly` when only some did. Null when Git can't say.
 * `removed` are files of the move that somebody has deleted since, in the index or on disk.
 */
function moveInRef({ root, folders, relPaths, entries, before, head }, ref, spawnGit, { shared }) {
  const places = [...folders, ...relPaths.filter((file) => !folders.some((folder) => file === folder || file.startsWith(`${folder}/`)))]
  const log = git(spawnGit, root, ["--literal-pathspecs", "log", "--reverse", "--full-history", "--no-renames", "--relative", "--name-status", "-z", "--format=%x01", head ? `${head}..${ref}` : ref, "--", ...places])
  const held = indexEntries(root, places, spawnGit)
  const deleted = git(spawnGit, root, ["--literal-pathspecs", "ls-files", "--deleted", "-z", "--", ...places])
  const [then, now] = [head, ref].map((commit) => commit ? treeLines(spawnGit, root, commit, places) : [])
  if (!log.ok || held === null || !deleted.ok || then === null || now === null) return null
  const offDisk = new Set(deleted.stdout.split("\0"))
  const staged = new Set(held.map((entry) => entry.path))
  const removed = entries.map((entry) => entry.path).filter((file) => !staged.has(file) || offDisk.has(file))
  const kept = new Set(entries.map((entry) => entry.path))
  const was = new Set(before)
  const commits = log.stdout.split("\x01").slice(1).map((text) => {
    const words = text.split("\0").map((word) => word.trim()).filter(Boolean)
    return words.flatMap((word, at) => at % 2 === 0 ? [{ gone: word === "D", file: words[at + 1] }] : [])
  })
  // Only the move itself deletes its old files and writes its new ones. A file it edited in place, such as a track card, can have been changed by anybody.
  const ofMove = ({ gone, file }) => gone ? was.has(file) && !kept.has(file) : kept.has(file) && !was.has(file)
  const start = commits.findIndex((changes) => changes.some(ofMove))
  if (start === -1) return { removed }
  const moved = new Set(commits.flat().filter(ofMove).map(({ file }) => file))
  // On the default branch somebody can have changed a track card before the move, in a commit this checkout didn't have yet.
  const edited = new Set(commits.slice(shared ? start : 0).flat().map(({ file }) => file))
  const missing = [
    ...before.filter((file) => !kept.has(file) && !moved.has(file)),
    ...entryLines(entries).filter((line) => {
      const file = line.slice(line.indexOf("\t") + 1)
      return was.has(file) ? !edited.has(file) && !then.includes(line) && !now.includes(line) : !moved.has(file) && staged.has(file)
    }),
  ]
  return { removed, in: missing.length === 0, partly: missing.length > 0 }
}

/** Commits a move an earlier task_update made and didn't commit, exactly as that call checked it, or answers `changed` and commits nothing: once somebody has committed a change to part of it or removed one of its files, only a person or agent who has read it can say what belongs in the commit. `commit` is what `commitMove` gave its `ready`. */
export function finishMove({ commit: planned, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const { root, deskRoot, relPaths, folders, entries, message, head, branch } = planned
  if (entries === undefined) return {}
  const target = defaultBranchForPublication(root, spawnGit)
  const receipt = (published) => moveReceipt({ deskRoot, env, spawnGit, schedulePush, published })
  const changed = (removed = []) => ({
    changed: [...folders, ...relPaths.filter((file) => !folders.some((folder) => file === folder || file.startsWith(`${folder}/`)))].map((file) => shownRelPath(deskRoot, path.join(root, file))),
    ...(removed.length > 0 && { removed: removed.map((file) => shownRelPath(deskRoot, path.join(root, file))) }),
  })
  const ref = target === null ? "HEAD" : `refs/remotes/origin/${target}`
  const look = () => moveInRef(planned, ref, spawnGit, { shared: target !== null })
  let found = look()
  // The push can have landed with the answer lost, and then only the remote knows.
  if (target !== null && !found?.in && git(spawnGit, root, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${target}:${ref}`]).ok) found = look()
  if (found === null) return withNext({ commit: commitFailure({ root, paths: relPaths, message, committed: { ok: false, stderr: "nothing was committed: Git could not say what has happened to these files since the move", readback: "unknown" }, deskRoot }) })
  if (found.in) return receipt(target !== null)
  if (found.partly || found.removed.length > 0) return changed(found.removed)
  const committed = target === null ? commitIndexPaths(root, relPaths, entries, message, spawnGit, branch, { head, acceptSame: true }) : publishMove(planned, target, spawnGit)
  if (committed.overtaken) return changed()
  // `inHead`: the earlier commit went in after all.
  if (!committed.ok && !committed.inHead) return withNext({ commit: commitFailure({ root, paths: relPaths, message, committed, deskRoot }) })
  return receipt(committed.published === true)
}

/**
 * Move `from` to `to` (both absolute paths under `root`): `git mv` when `root` is a Git repository, a plain `fs.rename` otherwise. With
 * `allowDirty` it stages the folder first, so an uncommitted or untracked source is picked up. Never commits.
 */
async function movePath({ tool, deskRoot, root, from, to, allowDirty, move, spawnGit }) {
  // A move that fails leaves no empty destination folder behind.
  try {
    await withCreatedDirs(path.dirname(to), () => moveInto({ tool, deskRoot, root, from, to, allowDirty, move, spawnGit }))
  } catch (error) {
    // What `allow_dirty` staged for a move that didn't happen is nobody's to commit.
    if (move.stagedDirty && lstatSync(from, { throwIfNoEntry: false }) && !restoreIndex({ root, move, saved: move.before, paths: [move.git.from], spawnGit })) {
      error.message = `${error.message.replace(/\.$/u, "")}. Git still holds what Desk staged in ${shownRelPath(deskRoot, from)}: look at \`git diff --cached\` before you commit`
    }
    throw error
  }
  move.moves.push([move.git.from, move.git.to])
}

async function moveInto({ tool, deskRoot, root, from, to, allowDirty, move, spawnGit }) {
  if (!move.entries) {
    await fs.rename(from, to)
    return
  }

  const { from: relFrom, to: relTo } = move.git

  // `--sparse` on both: a folder holding files a sparse checkout leaves out (a hosted desk excludes media) still moves whole, left-out files
  // included. On a full checkout it changes nothing.
  const dirty = [...move.dirty.keys()].filter((file) => file.startsWith(`${relFrom}/`))
  if (allowDirty && dirty.length) {
    const specs = dirty.map(literalPath)
    const staged = captureAdd(root, specs, spawnGit, { all: true })
    if (!staged || dirty.some((file) => move.dirty.get(file) !== fileVersion(path.join(root, file)))) {
      throw refusedMeanwhile(`${tool}: Run the move again: the edits changed during staging or Git failed to list the staged files. Nothing was moved`)
    }
    const removed = move.before.filter((entry) => move.dirty.has(entry.path) && !staged.some((item) => item.path === entry.path))
    keepStaging(root, move, move.before, [...staged, ...removed.map(deletedEntry)], spawnGit)
    move.stagedDirty = true
    move.entries = [...move.entries.filter((entry) => !move.dirty.has(entry.path) || !entry.path.startsWith(`${relFrom}/`)), ...staged]
  }

  const source = inodeOf(from)
  gitMove(root, relFrom, relTo, spawnGit)
  // Git moves a folder into one that is already there, and one can appear at the last moment.
  const inside = path.join(to, path.posix.basename(relFrom))
  if (inodeOf(inside) !== source) return
  const during = `somebody made a folder at ${shownRelPath(deskRoot, to)} during this move`
  try {
    gitMove(root, `${relTo}/${path.posix.basename(relFrom)}`, relFrom, spawnGit)
  } catch {
    throw refusedMeanwhile(`${tool}: Look at ${shownRelPath(deskRoot, inside)}: ${during}, so what was moved is inside it. Git refused the move back to ${shownRelPath(deskRoot, from)}. Nothing was committed`)
  }
  throw refusedMeanwhile(`${tool}: Choose another name: ${during}. Nothing was moved`)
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
function renameMergedCard({ root, deskRoot, move, srcDir, destDir, destFile, spawnGit }) {
  const { from, to } = move.git
  const before = indexEntries(root, [from, to], spawnGit)
  const stat = file => lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const folder = stat(destDir)
  const card = before?.find(entry => entry.path === `${to}/task.md`)
  if (!card || card.stage !== "0" || !["100644", "100755"].includes(card.mode)) throw interruptedMerge(deskRoot, destDir)
  try {
    gitMove(root, `${to}/task.md`, relIn(root, move, destFile), spawnGit)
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
function stageMergedCard({ root, deskRoot, move, destFile, card, text, spawnGit }) {
  const file = relIn(root, move, destFile)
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
  return { ...card, path: file, sha }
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
  const head = headOf(root, spawnGit)
  // The index alone misses a staged deletion; the filesystem also misses sparse and staged-only entries.
  const paths = [relPath(root, to), relPath(root, from)]
  const result = spawnGit("git", ["-C", root, "ls-files", "-z", "--with-tree=HEAD", "--", ...paths.map(anySpelling)],
    { windowsHide: true, encoding: "utf8", timeout: 10000 })
  if (result.status !== 0) throw gitStepFailed("ls-files", "checking the archive and live folder", result.stderr)
  const listed = result.stdout.split("\0").filter(Boolean)
  // A live folder that Git spells differently is still the folder the archive would go back to.
  const [target, source] = paths.map((rel) => gitSpelling(root, rel, listed.map((file) => ({ path: file }))))
  const held = listed.find((file) => file.startsWith(`${target}/`))
  if (held) blockedRestore(deskRoot, path.join(root, held))
  const files = listed.filter((file) => file.startsWith(`${source}/`))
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
  return { moves, parents, head }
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
 * `mutate`, and persist the result if `mutate` reports a change (`rewrite`).
 * No-ops (returns `{ changed: false }`) when the file doesn't exist or has
 * no "## Tasks" pipe table — this is a dashboard convenience, not a source
 * of truth, so a track.md that doesn't follow the recommended template is
 * left untouched rather than corrupted.
 */
async function editTasksTable(trackMdPath, mutate, edits) {
  let result = { changed: false }
  if (!edits.texts.has(trackMdPath)) return result
  await rewrite(trackMdPath, (before) => {
    assertCardUtf8(before, trackMdPath)
    const existing = parseMarkdownText(before.toString("utf8"), trackMdPath)
    const lines = existing.content.split("\n")
    const bounds = findTasksTableBounds(lines)
    result = bounds ? mutate(lines, bounds) : { changed: false }
    return result.changed ? serializeMarkdown({ ...existing.data, updated: nowIso() }, lines.join("\n")) : null
  }, edits)
  return result
}

// Patches the card in place: every other byte of it survives.
async function patchCard(file, fields, edits, linked) {
  if (linked) {
    if (await fs.realpath(file) !== linked.target) await edits.refuse(file)
    if (linked.patched) return
    // A new paragraph can stay in the working copy. A replacement of the original
    // text could change the very fields this move patches, so leave it untouched.
    if (!edits.texts.get(file).toString("utf8").startsWith(linked.text)) await edits.refuse(file)
  }
  await rewrite(file, (before) => {
    assertCardUtf8(before, file)
    return patchedMarkdown(before.toString("utf8"), file, fields)
  }, edits)
  // A draft added during the move stays on disk. Stage only the patch to the clean original.
  if (linked) {
    linked.text = patchedMarkdown(linked.text, file, fields)
    linked.patched = true
  }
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
 * workspace's own record checks keep passing. A record with unstaged or staged work on a Git desk, or one that isn't UTF-8, is left alone and named, and one that can't be read is added to `unread`. Returns
 * `{ files, left }`: absolute paths written, and `[{ file, reason }]`.
 */
async function repointCitations({ root, move, pairs, written, spawnGit, unread }) {
  const files = [], left = []
  const git = move.entries !== null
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
    // A staged change is in the text Desk read, and would be committed with it.
    const prior = git ? indexEntries(root, [anySpelling(cited.rel)], spawnGit) : []
    if (git && (!prior || stagedChanges(root, [anySpelling(cited.rel)], spawnGit)?.length !== 0)) {
      left.push({ file: cited.rel, reason: "it has staged changes or git diff failed, so another session may be editing it" })
      continue
    }
    if (git) move.entries.push(...prior)
    try {
      if (!replaceText(cited.file, cited.before, cited.after)) {
        left.push({ file: cited.rel, reason: "somebody changed it during this move" })
        continue
      }
    } catch (error) {
      const reason = `Make the file writable, then change the old path to the new one: the system refused the write (${error.code})`
      left.push({ file: cited.rel, reason: error.code === "move_commit_or_finish_that_work" ? error.message : reason })
      continue
    }
    written.push({ file: cited.file, before: cited.before, text: cited.after })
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
 * a later move in the same tidy. This function alone leaves a done or cancelled
 * keeper closed and says so in `merge_note`; task_update brings it back first
 * (`carryOver`).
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
export async function moveTask({ deskRoot, input, checkOnly = false, cardBase, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault, saveReceipt }) {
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

  let destSegments, mergeNote, keeper
  if (intoTask !== undefined) {
    // A finished keeper can be in the archive. A live card's work brings it back first (`carryOver`); anything else joins it there.
    const live = await target([toTrack, intoTask, "task.md"])
    const inArchive = !(await pathExists(live))
    const keeperSegments = inArchive ? [toTrack, "_archive", intoTask] : [toTrack, intoTask]
    const keeperFile = inArchive ? await target([...keeperSegments, "task.md"]) : live
    if (!(await pathExists(keeperFile))) {
      await assertTrackNotArchived({ deskRoot, person, track: toTrack, slug: intoTask })
      throw Object.assign(new Error(
        `task_update: Check the track and slug, then try again: the task to merge into doesn't exist at ${shownRelPath(deskRoot, await target([toTrack, intoTask]))}`), { code: "task_update_move_the_task_to_merge_into" })
    }
    // Through a link, the merge would rename the kept task's own card and leave no task.
    if (await fs.realpath(srcFile) === await fs.realpath(keeperFile)) {
      throw Object.assign(new Error(`task_update: Name a different task in \`into_task\`: ${shownRelPath(deskRoot, srcDir)} links to that task's own card, so it would be merged into itself. Nothing was moved`), { code: "task_update_move_a_task_cannot_be_merged" })
    }
    keeper = { file: keeperFile, archived: inArchive, card: await readMarkdown(keeperFile) }
    if (!TERMINAL_STATUSES.has(srcCard.data.status) && TERMINAL_STATUSES.has(keeper.card.data.status)) {
      mergeNote = `Use task_update to reopen the task you merged into if work is left. It is ${keeper.card.data.status} and the task merged into it was still live, so nothing on the active list carries that work now.`
    }
    // A folded card frees its name, so the same name can be folded again the same day.
    const history = `${iterationDate(srcCard.data.created)}-${slug}`
    let name = history
    for (let n = 2; await pathExists(await target([...keeperSegments, "_iterations", name])); n += 1) name = `${history}-${n}`
    destSegments = [...keeperSegments, "_iterations", name]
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
  if (!restore && exists) {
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

  const srcTrackMd = await target([track, "track.md"])
  destTrackMd ??= await target([toTrack, "track.md"])
  const linked = await linkedCardForMove({ file: srcFile, root: effectiveRoot, tool: "task_update", moved: srcDir, destination: destDir, tables: [srcTrackMd, destTrackMd], spawnGit })
  commitOwnLog(deskRoot, srcDir, spawnGit, env)
  const move = beforeMove({ root: effectiveRoot, from: srcDir, to: destDir, cards: [srcTrackMd, destTrackMd, ...(intoTask === undefined ? [] : [path.join(path.dirname(path.dirname(destDir)), "task.md")])], linkedCards: linked ? [linked] : [], allowDirty, spawnGit, plannedHead: restore?.head })
  assertClean({ tool: "task_update", deskRoot, root: effectiveRoot, paths: [srcDir], what: "the source", allowDirty, move, spawnGit })
  assertClean({
    tool: "task_update",
    deskRoot,
    root: effectiveRoot,
    paths: [srcTrackMd, destTrackMd],
    move,
    what: "a track.md this move would edit",
    allowDirty,
    spawnGit,
  })
  assertHeldKnown({ tool: "task_update", deskRoot, move, restore })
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
  if (checkOnly) return { file: srcFile, destDir, staysArchived: archived && !unarchive, card: srcCard, keeper }
  saveReceipt?.begin({ part: "move", from: srcDir, to: destDir, card: cardName, ...(linked ? { linked: [linked.file] } : {}), ...(intoTask === undefined && { was: saveReceipt.willReplace?.(srcFile) }) })
  const gitMerge = intoTask !== undefined && isGitRepository(effectiveRoot, spawnGit)
  if (restore) {
    await restoreLeaves(effectiveRoot, restore, spawnGit)
    move.moves.push(...restore.moves.map(({ file, dest }) => [file, relIn(effectiveRoot, move, path.join(effectiveRoot, dest))]))
  } else await movePath({ tool: "task_update", deskRoot, root: effectiveRoot, from: srcDir, to: destDir, allowDirty, move, spawnGit })
  const cleanup = intoTask === undefined ? moveReminders({ deskRoot, move, env }) : {}
  let mergedCard
  if (intoTask !== undefined) {
    if (gitMerge) mergedCard = renameMergedCard({ root: effectiveRoot, deskRoot, move, srcDir, destDir, destFile, spawnGit })
    else await fs.rename(path.join(destDir, "task.md"), destFile)
    move.moves.push([path.join(destDir, "task.md"), destFile].map((file) => relIn(effectiveRoot, move, file)))
  }
  // A merge compares its own card below.
  const edits = await takeTexts({ tool: "task_update", deskRoot, root: effectiveRoot, move, files: [...(intoTask === undefined ? [destFile] : []), srcTrackMd, destTrackMd], spawnGit })
  const { written } = edits
  const editTable = (file, mutate) => editTasksTable(file, mutate, edits)

  // The move above already relocated the file with its original bytes
  // intact; patch only the fields this move actually changes so every other
  // byte — quoting, date formats, block scalars, key order — survives.
  const patchFields = { track: toTrack, updated: nowIso() }
  let mergedText
  if (intoTask !== undefined) {
    patchFields.merged_into = intoTask
    mergedText = patchFrontmatterFields(source, patchFields) ?? serializeMarkdown({ ...srcCard.data, ...patchFields }, srcCard.content)
    const lane = worktreePublication()
    lane?.moveCapture(path.join(srcDir, "log.md"), path.join(destDir, "log.md"))
    lane?.moveCapture(srcFile, destFile, () => mergedText, source)
    if (!replaceText(destFile, source, mergedText)) throw interruptedMerge(deskRoot, destDir)
    written.push({ file: destFile, before: Buffer.from(source), text: mergedText })
  } else await patchCard(destFile, patchFields, edits, linked)

  const updatedFiles = [relPath(deskRoot, destFile)]
  const touched = new Set([destFile])

  touched.add(srcTrackMd)
  touched.add(destTrackMd)

  if (intoTask !== undefined) {
    const removed = await editTable(srcTrackMd, (lines, bounds) => {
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
    const result = await editTable(srcTrackMd, (lines, bounds) => {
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
    const removed = await editTable(srcTrackMd, (lines, bounds) => {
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
      const inserted = await editTable(destTrackMd, (lines, bounds) => {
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
  const cited = await repointCitations({ root: effectiveRoot, move, pairs, written, spawnGit, unread })
  for (const file of cited.files) updatedFiles.push(relPath(deskRoot, file))

  const { commit, published } = await commitMove({
    tool: "task_update",
    root: effectiveRoot,
    move,
    movedDirs: restore ? [srcDir, ...restore.moves.map(({ dest }) => path.join(effectiveRoot, dest))] : [srcDir, destDir],
    unarchive,
    cardBase,
    written,
    mergedCard: mergedCard && { destFile, card: mergedCard, text: mergedText },
    message: `task_update: ${slug} → ${toTrack}`,
    spawnGit,
    deskRoot,
    ready: (commit) => saveReceipt?.wrote("move", "committing the move", { commit }),
  })
  const receipt = moveReceipt({ deskRoot, env, spawnGit, schedulePush, published })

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

  const move = beforeMove({ root: effectiveRoot, from: srcDir, to: destDir, linkedCards: [...linkedTargets.values()], allowDirty, spawnGit })
  assertClean({ tool: "track_update", deskRoot, root: effectiveRoot, paths: [srcDir], what: "the source", allowDirty, move, spawnGit })
  assertHeldKnown({ tool: "track_update", deskRoot, move })
  await movePath({ tool: "track_update", deskRoot, root: effectiveRoot, from: srcDir, to: destDir, allowDirty, move, spawnGit })
  const cleanup = moveReminders({ deskRoot, move, env })

  const taskFiles = await findTaskCards(destDir)
  const edits = await takeTexts({ tool: "track_update", deskRoot, root: effectiveRoot, move, files: taskFiles, spawnGit })
  const updatedFiles = []
  for (const file of taskFiles) {
    // Patch only `track:`/`updated:` in place: every other byte of each
    // card — quoting, date formats, block scalars, key order — survives.
    const linked = linkedCards.get(path.relative(destDir, file)) ?? (linkedTargets.size ? linkedTargets.get(await fs.realpath(file)) : null)
    await patchCard(file, { track: to, updated: nowIso() }, edits, linked)
    updatedFiles.push(relPath(deskRoot, file))
  }
  const { commit } = await commitMove({
    tool: "track_update",
    root: effectiveRoot,
    move,
    movedDirs: [srcDir, destDir],
    written: edits.written,
    message: `track_update: ${track} → ${to}`,
    spawnGit,
    deskRoot,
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
