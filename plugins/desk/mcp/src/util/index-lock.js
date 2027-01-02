// The lock Desk holds on a checkout's index while it moves the checkout or stages an archive, and what clears it once that Desk is dead.
// Sync (`runtime/deliver.js`) and archives (`tools/archive-state.js`) take it; a save that meets a dead one clears it too (`util/git-stage.js`).

import { closeSync, constants, copyFileSync, existsSync, ftruncateSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { uptime } from "node:os"
import * as path from "node:path"

import { processIsAlive } from "../readiness/leftovers.js"
import { removeWithRetry } from "./remove-retry.js"
import { renameWithRetry, retryBusy } from "./rename-retry.js"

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

// Two locks of one Desk can have the same text, and then only their times tell them apart.
const madeAt = file => lstatSync(file, { bigint: true }).mtimeNs

export function deskLock(index) {
  try {
    const [text, pid, kind = "archiving", target, branch] = DESK_LOCK.exec(readFileSync(`${index}.lock`, "utf8")) ?? []
    return text ? { text, pid: Number(pid), kind, target, branch, prepared: `${index}.desk-${pid}`, at: lstatSync(`${index}.lock`).mtimeMs, made: madeAt(`${index}.lock`) } : null
  } catch {
    return null
  }
}

// Windows gives a process's number to another one within milliseconds of its end, so there a running process with the number in a lock doesn't have to
// be the Desk that made it (#4966). So on Windows that Desk also keeps a file beside the lock open, in a way that lets nobody else open it, and Windows
// closes it the moment the Desk ends. Once somebody can read that file, the Desk has ended, whoever has its number. The file's name has the lock's own
// ID on the disk, which NTFS gives to no later file, and it holds the lock's text until the Desk has given the lock back or leaves it in place on purpose.
// Only the number decides where there is no such file: for an older Desk's lock, for one a sync leaves in place while it can't tell whether the branch moved (`releaseHolder`), on a network disk, which can close a running Desk's file, and on a
// disk without hard links or file IDs, where the file couldn't be named before the lock is there, and when the file couldn't be made or written.
const WINDOWS = process.platform === "win32"
// libuv's UV_FS_O_EXLOCK, which Node passes on but doesn't name: nobody else can open the file meanwhile.
const OPEN_ALONE = 0x10000000
const HOLDER = ".desk-holder-"
const holders = new Map()

/* istanbul ignore next -- coverage is measured on Linux */
function holderFile(index, lock) {
  const { ino } = lstatSync(lock, { bigint: true })
  // 0 and all ones are what a disk says that has no ID to give.
  return ino === 0n || BigInt.asUintN(64, ino + 1n) === 0n ? null : `${index}${HOLDER}${ino}`
}

/* istanbul ignore next -- coverage is measured on Linux */
function openHolder(index, claim, text) {
  if (!WINDOWS) return null
  let holder = null
  try {
    const file = holderFile(index, claim)
    if (file === null || realpathSync.native(path.dirname(index)).startsWith("\\\\")) return null
    holder = { file, descriptor: retryBusy(() => openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | OPEN_ALONE, 0o666)) }
    writeSync(holder.descriptor, text)
    return holder
  } catch {
    closeHolder(holder)
    return null
  }
}

/* istanbul ignore next -- coverage is measured on Linux */
function closeHolder(holder) {
  if (!holder) return
  // Without its text it says nothing, should it stay. If that can't be done, the file stays open, and Windows closes it when this Desk ends.
  try {
    ftruncateSync(holder.descriptor)
    closeSync(holder.descriptor)
    rmSync(holder.file, { force: true })
  } catch { /* It stays while something has it open, and the next Desk to take the lock removes it. */ }
}

// Only for a Desk that has the lock: a holder file nobody keeps open is then left over from an earlier one.
/* istanbul ignore next -- coverage is measured on Linux */
function removeOldHolders(index, own) {
  if (!WINDOWS) return
  try {
    for (const name of readdirSync(path.dirname(index))) {
      const file = path.join(path.dirname(index), name)
      if (name.startsWith(`${path.basename(index)}${HOLDER}`) && file !== own?.file) try { rmSync(file, { force: true }) } catch { /* Another Desk has it open. */ }
    }
  } catch { /* They hold nothing back. */ }
}

// Whether the file of the Desk that made this lock shows that it has ended. False when it is open, or when there is none.
/* istanbul ignore next -- coverage is measured on Linux */
function holderEnded(index, { text }) {
  if (!WINDOWS) return false
  try { return readFileSync(holderFile(index, `${index}.lock`), "utf8") === text } catch { return false }
}

/**
 * Takes `index`'s lock for this process: "locked", "held" when another writer has it, or the error that refused it.
 * `doing` is one of the phrases DESK_LOCK reads. The holder prepares the new index at `index.desk-<pid>`, and lets go with `unlockIndex`.
 */
export function lockIndex(index, doing, more = "") {
  const claim = `${index}.desk-${process.pid}-claim`
  let holder = null
  // A lock somebody took away while this Desk kept it has left its file open.
  if (holders.has(index) && !existsSync(`${index}.lock`)) releaseHolder(index)
  // Said at once, so that whoever waits for the lock can look often, and nothing is written into a lock that is there: a claim that a stopped Desk with this number left is a second name of it.
  /* istanbul ignore next -- coverage is measured on Linux */
  if (WINDOWS && existsSync(`${index}.lock`)) return "held"
  try {
    const text = `Desk process ${process.pid} is ${doing}. Its prepared index is index.desk-${process.pid}.\n${more}`
    // Writing over one that a stopped Desk with this number left would keep its ID, and with it the name of that Desk's file.
    /* istanbul ignore next -- coverage is measured on Linux */
    if (WINDOWS) removeWithRetry(claim, { force: true })
    writeFileSync(claim, text)
    holder = openHolder(index, claim, text)
    try {
      // A link appears with its text, so a lock never exists without its owner.
      linkSync(claim, `${index}.lock`)
    } catch (error) {
      if (error.code === "EEXIST") return "held"
      // Some disks have no links.
      closeHolder(holder)
      holder = null
      writeFileSync(`${index}.lock`, text, { flag: "wx" })
    }
    removeOldHolders(index, holder)
    holders.set(index, holder)
    holder = null
    return "locked"
  } catch (error) {
    return error.code === "EEXIST" ? "held" : error
  } finally {
    closeHolder(holder)
    try { removeWithRetry(claim, { force: true }) } catch { /* A folder nobody can write holds no claim. */ }
  }
}

/** Lets go of the file beside a lock that stays, as after an update whose index couldn't be verified. From then on only the number in the lock says whether its Desk runs. */
export function releaseHolder(index) {
  closeHolder(holders.get(index))
  holders.delete(index)
}

/** Gives back the lock this process took with `lockIndex`. When the lock can't be removed that is thrown, and the file beside it stays open, so that the lock can still be told from a running Desk's once this one has ended. */
export function unlockIndex(index) {
  removeWithRetry(`${index}.lock`, { force: true })
  releaseHolder(index)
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
// Each `From: <commit> <target>` is where the branch still was when a dead repair's lock was cleared, and where that repair was going.
// It becomes `Landed:` once the branch is seen to have got there. Its files are then settled, so its target says nothing about
// what is on disk any more, and only its index may still need finishing.
// `Written: <ms>` is a time by which Desk had stopped writing files here. A file changed since then is somebody's own, even where it
// holds just what Desk wrote. An update takes it off before it writes, and `Kept: <inode>:<change time> <path>` remembers whose
// file that was. `Already: <path>` is a file that held just what an update brings in before the update started, so nothing undoes it.
export const unfinishedFile = index => `${index}.desk-unfinished`

export function readMove(index) {
  const file = unfinishedFile(index)
  let text
  try { text = readFileSync(file, "utf8") } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  const [first, branch, ...later] = text.trim().split("\n")
  const repairs = later.filter(line => /^(?:From|Landed): /u.test(line)).map(line => {
    const [kind, from, to] = line.split(" ")
    return { from, to, landed: kind === "Landed:" }
  })
  const time = later.find(line => line.startsWith("Written: "))
  const written = time && Number(time.slice("Written: ".length))
  const kept = new Map(later.filter(line => line.startsWith("Kept: ")).map(line => {
    const [, id] = line.split(" ", 2)
    return [JSON.parse(line.slice(`Kept: ${id} `.length)), id]
  }))
  const already = new Set(later.filter(line => line.startsWith("Already: ")).map(line => JSON.parse(line.slice("Already: ".length))))
  const settled = new Set(repairs.filter(({ landed }) => landed).flatMap(({ from, to }) => [from, to]))
  return { file, text, branch, repairs, written, kept, already, targets: [first, ...later].filter(id => OBJECT_ID.test(id) && !settled.has(id)) }
}

/**
 * The text of a note. Its first line is always a commit. With no target left that is where a landed repair started: an older
 * version of Desk judges files on disk by that line, and the checkout holds this commit already.
 */
export function moveText({ branch, targets, repairs, written, kept = new Map(), already = new Set() }) {
  const ids = [...targets]
  const [first, ...later] = ids.length ? ids : [repairs[0].from]
  const lines = repairs.map(({ from, to, landed }) => `${landed ? "Landed" : "From"}: ${from} ${to}`)
  // They only matter while a target can still tell which files Desk wrote.
  const files = ids.length ? [...(written ? [`Written: ${written}`] : []), ...[...kept].map(([file, id]) => `Kept: ${id} ${JSON.stringify(file)}`), ...[...already].map(file => `Already: ${JSON.stringify(file)}`)] : []
  return [first, branch, ...later, ...new Set(lines), ...files, ""].join("\n")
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

/** A time no file already written can be later than: file times are finer than this clock. */
export const writtenBy = () => Date.now() + 1

/** Puts `target` on the note. `written` is when Desk had stopped writing files; without it, it may write from now on.
 * `already` replaces the files the note lists as there before Desk wrote any. */
export function recordUnfinished(index, { target, branch, from, written, already }) {
  const file = unfinishedFile(index)
  // A legacy note has only the first target, without a branch.
  const previous = readMove(index)
  const same = previous && (!previous.branch || previous.branch === branch) ? previous : { targets: [], repairs: [] }
  const targets = new Set(same.targets)
  const repairs = [...same.repairs, ...(from ? [{ from, to: target }] : [])]
  targets.add(target)
  const text = branch ? moveText({ branch, targets, repairs, written, kept: same.kept, already: already ? new Set(already) : same.already }) : `${target}\n`
  writeMove(file, text)
  return { file, text, previous }
}

export function bootedAt() {
  try { return Date.now() - uptime() * 1000 } catch { return 0 }
}

/** Whether the Desk that made this lock is still running, as far as this machine can tell. */
export const holderRuns = (index, held) => processIsAlive(held.pid) && !holderEnded(index, held)

/* istanbul ignore next -- coverage is measured on Linux */
const numberIsReused = held => WINDOWS && processIsAlive(held.pid)

/* istanbul ignore next -- coverage is measured on Linux */
function removeLeftovers(index, taken, reused, removePrepared) {
  if (!reused) removePrepared()
  // A running Desk's own has another name, and is open.
  if (WINDOWS) try { rmSync(holderFile(index, taken), { force: true }) } catch { /* The next Desk to take the lock removes it. */ }
}

// After a restart another process can have the same ID.
const holderIsAlive = (index, held) => held.at > bootedAt() && holderRuns(index, held)

// A dead Desk's Git call can outlive it and still be writing files. When to stop waiting for it, or null when nothing is.
function writingUntil(held) {
  const writing = lstatSync(`${held.prepared}.lock`, { throwIfNoEntry: false })
  const until = writing && writing.mtimeMs > bootedAt() ? writing.mtimeMs + GIT_STILL_WRITING_MS : 0
  return until > Date.now() ? until : null
}

/** When a dead Desk's lock on `index` can be cleared, in ms, if its Git may still be writing. Null for any other lock, or none. */
export function deadLockClearsAt(index) {
  const held = deskLock(index)
  return held && !holderIsAlive(index, held) ? writingUntil(held) : null
}

function age(ms) {
  const minutes = Math.floor(ms / 60_000)
  const [count, unit] = minutes < 1 ? [Math.max(0, Math.floor(ms / 1000)), "second"] : minutes < 120 ? [minutes, "minute"] : minutes < 2880 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"]
  return `${count} ${unit}${count === 1 ? "" : "s"}`
}

const LEFT_ALONE = "It names no process, so Desk left it alone."

/** Whether a failure's text carries `unownedLockAdvice`. */
export const namesUnownedLock = (text) => String(text).includes(LEFT_ALONE)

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
// change the old one under the lock, so finish installing it. The dead repair's Git
// can still move the branch after this looks, so the note says where the branch was.
export function clearDeadLock(git, index) {
  const lock = `${index}.lock`
  if (!existsSync(lock)) return
  const held = deskLock(index)
  if (!held || holderIsAlive(index, held) || writingUntil(held)) return
  const from = held.kind === "repairing" ? git(["rev-parse", "HEAD"]).stdout?.trim() : null
  const reached = from === null ? 1 : from && git(["merge-base", "--is-ancestor", held.target, "HEAD"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status
  if (reached !== 0 && reached !== 1) return
  const claim = `${held.prepared}-clearing`
  if (!claimClearing(claim)) return
  // Take the lock away in one step. If another session had already replaced it, give that one back.
  const taken = `${index}.desk-${process.pid}-dead`
  try {
    const same = now => now?.text === held.text && now.made === held.made
    if (!same(deskLock(index))) return
    // An archive never moved the checkout, and the index in place is whole on either side of its rename.
    if (held.kind !== "archiving") {
      // The time is off the note while files are written, except by an older version of Desk that was repairing.
      const written = held.kind === "moving" ? readMove(index)?.written : undefined
      if (reached === 1) recordUnfinished(index, { ...held, from, written })
      else if (existsSync(held.prepared)) renameWithRetry(held.prepared, index)
    }
    const removePrepared = () => {
      for (const file of [`${held.prepared}.lock`, `${held.prepared}-before`, held.prepared]) removeWithRetry(file, { force: true })
    }
    // On Windows a running Desk can have the dead one's number. Once the lock is free it prepares its own index under that name, so the old one goes first.
    const reused = numberIsReused(held)
    /* istanbul ignore next -- coverage is measured on Linux */
    if (reused) {
      if (!same(deskLock(index))) return
      try { removePrepared() } catch { /* The lock goes all the same. */ }
    }
    renameWithRetry(lock, taken)
    if (!same({ text: readFileSync(taken, "utf8"), made: madeAt(taken) })) linkSync(taken, lock)
    else removeLeftovers(index, taken, reused, removePrepared)
    removeWithRetry(taken, { force: true })
  } catch { /* Another session cleared it first. */ } finally {
    try { removeWithRetry(claim, { force: true }) } catch { /* It lapses on its own. */ }
  }
}
