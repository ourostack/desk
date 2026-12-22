// Windows refuses to replace a file while anyone has it open. This makes any platform do the same for one reader of `file`.

import nativeFs, { promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"

/**
 * Runs `calls` at once. The first asynchronous read of `file` stays open until one of them ends, and a synchronous rename onto `file`
 * fails with EPERM meanwhile. Rejects with the first call's error, once every call has ended.
 */
export async function callsAgainstOpenReader(t, file, calls) {
  const { readFile } = fs
  const { renameSync } = nativeFs
  const release = Promise.withResolvers()
  let reading = false
  t.mock.method(fs, "readFile", async (target, ...args) => {
    if (target !== file || reading) return readFile(target, ...args)
    reading = true
    await release.promise
    reading = false
    return readFile(target, ...args)
  })
  t.mock.method(nativeFs, "renameSync", (from, to) => {
    if (to === file && reading) throw Object.assign(new Error("the file is open"), { code: "EPERM" })
    return renameSync(from, to)
  })
  syncBuiltinESMExports()
  try {
    const results = await Promise.allSettled(calls.map((call) => call().finally(release.resolve)))
    for (const result of results) if (result.status === "rejected") throw result.reason
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}
