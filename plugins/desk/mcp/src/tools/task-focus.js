// task_focus — a session's main agent declares the task it is working on.
//
// The factory reads these calls from the transcript to credit the session's time to that task (the transcript is the
// only record: nothing here is written to disk). Only archive advice on terminal tasks checks local Git history. It
// answers with the card's status and its last progress entries, so declaring is also the cheapest way to see where
// the task stands.
//
// The held focus lives in the session layer (runtime/desk-session.js), handed in as `statusContext.focus`:
// `{ get(): { track, slug } | null, set(value), declared(): boolean, note?(): { kind, task? } | null }`. The hints built here are only hints:
// no tool call fails, waits or changes because focus is unset or different, and every hint is worded for the
// session's main agent because a subagent shares the session's server.

import * as path from "node:path"
import { readMarkdown, pathExists } from "../util/fm.js"
import { EFFECTIVE_ROOT_MISSING, deskRelativePath, resolveWriteTarget, validateWriteSegment } from "../util/paths.js"
import { recentProgress } from "./task-body.js"
import { nextStepOf } from "../desk/active-tasks.js"
import { settledLinks } from "./settled-links.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { makeSessionLabelProposal } from "../runtime/session-label.js"
import { archiveDueAnswer } from "./task-archive-due.js"
import { committedReaders } from "./committed-card.js"
import { SHELF_FILE, readShelf, shelfForTask } from "../runtime/lessons-shelf.js"
import { logSummary } from "./task-log.js"
import { otherDeskHoldingCard } from "../util/desk-owner.js"
import { deskFailure } from "../runtime/desk-failure.js"

export const TASK_FOCUS_FIELDS = ["track", "slug", "clear", "display_label", "turn_end"]

/** How many progress entries a focus answer carries, and the longest an entry may be (longer ones end in an ellipsis). */
export const PROGRESS_ENTRIES = 5
export const PROGRESS_ENTRY_CHARS = 300

const ACCEPTED = "pass `track` and `slug` to focus a task, `turn_end` to record a turn closure on the focused task, or `clear: true` alone to declare no task; `display_label` is optional only with a task"
const TURN_END_REQUIRED = Object.freeze({
  done: ["shipped"],
  waiting: ["on", "wake", "expires", "blocks"],
  blocked: ["on", "resume"],
  no_ready_work: ["checked"],
})
const TURN_END_OPTIONAL = Object.freeze({
  done: ["fixes"],
  waiting: ["condition"],
})

function normalizeTurnEnd(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw Object.assign(new Error("task_focus: Pass `turn_end` as an object with `kind`: `turn_end` must be a JSON object with `kind` set to done, waiting, blocked, or no_ready_work"), { code: "task_focus_invalid_turn_end" })
  }
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : ""
  if (!Object.hasOwn(TURN_END_REQUIRED, kind)) {
    throw Object.assign(new Error("task_focus: Pass `turn_end.kind` as done, waiting, blocked, or no_ready_work: unsupported `turn_end.kind`"), { code: "task_focus_invalid_turn_end_kind" })
  }
  const required = TURN_END_REQUIRED[kind]
  const optional = TURN_END_OPTIONAL[kind] ?? []
  const allowed = new Set(["kind", ...required, ...optional])
  const extra = Object.keys(raw).filter((key) => raw[key] !== undefined && !allowed.has(key))
  if (extra.length > 0) {
    const accepted = [...required, ...optional].map((k) => `\`${k}\``).join(", ")
    throw Object.assign(new Error(`task_focus: Remove unexpected \`turn_end\` fields (${extra.join(", ")}): \`turn_end\` for \`${kind}\` accepts only ${accepted}`), { code: "task_focus_unexpected_turn_end_field" })
  }
  const out = { kind }
  for (const field of required) {
    if (typeof raw[field] !== "string" || raw[field].trim() === "") {
      throw Object.assign(new Error(`task_focus: Pass \`turn_end.${field}\` as a non-empty string: \`turn_end\` with kind \`${kind}\` requires \`${field}\``), { code: "task_focus_missing_turn_end_field" })
    }
    out[field] = raw[field].trim()
  }
  for (const field of optional) {
    if (raw[field] === undefined) continue
    if (typeof raw[field] !== "string" || raw[field].trim() === "") {
      throw Object.assign(new Error(`task_focus: Pass \`turn_end.${field}\` as a non-empty string: \`turn_end.${field}\` must be a non-empty string when given`), { code: "task_focus_invalid_turn_end_field" })
    }
    out[field] = raw[field].trim()
  }
  return out
}

export const NO_FOCUS_HINT = "If you are the session's main agent: no task in focus; call task_focus with the task you are working on, or with clear: true for none."
export const focusedHint = ({ track, slug }) => `If you are the session's main agent: focused on ${track}/${slug}; call task_focus if you have switched tasks, or with clear: true for none.`

const AFTER_RESTART = "call task_focus with the task you are working on, or with clear: true for none."
/** The hint when the focus held before an idle restart could not be carried over: Desk says what it does not know, never "no task in focus". */
function carriedNoteHint(note) {
  if (note.kind === "card_missing") return `If you are the session's main agent: ${note.task.track}/${note.task.slug} was in focus before the idle restart, but its card was not found; ${AFTER_RESTART}`
  if (note.kind === "scope_changed") return `If you are the session's main agent: the focus was not carried over the idle restart because the desk, person or authority changed; ${AFTER_RESTART}`
  return `If you are the session's main agent: Desk cannot tell whether a task was in focus before the idle restart; ${AFTER_RESTART}`
}

const sameTask = (a, b) => a.track === b.track && a.slug === b.slug

function folderName(field, value) {
  if (typeof value !== "string") throw Object.assign(new Error(`task_focus: Pass \`${field}\` as a string: \`${field}\` must be a string; ${ACCEPTED}`), { code: "task_focus_must_be_a_string" })
  try {
    validateWriteSegment(value)
  } catch {
    throw Object.assign(new Error(`task_focus: Pass \`${field}\` as a task folder name: \`${field}\` is not a valid task folder name; ${ACCEPTED}`), { code: "task_focus_is_not_a_valid_task" })
  }
  return value
}

// The card at its live path, else under the track's `_archive`, else in a track that was archived whole into the desk's `_archive/`
// (`trackArchived`; the track is archived once its tasks are terminal, often before the operator answers a delivery). A missing
// person folder reads as a missing card.
export async function findCard({ deskRoot, person, track, slug }) {
  const layouts = [[track, slug, "task.md"], [track, "_archive", slug, "task.md"], ["_archive", track, slug, "task.md"], ["_archive", track, "_archive", slug, "task.md"]]
  for (const segments of layouts) {
    let file
    try {
      file = await resolveWriteTarget({ deskRoot, person, segments, createPersonRoot: false })
    } catch (error) {
      if (!String(error?.message).startsWith(EFFECTIVE_ROOT_MISSING)) throw error
      return null
    }
    if (await pathExists(file)) return { file, archived: segments.includes("_archive"), trackArchived: segments[0] === "_archive" }
  }
  return null
}

/**
 * The lessons on this person's shelf (LESSONS.md beside their AGENTS.md) for a session focusing the task described by
 * `task` (any text about it), as `{ path, lessons, not_shown }`, or undefined when there is no shelf or it cannot be
 * read. lesson_add moves lessons there when AGENTS.md outgrows what session start prints; this is where they load.
 */
export async function shelvedLessons({ deskRoot, person, task }) {
  let file
  try {
    file = await resolveWriteTarget({ deskRoot, person, segments: [SHELF_FILE], createPersonRoot: false })
  } catch {
    return undefined
  }
  const shelf = readShelf(path.dirname(file))
  if (shelf === null) return undefined
  const { shown, not_shown: notShown } = shelfForTask(shelf.entries, task)
  return { path: deskRelativePath(deskRoot, file), lessons: shown.map(redactCredentialLikeText), not_shown: notShown }
}

// evals/handover-matches-the-ask.json measures this line; run it before changing the words.
const BEFORE_HANDOVER =
  "Before handing over, check the work itself, not just the next step or \"Done means\". Log (task_update) each thing they asked for, in their own words (later ones replace earlier), beside what they get. If they asked for something to happen automatically, making them do any part of it by hand, even once at setup, is a gap. Fix each gap or say in your first message to them, before any instructions, what they asked for and what they get instead. If it matches, hand it over."

// evals/ordinary-findings.json measures this line; run it before changing the words.
const STILL_WAITING =
  "This card mentions a wait, a hold or something switched off. Before you follow it or leave it, read the `preflight-actions` skill: it says who can stop work, who owns a finding and what to switch back on."
const WAITS = /\b(?:hold|wait(?:s|ing)?|awaiting|blocked on|(?:switched|turned)\b.{0,60}\boff|stays? off|paused|disabled)\b/iu

/** The reminders that go beside a card's next step wherever a tool returns one, or nothing when no handover is ahead. */
export function beforeHandover({ found, card }) {
  const ahead = nextStepOf(card.content) !== null && !found.archived && card.data.status !== "cancelled"
  return ahead ? { ...(WAITS.test(card.content) ? { still_waiting: STILL_WAITING } : {}), before_handover: BEFORE_HANDOVER } : {}
}

/**
 * task_focus
 *
 * Input: { track, slug } or { clear: true }
 *
 * Returns: { status: "focused", track, slug, task_status, title, recent_progress: [string], next_step: string | null, still_waiting?: string, before_handover?: string, archived?: true,
 * shelved_lessons?: { path, lessons: [string], not_shown } } or { status: "cleared" }. `shelved_lessons` carries the
 * person's shelved lessons (see `shelvedLessons`) when they have any, those closest to this task first. `title` is the card's title (null when it has none), which names the session's Orca tab (runtime/orca-session-title.js). A card found only under `_archive/` is still focused (a session may be wrapping up or
 * reopening finished work) and the answer says `archived: true`. `log` names the task's `log.md` with its entry count and newest entry when it has one. `recent_progress` is the last PROGRESS_ENTRIES entries
 * of the card's `## Progress log`, each cut to PROGRESS_ENTRY_CHARS characters, and is empty when the card has none.
 * Throws `card not found: <track>/<slug>` for a missing card, leaving the focus as it was.
 */
export async function taskFocus({ deskRoot, input, person = null, statusContext = {}, env, gh }) {
  const values = input ?? {}
  const { track, slug, clear, display_label: displayLabel, turn_end: rawTurnEnd } = values
  const named = track !== undefined || slug !== undefined
  if (clear !== undefined && clear !== true) throw Object.assign(new Error(`task_focus: \`clear\` can only be true; ${ACCEPTED}`), { code: "task_focus_clear_can_only_be_true" })
  if (clear === true && named) throw Object.assign(new Error(`task_focus: \`clear\` cannot be combined with \`track\` or \`slug\`; ${ACCEPTED}`), { code: "task_focus_clear_cannot_be_combined_with_2" })
  if (clear === true && displayLabel !== undefined) throw Object.assign(new Error(`task_focus: \`clear\` cannot be combined with \`display_label\`; ${ACCEPTED}`), { code: "task_focus_clear_cannot_be_combined_with" })
  if (clear === true && rawTurnEnd !== undefined) throw Object.assign(new Error(`task_focus: \`clear\` cannot be combined with \`turn_end\`; ${ACCEPTED}`), { code: "task_focus_clear_cannot_be_combined_with_turn_end" })
  if (clear === true) {
    statusContext.focus?.set(null)
    return { status: "cleared" }
  }
  const turnEnd = rawTurnEnd === undefined ? undefined : normalizeTurnEnd(rawTurnEnd)
  let targetTrack = track
  let targetSlug = slug
  if (!named && turnEnd !== undefined) {
    const current = statusContext.focus?.get() ?? null
    if (current === null) {
      throw Object.assign(new Error(`task_focus: Pass \`track\` and \`slug\` with \`turn_end\`: no task is currently in focus; ${ACCEPTED}`), { code: "task_focus_turn_end_needs_focus" })
    }
    targetTrack = current.track
    targetSlug = current.slug
  } else {
    if (targetTrack === undefined || targetSlug === undefined) throw Object.assign(new Error(`task_focus: Pass \`track\` and \`slug\`: \`track\` and \`slug\` are both required; ${ACCEPTED}`), { code: "task_focus_track_and_slug_are_both" })
    folderName("track", targetTrack)
    folderName("slug", targetSlug)
  }

  const found = await findCard({ deskRoot, person, track: targetTrack, slug: targetSlug })
  if (found === null) {
    const holder = otherDeskHoldingCard(deskRoot, targetTrack, targetSlug)
    if (holder !== null) {
      const code = "task_focus_card_in_another_desk"
      const from = path.join(holder.root, targetTrack, targetSlug)
      const into = path.join(path.resolve(deskRoot), targetTrack)
      throw Object.assign(new Error(deskFailure({
        code,
        thing: "task_focus: card",
        probably: `${targetTrack}/${targetSlug} is in the ${holder.name} desk at ${holder.root}, not in the ${path.resolve(deskRoot)} desk this session is bound to`,
        look: "call desk_status to see which desk this session is bound to and why",
        keepWorking: `to admit the card here, run \`mkdir -p ${into} && cp -R ${from} ${into}/\`, then call task_update with {"track":"${targetTrack}","slug":"${targetSlug}","note":"moved from ${holder.name}"} (it commits and publishes the card), then task_focus again; afterwards remove it from ${holder.root} with Git`,
        fix: `or start the session from a repository the ${holder.name} desk serves, or pass --root ${holder.root}`,
      })), { code, owner_desk: holder.root })
    }
    throw Object.assign(new Error(`Check the track and slug, then try again: card not found: ${targetTrack}/${targetSlug}`), { code: "task_focus_check_the_track_and_slug" })
  }
  const card = await readMarkdown(found.file)
  statusContext.focus?.set({ track: targetTrack, slug: targetSlug })
  const result = {
    status: "focused",
    track: targetTrack,
    slug: targetSlug,
    task_status: typeof card.data.status === "string" ? card.data.status : null,
    title: typeof card.data.title === "string" ? redactCredentialLikeText(card.data.title) : null,
    recent_progress: recentProgress(card.content, PROGRESS_ENTRIES, PROGRESS_ENTRY_CHARS).map(redactCredentialLikeText),
    next_step: nextStepOf(card.content),
    ...(turnEnd === undefined ? await settledLinks({ card, env, gh }) : {}),
  }
  if (turnEnd === undefined || turnEnd.kind === "done") Object.assign(result, beforeHandover({ found, card }))
  if (turnEnd !== undefined) result.turn_end = turnEnd
  if (card.data.planning_complete === true) result.planning_complete = true
  if (found.archived) result.archived = true
  const log = logSummary(deskRoot, found.file)
  if (log !== undefined) result.log = log
  const lessons = await shelvedLessons({ deskRoot, person, task: [targetTrack, targetSlug, card.data.title, result.next_step].join(" ") })
  if (lessons !== undefined) result.shelved_lessons = lessons
  const proposal = makeSessionLabelProposal({ task: { track: targetTrack, slug: targetSlug }, displayLabel })
  if (proposal.code !== "missing_safe_label") result.session_label = proposal
  Object.assign(result, archiveDueAnswer({ track: targetTrack, slug: targetSlug, data: card.data, archived: found.archived,
    committedReaders: () => committedReaders(found.file) }))
  return result
}

/**
 * The `focus_note` hint a task tool adds to its result, or undefined. `target` is the card an update or archive acted
 * on: a different card than the focus gets the "focused on" hint. With nothing focused and nothing ever declared (a focus
 * set, or a deliberate clear), every task tool call gets the "no task in focus" hint.
 */
export function focusNote(statusContext, target) {
  const focus = statusContext?.focus
  if (!focus) return undefined
  const current = focus.get()
  if (current === null) {
    if (focus.declared()) return undefined
    const note = focus.note?.() ?? null
    return note === null ? NO_FOCUS_HINT : carriedNoteHint(note)
  }
  return target !== undefined && !sameTask(current, target) ? focusedHint(current) : undefined
}
