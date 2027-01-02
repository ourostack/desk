// The lock Desk holds on a branch while it moves it, and what clears it once that Desk is dead (#4088).
// Git's own branch lock names nobody and is empty at first, so one that a killed Git left can never be told from a live one.
// Desk's lock is a hard link to a record named after the process holding it: the two are one file, which no other writer can make.

import { execFileSync } from "node:child_process"
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import * as path from "node:path"

import { removeWithRetry } from "./remove-retry.js"
import { renameWithRetry } from "./rename-retry.js"

const RECORD = /^([1-9]\d*)-([0-9a-f]{16})-([0-9a-f]{40})-[0-9a-f-]{36}$/u

// Which running system this is, so that a process ID is only ever looked up on the one that gave it out. A computer's name won't do: two can share one,
// and so can their copies. After a restart it is another system, except on Windows, where a dead process's reused ID then only keeps the lock longer.
const SYSTEMS = {
  linux: ({ read, link }) => `${read("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${link("/proc/self/ns/pid")}`,
  darwin: ({ run }) => run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]).trim(),
  win32: ({ run }) => {
    const guid = /REG_SZ\s+(\S+)/u.exec(run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]))
    return guid && `${hostname()} ${guid[1]}`
  },
}
const ask = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })

/** A short name for the running system, or null when it can't be told. */
export function runningSystem({ platform = process.platform, read = readFileSync, link = readlinkSync, run = ask } = {}) {
  try {
    const system = SYSTEMS[platform]({ read, link, run })
    return system ? createHash("sha256").update(system).digest("hex").slice(0, 16) : null
  } catch {
    return null
  }
}
let known
const here = () => (known ??= runningSystem())

const recordsIn = (commonDir) => path.join(commonDir, "desk-branch-locks")
const newRecord = (commonDir, commit) => path.join(recordsIn(commonDir), `${process.pid}-${here()}-${commit}-${randomUUID()}`)
const fileAt = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const isSameFile = (a, b) => a !== undefined && b !== undefined && a.isFile() && b.isFile() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
// Only for this copy of the module: a worker thread that moved branches would need to share it, and none does.
const inUse = new Set()

function processEnded(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === "ESRCH"
  }
}

/** The process on this system that made `record`, or null for a record from elsewhere. `ended` once that process can no longer be using it. */
function ownerOf(record) {
  const [, pid, system, commit] = RECORD.exec(path.basename(record)) ?? []
  if (pid === undefined || system !== here()) return null
  const ended = Number(pid) === process.pid ? !inUse.has(record) : processEnded(Number(pid))
  return { pid: Number(pid), commit, ended }
}

const recordOf = (commonDir, lock) => {
  const found = fileAt(lock)
  return found && readdirSync(recordsIn(commonDir)).map((name) => path.join(recordsIn(commonDir), name)).find((file) => isSameFile(fileAt(file), found))
}

/** The ID of the running process that holds `lock` for Desk, or null when that isn't known. */
export function branchLockHolder(commonDir, lock) {
  try {
    const owner = ownerOf(recordOf(commonDir, lock))
    return owner.ended ? null : owner.pid
  } catch {
    return null
  }
}

function removeLockIf(lock, stillOurs) {
  // A refusal to unlink can outlast this lock; verify ownership again on every attempt.
  removeWithRetry(lock, { force: true, remove: (target, options) => {
    if (stillOurs()) rmSync(target, options)
  } })
}

function unchangedLock(lock, record, commit) {
  const found = fileAt(record)
  if (!found?.isFile() || readFileSync(record, "utf8") !== `${commit}\n`) return false
  const current = fileAt(lock)
  return isSameFile(found, current) && found.size === current.size && found.mtimeNs === current.mtimeNs && found.ctimeNs === current.ctimeNs
}

function clearDeadBranchLock(commonDir, lock) {
  try {
    const record = recordOf(commonDir, lock)
    const { ended, commit } = (record && ownerOf(record)) ?? {}
    if (!ended || readFileSync(record, "utf8") !== `${commit}\n`) return
    // One rename settles who clears it, and leaves the lock provable if that process dies too.
    const mine = newRecord(commonDir, commit)
    inUse.add(mine)
    try {
      renameSync(record, mine)
      removeLockIf(lock, () => unchangedLock(lock, mine, commit))
      removeWithRetry(mine, { force: true })
    } finally {
      inUse.delete(mine)
    }
  } catch { /* No records, or another process cleared it first. */ }
}

/** Clears a dead Desk's lock and retired records before a move, even if Git will make the move. Never throws. */
export function clearBranchLock(commonDir, file) {
  clearDeadBranchLock(commonDir, `${file}.lock`)
  try {
    const names = readdirSync(recordsIn(commonDir))
    if (names.length === 0) return
    const installed = fileAt(file)
    for (const name of names) {
      try {
        const record = path.join(recordsIn(commonDir), name)
        const owner = ownerOf(record)
        if (!owner?.ended) continue
        // Check links after death is established: the owner could have acquired a lock just before dying.
        const found = fileAt(record)
        if (!found?.isFile()) continue
        // A move renames the lock to the branch, so that branch can still be the record's second name.
        // Any other link could be a different branch's lock, including one being recovered.
        const moved = found.nlink === 2n && isSameFile(found, installed)
        if (found.nlink !== 1n && !moved) continue
        if (!moved || readFileSync(record, "utf8") === `${owner.commit}\n`) removeWithRetry(record, { force: true })
      } catch { /* Its own process, or another one tidying, removed it first. */ }
    }
  } catch { /* The records or the branch cannot be read. Leave them alone. */ }
}

/**
 * Runs `move(install)` while holding the branch's lock, where `install()` puts `commit` in the branch's file. The lock is gone afterwards either way.
 * Null, with nothing changed, when somebody else holds it, this disk can't show that two names are one file, or this system can't be told from another.
 */
export function withBranchLock({ commonDir, file, commit }, move) {
  const lock = `${file}.lock`
  if (here() === null) return null
  clearBranchLock(commonDir, file)
  mkdirSync(recordsIn(commonDir), { recursive: true })
  const record = newRecord(commonDir, commit)
  // Somebody may have moved this lock aside and another writer taken the name since.
  const stillOurs = () => isSameFile(fileAt(record), fileAt(lock))
  let locked = false
  inUse.add(record)
  try {
    const written = openSync(record, "wx", 0o666)
    try {
      writeFileSync(written, `${commit}\n`)
      fsyncSync(written)
    } finally {
      closeSync(written)
    }
    try {
      // Some network disks make hard links but give each name its own file ID. The lock could then never be told from another writer's.
      const twin = `${record}-twin`
      linkSync(record, twin)
      const provable = isSameFile(fileAt(twin), fileAt(record))
      removeWithRetry(twin, { force: true })
      if (!provable) return null
      linkSync(record, lock)
    } catch {
      return null
    }
    locked = true
    return move(() => {
      if (!stillOurs()) throw Object.assign(new Error(`Use desk_save on the files on disk once the other writer is done: '${lock}' was replaced while Desk held it, so the branch was not moved.`), { code: "branch_lock_replaced" })
      renameWithRetry(lock, file)
      locked = false
    })
  } finally {
    try {
      if (locked) removeLockIf(lock, stillOurs)
      removeWithRetry(record, { force: true })
    } catch { /* The next move clears whatever is left. */ }
    inUse.delete(record)
  }
}
