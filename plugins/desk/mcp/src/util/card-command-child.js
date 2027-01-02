import { spawn } from "node:child_process"
import { linkSync, rmSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { text } from "node:stream/consumers"
import { stopTree } from "../runtime/spawn-git-async.js"

const file = process.argv[2]
const { command, args, options } = JSON.parse(await text(process.stdin))
// This process leads its POSIX group. On Windows the outer job owns every descendant.
const ready = `${file}.ready`
const owner = process.platform === "win32" ? Number(process.env.DESK_CARD_COMMAND_OWNER) : process.pid
writeFileSync(ready, JSON.stringify({ pid: owner, host: hostname(), contained: process.platform === "win32" }), { flag: "wx", mode: 0o600 })
try {
  linkSync(ready, `${file}.owner`)
} catch (error) {
  if (error.code !== "EEXIST") throw error
  process.stdout.write(JSON.stringify({ status: null, stdout: "", stderr: "The interrupted card command was cancelled before Git started." }))
  process.exit(0)
} finally {
  rmSync(ready, { force: true })
}
if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error("Desk has no command custodian; Git was not started.")
const child = spawn(command, args, { ...options, detached: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
const stdout = []
const stderr = []
let error
let stopped
const timer = setTimeout(() => {
  error = Object.assign(new Error("Git's card command timed out"), { code: "ETIMEDOUT" })
  // Git shares our group on POSIX; terminate it directly, then let the caller
  // observe any remaining hooks through this group's custody record.
  if (process.platform === "win32") stopped = stopTree(child, () => {})
  else child.kill("SIGTERM")
}, options.timeout)
child.on("error", failure => { error = failure })
child.stdin.on("error", () => {})
child.stdin.end(options.input)
child.stdout.on("data", data => stdout.push(data))
child.stderr.on("data", data => stderr.push(data))
child.on("close", (status, signal) => {
  clearTimeout(timer)
  stopped?.()
  process.stdout.write(JSON.stringify({
    status, signal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
    ...(error ? { error: { code: error.code, message: error.message } } : {}),
  }))
})
