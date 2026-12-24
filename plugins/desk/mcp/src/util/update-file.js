import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

import { renameWithRetry, retryBusy } from "./rename-retry.js"

// The folders a change waits in: `<file>.<uuid>.tmp` and `<file>.after-<hash>`. `desk-ignores.js` keeps both out of a desk's Git.
const LEFTOVER = /\.(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp|after-[0-9a-f]{32})$/u
const LEFTOVER_AGE_MS = 10 * 60 * 1000

/** What `run` returns, or `otherwise` when its file or folder is not there. */
function ifThere(run, otherwise) {
  try {
    return retryBusy(run)
  } catch (error) {
    if (error.code === "ENOENT") return otherwise
    throw error
  }
}

/** Reads the whole text, or null when the file is missing, with the same busy-file handling as the swap. */
export const readTextSync = (file) => ifThere(() => readFileSync(file, "utf8"), null)

/** Removes a folder that has nothing in it, and leaves one that does. */
function removeEmpty(folder) {
  try {
    rmdirSync(folder)
  } catch {
    // Another writer has filled it or removed it.
  }
}

/** Deletes what writers killed more than ten minutes ago left in `folder`. Entry names are never reused, so a live writer's change is never hit. */
function clearLeftovers(folder) {
  const old = (file) => Date.now() - lstatSync(file).mtimeMs > LEFTOVER_AGE_MS
  try {
    for (const name of readdirSync(folder)) {
      const waiting = path.join(folder, name)
      if (!LEFTOVER.test(name) || !old(waiting)) continue
      for (const entry of readdirSync(waiting)) if (old(path.join(waiting, entry))) unlinkSync(path.join(waiting, entry))
      removeEmpty(waiting)
    }
  } catch {
    // Another writer cleared it first, or it cannot be read: a later write tries again.
  }
}

// Windows refuses to replace a file while anyone has it open, and several sessions reading it keep it open in turn: about eleven seconds of tries.
const BUSY_FILE_ATTEMPTS = 60

/** Moves the change waiting in `next` into place while the file still says `seen`. */
function finish(next, file, seen, rename) {
  for (const name of ifThere(() => readdirSync(next), [])) {
    if (readTextSync(file) !== seen) continue
    try {
      renameWithRetry(path.join(next, name), file, { rename, attempts: BUSY_FILE_ATTEMPTS })
    } catch (error) {
      // Another writer moved it at the same moment: ENOENT, or EINVAL on macOS.
      if (existsSync(path.join(next, name))) throw error
    }
  }
}

const successor = (file, seen, durable) => `${file}.${durable ? "next" : "after"}-${createHash("sha256").update(seen ?? "").digest("hex").slice(0, 32)}`

/**
 * Puts `text` in the place of `seen`; false when another writer changed the file first. The change waits in a folder of its own, under a name
 * nobody uses twice, and renaming that folder to the one name the successor of `seen` has works for one writer only: a folder with something
 * in it cannot be replaced. Whoever finds it there moves it into place, so a writer that dies leaves nothing to wait for, and one that comes
 * back late finds nothing left to move. Yields the waiting file before anyone else can see it.
 */
function* swap(file, seen, text, mode, rename, durable) {
  const id = randomUUID()
  const mine = durable ? `${file}.stage-${id}` : `${file}.${id}.tmp`
  const next = successor(file, seen, durable)
  // Windows answers EPERM both for a folder that is there and for one a scanner holds open: only the second is worth another try.
  const claim = (from, to) => {
    try {
      rename(from, to)
    } catch (error) {
      throw existsSync(to) ? Object.assign(error, { code: "EEXIST" }) : error
    }
  }
  let claiming = false
  mkdirSync(mine)
  try {
    writeFileSync(path.join(mine, id), text, { flush: true, mode: ifThere(() => statSync(file).mode, mode) })
    yield path.join(mine, id)
    claiming = true
    renameWithRetry(mine, next, { rename: claim })
  } catch (error) {
    ifThere(() => unlinkSync(path.join(mine, id)))
    removeEmpty(mine)
    // Only the claim can find the place taken: the same code from anything before it is that step's own failure.
    if (!claiming || (error.code !== "EEXIST" && error.code !== "ENOTEMPTY")) throw error
    finish(next, file, seen, rename)
    removeEmpty(next)
    return false
  }
  finish(next, file, seen, rename)
  // Taking the change back works only while nobody has moved it into place.
  const landed = ifThere(() => {
    unlinkSync(path.join(next, id))
    return false
  }, true)
  removeEmpty(next)
  return landed
}

/**
 * Changes a small text file that other processes change too, keeping everybody's changes and never waiting on anyone. `change(text)` gets
 * the text as it is now (null when there is no file) and returns the new text, or null when there is nothing to do; it runs again when another
 * writer got in first, so it must only compute. Returns the text written, or null.
 *
 * After writing, the file is read again and the change made again unless it is there, so `change` must leave a text that already holds it
 * alone. `newestWins` is for a record that a later write is meant to replace: it is not made again over what came after it.
 * Such a change that slept past ten minutes and is not there on waking throws `change_expired`.
 * `durable` is for a shared queue with unique revisions: help a claimed successor even on a read, and never collect its
 * stages by age. Machines need not agree on the time. Only retire abandoned stages offline, with all writers stopped.
 *
 * A symlink stays one, unless it leads nowhere, and a file keeps its permissions; a new file gets `mode`. `rename` is for tests.
 */
export function updateFileSync(target, change, options) {
  const steps = changes(target, change, options)
  let step
  do step = steps.next()
  while (!step.done)
  return step.value
}

/** `updateFileSync` for a file that needs more than a mode: `await protect(waiting)` runs on each new file before it is put in place, so nobody meets it unprotected. */
export async function updateFile(target, change, { protect, ...options }) {
  const steps = changes(target, change, options)
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    try {
      await protect(step.value)
    } catch (error) {
      // The change is taken back, and the error thrown on.
      steps.throw(error)
    }
  }
}

function* changes(target, change, { mode = 0o600, newestWins = false, rename = renameSync, durable = false } = {}) {
  if (!durable) clearLeftovers(path.dirname(target))
  let landed = null
  let began
  for (;;) {
    const file = ifThere(() => lstatSync(target).isSymbolicLink(), false) ? ifThere(() => realpathSync(target), target) : target
    const seen = readTextSync(file)
    if (durable) {
      const next = successor(file, seen, true)
      if (existsSync(next)) {
        finish(next, file, seen, rename)
        removeEmpty(next)
        if (readTextSync(file) !== seen) continue
      }
    }
    if (landed !== null && seen === landed) return landed
    if (landed !== null && newestWins) {
      // After a sleep this long (a closed laptop), another writer may have cleared the change as a leftover: nobody can tell it from one replaced since.
      if (!durable && Date.now() - began > LEFTOVER_AGE_MS) throw Object.assign(new Error(`Run it again: this change to ${path.basename(target)} waited over ten minutes and may be lost`), { code: "change_expired" })
      return landed
    }
    const text = change(seen)
    if (text === null || text === seen) return landed ?? text
    began = Date.now()
    if (yield* swap(file, seen, text, mode, rename, durable)) landed = text
  }
}
