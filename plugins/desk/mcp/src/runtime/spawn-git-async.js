// Git run off the event loop, for the commands that can wait on a server. Stopping one ends everything it started.
//
// Git hands a connection to a process of its own (`ssh`, or `git-remote-http` for HTTPS). Stopping Git alone leaves that
// process waiting for as long as the server keeps the connection open (#4471), so here Git leads a process group and the
// whole group is stopped. Windows has no process groups: there `taskkill` ends the tree.

import { execFile, spawn } from "node:child_process"
import * as path from "node:path"
import { inspectionSpawnOptions, reapWithProcess } from "./git-inspection.js"

// Git removes its lock files on SIGTERM, so it gets this long before SIGKILL. The caller waits no longer than this either.
const STOP_GRACE_MS = 2_000
const TASKKILL_TIMEOUT_MS = 30_000

export function windowsTaskkill() {
  const root = ["systemroot", "windir"].map((name) => {
    const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === name)
    return key === undefined ? "" : process.env[key].trim()
  }).find((value) => path.win32.isAbsolute(value)) ?? "C:\\Windows"
  return path.win32.join(root, "System32", "taskkill.exe")
}

/** Signal everything `child` started; on Windows, `child` alone. Does nothing when nothing is left. */
function signalTree(child, signal, platform = process.platform) {
  try {
    if (platform === "win32") child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch {
    // Everything in the group has ended.
  }
}

/**
 * Stop `child` and everything it started. `onGrace` runs if `child` hasn't closed when the grace is over.
 * Returns what to call once it has closed.
 */
export function stopTree(child, onGrace, { platform = process.platform, execFileImpl = execFile, graceMs = STOP_GRACE_MS } = {}) {
  if (platform === "win32") {
    // The tree goes before its root: once Git is gone, nothing links `ssh` to it.
    execFileImpl(windowsTaskkill(), ["/PID", String(child.pid), "/T", "/F"], { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true }, (error) => {
      if (error) signalTree(child, "SIGKILL", platform)
    })
    const waiting = setTimeout(onGrace, graceMs)
    return () => clearTimeout(waiting)
  }
  signalTree(child, "SIGTERM", platform)
  // The group outlives Git for as long as anything in it runs, so this also reaches a connection that ignored SIGTERM.
  // Once only: with the group gone, its number can come to belong to something else.
  let end = () => {
    end = () => {}
    signalTree(child, "SIGKILL", platform)
  }
  const waiting = setTimeout(() => {
    end()
    onGrace()
  }, graceMs)
  return () => {
    clearTimeout(waiting)
    end()
  }
}

/**
 * `spawnSync`'s result shape, without blocking the event loop. After `timeout` milliseconds, Git and everything it
 * started are stopped, and when `signal` aborts too. They are also stopped if this process exits, or is told to stop, first; on
 * Windows only Git is then. `input` is written to its stdin.
 */
export function spawnGitAsync(command, args, { timeout, env, cwd, input, signal: abort, spawnImpl = spawn, stop = stopTree }) {
  return new Promise((resolve) => {
    const stdout = []
    const stderr = []
    let stopped
    let why
    const aborted = () => Object.assign(new Error("Run it again: git was stopped before it finished"), { code: "spawn_git_stopped" })
    if (abort?.aborted) {
      resolve({ status: null, signal: null, stdout: "", stderr: "", error: aborted() })
      return
    }
    const child = spawnImpl(command, args, { env, cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true, ...inspectionSpawnOptions() })
    child.on("error", (error) => resolve({ status: null, signal: null, stdout: "", stderr: "", error }))
    // It never started: `error` follows, and out of file descriptors it has no streams either.
    if (child.pid === undefined) return
    const output = () => ({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    const cutOff = () => resolve({ status: null, signal: "SIGTERM", ...output(), error: why })
    const release = reapWithProcess(child, () => signalTree(child, "SIGTERM"))
    const end = (error) => {
      settle()
      why = error
      stopped = stop(child, () => {
        release()
        cutOff()
      })
    }
    const timer = setTimeout(() => end(Object.assign(Object.assign(new Error("Run it again: git timed out"), { code: "session_sync_run_it_again_git_timed" }), { code: "ETIMEDOUT" })), timeout)
    const onAbort = () => end(aborted())
    const settle = () => {
      clearTimeout(timer)
      abort?.removeEventListener("abort", onAbort)
    }
    abort?.addEventListener("abort", onAbort)
    if (input !== undefined) {
      // A Git that ends before it reads its input answers through its exit code.
      child.stdin.on("error", () => {})
      child.stdin.end(input)
    }
    child.stdout.on("data", (chunk) => stdout.push(chunk))
    child.stderr.on("data", (chunk) => stderr.push(chunk))
    child.on("close", (status, signal) => {
      settle()
      if (stopped === undefined) {
        resolve({ status, signal, ...output() })
        return
      }
      stopped()
      cutOff()
    })
  })
}
