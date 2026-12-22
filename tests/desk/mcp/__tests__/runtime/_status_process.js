import "../_isolated_env.mjs"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { pathToFileURL } from "node:url"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import nativeFs from "node:fs"
import Database from "../../../../../plugins/desk/mcp/src/db/sqlite.js"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"

// Linux counts nanoseconds spent runnable but waiting for a CPU in the second field.
// Read on the answering thread so a worker's wait never counts against this call.
function runQueueMs() {
  if (process.platform !== "linux") return null
  try {
    const match = /^\d+\s+(\d+)\s+\d+\s*$/u.exec(readFileSync("/proc/thread-self/schedstat", "utf8"))
    return match ? Number(match[1]) / 1e6 : null
  } catch {
    return null
  }
}

const [seam, marker, phase = "rootStatus"] = process.argv.slice(2)
// Written whole, by rename, so a reader never sees an empty or partial marker.
const record = (value) => {
  writeFileSync(`${marker}.${process.pid}`, JSON.stringify(value))
  renameSync(`${marker}.${process.pid}`, marker)
}
const children = new Set()
const readers = new Set()
let maxReaders = 0
const originalExecFile = childProcess.execFile
childProcess.execFile = (file, args, ...rest) => {
  // Keep the canonical shared identity while confining every journal transport to the fixture's bare repository.
  const local = process.env.DESK_STATUS_FIXTURE_ORIGIN
  const argv = file === "git" && ["ls-remote", "fetch", "push"].some((command) => args.includes(command)) && local
    ? args.map((arg) => arg === "origin" ? local : arg) : args
  return originalExecFile(file, argv, ...rest)
}
const originalFork = childProcess.fork
childProcess.fork = (file, args, options) => {
  const child = originalFork(file, args, String(file).endsWith("status-inspection-child.js")
    ? { ...options, execArgv: ["--import", pathToFileURL(seam).href] } : options)
  children.add(child)
  if (String(file).endsWith("status-inspection-child.js")) {
    readers.add(child)
    maxReaders = Math.max(maxReaders, readers.size)
    child.once("exit", () => readers.delete(child))
  }
  child.once("exit", () => children.delete(child))
  return child
}
syncBuiltinESMExports()
const originalPrepare = Database.prototype.prepare
Database.prototype.prepare = function(...args) {
  if (phase !== "rootStatus" && new Error().stack.includes(phase)) {
    record({ pid: process.pid, root: "main-thread" })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
  }
  const exists = nativeFs.existsSync
  nativeFs.existsSync = function(...args) {
    if (phase === "rootStatus" && new Error().stack.includes(phase)) {
      record({ pid: process.pid, root: "main-thread" })
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
    }
    return exists.apply(this, args)
  }
  syncBuiltinESMExports()
  return originalPrepare.apply(this, args)
}
const handle = await main({
  argv: [], env: process.env,
  admissionKickoffMs: 0, runtimeInspector: null,
  runtimeImporter: async () => server,
})
const callTool = handle.session.callTool
handle.session.callTool = async (request) => {
  const start = performance.now()
  const cpu = process.cpuUsage()
  const loop = performance.eventLoopUtilization()
  const before = runQueueMs()
  const result = await callTool(request)
  const after = runQueueMs()
  const elapsedMs = performance.now() - start
  const { user, system } = process.cpuUsage(cpu)
  const { active, idle } = performance.eventLoopUtilization(loop)
  // Keep the measurement on its own test reply, even if shutdown fails before the IPC report.
  const dispatch = { elapsedMs, runQueueMs: before === null || after === null ? null : after - before,
    cpuMs: (user + system) / 1000, activeMs: active, idleMs: idle }
  return { ...result, _meta: { ...result._meta, dispatch } }
}
await handle.closed
// A successfully closed session cannot leave status readers.
if (children.size !== 0) {
  process.stderr.write(`status qualification leaked ${children.size} owned children\n`)
  process.exitCode = 1
}
if (process.connected) {
  process.send({ type: "closed", children: children.size,
    inspected: JSON.parse(readFileSync(marker, "utf8")).pid, maxReaders }, () => process.disconnect())
}
