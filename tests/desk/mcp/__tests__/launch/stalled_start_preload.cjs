// Test preload, with two modes.
// DESK_TEST_SLOW_START (milliseconds): every server's first startup step takes that long, then goes on.
// Otherwise the first Desk server to start never finishes its first startup step, and its clock reads ten minutes ahead of the step's start. Every later server starts normally.
// The hold is on the server's admission worker, so its main thread still answers the host, as a stalled server does.
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs")
const { isMainThread } = require("node:worker_threads")
const file = process.env.DESK_TEST_STALLED_START
const slowMs = Number(process.env.DESK_TEST_SLOW_START ?? 0)
if (file && isMainThread && String(process.argv[1]).endsWith("index.js")) {
  appendFileSync(`${file}.servers`, `${process.pid}\n`)
  if (slowMs === 0) try {
    writeFileSync(file, String(process.pid), { flag: "wx" })
    const now = Date.now
    Date.now = () => now() + 601000
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
}
if (file && !isMainThread && slowMs > 0) {
  // Only the server's first worker, which runs its first step.
  try {
    writeFileSync(`${file}.${process.pid}`, "", { flag: "wx" })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slowMs)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
} else if (file && !isMainThread) {
  let held = null
  try { held = readFileSync(file, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (held === String(process.pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}
