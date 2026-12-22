// The runaway guard for the agent launches the factory starts on its own. It is not a budget: launches that bring accepted results are never
// counted against anything, however many there are. It holds only what a fault would do:
//
//   job_repeating   the same job launched `REPEAT_LAUNCHES` times within a day with no accepted result, crashed launches included. The evaluator's own
//                   attempt count stops such a job first; this one still holds after that count is lost with a damaged `status.json`. It passes by
//                   itself as they age. A launch that never reached the model says nothing about its job, so it counts only toward a burst.
//   launch_burst    `BURST_LAUNCHES` launches that ended within ten minutes with no accepted result, whatever their jobs. It passes by itself as they
//                   age. A launch still running is not counted, so this never limits how many run side by side; nor is one that crashed before it ended.
//   quota_reached   a run was told, less than `QUOTA_WAIT_MS` ago, that the subscription's usage limit is reached. The person's own sessions share
//                   that limit, so nothing starts until then; the next launch asks again. With room left, nothing is held.
//
// The record is `agent-launches.json` in the factory state folder: `[{ id, job, at, ended }]`, the last day's launches that brought no accepted
// result (`ended` once they have), and with `quota: true` the runs that met the usage limit, which count as no launch.
//
// It fails open: a record that cannot be read counts as empty, so damage to it starts all of these counts again and never stops healthy work. What
// still holds then is each job's own attempt count in `status.json`, which fails closed, and the money rule in `headless.js`, which reads no record.

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import * as path from "node:path"

import { updateFileSync } from "../util/update-file.js"
import { factoryStateRoot } from "./outbox.js"

export const LAUNCHES_FILE = "agent-launches.json"
export const REPEAT_LAUNCHES = 3
export const BURST_LAUNCHES = 10
export const QUOTA_WAIT_MS = 30 * 60 * 1000
const BURST_MS = 10 * 60 * 1000
const REPEAT_MS = 24 * 60 * 60 * 1000

function parseLaunches(text) {
  try {
    return JSON.parse(text).filter((launch) => Number.isFinite(launch.at))
  } catch {
    // No record yet, or a damaged one.
    return []
  }
}

// A record dated after the clock was written before the clock was set back: it says nothing about now.
const within = (launches, now, ms) => launches.filter(({ at }) => at <= now && now - at < ms)
const quotaMarks = (launches, now) => within(launches, now, QUOTA_WAIT_MS).filter(({ quota }) => quota === true)

async function updateLaunches(env, change) {
  updateFileSync(path.join(await factoryStateRoot(env), LAUNCHES_FILE), (text) => {
    const next = change(parseLaunches(text))
    return next === null ? null : `${JSON.stringify(next)}\n`
  })
}

/**
 * `reserveAgentLaunch(env, { job, now }) -> { state, token? }`: writes one launch down right before it starts. `job` is the job it is for, or null for
 * a run over several. `state` is `reserved`, with the token `finishAgentLaunch` takes, or `quota_reached`, `job_repeating` or
 * `launch_burst`: start nothing.
 */
export async function reserveAgentLaunch(env, { job = null, now }) {
  const token = { id: randomUUID(), job }
  let state
  await updateLaunches(env, (launches) => {
    if (launches.some(({ id }) => id === token.id)) return null
    const recent = within(launches, now, REPEAT_MS)
    const counted = recent.filter(({ quota }) => quota !== true)
    if (quotaMarks(recent, now).length > 0) state = "quota_reached"
    else if (job !== null && counted.filter((launch) => launch.job === job).length >= REPEAT_LAUNCHES) state = "job_repeating"
    else if (counted.filter(({ ended }) => ended <= now && now - ended < BURST_MS).length >= BURST_LAUNCHES) state = "launch_burst"
    else state = "reserved"
    return state === "reserved" ? [...recent, { ...token, at: now }] : null
  })
  return state === "reserved" ? { state, token } : { state }
}

/**
 * `finishAgentLaunch(env, { token, accepted, endedAt, reached, quotaAt })`: forgets a launch that never started, or, once its result is `accepted`, every
 * launch of its job. `endedAt` is when a run ended with no accepted result: it stays written down, and with `reached` false
 * (the model never worked) no longer as a launch of its job. `quotaAt` is when the run was told the usage limit is reached: it then counts as no
 * launch, and holds the next ones for a while.
 */
export async function finishAgentLaunch(env, { token, accepted = false, endedAt = null, reached = true, quotaAt = null }) {
  await updateLaunches(env, (launches) => endedAt !== null
    ? launches.map((launch) => (launch.id === token.id ? { ...launch, job: reached ? launch.job : null, ended: endedAt } : launch))
    : [
        ...launches.filter(({ id, job }) => id !== token.id && !(accepted && token.job !== null && job === token.job)),
        ...(quotaAt === null ? [] : [{ id: token.id, job: null, at: quotaAt, quota: true }]),
      ])
}

/** When launches held for the usage limit start again, in milliseconds, or null when none are held. `dir` is the factory state folder. Never writes. */
export function quotaHeldUntil(dir, now) {
  let text = ""
  try {
    text = readFileSync(path.join(dir, LAUNCHES_FILE), "utf8")
  } catch {
    // Nothing was launched yet.
  }
  const marks = quotaMarks(parseLaunches(text), now)
  return marks.length === 0 ? null : Math.max(...marks.map(({ at }) => at)) + QUOTA_WAIT_MS
}
