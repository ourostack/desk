// A worker can outlive its writer. An untracked file alongside log.md is not
// evidence that Desk wrote it: keep the exact path and bytes pinned in Git's
// private checkout directory, never a glob for the worker to stage.
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import Database from "../db/sqlite.js"
import { gitDirs } from "./fast-refs.js"
import { placeText, recordAddress, validPlace } from "../desk/record-place.js"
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
function logBinding(dir, name, { expected, length, occurrence, offset }) {
  return createHash("sha256").update(JSON.stringify([realpathSync.native(dir), name, expected, length, occurrence, offset])).digest("hex")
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
      const match = /^(\.desk-place-log-([0-9a-f]{64})-[0-9a-f-]{36}\.json)(\.pending)?$/u.exec(item)
      if (!match) continue
      const [, name, record, unfinished] = match
      const receipt = path.join(dir, item)
      const row = JSON.parse(readFileSync(receipt, "utf8"))
      const { expected, place, offset } = row
      if (!validPlace(place, record)) return refused
      const bytes = Buffer.from(placeText(record, place))
      if (pinned(bytes) !== expected || logBinding(dir, name, row) !== row.binding) return refused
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
        writeFileSync(target, bytes, { flag: "wx", mode: 0o600 })
        stat = lstatSync(target)
      }
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024) return refused
      if (pinned(readFileSync(target)) !== expected) return refused
      pending.set(file, { receipt, expected: expected.split(" ") })
    }
  }
  if (!pending.size) return null
  const names = [...pending.keys()]
  const staged = stagePaths(root, names, spawnGit)
  const entries = staged.ok && indexEntries(root, names, spawnGit)
  if (entries?.length !== names.length || !entries.every(entry => entry.mode === "100644" && entry.stage === "0" && pending.get(entry.path)?.expected.includes(entry.sha))) {
    return refused
  }
  const result = commit([...paths, ...names], entries)
  if (result.ok) for (const { receipt } of pending.values()) rmSync(receipt, { force: true })
  return result
}
