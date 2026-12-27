// Four sessions share a 15-minute CI job. When a check that waits 3 minutes failed in the first three, the job was
// cancelled during the fourth, before it wrote its results (#3173).
const REPEAT_WAIT_MS = 30_000

/** How long a check waits: `timeoutMs`, or 30 seconds if that's shorter and the same host already failed it this run. */
export function repeatWaitMs(results, { host }, id, timeoutMs) {
  return results.some((result) => result.host === host && result.id === id && !result.ok) ? Math.min(timeoutMs, REPEAT_WAIT_MS) : timeoutMs
}
