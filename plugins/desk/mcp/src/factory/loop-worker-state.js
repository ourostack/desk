// What the loop worker leaves behind about itself, and the mark a reset status file leaves.
//
// The worker's own outcome of every run is `status.json.loop.worker = { at, result, since }` (`since` is when the current result
// started, so a worker busy for hours shows its age), with `owner_unknown: true` beside them when the run went on beside a process it could not
// identify. When the status file cannot be written, the same fields go to
// `locks/loop-worker.state.json`. Both hold a code, two times and that mark, nothing else. The session-start line and the health record read them here.
//
// A damaged `status.json` is moved aside by the reader as `status.json.corrupt-json-<n>` and read as empty; the run that sees it happen stops there.
//
// While it runs, a worker also keeps `workers/<its process id>`, which says when its process started. It holds nothing: it only tells other
// workers and the kick that somebody is already on the queue. One whose process has ended is removed by whoever reads it next.

import { readdirSync, readFileSync } from "node:fs"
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

/** A stored `{ at, result, since }`, with its `owner_unknown` mark if it has one, that is well formed, or `null`. */
export function validWorker(value) {
  return isObject(value) && isTime(value.at) && isTime(value.since) && typeof value.result === "string" && RESULT_CODE.test(value.result)
    ? { at: value.at, result: value.result, since: value.since, ...(value.owner_unknown === true ? { owner_unknown: true } : {}) }
    : null
}

/** The record for a run that ended with `result` at `at` (ISO): `since` stays while the result stays the same. */
function nextWorker(previous, result, at, unknownOwner) {
  const before = validWorker(previous)
  return { at, result, since: before !== null && before.result === result && Date.parse(before.since) <= Date.parse(at) ? before.since : at, ...(unknownOwner ? { owner_unknown: true } : {}) }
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
export async function recordWorker(env, root, result, at, updateStatusImpl, unknownOwner = false) {
  try {
    await updateStatusImpl(env, (current) => {
      const loop = isObject(current.loop) ? current.loop : {}
      return { ...current, loop: { ...loop, worker: nextWorker(loop.worker, result, at, unknownOwner) } }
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
    await fsp.writeFile(temporary, JSON.stringify(nextWorker(readFallback(root), result, at, unknownOwner)), { mode: 0o600 })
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

/**
 * What this machine can tell about the process that recorded `{ pid, start }`: `running`, `ended` (it is gone, or a later process has its id), or
 * `unknown` when a process has that id and a start time is missing on either side. Only `running` holds anything. A reader that meets `unknown`
 * goes on and says so, because the id may since have gone to a process that never ends.
 */
export async function ownerState({ pid, start }, { alive = processAlive, startOf = readProcessStart }) {
  if (!alive(pid)) return "ended"
  const now = typeof start === "string" && start !== "" ? await startOf(pid) : null
  if (now === null) return "unknown"
  return now === start ? "running" : "ended"
}

/**
 * The process ids of the other workers seen running now. The record of one that ended is removed. An `unknown` one stays, and
 * `onUnknownOwner(file)` hears of it; `file` is given when the record is empty, so that no later read could tell, for `removeEmptyRecord`.
 */
export async function runningWorkers(root, { onUnknownOwner, ...seams } = {}) {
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
    if (pid === process.pid) continue
    const file = path.join(dir, name)
    // A record that is gone says its worker is done; one that cannot be read says nothing.
    const start = await fsp.readFile(file, "utf8").catch((error) => (error.code === "ENOENT" ? undefined : null))
    if (start === undefined) continue
    const state = await ownerState({ pid, start }, seams)
    if (state === "running") running.push(pid)
    else if (state === "unknown") onUnknownOwner?.(start === "" ? file : undefined)
    else await fsp.rm(file, { force: true })
  }
  return running
}

/** Removes a worker's record that is still empty. Only an earlier Desk wrote those: call it once the unknown owner has been said. */
export async function removeEmptyRecord(file) {
  if ((await fsp.readFile(file, "utf8").catch(() => null)) === "") await fsp.rm(file, { force: true })
}

/**
 * Says this process is a worker, and returns the function that takes it back, or null when another worker is running. It looks, records and
 * looks again, so of two that start together at least one sees the other. Both may step back: the next session or turn end starts one.
 * One that cannot read its own start time leaves no record, which nobody could tell from a later process's, and says so to `onUnknownOwner`.
 */
export async function startWorker(root, { startOf = readProcessStart, onUnknownOwner, ...seams }) {
  const alone = async () => (await runningWorkers(root, { startOf, onUnknownOwner, ...seams })).length === 0
  if (!(await alone())) return null
  const file = path.join(root, "workers", String(process.pid))
  const stop = () => fsp.rm(file, { force: true })
  const start = await startOf(process.pid)
  if (start === null) {
    onUnknownOwner()
    return stop
  }
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  // Written beside the folder and moved in whole: a reader that met half a record would take it for another process's and remove it.
  const whole = path.join(root, `worker.${process.pid}.tmp`)
  await fsp.writeFile(whole, start, { mode: 0o600 })
  await fsp.rename(whole, file)
  if (await alone()) return stop
  await stop()
  return null
}
