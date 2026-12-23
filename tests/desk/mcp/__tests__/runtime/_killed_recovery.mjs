// Runs sync-push.js's recovery in a process of its own and kills it `before` or `after` it moves the branch, as a crash would.
// argv: <before|after> <the pull request gh answers with, as JSON, or null> <the sync-push.js arguments...>
import { spawnSync } from "node:child_process"
import { runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const [side, pull, ...argv] = process.argv.slice(2)
const pr = JSON.parse(pull)
const die = () => process.kill(process.pid, "SIGKILL")
await runSyncPushCli({ argv, spawnGit: (command, args, options) => {
  if (command === "gh") return { status: 0, stdout: JSON.stringify(pr) }
  if (pr !== null && args.includes("get-url")) return { status: 0, stdout: "https://github.example/sample/desk.git\n" }
  if (!args.includes("update-ref")) return spawnSync(command, args, options)
  if (side === "before") die()
  spawnSync(command, args, options)
  die()
} })
