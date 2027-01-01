// A card that is missing here may be on another desk registered on this machine (#3845). When a card tool finds no card,
// this names the desk that has it and how to reach it there, or the desks Desk looked on.

import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"
import { machineRegistries, registeredFolders } from "../desk/machine-desks.js"
import { readDesks } from "../desk/read-desks.js"
import { publicationDeferred } from "../runtime/publication-mode.js"
import { deskRelativePath } from "../util/paths.js"
import { SIBLING_DESK_TOOLS } from "./sibling-desk.js"
import { findCard } from "./task-focus.js"

const NO_CARD = new Set([
  "desk_context_card_not_found",
  "task_update_task_does_not_exist_at",
  "task_update_move_task_does_not_exist_at",
  "task_update_move_no_archived_task_to_unarchive",
  "task_archive_task_does_not_exist_at",
  "task_signoff_there_is_no_task_in",
  "task_focus_check_the_track_and_slug",
])

// The answer waits this long at most for the cards to be looked up, as a desk's folder may be slow to read.
const LOOK_MS = 2000

// A folder on a dead mount holds its reader until the mount answers. `readDesks` reads on the main thread, so it is told
// which folders didn't answer. Each unanswered check holds one of Node's few file threads, so a path has one at a time.
const asked = new Map()

export async function silentOf(paths, stat, ms = LOOK_MS) {
  const silent = new Set(paths)
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms) })
  await Promise.race([late, Promise.all(paths.map(async (file) => {
    if (!asked.has(file)) asked.set(file, stat(file).catch(() => {}).finally(() => asked.delete(file)))
    await asked.get(file)
    silent.delete(file)
  }))])
  clearTimeout(timer)
  return silent
}

async function look(desk, { track, slug, find }) {
  let timer
  try {
    const late = new Promise((resolve) => { timer = setTimeout(resolve, LOOK_MS, { desk, unread: true }) })
    const found = find({ deskRoot: desk.path, person: desk.person, track, slug }).then((card) => ({ desk, card }))
    return await Promise.race([found, late])
  } catch {
    return { desk, unread: true }
  } finally {
    clearTimeout(timer)
  }
}

// Whether a call with `desk` would reach this card. It goes by how the desk is registered, even when the desk itself is a
// Crew (`person`) registered as a solo one. A session that writes as a Crew member cannot write to a solo desk,
// DESK_PERSON picks the folder on another Crew (sibling-desk.js), and an isolated checkout takes no other desk (server.js).
export function takesDesk({ desk, writer, env }) {
  if (publicationDeferred(env)) return false
  return desk.kind === "crew" ? !env.DESK_PERSON || env.DESK_PERSON === desk.person : !writer && !desk.person
}

function reach({ tool, desk, writer, env }) {
  const own = `all ${tool} on that desk's own Desk server`
  if (!SIBLING_DESK_TOOLS.includes(tool)) return `Read that file, or c${own}`
  return takesDesk({ desk, writer, env }) ? `Pass \`desk: "${desk.path}"\` in the same call, or c${own}` : `C${own}`
}

const fileOf = ({ desk, card }) => path.join(desk.path, deskRelativePath(desk.path, card.file))

// The tool found no card where it needs one, but this desk has it in another place. Null when the card is where it should be.
function onThisDesk({ tool, code, found, here }) {
  const { archived, trackArchived } = found.card
  const file = fileOf(found)
  if (trackArchived) return `${tool}: Read ${file} instead: this card's whole track is archived on the ${here} desk, so ${tool} can't change it there.`
  if (archived) return `${tool}: Bring the task back with task_update and \`unarchive: true\`, then try again: this card is archived on the ${here} desk, at ${file}.`
  return code === "task_update_move_no_archived_task_to_unarchive"
    ? `${tool}: Make the same call without \`unarchive\`: this card is on the ${here} desk and isn't archived, at ${file}.` : null
}

/**
 * `error` from a card tool, or, when it says the card is missing, the same error (and code) saying where the card is or
 * which desks were looked on. `deskRoot` and `person` are the desk the call was for, `primary` the registered checkout
 * when that desk is a linked worktree, and `writer` the member this session writes as. Never throws.
 */
export async function withCardElsewhere(error, { tool, deskRoot, person = null, primary = deskRoot, writer = null, input, env, find = findCard, stat = fs.stat }) {
  const { track, slug } = input
  if (!NO_CARD.has(error?.code) || typeof track !== "string" || typeof slug !== "string") return error
  try {
    const homeDir = env.HOME || homedir()
    const registries = machineRegistries({ homeDir, env })
    if ((await silentOf(registries, stat)).size > 0) return error
    const silent = await silentOf(registeredFolders(registries, { homeDir }), stat)
    const { targets, skipped } = readDesks({ deskRoot, person, primary, env, homeDir, silent })
    const looks = await Promise.all(targets.map((desk) => look(desk, { track, slug, find })))
    const here = targets.find((desk) => desk.current)?.name ?? path.basename(deskRoot)
    const found = looks.find(({ desk, card }) => desk.current && card)
    if (found) {
      const message = onThisDesk({ tool, code: error.code, found, here })
      return message === null ? error : Object.assign(new Error(message), { code: error.code })
    }
    const holders = looks.filter(({ card }) => card)
    const message = holders.length > 0
      ? holders.map(({ desk, card }) => `${tool}: ${reach({ tool, desk, writer, env })}: this card is on the ${desk.name} desk, at ${fileOf({ desk, card })}${card.archived ? " (archived)" : ""}, not on the ${here} desk.`).join(" ")
      : `${error.message.replace(/\.$/u, "")}. ${lookedOn({ looks, skipped, worktree: primary === deskRoot ? null : deskRoot })}`
    return Object.assign(new Error(message), { code: error.code })
  } catch {
    return error
  }
}

function lookedOn({ looks, skipped, worktree }) {
  const read = looks.filter(({ unread }) => !unread).map(({ desk }) => (desk.current && worktree ? `${desk.name} (only its worktree at ${worktree})` : desk.name))
  const unread = [
    ...looks.filter((entry) => entry.unread).map(({ desk }) => `${desk.name} (its folder could not be read in time)`),
    ...skipped.map(({ desk, reason }) => `${desk} (${reason.replace(/\.$/u, "")})`),
  ]
  return `Desk looked on: ${read.join(", ") || "none"}.${unread.length > 0 ? ` It could not look on: ${unread.join("; ")}.` : ""}`
}
