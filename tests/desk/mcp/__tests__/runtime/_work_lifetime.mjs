// A test can lose a worker to a terminal, a serve restart or an interruption.
// Register before running any of its code, not when its agent gets around to reporting a PID.
import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { readProcessStart } from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"

async function stopWorker(name) {
  const [id, encoded] = name.split(" ")
  const pid = Number(id)
  const start = decodeURIComponent(encoded)
  if (!Number.isSafeInteger(pid) || pid <= 1 || !start) throw new Error(`Invalid test worker: ${name}`)
  let sent
  const finish = Date.now() + 10_000
  for (;;) {
    try {
      process.kill(pid, 0)
      if (Date.now() >= finish) throw new Error(`Couldn't confirm exit of test worker ${pid}`)
      // A second TERM can interrupt coverage reporting. Only escalate if the same worker is stuck.
      const signal = Date.now() < finish - 5000 ? "SIGTERM" : "SIGKILL"
      if (sent !== signal) {
        const current = await readProcessStart(pid)
        // Unreadable isn't gone. Try again, but don't signal it.
        if (current && current !== start) return
        if (current) {
          process.kill(pid, signal)
          sent = signal
        }
      }
    } catch (error) {
      if (error.code === "ESRCH") return
      throw error
    }
    await sleep(100)
  }
}

async function stopWorkers(dir) {
  // Only the test holds the other end, even when it dies without running its hooks.
  await new Promise((resolve) => process.stdin.on("close", resolve).resume())
  // A late terminal either registered before the rename or can't start work.
  const closed = `${dir}-closed`
  renameSync(dir, closed)
  await Promise.all(readdirSync(closed).map(stopWorker))
}

const dir = process.env.DESK_TEST_WORK_PROCESSES
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await stopWorkers(process.argv[2])
} else if (process.argv[2] === "work" && ["run", "serve"].includes(process.argv[3])) {
  const start = await readProcessStart(process.pid)
  if (!start) throw new Error("Couldn't identify the test worker")
  mkdirSync(path.join(dir, `${process.pid} ${encodeURIComponent(start)}`))
} else {
  // A stand-in agent can start before its guard knows its PID. A claim check can outlive a paused runner.
  const check = () => { if (!existsSync(dir)) process.exit(1) }
  check()
  setInterval(check, 500).unref()
}
