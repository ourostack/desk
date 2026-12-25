"use strict"

// Dispatch-only probe for the synthetic Desk server and the push workers it starts.
const dir = process.env.DESK_BLACKBOX_WORKER_DIR
const entry = process.argv[1] ?? ""
const push = /[\\/]mcp[\\/]scripts[\\/]sync-push\.js$/u.test(entry)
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

if (push) {
  const os = require("node:os")
  const below = os.constants.priority.PRIORITY_BELOW_NORMAL
  try {
    if (process.env.DESK_BLACKBOX_LOWER_PUSH === "1" && os.getPriority() < below) os.setPriority(0, below)
    record.lowered = os.getPriority() >= below
  } catch { record.lowered = null }
  // Keep the CommonJS and ESM exports identical: Desk uses that identity to choose its fast Git reads.
  const cp = require("node:child_process")
  const spawnSync = cp.spawnSync
  cp.spawnSync = function (cmd, ...args) {
    const start = Date.now()
    try { return spawnSync.call(this, cmd, ...args) }
    finally { if (cmd === "git") add([start, Date.now()]) }
  }
  require("node:module").syncBuiltinESMExports()
} else {
  sample()
  setInterval(sample, 100).unref()
}
process.once("exit", () => {
  if (!push) sample()
  record.end = Date.now()
  try { fs.writeFileSync(file, JSON.stringify(record)) } catch { /* The empty file marks an incomplete observation. */ }
})
