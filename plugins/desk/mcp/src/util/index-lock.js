// The lock Desk holds on a checkout's index while it moves the checkout or stages an archive, and what clears it once that Desk is dead.
// Sync (`runtime/deliver.js`) and archives (`tools/archive-state.js`) take it; a save that meets a dead one clears it too (`util/git-stage.js`).

import { copyFileSync, existsSync, linkSync, lstatSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { uptime } from "node:os"

import { processIsAlive } from "../readiness/leftovers.js"
import { removeWithRetry } from "./remove-retry.js"
import { renameWithRetry } from "./rename-retry.js"

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
// Five times the longest a checkout's Git call may run.
const GIT_STILL_WRITING_MS = 600_000
// Clearing takes milliseconds, so an older claim belongs to a process that died while clearing.
const CLEARING_MS = 60_000

// Git removes its own lock when it is stopped. Desk holds this one across several
// Git calls, so a Desk that dies would leave it to refuse every later save here.
// The lock therefore says which process holds it and what it is doing, and the
// prepared index is a separate file.
const DESK_LOCK = /^Desk process ([1-9]\d*) is (?:(moving|repairing) this checkout to ([0-9a-f]{40}(?:[0-9a-f]{24})?)|archiving in this checkout)\. Its prepared index is index\.desk-\1\.\n(?:Branch: (\S+)\n)?$/u

export function deskLock(index) {
  try {
    const [text, pid, kind = "archiving", target, branch] = DESK_LOCK.exec(readFileSync(`${index}.lock`, "utf8")) ?? []
    return text ? { text, pid: Number(pid), kind, target, branch, prepared: `${index}.desk-${pid}`, at: lstatSync(`${index}.lock`).mtimeMs } : null
  } catch {
    return null
  }
}

/**
 * Takes `index`'s lock for this process: "locked", "held" when another writer has it, or the error that refused it.
 * `doing` is one of the phrases DESK_LOCK reads. The holder prepares the new index at `index.desk-<pid>`.
 */
export function lockIndex(index, doing, more = "") {
  const claim = `${index}.desk-${process.pid}-claim`
  try {
    const text = `Desk process ${process.pid} is ${doing}. Its prepared index is index.desk-${process.pid}.\n${more}`
    writeFileSync(claim, text)
    try {
      // A link appears with its text, so a lock never exists without its owner.
      linkSync(claim, `${index}.lock`)
    } catch (error) {
      if (error.code === "EEXIST") return "held"
      // Some disks have no links.
      writeFileSync(`${index}.lock`, text, { flag: "wx" })
    }
    return "locked"
  } catch (error) {
    return error.code === "EEXIST" ? "held" : error
  } finally {
    try { removeWithRetry(claim, { force: true }) } catch { /* A folder nobody can write holds no claim. */ }
  }
}

// Git compares a file's time with the index's to decide whether an edit in the same
// second needs its content read. A copy with a newer time would hide that edit, and
// the move would overwrite it. Whole seconds, rounded down, only add checks.
export function copyIndex(from, to, flags) {
  copyFileSync(from, to, flags)
  const seconds = Math.floor(lstatSync(from).mtimeMs / 1000)
  utimesSync(to, seconds, seconds)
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

export function bootedAt() {
  try { return Date.now() - uptime() * 1000 } catch { return 0 }
}

// After a restart another process can have the same ID.
const holderIsAlive = held => held.at > bootedAt() && processIsAlive(held.pid)

// A dead Desk's Git call can outlive it and still be writing files. When to stop waiting for it, or null when nothing is.
function writingUntil(held) {
  const writing = lstatSync(`${held.prepared}.lock`, { throwIfNoEntry: false })
  const until = writing && writing.mtimeMs > bootedAt() ? writing.mtimeMs + GIT_STILL_WRITING_MS : 0
  return until > Date.now() ? until : null
}

/** When a dead Desk's lock on `index` can be cleared, in ms, if its Git may still be writing. Null for any other lock, or none. */
export function deadLockClearsAt(index) {
  const held = deskLock(index)
  return held && !holderIsAlive(held) ? writingUntil(held) : null
}

function age(ms) {
  const minutes = Math.floor(ms / 60_000)
  const [count, unit] = minutes < 1 ? [Math.max(0, Math.floor(ms / 1000)), "second"] : minutes < 120 ? [minutes, "minute"] : minutes < 2880 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"]
  return `${count} ${unit}${count === 1 ? "" : "s"}`
}

const LEFT_ALONE = "It names no process, so Desk left it alone."

const DESK_IS_WORKING = "That process is still running, so Desk left the lock alone."
const LOCK_IS_GONE = "The index lock that refused this is gone now."

/** Whether a failure's text carries `indexLockAdvice`: the index was locked, so nothing was committed and the change is only on disk. */
export const namesIndexLock = (text) => [LEFT_ALONE, DESK_IS_WORKING, LOCK_IS_GONE].some((words) => String(text).includes(words))

/**
 * What to tell the caller whose Git was refused because `index` was locked: what holds the lock, or that it has gone since. Null for the lock of a Desk
 * that has died, which the next save clears, and when there is no lock and `refused` says this one wasn't what stopped Git.
 */
export function indexLockAdvice(index, refused) {
  const lock = `${index}.lock`
  const held = deskLock(index)
  if (held === null) return unownedLockAdvice(index) ?? (refused && !existsSync(lock) ? LOCK_IS_GONE : null)
  if (!holderIsAlive(held)) return null
  // A killed repair is recorded only in its lock, so without the file no Desk can finish it. A move has its own record.
  const reused = held.kind === "moving"
    ? "if it is anything else, that number was reused, so move the file out of the .git folder"
    : "if it is anything else, that number was reused, so leave the file there too, because Desk needs it to finish the repair, and report it: the next save clears it once that process has ended"
  return `Desk process ${held.pid} is ${held.kind === "moving" ? "updating" : "repairing"} this checkout and holds '${lock}', taken at ${new Date(held.at).toISOString()}. ${DESK_IS_WORKING} It removes the lock itself when it finishes, usually within seconds. If the lock is still there after ten minutes, look up the command process ${held.pid} was started with: if it is Desk's, leave the file there and report it, and ${reused}.`
}

/**
 * What to tell the caller about an `index.lock` that names no Desk, or null for one that does, or none. Git writes no owner in its lock. That no process
 * here holds it can't show it is left over either: another computer or container on the same disk can, and so can anyone who made the file to hold the
 * checkout. So Desk never clears it (#4101). The check lists every running Git by its folder, because `git commit` closes the lock while its hook or
 * editor runs, and nothing then has the file open.
 */
export function unownedLockAdvice(index, platform = process.platform) {
  const lock = `${index}.lock`
  let found
  try { found = lstatSync(lock, { throwIfNoEntry: false }) } catch { return null }
  if (found === undefined || deskLock(index) !== null) return null
  const what = found.size === 0 ? "an empty file" : `a file of ${found.size} bytes`
  const waiting = found.size === 0 ? "" : " It isn't empty, so it may belong to a commit that is waiting for a hook or an editor."
  const look = platform === "win32"
    ? "run powershell -NoProfile -Command \"Get-Process git -ErrorAction SilentlyContinue\", which lists the running Gits. If it lists none"
    : "run lsof -a -c git -d cwd, which lists your running Gits and the folder each works in. If it ran and none is in this checkout"
  return `The index is locked by '${lock}', ${what} last changed ${age(Date.now() - found.mtimeMs)} ago, at ${found.mtime.toISOString()}. ${LEFT_ALONE}${waiting} A Git that is still working removes it by itself, so look again in a minute. If it is still there, ${look}, and no other app, user, container or computer is using this checkout, a stopped Git left it: move that file out of the .git folder.`
}

// Only the one process that claims a dead lock may take it away, so a lock taken right after it is never mistaken for it.
function claimClearing(claim) {
  try {
    const other = lstatSync(claim, { throwIfNoEntry: false })
    if (other && Date.now() - other.mtimeMs > CLEARING_MS) removeWithRetry(claim, { force: true })
    writeFileSync(claim, "", { flag: "wx" })
    return true
  } catch {
    return false
  }
}

// Before a repair moves the branch, and at any point of an ordinary move, the index
// in place is the right one and files already written match what is coming in. Once a
// repair's branch did move, its prepared index is the right one, and nobody could
// change the old one under the lock, so finish installing it.
export function clearDeadLock(git, index) {
  const lock = `${index}.lock`
  if (!existsSync(lock)) return
  const held = deskLock(index)
  if (!held || holderIsAlive(held) || writingUntil(held)) return
  const reached = held.kind === "repairing" ? git(["merge-base", "--is-ancestor", held.target, "HEAD"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status : 1
  if (reached !== 0 && reached !== 1) return
  const claim = `${held.prepared}-clearing`
  if (!claimClearing(claim)) return
  // Take the lock away in one step. If another session had already replaced it, give that one back.
  const taken = `${index}.desk-${process.pid}-dead`
  try {
    if (deskLock(index)?.text !== held.text) return
    // An archive never moved the checkout, and the index in place is whole on either side of its rename.
    if (held.kind !== "archiving") {
      if (reached === 1) recordUnfinished(index, held)
      else if (existsSync(held.prepared)) renameWithRetry(held.prepared, index)
    }
    renameWithRetry(lock, taken)
    if (readFileSync(taken, "utf8") !== held.text) linkSync(taken, lock)
    else for (const file of [`${held.prepared}.lock`, `${held.prepared}-before`, held.prepared]) removeWithRetry(file, { force: true })
    removeWithRetry(taken, { force: true })
  } catch { /* Another session cleared it first. */ } finally {
    try { removeWithRetry(claim, { force: true }) } catch { /* It lapses on its own. */ }
  }
}
