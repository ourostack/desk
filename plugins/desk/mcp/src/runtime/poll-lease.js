// One pass at a time, for a poll whose passes must never overlap (`relays poll`). The lease is a small file beside the poll's
// state naming the process that holds it and when its time ends. A holder that died, or whose time has ended, holds nothing:
// the next pass takes the lease over. A pass orphaned by its runner's restart keeps running, so the holder checks the lease is
// still its own before every write and stops at the end of its time.
import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { processIsAlive } from "../readiness/leftovers.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const iso = (ms) => new Date(ms).toISOString()

/** The lease's record; undefined when there is no lease, null when the file holds no usable record. */
function readLease(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
  try {
    const record = JSON.parse(text)
    return record !== null && typeof record === "object" && Number.isSafeInteger(record.pid) && typeof record.token === "string" && !Number.isNaN(Date.parse(record.until)) ? record : null
  } catch {
    return null
  }
}

const tokenOf = (record) => (record ? record.token : null)

const forget = (file) => {
  try { unlinkSync(file) } catch { /* already gone */ }
}

/** Whether a lease no longer keeps anyone out: gone, unreadable, past its time, or its process is gone. */
const leaseLapsed = (held, now, alive) => !held || Date.parse(held.until) <= now || !alive(held.pid)

/**
 * Takes the lease at `file` until `until` (ms). Returns `{ busy }` with the live holder's record when another pass has it, else the
 * lease: `holds()` says whether it is still this pass's, `release()` gives it up. A lease is created whole (a hard link to a written
 * file), so a reader never sees half a record; a lapsed one is moved aside first, and put back if another pass replaced it meanwhile.
 */
export function takeLease(file, { until, now = Date.now(), pid = process.pid, alive = processIsAlive }) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  const token = randomUUID()
  const record = { pid, token, startedAt: iso(now), until: iso(until) }
  const written = `${file}.${token}.tmp`
  writeFileSync(written, `${JSON.stringify(record)}\n`)
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(written, file)
        return {
          ...record,
          holds: () => tokenOf(readLease(file)) === token,
          release: () => {
            if (tokenOf(readLease(file)) === token) forget(file)
          },
        }
      } catch (error) {
        /* istanbul ignore if -- a lease folder Desk cannot link in fails the poll, as unwritable state does */
        if (error.code !== "EEXIST") throw error
      }
      // A lease released since the link found it is moved aside below as if lapsed, which finds it gone and tries again.
      const held = readLease(file)
      if (!leaseLapsed(held, now, alive)) return { busy: { pid: held.pid, until: held.until } }
      const aside = `${file}.${token}.lapsed`
      try {
        renameSync(file, aside)
      } catch (error) {
        /* istanbul ignore if -- a lease folder Desk cannot rename in fails the poll, as unwritable state does */
        if (error.code !== "ENOENT") throw error
        continue
      }
      const moved = readLease(aside)
      if (tokenOf(moved) !== tokenOf(held)) {
        try { linkSync(aside, file) } catch { /* a third pass took it; the one moved aside finds it lost at its next write */ }
        forget(aside)
        return { busy: moved ? { pid: moved.pid, until: moved.until } : { pid: null, until: null } }
      }
      forget(aside)
    }
    /* istanbul ignore next -- three passes taking one lease at once; this one leaves the relays to them until the next poll */
    return { busy: { pid: null, until: null } }
  } finally {
    forget(written)
  }
}
