// Which step runs a piece of work now. A step writes its claim down with the work, in the compare and swap that reads it, before the run, and takes it
// away with the outcome. A claim is never waited out: the next step asks whether the process that wrote it still runs, and takes over at once from
// one that ended without an outcome. The claim is `{ step, host, pid, start, at }`. `pid` and `start` decide; `host` and `at` are
// there to be read by a person. The factory state is local to one machine, so another `host` means that this machine's name changed, as a Mac's does
// with its network, or that the folder was copied here, and the process answers both. No claim ends by its age.

import { randomUUID } from "node:crypto"
import { hostname } from "node:os"

import { readProcessStart } from "../readiness/process-start.js"
import { processAlive } from "./loop-worker-state.js"

// The steps running in this process now.
const stepsHere = new Set()

export const CLAIM_SEAMS = { host: hostname(), alive: processAlive, startOf: readProcessStart }

/** Runs `work(claim)` as one step; `claim()` gives the claim to write down. The step's claims have ended when `work` returns or throws. */
export async function asStep({ host, startOf, clock }, work) {
  const step = randomUUID()
  let start
  stepsHere.add(step)
  try {
    return await work(async () => {
      if (start === undefined) start = await startOf(process.pid)
      return { step, host, pid: process.pid, start, at: clock() }
    })
  } finally {
    stepsHere.delete(step)
  }
}

/** The claim in a stored value, or null: anything that is not one holds nothing. */
export const claimIn = (value) => (typeof value?.step === "string" ? value : null)

/**
 * Whether the step that wrote `claim` has ended: its process is gone, or a later process has its id. Where a start time cannot be read, the claim
 * stands until no process has that id.
 */
export async function claimEnded({ step, pid, start }, { alive, startOf }) {
  if (pid === process.pid) return !stepsHere.has(step)
  if (!alive(pid)) return true
  const now = await startOf(pid)
  return now !== null && typeof start === "string" && now !== start
}
