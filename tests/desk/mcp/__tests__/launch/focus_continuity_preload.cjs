// Test preload: records each Desk process that starts, as one JSON line, in the file DESK_TEST_PROCESS_LOG names.
const { appendFileSync } = require("node:fs")
if (process.env.DESK_TEST_PROCESS_LOG) {
  appendFileSync(process.env.DESK_TEST_PROCESS_LOG, `${JSON.stringify({ pid: process.pid, argv1: process.argv[1] ?? null, ipc: typeof process.send === "function", bootContext: process.env.DESK_MCP_BOOT_CONTEXT, architecture: process.env.PROCESSOR_ARCHITECTURE })}\n`)
}
// Records the pid of each child process whose input this process has closed, one per line, in the file DESK_TEST_INPUT_CLOSED_LOG names.
if (process.env.DESK_TEST_INPUT_CLOSED_LOG) {
  const childProcess = require("node:child_process")
  const { spawn } = childProcess
  childProcess.spawn = function (...args) {
    const child = spawn.apply(this, args)
    child.stdin?.once("finish", () => appendFileSync(process.env.DESK_TEST_INPUT_CLOSED_LOG, `${child.pid}\n`))
    return child
  }
}
