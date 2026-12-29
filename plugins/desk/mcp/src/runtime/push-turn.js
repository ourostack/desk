// How a push worker waits for its turn on Windows, which has no `/bin/sh` to wait in (`WAIT_THEN_PUSH` in sync-worker.js).
// It is loaded by a process that may wait for an hour, so it imports nothing but Node's own file module.
import { readFileSync } from "node:fs"

/** Whether process `pid` is still there. Never asks about 0, 1 or a negative number, which name whole groups of processes. */
export function processLives(pid, signal = process.kill) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false
  try {
    signal(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function waitsForChecks(statusFile) {
  try {
    return JSON.parse(readFileSync(statusFile, "utf8")).publication?.pending_checks === true
  } catch {
    return false
  }
}

/**
 * Sleeps `debounceS`, then waits while process `before` lives, however slow it is. It waits no longer than `turnS` for a worker
 * that only waits for a pull request's checks, and never longer than `longestS`, in case the process number was reused.
 */
export async function waitForTurn({ debounceS, before, turnS, longestS, statusFile, lives = processLives, sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)) }) {
  await sleep(debounceS)
  for (let waited = 0; waited < longestS && lives(before) && (waited < turnS || !waitsForChecks(statusFile)); waited++) await sleep(1)
}
