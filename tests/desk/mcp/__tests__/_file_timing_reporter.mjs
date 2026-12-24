// Test reporter for coverage shards: records how long each test file ran, keyed by its repository-relative path, so the shard weights in tools/desk-build/config/coverage-shards.json can be refreshed from real CI timings.
//
// The coverage runner supplies timings.json explicitly so snapshots survive interruption, independently of buffered TAP output.

import { randomBytes } from "node:crypto"
import { rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { renameWithRetry } from "../../../../plugins/desk/mcp/src/util/rename-retry.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..")

function runnerCpuMs() {
  const { user, system } = process.cpuUsage()
  return Math.round((user + system) / 1000)
}

export default async function* fileTimingReporter(
  source,
  { timingsPath = process.env.DESK_COVERAGE_TIMINGS_PATH, rename, sleep, platform } = {},
) {
  const files = new Map()
  const running = new Map()
  const relative = (file) => path.relative(repoRoot, file).replaceAll(path.sep, "/")
  const snapshot = () => ({
    schema_version: 1,
    file_seconds: Object.fromEntries(
      [...files]
        // Individual tests can report durations before their file finishes.
        .filter(([file]) => !timingsPath || !running.has(file))
        .map(([file, milliseconds]) => [relative(file), Math.round(milliseconds / 100) / 10])
        .sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
    ...(timingsPath ? {
      running_files: [...running].map(([file, progress]) => ({ file: relative(file), ...progress })),
    } : {}),
  })
  const persist = () => {
    if (!timingsPath) return
    const temporary = `${timingsPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(snapshot(), null, 2)}\n`)
      renameWithRetry(temporary, timingsPath, { rename, sleep, platform })
    } catch (error) {
      try {
        rmSync(temporary, { force: true })
      } catch {
        // A cleanup failure never hides the persistence error.
      }
      throw error
    }
  }
  persist()
  for await (const event of source) {
    const { file, name, nesting, details, counts } = event.data ?? {}
    // Node forwards the worker's summary without a nesting level, before the runner finishes the file.
    if (event.type === "test:summary" && running.has(file)) {
      running.get(file).worker_summary = {
        received_at: new Date().toISOString(),
        runner_cpu_ms: runnerCpuMs(),
        tests: Number.isSafeInteger(counts?.tests) ? counts.tests : undefined,
        failed: Number.isSafeInteger(counts?.failed) ? counts.failed : undefined,
      }
      persist()
    }
    if (nesting !== 0 || typeof file !== "string") continue
    if (event.type === "test:dequeue" && name === file) {
      running.set(file, {
        started_at: new Date().toISOString(),
        runner_pid: process.pid,
        runner_cpu_ms_at_start: runnerCpuMs(),
      })
      persist()
    } else if (event.type === "test:complete") {
      files.set(file, Math.max(files.get(file) ?? 0, details?.duration_ms ?? 0))
      if (name === file) {
        running.delete(file)
        persist()
      }
    }
  }
  if (timingsPath) persist()
  else yield `${JSON.stringify(snapshot(), null, 2)}\n`
}
