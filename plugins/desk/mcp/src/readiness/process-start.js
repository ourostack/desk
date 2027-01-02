// When a process started, as the operating system reports it: together with its PID this names one process, so a PID that a later process reuses is never mistaken for the process that recorded it.
//
// Desk records its own start time next to a PID it owns (a loop worker). Another session compares it with the start time of whatever process now has that PID: a different start time means the recorded owner has ended.
//
// The value is an opaque string, compared only for equality and read the same way on every read:
// - Linux: `linux:<boot id>:<start ticks>`, from /proc/<pid>/stat field 22 (clock ticks after boot) and the kernel's boot id, which is stable where /proc/stat's boot time can shift by a second;
// - macOS: `darwin:<ISO time>`, from `ps -o lstart= -p <pid>` run with an argument array, in UTC and the C locale so the text never depends on the caller's time zone or language;
// - Windows: `win32:<ISO time>`, from .NET's Process.StartTime, or from Get-CimInstance Win32_Process's CreationDate for a process this account may not open. Both report the same time to the millisecond.
// Anything else, or a process that cannot be read, gives null: the caller then falls back to the PID alone.
//
// Dependency-free, so the session can run it before and without the runtime pack.

import { execFile, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { win32 as winPath } from "node:path"

// A read that hangs ends in null. PowerShell's first start on an idle Windows machine took 2.2 to 5.1 seconds (six GitHub runners, 2026-12-23), so a limit near that made live processes unreadable.
const EXEC_TIMEOUT_MS = { darwin: 5_000, win32: 30_000 }

/** Run `file args` and resolve with its stdout, or null when it fails, times out or cannot run. */
export function runForText(file, args, { timeout, env }) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout, env, maxBuffer: 16_384, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
  })
}

/** The synchronous twin of `runForText`, for callers that cannot await. */
export function runForTextSync(file, args, { timeout, env }) {
  const result = spawnSync(file, args, { encoding: "utf8", timeout, env, maxBuffer: 16_384, windowsHide: true })
  return result.status === 0 ? result.stdout : null
}

const UNKNOWN_BOOT = "unknown-boot"

// The command name (field 2) is in parentheses and may hold spaces or parentheses itself, so fields are counted after the last ")": field 3 is the first.
function linuxStartFrom(stat, boot) {
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  if (!/^\d+$/u.test(ticks ?? "")) return null
  return `linux:${boot}:${ticks}`
}

async function linuxStart(pid, { read = readFile } = {}) {
  let stat
  try {
    stat = await read(`/proc/${pid}/stat`, "utf8")
  } catch {
    return null
  }
  let boot = UNKNOWN_BOOT
  try {
    boot = (await read("/proc/sys/kernel/random/boot_id", "utf8")).trim() || boot
  } catch {
    // A kernel without a boot id: the ticks alone still tell processes of this boot apart.
  }
  return linuxStartFrom(stat, boot)
}

function linuxStartSync(pid, { read = readFileSync }) {
  let stat
  try {
    stat = read(`/proc/${pid}/stat`, "utf8")
  } catch {
    return null
  }
  let boot = UNKNOWN_BOOT
  try {
    boot = read("/proc/sys/kernel/random/boot_id", "utf8").trim() || boot
  } catch {
    // A kernel without a boot id: the ticks alone still tell processes of this boot apart.
  }
  return linuxStartFrom(stat, boot)
}

function darwinStartFrom(text) {
  const when = Date.parse(`${(text ?? "").trim()} UTC`)
  return Number.isFinite(when) ? `darwin:${new Date(when).toISOString()}` : null
}

async function darwinStart(pid, { run = runForText } = {}) {
  return darwinStartFrom(await run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { timeout: EXEC_TIMEOUT_MS.darwin, env: { PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" } }))
}

function darwinStartSync(pid, { run = runForTextSync }) {
  return darwinStartFrom(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { timeout: EXEC_TIMEOUT_MS.darwin, env: { PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" } }))
}

/** The operating system's own Windows PowerShell, from SystemRoot (any letter case, then windir, then C:\Windows), never from PATH: a child with a trimmed environment has no System32 on its PATH. */
export function windowsPowerShellPath(env = process.env) {
  const value = (name) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name && typeof env[candidate] === "string" && env[candidate].trim() !== "")
    return key === undefined ? undefined : env[key].trim()
  }
  const root = [value("systemroot"), value("windir")].find((candidate) => candidate !== undefined && winPath.isAbsolute(candidate)) ?? "C:\\Windows"
  return winPath.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

function win32StartFrom(text) {
  const when = Date.parse((text ?? "").trim())
  return Number.isFinite(when) ? `win32:${new Date(when).toISOString()}` : null
}

function win32Script(pid) {
  return `try { $t = [Diagnostics.Process]::GetProcessById(${pid}).StartTime } catch { $t = $null }; if (-not $t) { $t = (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate }; if ($t) { $t.ToUniversalTime().ToString("o") }`
}

async function win32Start(pid, { run = runForText, env = process.env } = {}) {
  return win32StartFrom(await run(windowsPowerShellPath(env), ["-NoProfile", "-NonInteractive", "-Command", win32Script(pid)], { timeout: EXEC_TIMEOUT_MS.win32, env }))
}

function win32StartSync(pid, { run = runForTextSync, env = process.env }) {
  return win32StartFrom(run(windowsPowerShellPath(env), ["-NoProfile", "-NonInteractive", "-Command", win32Script(pid)], { timeout: EXEC_TIMEOUT_MS.win32, env }))
}

async function unsupportedStart() {
  return null
}

export const processStartReaders = { linux: linuxStart, darwin: darwinStart, win32: win32Start }
const processStartReadersSync = { linux: linuxStartSync, darwin: darwinStartSync, win32: win32StartSync }

/** The start time of process `pid`, or null when it cannot be read (no such process, an unsupported platform or a failed read). */
export async function readProcessStart(pid, { platform = process.platform, ...deps } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const reader = Object.hasOwn(processStartReaders, platform) ? processStartReaders[platform] : unsupportedStart
  return reader(pid, deps)
}

/** `readProcessStart` for synchronous callers: the same value, read with blocking calls. */
export function readProcessStartSync(pid, { platform = process.platform, ...deps } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return Object.hasOwn(processStartReadersSync, platform) ? processStartReadersSync[platform](pid, deps) : null
}

// Linux counts a process's start in hundredths of a second, and two of those counts can't be lined up with a file's time more exactly than this.
const LINUX_TICK_MS = 10
const LINUX_SLACK_MS = 1_000

/**
 * When process `pid` started, in milliseconds on the clock files are stamped with, and never later than it really did. Null when that can't be read.
 * So a file whose time is before it was not written by that process.
 */
export function processStartedAtSync(pid, deps) {
  const start = readProcessStartSync(pid, deps)
  if (start === null) return null
  if (!start.startsWith("linux:")) return Date.parse(start.slice(start.indexOf(":") + 1))
  // Counted from this process, because a container can be told another boot time than the one the kernel counts from.
  const own = readProcessStartSync(process.pid, deps)
  if (own === null) return null
  const ticks = value => Number(value.slice(value.lastIndexOf(":") + 1))
  return performance.timeOrigin + (ticks(start) - ticks(own)) * LINUX_TICK_MS - LINUX_SLACK_MS
}

let selfStart = null

/** This process's own start time, cached once a read succeeds; a failed or null read is cleared so later calls retry. */
export function readOwnProcessStart({ pid = process.pid, read = readProcessStart } = {}) {
  if (selfStart !== null) return selfStart
  const pending = Promise.resolve()
    .then(() => read(pid))
    .catch(() => null)
    .then((value) => {
      const start = typeof value === "string" && value !== "" ? value : null
      if (start === null && selfStart === pending) selfStart = null
      return start
    })
  selfStart = pending
  return pending
}

/** Forget the cached value (tests only). */
export function resetOwnProcessStart() {
  selfStart = null
}
