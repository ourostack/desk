// The lock Desk holds on a checkout's index while it moves the checkout, and what clears it once that Desk is dead.
// Sync takes it (`runtime/deliver.js`); a save that meets a dead one clears it too (`util/git-stage.js`).

import { existsSync, linkSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { uptime } from "node:os"

import { processIsAlive } from "../readiness/leftovers.js"
import { removeWithRetry } from "./remove-retry.js"
import { renameWithRetry } from "./rename-retry.js"

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
// Five times the longest a checkout's Git call may run.
const GIT_STILL_WRITING_MS = 600_000

// Git removes its own lock when it is stopped. Desk holds this one across several
// Git calls, so a Desk that dies would leave it to refuse every later save here.
// The lock therefore says which process holds it and what it is doing, and the
// prepared index is a separate file.
const DESK_LOCK = /^Desk process ([1-9]\d*) is (moving|repairing) this checkout to ([0-9a-f]{40}(?:[0-9a-f]{24})?)\. Its prepared index is index\.desk-\1\.\n(?:Branch: (\S+)\n)?$/u

export function deskLock(index) {
  try {
    const [text, pid, kind, target, branch] = DESK_LOCK.exec(readFileSync(`${index}.lock`, "utf8")) ?? []
    return text ? { text, pid: Number(pid), kind, target, branch, prepared: `${index}.desk-${pid}`, at: lstatSync(`${index}.lock`).mtimeMs } : null
  } catch {
    return null
  }
}

// Keep the original target and branch on the first two lines. A resumed move
// that stops partway can leave some paths at each later target, one per line.
export const unfinishedFile = index => `${index}.desk-unfinished`

export function readMove(index) {
  const file = unfinishedFile(index)
  let text
  try { text = readFileSync(file, "utf8") } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  const [first, branch, ...later] = text.trim().split("\n")
  return { file, text, branch, targets: [first, ...later].filter(id => OBJECT_ID.test(id)) }
}

export function writeMove(file, text) {
  const written = `${file}-${process.pid}`
  try {
    writeFileSync(written, text)
    renameWithRetry(written, file)
  } catch (error) {
    removeWithRetry(written, { force: true })
    throw error
  }
}

export function recordUnfinished(index, { target, branch }) {
  const file = unfinishedFile(index)
  // A legacy note has only the first target, without a branch.
  const previous = readMove(index)
  const targets = new Set(previous && (!previous.branch || previous.branch === branch) ? previous.targets : [])
  targets.add(target)
  const [first, ...later] = targets
  const text = branch ? [first, branch, ...later, ""].join("\n") : `${target}\n`
  writeMove(file, text)
  return { file, text, previous }
}

function bootedAt() {
  try { return Date.now() - uptime() * 1000 } catch { return 0 }
}

// Before a repair moves the branch, and at any point of an ordinary move, the index
// in place is the right one and files already written match what is coming in. Once a
// repair's branch did move, its prepared index is the right one, and nobody could
// change the old one under the lock, so finish installing it.
export function clearDeadLock(git, index) {
  const lock = `${index}.lock`
  if (!existsSync(lock)) return
  const held = deskLock(index)
  if (!held) return
  const started = bootedAt()
  // After a restart another process can have the same ID.
  if (held.at > started && processIsAlive(held.pid)) return
  // Its Git call can outlive it and still be writing files.
  const writing = lstatSync(`${held.prepared}.lock`, { throwIfNoEntry: false })
  if (writing && writing.mtimeMs > started && Date.now() - writing.mtimeMs < GIT_STILL_WRITING_MS) return
  const reached = held.kind === "repairing" ? git(["merge-base", "--is-ancestor", held.target, "HEAD"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status : 1
  if (reached !== 0 && reached !== 1) return
  // Take the lock away in one step. If another session had already replaced it, give that one back.
  const taken = `${index}.desk-${process.pid}-dead`
  try {
    if (deskLock(index)?.text !== held.text) return
    if (reached === 1) recordUnfinished(index, held)
    else if (existsSync(held.prepared)) renameWithRetry(held.prepared, index)
    renameWithRetry(lock, taken)
    if (readFileSync(taken, "utf8") !== held.text) linkSync(taken, lock)
    else for (const file of [`${held.prepared}.lock`, `${held.prepared}-before`, held.prepared]) removeWithRetry(file, { force: true })
    removeWithRetry(taken, { force: true })
  } catch { /* Another session cleared it first. */ }
}
