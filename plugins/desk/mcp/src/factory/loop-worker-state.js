// What the loop worker leaves behind about itself, and the mark a reset status file leaves.
//
// The worker's own outcome of every run is `status.json.loop.worker = { at, result, since }` (`since` is when the current result
// started, so a worker busy for hours shows its age). When the status file cannot be written, the same three fields go to
// `locks/loop-worker.state.json`. Both hold a code and two times, nothing else. The session-start line and the health record read them here.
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
 * The process ids of the other workers seen running now. The record of one that ended is removed. `onUnknownOwner` hears of an
 * `unknown` one, whose record stays for a reader that can tell, unless it names no start time: nobody ever could, so it
 * goes once it is said. A caller that will not say it, because it passes no `onUnknownOwner` (the kick) or steps aside for a running worker, leaves it.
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
  const said = []
  for (const name of names) {
    const pid = Number(name)
    if (pid === process.pid) continue
    const file = path.join(dir, name)
    // A read that fails is no empty record: that one stays.
    const start = await fsp.readFile(file, "utf8").catch(() => null)
    const state = await ownerState({ pid, start }, seams)
    if (state === "running") running.push(pid)
    if (state === "ended") await fsp.rm(file, { force: true })
    if (state === "unknown" && onUnknownOwner !== undefined) {
      onUnknownOwner()
      if (start === "") said.push(file)
    }
  }
  if (running.length === 0) for (const file of said) await fsp.rm(file, { force: true })
  return running
}

/**
 * Says this process is a worker, and returns the function that takes it back, or null when another worker is running. It looks, records and
 * looks again, so of two that start together at least one sees the other. Both may step back: the next session or turn end starts one.
 */
export async function startWorker(root, { startOf = readProcessStart, ...seams }) {
  const alone = async () => (await runningWorkers(root, { startOf, ...seams })).length === 0
  if (!(await alone())) return null
  const file = path.join(root, "workers", String(process.pid))
  const stop = () => fsp.rm(file, { force: true })
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  // Written beside the folder and moved in whole: a reader that met half a record would take it for another process's and remove it.
  const whole = path.join(root, `worker.${process.pid}.tmp`)
  await fsp.writeFile(whole, (await startOf(process.pid)) ?? "", { mode: 0o600 })
  await fsp.rename(whole, file)
  if (await alone()) return stop
  await stop()
  return null
}
