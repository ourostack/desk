// Where a task's card is, live or archived, and what an archived one asks of a call.

import { existsSync } from "node:fs"
import * as path from "node:path"
import { LIFECYCLE_STATES, TERMINAL_STATES, invalidStatusMessage } from "../desk/lifecycle.js"
import { pathExists } from "../util/fm.js"
import { EFFECTIVE_ROOT_MISSING, deskRelativePath, personPrefix, resolveWriteTarget } from "../util/paths.js"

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

/** The track card of the task whose card is `file`, wherever the task is. */
export function trackCardOf(file) {
  const parent = path.dirname(path.dirname(file))
  return path.join(path.basename(parent) === "_archive" ? path.dirname(parent) : parent, "track.md")
}

/** The command that takes a task out of an archived track, which no tool does yet. */
export function trackBackCommand({ deskRoot, file, track, slug }) {
  const shown = (target) => deskRelativePath(deskRoot, target)
  const archivedTrack = path.dirname(trackCardOf(file))
  const liveTrack = path.join(path.dirname(path.dirname(archivedTrack)), track)
  // With a live track of the same name, moving the archived track would nest it inside: only the task moves.
  return existsSync(liveTrack)
    ? `A live track ${track} exists too: from the desk root, move the task into it with \`git mv ${shown(path.dirname(file))} ${shown(path.join(liveTrack, slug))}\``
    : `From the desk root, bring the track back with \`git mv ${shown(archivedTrack)} ${shown(liveTrack)}\``
}

/** What the answer to an edit of an archived card adds, or nothing for a live one. */
export function archivedAnswer({ deskRoot, found, track, slug }) {
  if (!found.archived) return {}
  const back = found.trackArchived ? `Its track is archived too. ${trackBackCommand({ deskRoot, file: found.file, track, slug })} and commit that.` : `To bring it back, call task_update ${JSON.stringify({ track, slug, unarchive: true })}.`
  return { archived_note: `The task is archived and stays there; this change is saved in the archive. ${back}` }
}

/** Refuses a status no card can have. */
export function assertKnownStatus(status) {
  if (LIFECYCLE_STATES.includes(status)) return
  throw Object.assign(new Error(`task_update: ${invalidStatusMessage(status)} (set in \`status\` or \`frontmatter.status\`)`), { code: "task_update_set_in_status_or_frontmatter" })
}

/** Live work belongs in the track, where boot and the reminders look, so a status that carries an archived task on needs the task brought back. `current` is the status the card has now. */
export function assertStaysFinished({ deskRoot, found, track, slug, status, current, code }) {
  if (!found.archived || status === undefined || status === current || TERMINAL_STATES.includes(status)) return
  const why = `the task is in the archive, and ${status} is a status for live work. Nothing was changed.`
  // Bringing the whole track back leaves a task that sat in the track's own archive there.
  const inTrackArchive = found.trackArchived && path.basename(path.dirname(path.dirname(found.file))) === "_archive" && !existsSync(path.join(path.dirname(path.dirname(path.dirname(trackCardOf(found.file)))), track))
  throw Object.assign(new Error(found.trackArchived
    ? `task_update: Bring the task back, commit that, then make the same call${inTrackArchive ? " with `unarchive: true`" : ""}: ${why} ${trackBackCommand({ deskRoot, file: found.file, track, slug })}.`
    : `task_update: Make the same call with \`unarchive: true\` to bring the task back and carry it on: ${why}`), { code })
}

/** The error for a task no desk folder holds. */
export function noSuchTask({ deskRoot, person, track, slug }) {
  return Object.assign(new Error(`task_update: Check the track and slug, then try again: task does not exist at ${deskRelativePath(deskRoot, path.join(personPrefix(deskRoot, person), track, slug, "task.md"))}`), { code: "task_update_task_does_not_exist_at" })
}
