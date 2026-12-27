// A worker can outlive its writer. An untracked file alongside log.md is not
// evidence that Desk wrote it: keep the exact path and bytes pinned in Git's
// private checkout directory, never a glob for the worker to stage.
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import Database from "../db/sqlite.js"
import { gitDirs } from "./fast-refs.js"
import { placeText, recordAddress, validPlace } from "../desk/record-place.js"
import { EXACT } from "../util/file-identity.js"
import { updateFileSync } from "../util/update-file.js"
import { indexEntries, stagePaths } from "../util/git-stage.js"

function queue(folder) {
  const { gitDir, top } = gitDirs(folder)
  const id = createHash("sha256").update(path.relative(top, folder)).digest("hex").slice(0, 32)
  return path.join(gitDir, `desk-pending-places-${id}`)
}

const blob = (bytes, algorithm) => createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
const pinned = bytes => `${blob(bytes, "sha1")} ${blob(bytes, "sha256")}`
const refused = { ok: false, stderr: "Check git status and compare the staged log and origin files with the working copy. Git did not confirm the recorded entry and its original metadata together, so nothing was committed.", readback: "absent" }

function checkedQueue(folder) {
  const dir = queue(folder)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw Object.assign(new Error("Check the pending places folder in the Git directory and replace the link with a real folder. Desk cannot record a place outside its checkout."), { code: "desk_place_queue_unsafe" })
  return dir
}

// BEGIN IMMEDIATE takes an OS lock that dies with the process. The database
// contains no rows. The worker takes the same turn before listing the queue,
// so it cannot see the append without its place while the writer is alive.
export function withLogTurn(folder, run) {
  const lock = path.join(checkedQueue(folder), "turn.sqlite")
  const stat = lstatSync(lock, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Object.assign(new Error("Check the log queue in the Git directory. Its turn file must be an ordinary file with one link."), { code: "desk_log_turn_unsafe" })
  const db = new Database(lock)
  try {
    db.pragma("busy_timeout = 10000")
    return db.transaction(run)()
  } finally {
    db.close()
  }
}

// Only the private handoff is tied to this checkout and task. Once committed,
// the place moves with the folder, without changing the record's address.
function logBinding(dir, name, { expected, length, occurrence, offset, shift }) {
  const parts = [realpathSync.native(dir), name, expected, length, occurrence, offset]
  if (shift) parts.push(shift)
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

export function queuePlace(file, bytes, position, write) {
  const name = path.basename(file)
  const log = name.startsWith(".desk-place-log-")
  if (!log) write()
  const dir = checkedQueue(path.dirname(file))
  const target = path.join(dir, name)
  // The log entry has landed. Publish its ownership before exposing the
  // companion, so either side of an interrupted write is recoverable.
  const row = { expected: pinned(bytes), ...position }
  if (log) {
    row.place = JSON.parse(bytes)
    row.binding = logBinding(dir, name, row)
  }
  writeFileSync(`${target}.tmp`, JSON.stringify(row), { flag: "wx", mode: 0o600 })
  renameSync(`${target}.tmp`, log ? `${target}.pending` : target)
  if (log) {
    write()
    renameSync(`${target}.pending`, target)
  }
}

// The improvement writer retries its own previous files. Matching a naming
// pattern alone must never let it commit a draft somebody else left there.
export function pendingImprovementPlace(file) {
  if (!/^\.desk-place-improvement-[0-9a-f]{64}-[0-9a-f-]{36}\.json$/u.test(path.basename(file))) return null
  const receipt = path.join(queue(path.dirname(file)), path.basename(file))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 || !lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) return null
  return JSON.parse(readFileSync(receipt, "utf8")).expected === pinned(readFileSync(file)) ? receipt : null
}

function holds(text, record, { offset, length, occurrence }) {
  const part = text.slice(offset, offset + length)
  return part.length === length && recordAddress("log.md", "log", part, occurrence) === record &&
    text.slice(0, offset + length).split(part).length - 1 === occurrence
}

const LOG_PLACE = /^(\.desk-place-log-([0-9a-f]{64})-[0-9a-f-]{36}\.json)(\.pending)?$/u
const normalized = bytes => bytes.toString("utf8").replaceAll("\r\n", "\n")
function fileId(file) {
  const { dev, ino } = lstatSync(file, EXACT)
  return `${dev}:${ino}`
}

// A join replaces the log by rename. Pin both sides before the swap, so a
// stopped writer leaves exactly one applicable position, never a text search.
function checkedPosition(dir, name, record, row, live) {
  if (!validPlace(row.place, record) || pinned(Buffer.from(placeText(record, row.place))) !== row.expected ||
      logBinding(dir, name, row) !== row.binding) return null
  if (!row.shift) return row
  const id = fileId(live)
  if (id === row.shift.from) return row
  if (id === row.shift.to) return { ...row, offset: row.shift.offset }
  return null
}

export function swapJoinedLog({ live, fresh, was, main }, swap) {
  const folder = path.dirname(live)
  const dir = queue(folder)
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return swap()
  return withLogTurn(folder, () => {
    const before = normalized(readFileSync(live))
    const staged = normalized(Buffer.from(was, "latin1"))
    const joined = normalized(readFileSync(fresh))
    const boundary = normalized(Buffer.from(main, "latin1")).replace(/[\r\n]+$/u, "").length
    const after = joined + before.slice(staged.length)
    const changes = []
    for (const item of readdirSync(dir)) {
      const match = LOG_PLACE.exec(item)
      if (!match) continue
      const [, name, record] = match
      const receipt = path.join(dir, item)
      const stat = lstatSync(receipt)
      if (!stat.isFile() || stat.nlink !== 1) return refused.stderr
      const text = readFileSync(receipt, "utf8")
      const row = checkedPosition(dir, name, record, JSON.parse(text), live)
      if (!row || !before.startsWith(staged) || !holds(before, record, row)) return refused.stderr
      // Only the exact local suffix, after the remote's entries, moved.
      // An identical entry already on main may have been deduplicated.
      const offset = row.offset + joined.length - staged.length
      if (offset < boundary || after.slice(offset) !== before.slice(row.offset) || !holds(after, record, { ...row, offset })) return refused.stderr
      row.shift = { from: fileId(live), to: fileId(fresh), offset }
      row.binding = logBinding(dir, name, row)
      changes.push({ receipt, text, next: JSON.stringify(row) })
    }
    for (const { receipt, text, next } of changes) {
      if (updateFileSync(receipt, current => current === text ? next : null, { newestWins: true }) !== next) return refused.stderr
    }
    return swap()
  })
}

export const isLogBatch = (message, paths) => message.startsWith("task_update: log ") && paths.every(file => file.endsWith("/log.md"))

// Both the local and default-branch commit paths take a pinned set of blobs.
// Extend only a log batch, never a general desk_save or a move of a folder.
export function withLogPlaces(root, paths, message, spawnGit, captured, commit) {
  if (!isLogBatch(message, paths)) return null
  const pending = new Map()
  for (const log of paths) {
    const folder = path.posix.dirname(log)
    const dir = queue(path.join(root, folder))
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    const sha = (captured ?? indexEntries(root, [log], spawnGit))?.find(entry => entry.path === log)?.sha
    if (!sha) return refused
    const blob = spawnGit("git", ["-C", root, "cat-file", "blob", sha], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 })
    if (blob.status !== 0) return refused
    const text = blob.stdout.replaceAll("\r\n", "\n")
    const queued = withLogTurn(path.join(root, folder), () => readdirSync(dir))
    let disk
    for (const item of queued) {
      const match = LOG_PLACE.exec(item)
      if (!match) continue
      const [, name, record, unfinished] = match
      const receipt = path.join(dir, item)
      const row = checkedPosition(dir, name, record, JSON.parse(readFileSync(receipt, "utf8")), path.join(root, log))
      if (!row) return refused
      const { expected, place, offset } = row
      // Only a verified later append may wait for the next batch. A damaged
      // receipt or changed entry must not leave an untracked place behind.
      if (text.length <= offset) {
        disk ??= readFileSync(path.join(root, log), "utf8").replaceAll("\r\n", "\n")
        if (!disk.startsWith(text) || !holds(disk, record, row)) return refused
        continue
      }
      if (!holds(text, record, row)) return refused
      const file = path.posix.join(folder, name)
      const target = path.join(root, file)
      let stat = lstatSync(target, { throwIfNoEntry: false })
      if (!stat && unfinished) {
        writeFileSync(target, placeText(record, place), { flag: "wx", mode: 0o600 })
        stat = lstatSync(target)
      }
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024) return refused
      if (pinned(readFileSync(target)) !== expected) return refused
      pending.set(file, { receipt, expected: expected.split(" "), log, offset })
    }
  }
  if (!pending.size) return null
  const names = [...pending.keys()]
  const staged = stagePaths(root, names, spawnGit)
  const entries = staged.ok && indexEntries(root, names, spawnGit)
  if (entries?.length !== names.length || !entries.every(entry => entry.mode === "100644" && entry.stage === "0" && pending.get(entry.path)?.expected.includes(entry.sha))) {
    return refused
  }
  const result = commit([...paths, ...names], entries, pending)
  if (result.ok) for (const { receipt } of pending.values()) rmSync(receipt, { force: true })
  return result
}
