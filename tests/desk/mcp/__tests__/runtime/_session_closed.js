/**
 * Wait for a session to finish closing. `closed` is the close to wait for: a handle's own `closed`, or a `dispose()` started here.
 *
 * desk_status answers before its work is finished, so on a slow machine that work can outlive the 1.5 s a close waits for it. The close then fails with `status_call_not_settled` while the call is still finishing, so ask the session to close again until the call has settled. `deadlineMs` bounds that extra wait from the first failure, even if a later close never returns, because `closed` itself can stay pending for a session's whole life. Any other error fails at once.
 */
export async function sessionClosed({ session, closed = session.dispose() }, { deadlineMs = 15000 } = {}) {
  let closing = closed
  let expired
  let timer
  try {
    for (;;) {
      try {
        await (expired ? Promise.race([expired, closing]) : closing)
        return
      } catch (error) {
        if (error?.code !== "status_call_not_settled" || error.expired) throw error
        expired ??= new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(`${error.message}; still unsettled after ${deadlineMs} ms more`), { code: error.code, expired: true })), deadlineMs)
        })
        expired.catch(() => {})
        // Let timers run between tries, so a close that fails at once can't outlast the deadline.
        await new Promise((resolve) => setImmediate(resolve))
        closing = session.dispose()
      }
    }
  } finally {
    clearTimeout(timer)
  }
}
