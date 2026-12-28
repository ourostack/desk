// A small per-machine index of cards with open or retained resources, so a cleanup reminder is not lost
// when the card is finished and archived (boot scans only live, unfinished cards).
//
// It lives in Desk's state directory, keyed by the desk root like the sync files: `cleanup/<root key>.json`, `{ schema_version, cards: [<card folder relative to the desk root>] }`, most recently recorded first.
// Resource writes, completion and archive keep the index current. Boot recomputes what is due from each card.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import * as path from "node:path"
import { lastStartRootKey, resolveDeskStateDir } from "../runtime/last-start.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { assertNotRealStateUnderTest } from "../runtime/test-state-guard.js"
import { openResources } from "./resources.js"

export const cleanupIndexPath = (deskRoot, env = process.env) => path.join(resolveDeskStateDir({ env }), "cleanup", `${lastStartRootKey(deskRoot)}.json`)

/** Track and task can each be archived independently. Use the same locations for reminders and writes. */
export function cleanupLocations(track, slug) {
  return [false, true].flatMap(archived_track => [false, true].map(archived_task => ({
    archived_track, archived_task,
    segments: [...(archived_track ? ["_archive"] : []), track, ...(archived_task ? ["_archive"] : []), slug, "task.md"],
  })))
}

export function cardFiles(deskRoot, rel) {
  const track = path.dirname(rel)
  return cleanupLocations(path.basename(track), path.basename(rel)).map(({ segments, ...location }) => ({
    ...location, file: path.join(deskRoot, path.dirname(track), ...segments),
  }))
}

const safe = (rel) => typeof rel === "string" && rel !== "" && !path.isAbsolute(rel) && !rel.split(/[\\/]/u).includes("..")

/** The indexed card folders, newest first; an unreadable or odd file reads as empty. Asynchronous, because desk_status reads it on the session's event loop. */
export async function readCleanupIndex(deskRoot, env = process.env) {
  try {
    const { cards } = JSON.parse(await readFile(cleanupIndexPath(deskRoot, env), "utf8"))
    return cards.filter(safe)
  } catch {
    return []
  }
}

const stillOpen = (deskRoot, rel) => cardFiles(deskRoot, rel).some(({ file }) => existsSync(file) && openResources(readFileSync(file, "utf8")).length > 0)
// relPath spells the index key with "/" even on Windows. A task and track archive share the live name.
const liveName = folder => folder.split("/").filter(segment => segment !== "_archive").join("/")

export function recordCleanupCard(deskRoot, folder, hasOpen, env) {
  const rel = liveName(folder)
  return updateCleanupIndex(deskRoot, env, () => (hasOpen || stillOpen(deskRoot, rel)) ? [rel] : [])
}

/** Retain the old key too if an unmoved namesake still needs it. A track move updates all its keys together. */
export function moveCleanupCards(deskRoot, from, to, env) {
  const source = liveName(from)
  const destination = liveName(to)
  if (source === destination) return {}
  return updateCleanupIndex(deskRoot, env, before => {
    const moving = before.filter(key => key === source || key.startsWith(`${source}/`))
    if (!moving.length) return null
    return moving.map(key => destination + key.slice(source.length)).filter(key => stillOpen(deskRoot, key))
  })
}

/** A failed reminder write should be visible, but the card itself has already been saved. */
function updateCleanupIndex(deskRoot, env, newest) {
  try {
    writeCleanupIndex(deskRoot, env, newest)
    return {}
  } catch (error) {
    return { cleanup_warning: `The card was saved but Desk could not update this machine's cleanup reminders (${error.code}). Check the state folder and repeat the resource update.` }
  }
}

function writeCleanupIndex(deskRoot, env, newest) {
  const file = cleanupIndexPath(deskRoot, env)
  assertNotRealStateUnderTest(path.dirname(path.dirname(file)))
  let before = []
  try {
    before = JSON.parse(readFileSync(file, "utf8")).cards.filter(safe)
  } catch {
    // No index yet, or one that cannot be read: start again from this card.
  }
  const first = newest(before)
  if (first === null) return
  const keep = new Set(first)
  for (const card of before) if (!keep.has(card) && stillOpen(deskRoot, card)) keep.add(card)
  const cards = [...keep]
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, cards })}\n`, { mode: 0o600 })
  renameWithRetry(temporary, file)
}
