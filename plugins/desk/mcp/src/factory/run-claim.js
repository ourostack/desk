// Which step runs a piece of work now. A step writes its claim down with the work, in the compare and swap that reads it, before the run, and takes it
// away with the outcome. A claim is never waited out: the next step asks whether the process that wrote it still runs, and takes over at once from
// one that ended without an outcome, or that it cannot tell from a later process. The claim is `{ step, host, pid, start, at }`. `pid` and `start` decide; `host` and `at` are
// there to be read by a person. The factory state is local to one machine, so another `host` means that this machine's name changed, as a Mac's does
// with its network, or that the folder was copied here, and the process answers both. No claim ends by its age.

import { randomUUID } from "node:crypto"
import { hostname } from "node:os"

import { readProcessStart } from "../readiness/process-start.js"
import { ownerState, processAlive } from "./loop-worker-state.js"

// The steps running in this process now.
const stepsHere = new Set()

export const CLAIM_SEAMS = { host: hostname(), alive: processAlive, startOf: readProcessStart, onUnknownOwner: () => {} }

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
 * Whether the step that wrote `claim` is seen to be running. A claim whose owner is `unknown` (`ownerState`) does not stand: `onUnknownOwner` hears
 * of it and the work is taken over. Should both run, the one that lost its claim leaves the other's record alone.
 */
export async function claimStands(claim, { onUnknownOwner, ...seams }) {
  if (claim.pid === process.pid) return stepsHere.has(claim.step)
  const state = await ownerState(claim, seams)
  if (state === "unknown") onUnknownOwner()
  return state === "running"
}
