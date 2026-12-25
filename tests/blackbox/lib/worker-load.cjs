"use strict"

// Dispatch-only probe for the synthetic Desk server and the push workers it starts.
const dir = process.env.DESK_BLACKBOX_WORKER_DIR
const entry = process.argv[1] ?? ""
const isPush = file => /[\\/]scripts[\\/]sync-push\.js$/u.test(file ?? "")
const push = isPush(entry)
if (!dir || (!push && !/[\\/]mcp[\\/](?:bootstrap\.cjs|index\.js)$/u.test(entry)) ||
    !require("node:worker_threads").isMainThread) return

const fs = require("node:fs")
const file = require("node:path").join(dir, require("node:crypto").randomUUID())
const record = { role: push ? "push" : "server", start: Date.now(), intervals: [], truncated: false }
try { fs.writeFileSync(file, "", { flag: "wx" }) } catch { return }

function add(row) {
  if (record.intervals.length < 8192) record.intervals.push(row)
  else record.truncated = true
}

function sample() {
  const { user, system } = process.cpuUsage()
  add([Date.now(), (user + system) / 1000])
}

const cp = require("node:child_process")
if (push) {
  record.batches = 0
  const spawnSync = cp.spawnSync
  cp.spawnSync = function (cmd, ...args) {
    const start = Date.now()
    if (cmd === "git" && args[0]?.[2] === "for-each-ref") record.batches++
    try { return spawnSync.call(this, cmd, ...args) }
    finally { if (cmd === "git") add([start, Date.now()]) }
  }
} else {
  record.launched = record.forwarded = 0
  const spawn = cp.spawn
  cp.spawn = function (cmd, ...args) {
    const child = spawn.call(this, cmd, ...args)
    if (isPush(args[0]?.[0]) && child.pid) {
      record.launched++
      const env = args[1]?.env ?? process.env
      if (env.NODE_OPTIONS === process.env.NODE_OPTIONS && env.DESK_BLACKBOX_WORKER_DIR === dir) record.forwarded++
    }
    return child
  }
  sample()
  setInterval(sample, 100).unref()
}
// Keep the CommonJS and ESM exports identical: Desk uses that identity to choose its fast Git reads.
require("node:module").syncBuiltinESMExports()
process.once("exit", () => {
  if (!push) sample()
  record.end = Date.now()
  try { fs.writeFileSync(file, JSON.stringify(record)) } catch { /* The empty file marks an incomplete observation. */ }
})
