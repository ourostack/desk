import childProcess from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"

import { renameWithRetry } from "../../../../../../plugins/desk/mcp/src/util/rename-retry.js"

const execFile = childProcess.execFile
const root = process.cwd()
const control = path.join(root, "repair-head-race")
const desk = path.join(root, "desk")
let switched = false
let replaced = false

childProcess.execFile = function (file, args, options, callback) {
  if (file !== "git" || args[0] !== "-C" || path.relative(desk, args[1]) !== "") {
    return Reflect.apply(execFile, this, arguments)
  }
  return execFile(file, args, options, (error, stdout, stderr) => {
    if (!error && args[2] === "switch" && args[3] === "--no-guess") {
      switched = true
      process.stderr.write("repair-head-race: switched\n")
    }
    if (!error && switched && args[3] === "--show-toplevel" && args[4] === "--absolute-git-dir" &&
        existsSync(control) && (!replaced || readFileSync(control, "utf8") === "keep replacing")) {
      // This location query is inside the inspection, after its first HEAD sample.
      // Replace the real HEAD atomically, retaining main as the checked-out branch.
      const head = path.join(args[1], ".git", "HEAD")
      const lock = `${head}.lock`
      writeFileSync(lock, readFileSync(head), { flag: "wx" })
      // Windows refuses the rename while another process has HEAD open.
      renameWithRetry(lock, head)
      replaced = true
      process.stderr.write("repair-head-race: replaced HEAD\n")
    }
    callback(error, stdout, stderr)
  })
}
syncBuiltinESMExports()
