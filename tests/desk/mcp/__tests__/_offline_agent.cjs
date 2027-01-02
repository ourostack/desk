// Stands in for Claude Code, installed on PATH the way npm installs it, so the boot-acceptance CLI finds and starts it as it would the real one.
const { spawn } = require("node:child_process")
const { appendFileSync, chmodSync, mkdirSync, writeFileSync } = require("node:fs")
const path = require("node:path")

/** Installs the stand-in in `dir`, a folder for PATH. `mode` chooses how it answers, refuses sign-in, crashes or leaves a detached program running. */
function installOfflineAgent(dir, mode) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "claude.js"), `require(${JSON.stringify(__filename)}).run(${JSON.stringify(mode)})\n`)
  if (process.platform === "win32") writeFileSync(path.join(dir, "claude.cmd"), `@ECHO off\r\nSET dp0=%~dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\claude.js" %*\r\n`)
  else {
    writeFileSync(path.join(dir, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "claude.js")}" "$@"\n`)
    chmodSync(path.join(dir, "claude"), 0o755)
  }
}

function run(mode) {
  const args = process.argv.slice(2)
  if (args[0] !== "-p") throw new Error(`unexpected arguments: ${args.join(" ")}`)
  if (mode.startsWith("crash") || mode.startsWith("refuse")) {
    appendFileSync(path.join(process.env.USERPROFILE, ".cache", "startup-attempts"), `${args.includes("--resume") ? "resume" : "first"}\n`)
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "offline-session" }))
    if (mode === "refuse-result") {
      console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Please run /login"] }))
    } else if (mode === "refuse") {
      console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }))
    } else if (mode === "crash-result") {
      console.log(JSON.stringify({ type: "result", is_error: true, result: "Failed to initialize the CLI: could not load the runtime" }))
    } else {
      console.error(mode === "crash" ? "offline agent: a library is missing" : "Please run /login")
    }
    process.exitCode = 3
    return
  }
  const reply = args.includes("--resume") ? "Offline critique." : "You have watering-schedule-api in progress."
  // Written the way an agent on Windows finds its home, so a broken cache link or the operator's own profile fails the test.
  appendFileSync(path.join(process.env.USERPROFILE, ".cache", "offline-agent.log"), `${reply}\n`)
  if (mode === "leave" && !args.includes("--resume")) {
    const left = spawn(process.execPath, ["-e", "setTimeout(() => {}, 90000)"], { detached: process.platform === "win32", stdio: "ignore", windowsHide: true })
    left.unref()
    writeFileSync(path.join(process.env.USERPROFILE, ".cache", "left-running"), String(left.pid))
  }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "offline-session" }))
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply, total_cost_usd: 0, session_id: "offline-session" }))
}

module.exports = { installOfflineAgent, run }
