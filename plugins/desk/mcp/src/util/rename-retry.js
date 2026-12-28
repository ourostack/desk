import { renameSync } from "node:fs"
import { rename as renameAsync } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

// What Windows answers when Defender, the search indexer or a backup agent briefly holds a fresh file open. The same lock
// clears within milliseconds, so a short retry succeeds where a single attempt fails (graceful-fs and write-file-atomic do the same).
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"])
const ATTEMPTS = 10
const STEP_MS = 25
const CAP_MS = 200

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** What the file call `run` returns, tried again as renameWithRetry tries a rename: a read or a removal is refused the same way. `attempts` is how often to try in all. */
export function retryBusy(run, { sleep = sleepSync, platform = process.platform, attempts = ATTEMPTS } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return run()
    } catch (error) {
      sleep(retryWait(error, attempt, platform, attempts))
    }
  }
}

/**
 * renameWithRetry(source, destination, { rename, sleep, platform, attempts }) -> void
 *
 * `renameSync`, plus up to ten attempts spread over about a second (1.1 s of waiting in all) when Windows refuses the rename with EPERM, EACCES
 * or EBUSY; `attempts` asks for another number. Only the rename is retried, only on Windows, and only on those codes; every other error, and the last transient one,
 * is thrown unchanged. The destination is never touched between attempts.
 */
export function renameWithRetry(source, destination, { rename = renameSync, ...options } = {}) {
  retryBusy(() => rename(source, destination), options)
}

/**
 * The same retries as renameWithRetry, waiting without blocking the event loop. `beforeRetry(error)` runs after each wait and
 * before the next attempt; if it throws, the retries stop and its error is thrown unchanged.
 */
export async function renameWithRetryAsync(source, destination, { rename = renameAsync, sleep = delay, platform = process.platform, beforeRetry = () => {} } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      await sleep(retryWait(error, attempt, platform))
      await beforeRetry(error)
    }
  }
}

// True for the codes Windows gives while another process holds the file open.
export function isTransientError(error) {
  return TRANSIENT.has(error.code)
}

/**
 * readFile, retried the way renameWithRetryAsync retries a rename: the same waits and attempts, only on Windows, only on the
 * busy codes. Every other error, and the last busy one, is thrown unchanged.
 */
export async function readFileWithRetryAsync(file, encoding, { readFile, sleep, platform }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readFile(file, encoding)
    } catch (error) {
      await sleep(retryWait(error, attempt, platform))
    }
  }
}

// How long to wait before the next attempt; throws `error` when it is not one to retry.
function retryWait(error, attempt, platform, attempts = ATTEMPTS) {
  if (platform !== "win32" || !isTransientError(error) || attempt >= attempts) throw error
  return Math.min(STEP_MS * attempt, CAP_MS)
}
