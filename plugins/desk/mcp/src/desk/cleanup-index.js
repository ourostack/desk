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

// Finishing a card can be the first local write since an older Desk dropped a retained row from the index.
export function indexCleanup(deskRoot, folder, body, env, { resourceWrite = false } = {}) {
  const open = openResources(body).length > 0
  if (!open && !resourceWrite) return {}
  try {
    recordCleanupCard(deskRoot, folder, open, env)
    return {}
  } catch (error) {
    return { cleanup_warning: `The card was saved but Desk could not update this machine's cleanup reminders (${error.code}). Check the state folder and repeat the resource update.` }
  }
}

/** Record that the card at `rel` was just written: it goes first when it has an open row, and only a card with no open row left, or gone, is dropped: a card with an open row is never dropped. */
export function recordCleanupCard(deskRoot, folder, hasOpen, env) {
  // An archived card is listed by its live folder name, as the lookup in `cardFiles` expects.
  // `folder` is spelled with `/` on every platform (relPath), so `rel` keeps that spelling: a `\` spelling of the same card would be listed twice on Windows.
  const rel = folder.split("/").filter(segment => segment !== "_archive").join("/")
  const file = cleanupIndexPath(deskRoot, env)
  assertNotRealStateUnderTest(path.dirname(path.dirname(file)))
  let before = []
  try {
    before = JSON.parse(readFileSync(file, "utf8")).cards.filter(safe)
  } catch {
    // No index yet, or one that cannot be read: start again from this card.
  }
  // Closing this card cannot settle a different generation of the same name.
  const keep = hasOpen || stillOpen(deskRoot, rel)
  const cards = [...(keep ? [rel] : []), ...before.filter((card) => card !== rel && stillOpen(deskRoot, card))]
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, cards })}\n`, { mode: 0o600 })
  renameWithRetry(temporary, file)
}
