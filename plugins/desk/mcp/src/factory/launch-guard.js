// The runaway guard for the agent launches the factory starts on its own. It is not a budget: launches that bring accepted results are never
// counted against anything, however many there are. It holds only what a fault would do:
//
//   job_repeating   the same job launched `REPEAT_LAUNCHES` times within a day with no accepted result. The evaluator's own attempt count stops such
//                   a job first; this one still holds after that count is lost with a damaged `status.json`.
//   launch_burst    `BURST_LAUNCHES` launches within ten minutes with no accepted result, whatever their jobs. It ends by itself as they age.
//
// The record is `agent-launches.json` in the factory state folder: `[{ id, job, at }]`, the last day's launches that brought no accepted result.
// A launch is written down before it starts, so one that crashes still counts. A record that cannot be read counts as empty.

import { randomUUID } from "node:crypto"
import * as path from "node:path"

import { updateFileSync } from "../util/update-file.js"
import { factoryStateRoot } from "./outbox.js"

export const LAUNCHES_FILE = "agent-launches.json"
export const REPEAT_LAUNCHES = 3
export const BURST_LAUNCHES = 10
const BURST_MS = 10 * 60 * 1000
const REPEAT_MS = 24 * 60 * 60 * 1000

async function updateLaunches(env, change) {
  updateFileSync(path.join(await factoryStateRoot(env), LAUNCHES_FILE), (text) => {
    let launches = []
    try {
      launches = JSON.parse(text).filter((launch) => Number.isFinite(launch.at))
    } catch {
      // No record yet, or a damaged one.
    }
    const next = change(launches)
    return next === null ? null : `${JSON.stringify(next)}\n`
  })
}

/**
 * `reserveAgentLaunch(env, { job, now }) -> { state, token? }`: writes one launch down right before it starts. `job` is the job it is for, or null for
 * a run over several. `state` is `reserved`, with the token `finishAgentLaunch` takes, or `job_repeating` or `launch_burst`: start nothing.
 */
export async function reserveAgentLaunch(env, { job = null, now }) {
  const token = { id: randomUUID(), job }
  let state
  await updateLaunches(env, (launches) => {
    if (launches.some(({ id }) => id === token.id)) return null
    // A launch dated after the clock was written before the clock was set back: it says nothing about now.
    const recent = launches.filter(({ at }) => at <= now && now - at < REPEAT_MS)
    if (job !== null && recent.filter((launch) => launch.job === job).length >= REPEAT_LAUNCHES) state = "job_repeating"
    else if (recent.filter(({ at }) => now - at < BURST_MS).length >= BURST_LAUNCHES) state = "launch_burst"
    else state = "reserved"
    return state === "reserved" ? [...recent, { ...token, at: now }] : null
  })
  return state === "reserved" ? { state, token } : { state }
}

/** `finishAgentLaunch(env, { token, accepted })`: forgets a launch that never started, or, once its result is `accepted`, every launch of its job. */
export async function finishAgentLaunch(env, { token, accepted = false }) {
  await updateLaunches(env, (launches) => {
    const next = launches.filter(({ id, job }) => id !== token.id && !(accepted && token.job !== null && job === token.job))
    return next.length === launches.length ? null : next
  })
}
