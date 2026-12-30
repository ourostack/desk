const childProcess = require("node:child_process")
const { EventEmitter } = require("node:events")
const { syncBuiltinESMExports } = require("node:module")
const { PassThrough } = require("node:stream")

const spawnSync = childProcess.spawnSync
childProcess.spawnSync = (command, args, options) => {
  if (command !== "git" && command !== "ps") throw new Error(`unexpected subprocess: ${command}`)
  return spawnSync(command, args, options)
}

childProcess.spawn = (command, args) => {
  if (command !== "claude" || args[0] !== "-p") throw new Error(`unexpected agent subprocess: ${command}`)
  const reply = args.includes("--resume") ? "Offline critique." : "You have watering-schedule-api in progress."
  const events = [
    { type: "system", subtype: "init", session_id: "offline-session" },
    { type: "result", subtype: "success", is_error: false, result: reply, total_cost_usd: 0, session_id: "offline-session" },
  ]
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  process.nextTick(() => {
    child.stdout.end(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
    child.stderr.end()
    child.emit("close", 0, null)
  })
  return child
}
syncBuiltinESMExports()
