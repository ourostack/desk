// What the loop worker leaves behind about itself, and the mark a reset status file leaves.
//
// The worker's own outcome of every run is `status.json.loop.worker = { at, result, since }` (`since` is when the current result
// started, so a worker busy for hours shows its age). When the status file cannot be written, the same three fields go to
// `locks/loop-worker.state.json`. Both hold a code and two times, nothing else. The session-start line and the health record read them here.
//
// A damaged `status.json` is moved aside by the reader as `status.json.corrupt-json-<n>` and read as empty, which would reset the
// evaluator's daily cap. The moved-aside file is the durable mark: a UTC day on which one was set aside is a spent day for the evaluator.
// `ctime` is the time of the rename, which is when the status was reset; the later of it and `mtime` is used.
//
// While it runs, a worker also keeps `workers/<its process id>`, which says when its process started. It holds nothing: it only tells other
// workers and the kick that somebody is already on the queue. One whose process has ended is removed by whoever reads it next.

import { readdirSync, statSync, readFileSync } from "node:fs"
import { promises as fsp } from "node:fs"
import { randomBytes } from "node:crypto"
import * as path from "node:path"

import { readProcessStart } from "../readiness/process-start.js"

export const WORKER_STATE_FILE = "loop-worker.state.json"
const ASIDE_NAME = /^status\.json\.corrupt-json-[0-9]+$/u
const RESULT_CODE = /^[a-z0-9][a-z0-9_:-]{0,63}$/u
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
const isTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value))

/** The names of the status files that were moved aside, or `[]` when the folder cannot be listed. */
export function listStatusAside(root) {
  try {
    return readdirSync(root).filter((name) => ASIDE_NAME.test(name))
  } catch {
    return []
  }
}

/** The latest UTC day (`YYYY-MM-DD`) on which a status file was set aside, or `null`. */
export function statusResetDay(root) {
  let latest = null
  for (const name of listStatusAside(root)) {
    try {
      const info = statSync(path.join(root, name))
      const ms = Math.max(info.mtimeMs, info.ctimeMs)
      latest = Math.max(latest ?? ms, ms)
    } catch {
      // Gone since the listing.
    }
  }
  return latest === null ? null : new Date(latest).toISOString().slice(0, 10)
}

/** A stored `{ at, result, since }` that is well formed, or `null`. */
export function validWorker(value) {
  return isObject(value) && isTime(value.at) && isTime(value.since) && typeof value.result === "string" && RESULT_CODE.test(value.result)
    ? { at: value.at, result: value.result, since: value.since }
    : null
}

/** The record for a run that ended with `result` at `at` (ISO): `since` stays while the result stays the same. */
function nextWorker(previous, result, at) {
  const before = validWorker(previous)
  return { at, result, since: before !== null && before.result === result && Date.parse(before.since) <= Date.parse(at) ? before.since : at }
}

function readFallback(root) {
  try {
    return validWorker(JSON.parse(readFileSync(path.join(root, "locks", WORKER_STATE_FILE), "utf8")))
  } catch {
    return null
  }
}

/** The newer of the status file's record and the fallback file's (`status` may be `null`), or `null` when neither is well formed. */
export function readWorker(status, root) {
  const stored = validWorker(isObject(status?.loop) ? status.loop.worker : undefined)
  const fallback = readFallback(root)
  if (stored === null) return fallback
  return fallback !== null && Date.parse(fallback.at) > Date.parse(stored.at) ? fallback : stored
}

/** Writes the worker's outcome: into the status through `updateStatusImpl`, else into a small file. Never throws. */
export async function recordWorker(env, root, result, at, updateStatusImpl) {
  try {
    await updateStatusImpl(env, (current) => {
      const loop = isObject(current.loop) ? current.loop : {}
      return { ...current, loop: { ...loop, worker: nextWorker(loop.worker, result, at) } }
    })
    return
  } catch {
    // Fall through to the small file.
  }
  try {
    const dir = path.join(root, "locks")
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, WORKER_STATE_FILE)
    const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`
    await fsp.writeFile(temporary, JSON.stringify(nextWorker(readFallback(root), result, at)), { mode: 0o600 })
    await fsp.rename(temporary, file)
  } catch {
    // Nowhere to write: the printed line is all there is.
  }
}

/** An existence probe of one process id: signal 0 delivers nothing. A process that may not be signalled exists. */
export function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

// A worker ends itself within six hours (`loop-worker.js`: its budget, the facts scan's allowance and the grace).
const LONGEST_WORKER_MS = 24 * 60 * 60 * 1000

/**
 * The process ids of the workers running now. `startOf(pid)` tells a process from a later one with the same id; the kick leaves it out, because
 * reading it can take seconds on Windows and the next worker reads it anyway. Where a start time is missing on either side, the process id alone
 * counts for a day, longer than any worker runs: after that some other process has the id. `onStale(pid)` hears of such a record, which is then
 * removed; without it the record stays for the next worker, which says so.
 */
export async function runningWorkers(root, { alive = processAlive, startOf = async () => null, onStale = null } = {}) {
  const dir = path.join(root, "workers")
  let names
  try {
    names = await fsp.readdir(dir)
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
  const running = []
  for (const name of names) {
    const pid = Number(name)
    const file = path.join(dir, name)
    if (alive(pid)) {
      const recorded = await fsp.readFile(file, "utf8").catch(() => "")
      const now = await startOf(pid)
      const unconfirmed = recorded === "" || now === null
      const written = await fsp.stat(file).then((info) => info.mtimeMs, () => Date.now())
      const stale = unconfirmed && Date.now() - written > LONGEST_WORKER_MS
      if (!stale && (unconfirmed || now === recorded)) {
        running.push(pid)
        continue
      }
      if (stale && onStale === null) continue
      if (stale) onStale(pid)
    }
    await fsp.rm(file, { force: true })
  }
  return running
}

/**
 * Says this process is a worker, and returns the function that takes it back, or null when another worker is running. It looks, records and
 * looks again, so of two that start together at least one sees the other. Both may step back: the next session or turn end starts one.
 */
export async function startWorker(root, { alive = processAlive, startOf = readProcessStart, onStale }) {
  const others = async () => (await runningWorkers(root, { alive, startOf, onStale })).filter((pid) => pid !== process.pid)
  if ((await others()).length > 0) return null
  const file = path.join(root, "workers", String(process.pid))
  const stop = () => fsp.rm(file, { force: true })
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fsp.writeFile(file, (await startOf(process.pid)) ?? "", { mode: 0o600 })
  if ((await others()).length === 0) return stop
  await stop()
  return null
}
