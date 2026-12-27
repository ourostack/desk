// A card that is missing here may be on another desk registered on this machine (#3845). When a card tool finds no card,
// this names the desk that has it and how to reach it there, or the desks Desk looked on.

import * as path from "node:path"
import { readDesks } from "../desk/read-desks.js"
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

// The answer waits this long at most for the other desks, whose folders may be slow to read.
const LOOK_MS = 1000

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

// A session that writes as a Crew member cannot write to a solo desk with `desk` (sibling-desk.js).
function reach({ tool, desk, writer }) {
  const own = `call ${tool} on that desk's own Desk server`
  if (!SIBLING_DESK_TOOLS.includes(tool)) return `Read that file, or ${own}`
  return writer && desk.kind !== "crew" ? own[0].toUpperCase() + own.slice(1) : `Pass \`desk: "${desk.path}"\` in the same call, or ${own}`
}

/**
 * `error` from a card tool, or, when it says the card is missing, the same error (and code) saying where the card is or
 * which desks were looked on. `deskRoot` and `person` are the desk
 * the call was for, `writer` the member this session writes as. Never throws, and waits at most LOOK_MS.
 */
export async function withCardElsewhere(error, { tool, deskRoot, person = null, writer = null, input, env, find = findCard }) {
  const { track, slug } = input
  if (!NO_CARD.has(error?.code) || typeof track !== "string" || typeof slug !== "string") return error
  try {
    const { targets, skipped } = readDesks({ deskRoot, person, env })
    const looks = await Promise.all(targets.filter((desk) => !desk.current).map((desk) => look(desk, { track, slug, find })))
    const here = targets.find((desk) => desk.current)?.name ?? path.basename(deskRoot)
    const holders = looks.filter(({ card }) => card)
    const message = holders.length > 0
      ? holders.map(({ desk, card }) => {
        const file = path.join(desk.path, deskRelativePath(desk.path, card.file))
        return `${tool}: ${reach({ tool, desk, writer })}: this card is on the ${desk.name} desk, at ${file}${card.archived ? " (archived)" : ""}, not on the ${here} desk.`
      }).join(" ")
      : `${error.message.replace(/\.$/u, "")}. ${lookedOn({ here, looks, skipped: skipped.filter(({ desk }) => desk !== here) })}`
    return Object.assign(new Error(message), { code: error.code })
  } catch {
    return error
  }
}

function lookedOn({ here, looks, skipped }) {
  const read = [here, ...looks.filter(({ unread }) => !unread).map(({ desk }) => desk.name)]
  const unread = [
    ...looks.filter((entry) => entry.unread).map(({ desk }) => `${desk.name} (its folder could not be read in time)`),
    ...skipped.map(({ desk, reason }) => `${desk} (${reason.replace(/\.$/u, "")})`),
  ]
  return `Desk looked on: ${read.join(", ")}.${unread.length > 0 ? ` It could not look on: ${unread.join("; ")}.` : ""}`
}
