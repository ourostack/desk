// A test can lose a worker to a terminal, a serve restart or an interruption.
// Register before running any of its code, not when its agent gets around to reporting a PID.
import { mkdirSync, readdirSync, renameSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { readProcessStartSync } from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  // Only the test holds the other end, even when it dies without running its hooks.
  const deadline = setTimeout(() => process.stdin.destroy(), 300_000)
  await new Promise((resolve) => process.stdin.on("close", resolve).resume())
  clearTimeout(deadline)
  // A late terminal either registered before the rename or can't start work.
  const closed = `${dir}-closed`
  renameSync(dir, closed)
  const workers = readdirSync(closed).map((name) => {
    const [id, start] = name.split(" ")
    return { pid: Number(id), start }
  })
  const alive = ({ pid, start }) => readProcessStartSync(pid) === start
  // A second TERM can interrupt coverage reporting. Only escalate if the same worker is stuck.
  let left = workers.filter(alive)
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const { pid, start } of left) {
      if (readProcessStartSync(pid) !== start) continue
      try { process.kill(pid, signal) } catch (error) { if (error.code !== "ESRCH") throw error }
    }
    for (const end = Date.now() + 5000; left.length && Date.now() < end;) {
      await sleep(100)
      left = left.filter(alive)
    }
  }
  if (left.length) throw new Error(`Test workers still running: ${left.map(({ pid }) => pid)}`)
} else if (process.argv[2] === "work" && ["run", "serve"].includes(process.argv[3])) {
  const start = readProcessStartSync(process.pid)
  if (!start) throw new Error("Couldn't identify the test worker")
  mkdirSync(path.join(process.env.DESK_TEST_WORK_PROCESSES, `${process.pid} ${start}`))
}
