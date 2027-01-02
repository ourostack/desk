// A test can lose a worker to a terminal, a serve restart or an interruption.
// Register before running any of its code, not when its agent gets around to reporting a PID.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { readProcessStart } from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"

export function lives(pid) {
  try {
    process.kill(pid, 0)
    if (process.platform !== "linux") return true
    // A detached worker may already have exited but still be waiting for its new parent to reap it.
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    return !(/^State:\s+Z\b/mu.test(status) && /^Threads:\s+1$/mu.test(status))
  } catch (error) {
    if (error.code === "ESRCH") return false
    // A missing or temporarily unreadable status isn't proof of exit. Only a verified identity can be signalled.
    if (["ENOENT", "EMFILE", "ENFILE", "EAGAIN", "EINTR", "EIO"].includes(error.code)) return true
    throw error
  }
}

async function identity(pid) {
  const start = await readProcessStart(pid)
  return start?.startsWith("linux:unknown-boot:") ? null : start
}

async function stopWorker(name) {
  const [id, encoded] = name.split(" ")
  const pid = Number(id)
  const start = decodeURIComponent(encoded)
  if (!Number.isSafeInteger(pid) || pid <= 1 || !start) throw new Error(`Invalid test worker: ${name}`)
  let sent
  const started = Date.now()
  while (lives(pid)) {
    try {
      // Leave time to retry even a timed-out identity check (5s on macOS, 30s on Windows).
      const elapsed = Date.now() - started
      if (elapsed >= 45_000) throw new Error(`Couldn't confirm exit of test worker ${pid}`)
      // A second TERM can interrupt coverage reporting. Only escalate if the same worker is stuck.
      const signal = elapsed < 5000 ? "SIGTERM" : "SIGKILL"
      if (sent !== signal) {
        const current = await identity(pid)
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

export async function stopWorkers(dir) {
  // A late terminal either registered before the rename or can't start work.
  const closed = `${dir}-closed`
  renameSync(dir, closed)
  const results = await Promise.allSettled(readdirSync(closed).map(stopWorker))
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason)
  if (errors.length) throw new AggregateError(errors, "Couldn't end all the test workers")
}

const dir = process.env.DESK_TEST_WORK_PROCESSES
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only the test holds the other end, even when it dies without running its hooks.
  await new Promise((resolve) => process.stdin.on("close", resolve).resume())
  await stopWorkers(process.argv[2])
} else if (dir && process.argv[2] === "work" && ["run", "serve"].includes(process.argv[3])) {
  const start = await identity(process.pid)
  if (!start) throw new Error("Couldn't identify the test worker")
  mkdirSync(path.join(dir, `${process.pid} ${encodeURIComponent(start)}`))
} else if (dir) {
  // A stand-in agent can start before its guard knows its PID. A claim check can outlive a paused runner.
  const check = () => { if (!existsSync(dir)) process.exit(1) }
  check()
  setInterval(check, 500).unref()
}
