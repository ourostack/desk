// The lock Desk holds on a branch while it moves it, and what clears it once that Desk is dead (#4088).
// Git's own branch lock names nobody and is empty at first, so one that a killed Git left can never be told from a live one.
// Desk's lock is a hard link to a record named after the process holding it: the two are one file, which no other writer can make.

import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import * as path from "node:path"

import { processIsAlive } from "../readiness/leftovers.js"
import { removeWithRetry } from "./remove-retry.js"
import { renameWithRetry } from "./rename-retry.js"

const RECORD = /^([1-9]\d*)-([0-9a-f]{16})-([0-9a-f]{40})-[0-9a-f-]{36}$/u

// A process ID means nothing on another machine, or in another container, that shares this folder.
function whereabouts() {
  let space = ""
  try { space = readlinkSync("/proc/self/ns/pid") } catch { /* Only Linux has these. */ }
  return createHash("sha256").update(`${hostname()}\0${space}`).digest("hex").slice(0, 16)
}

const recordsIn = (commonDir) => path.join(commonDir, "desk-branch-locks")
const newRecord = (commonDir, commit) => path.join(recordsIn(commonDir), `${process.pid}-${whereabouts()}-${commit}-${randomUUID()}`)
const fileAt = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const isSameFile = (a, b) => a !== undefined && b !== undefined && a.isFile() && b.isFile() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev

function deadOwner(record) {
  const [, pid, place, commit] = RECORD.exec(path.basename(record)) ?? []
  return pid !== undefined && place === whereabouts() && !processIsAlive(Number(pid)) && readFileSync(record, "utf8") === `${commit}\n` ? commit : null
}

/** Removes `lock`, a branch's lock file, if a Desk process that is now dead certainly made it. Any other lock is left alone. Never throws. */
export function clearDeadBranchLock(commonDir, lock) {
  try {
    const found = fileAt(lock)
    if (found === undefined) return
    const record = readdirSync(recordsIn(commonDir)).map((name) => path.join(recordsIn(commonDir), name)).find((file) => isSameFile(fileAt(file), found))
    const commit = record === undefined ? null : deadOwner(record)
    if (commit === null) return
    // One rename settles who clears it, and leaves the lock provable if that process dies too.
    const mine = newRecord(commonDir, commit)
    renameSync(record, mine)
    if (isSameFile(fileAt(lock), fileAt(mine))) removeWithRetry(lock, { force: true })
    removeWithRetry(mine, { force: true })
  } catch { /* No records, or another process cleared it first. */ }
}

// A Desk that died after its lock was gone leaves only its record. One that is still linked may be another branch's lock.
function clearOldRecords(commonDir) {
  for (const name of readdirSync(recordsIn(commonDir))) {
    try {
      const record = path.join(recordsIn(commonDir), name)
      if (lstatSync(record).nlink === 1 && deadOwner(record) !== null) removeWithRetry(record, { force: true })
    } catch { /* Its own process, or another one tidying, removed it first. */ }
  }
}

/**
 * Runs `move(install)` while holding the branch's lock, where `install()` puts `commit` in the branch's file. The lock is gone afterwards either way.
 * Null, with nothing changed, when somebody else holds it or this disk has no hard links.
 */
export function withBranchLock({ commonDir, file, commit }, move) {
  const lock = `${file}.lock`
  clearDeadBranchLock(commonDir, lock)
  mkdirSync(recordsIn(commonDir), { recursive: true })
  const record = newRecord(commonDir, commit)
  let locked = false
  try {
    const written = openSync(record, "wx", 0o666)
    try {
      writeFileSync(written, `${commit}\n`)
      fsyncSync(written)
    } finally {
      closeSync(written)
    }
    try {
      linkSync(record, lock)
    } catch {
      return null
    }
    locked = true
    clearOldRecords(commonDir)
    return move(() => {
      renameWithRetry(lock, file)
      locked = false
    })
  } finally {
    if (locked) removeWithRetry(lock, { force: true })
    try { removeWithRetry(record, { force: true }) } catch { /* The next move clears it. */ }
  }
}
