// A process's start time as the operating system reports it: with its PID, it names one process, so a reused PID is never mistaken for the process that recorded it.

import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn } from "node:child_process"
import {
  processStartedAtSync, processStartReaders, readOwnProcessStart, readProcessStart, readProcessStartSync, resetOwnProcessStart, runForText, runForTextSync, windowsPowerShellPath,
} from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"
import { killAndWait } from "../_kill_and_wait.js"

const nativeRead = process.platform === "linux" || process.platform === "darwin" ? false : "reads /proc or ps"

test("this machine: a running process has one start time, read the same way every time, and a later process has another", { skip: nativeRead }, async (t) => {
  const own = await readProcessStart(process.pid)
  assert.match(own, new RegExp(`^${process.platform}:`, "u"))
  assert.equal(await readProcessStart(process.pid), own, "stable across reads")
  // ps reports whole seconds: the later process must start in a later second.
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" })
  t.after(() => killAndWait(sleeper))
  await new Promise((resolve) => sleeper.once("spawn", resolve))
  const other = await readProcessStart(sleeper.pid)
  assert.match(other, new RegExp(`^${process.platform}:`, "u"))
  assert.notEqual(other, own)
  sleeper.kill("SIGKILL")
  await new Promise((resolve) => sleeper.once("exit", resolve))
  assert.equal(await readProcessStart(sleeper.pid), null, "a process that has ended has no start time")
})

test("this machine: the synchronous reader gives the same start time as the async one", { skip: nativeRead }, async () => {
  assert.equal(readProcessStartSync(process.pid), await readProcessStart(process.pid))
})

test("a PID that is not a positive integer, or a platform with no reader, has no start time", async () => {
  for (const pid of [0, -1, 1.5, "7", null]) assert.equal(await readProcessStart(pid), null)
  assert.equal(await readProcessStart(7, { platform: "aix" }), null)
  assert.equal(await readProcessStart(7, { platform: "toString" }), null, "only the platform's own reader")
})

test("platform readers without injected dependencies report an absent process as unknown", async () => {
  for (const read of Object.values(processStartReaders)) {
    assert.equal(await read(2147483647), null)
  }
  assert.equal(await processStartReaders.linux(2147483647, {}), null)
})

test("Linux: field 22 of /proc/<pid>/stat, counted after the command name, with the boot id", async () => {
  const files = {
    "/proc/7/stat": "7 (a) b) c) S 1 7 7 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 12345 1000 10\n",
    "/proc/sys/kernel/random/boot_id": "0f2e-boot\n",
  }
  const read = async (file) => {
    if (!(file in files)) throw Object.assign(new Error("no"), { code: "ENOENT" })
    return files[file]
  }
  assert.equal(await readProcessStart(7, { platform: "linux", read }), "linux:0f2e-boot:12345")
  assert.equal(await readProcessStart(8, { platform: "linux", read }), null, "no such process")
  files["/proc/9/stat"] = "9 (x) S 1\n"
  assert.equal(await readProcessStart(9, { platform: "linux", read }), null, "a stat line too short to hold field 22")
  delete files["/proc/sys/kernel/random/boot_id"]
  assert.equal(await readProcessStart(7, { platform: "linux", read }), "linux:unknown-boot:12345", "no boot id: the ticks alone")
  files["/proc/sys/kernel/random/boot_id"] = "  \n"
  assert.equal(await readProcessStart(7, { platform: "linux", read }), "linux:unknown-boot:12345")
})

test("macOS: ps -o lstart= -p <pid> as an argument array, in UTC and the C locale", async () => {
  const calls = []
  const answer = (text) => async (file, args, options) => { calls.push({ file, args, options }); return text }
  assert.equal(await readProcessStart(7, { platform: "darwin", run: answer("Fri Sep 25 10:00:00 2026    \n") }), "darwin:2026-09-25T10:00:00.000Z")
  assert.deepEqual(calls[0].args, ["-o", "lstart=", "-p", "7"])
  assert.equal(calls[0].file, "/bin/ps")
  assert.deepEqual(calls[0].options.env, { PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" })
  assert.equal(await readProcessStart(7, { platform: "darwin", run: answer(null) }), null, "ps failed: no such process")
  assert.equal(await readProcessStart(7, { platform: "darwin", run: answer("\n") }), null, "an empty answer")
})

test("Windows: the process's own start time, else Win32_Process CreationDate, in UTC, with room for a cold PowerShell", async () => {
  const calls = []
  const answer = (text) => async (file, args, options) => { calls.push({ file, args, options }); return text }
  const env = { SystemRoot: "C:\\Windows" }
  assert.equal(await readProcessStart(7, { platform: "win32", env, run: answer("2026-09-25T10:00:00.1234567Z\r\n") }), "win32:2026-09-25T10:00:00.123Z")
  assert.equal(calls[0].file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
  assert.deepEqual(calls[0].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"])
  assert.match(calls[0].args[3], /GetProcessById\(7\)\.StartTime.*Get-CimInstance Win32_Process -Filter "ProcessId=7"\)\.CreationDate.*ToUniversalTime\(\)/u)
  assert.ok(calls[0].options.timeout >= 30_000, "a first PowerShell start alone was measured at 5.1 seconds")
  assert.equal(calls[0].options.env, env)
  assert.equal(await readProcessStart(7, { platform: "win32", run: answer("") }), null, "no such process prints nothing")
  assert.equal(await readProcessStart(7, { platform: "win32", run: answer(null) }), null)
  assert.equal(calls[1].options.env, process.env, "the default environment")
})

test("Windows: the start time is the one Win32_Process reports, which earlier Desks recorded", { skip: process.platform !== "win32" }, async () => {
  const cim = await runForText(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}").CreationDate.ToUniversalTime().ToString("o")`], { timeout: 60_000, env: process.env })
  assert.equal(await readProcessStart(process.pid), `win32:${new Date(cim.trim()).toISOString()}`)
})

test("Windows: PowerShell is found from SystemRoot, not PATH, so a trimmed environment still reads the start time", () => {
  const exe = (root) => `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  assert.equal(windowsPowerShellPath({ PATH: "", SystemRoot: "D:\\Win" }), exe("D:\\Win"))
  assert.equal(windowsPowerShellPath({ SYSTEMROOT: "E:\\W" }), exe("E:\\W"), "any letter case")
  assert.equal(windowsPowerShellPath({ windir: "F:\\Win" }), exe("F:\\Win"), "windir when SystemRoot is missing")
  assert.equal(windowsPowerShellPath({ SystemRoot: "relative", windir: "  " }), exe("C:\\Windows"), "a relative or blank root falls back")
  assert.equal(windowsPowerShellPath({}), exe("C:\\Windows"))
  assert.equal(windowsPowerShellPath(), windowsPowerShellPath(process.env), "the process environment by default")
})

test("runForText resolves with stdout, or null when the command fails or cannot run", async () => {
  // NODE_OPTIONS stripped: these `node -e` children exercise runForText's own plumbing, not anything that needs its
  // own coverage measured, so there is no reason for them to inherit the coverage runner's instrumentation registration.
  const bareEnv = { ...process.env }
  delete bareEnv.NODE_OPTIONS
  assert.equal(await runForText(process.execPath, ["-e", "process.stdout.write('hi')"], { timeout: 10000, env: bareEnv }), "hi")
  assert.equal(await runForText(process.execPath, ["-e", "process.exit(3)"], { timeout: 10000, env: bareEnv }), null)
  assert.equal(await runForText("/no/such/command", [], { timeout: 10000, env: bareEnv }), null)
  assert.equal(runForTextSync(process.execPath, ["-e", "process.stdout.write('hi')"], { timeout: 10000, env: bareEnv }), "hi")
  assert.equal(runForTextSync(process.execPath, ["-e", "process.exit(3)"], { timeout: 10000, env: bareEnv }), null)
})

test("the synchronous readers give the values the async ones do, from the same sources, and no start time when a read fails", async () => {
  const fields = ["S", ...Array(18).fill("0"), "12345", "0"]
  const files = { "/proc/7/stat": `7 (node) ${fields.join(" ")}\n`, "/proc/sys/kernel/random/boot_id": "boot-1\n" }
  const read = (file) => {
    if (Object.hasOwn(files, file)) return files[file]
    throw new Error(`no ${file}`)
  }
  assert.equal(readProcessStartSync(7, { platform: "linux", read }), "linux:boot-1:12345")
  assert.equal(readProcessStartSync(7, { platform: "linux", read }), await readProcessStart(7, { platform: "linux", read: async (file) => read(file) }))
  files["/proc/sys/kernel/random/boot_id"] = "\n"
  assert.equal(readProcessStartSync(7, { platform: "linux", read }), "linux:unknown-boot:12345", "an empty boot id is no boot id")
  delete files["/proc/sys/kernel/random/boot_id"]
  assert.equal(readProcessStartSync(7, { platform: "linux", read }), "linux:unknown-boot:12345", "without a boot id, the ticks alone")
  assert.equal(readProcessStartSync(8, { platform: "linux", read }), null, "no such process")
  files["/proc/9/stat"] = "9 (x) S"
  assert.equal(readProcessStartSync(9, { platform: "linux", read }), null, "no start field")

  assert.equal(readProcessStartSync(7, { platform: "darwin", run: () => "Fri Sep 25 10:00:00 2026\n" }), "darwin:2026-09-25T10:00:00.000Z")
  assert.equal(readProcessStartSync(7, { platform: "darwin", run: () => null }), null, "ps failed")
  assert.equal(readProcessStartSync(7, { platform: "win32", run: () => "2026-09-25T10:00:00Z", env: {} }), "win32:2026-09-25T10:00:00.000Z")
  assert.equal(readProcessStartSync(7, { platform: "win32", run: () => null, env: {} }), null, "the PowerShell read failed")
  assert.equal(readProcessStartSync(0, { platform: "linux", read }), null, "not a positive PID")
  assert.equal(readProcessStartSync(7, { platform: "freebsd", read }), null, "a platform with no reader")
  // No reader injected: the real defaults read this machine, which may have no such source (no /proc, no ps, no PowerShell here).
  const ownLinux = readProcessStartSync(process.pid, { platform: "linux" })
  if (process.platform === "linux") assert.match(ownLinux, /^linux:/u)
  else assert.equal(ownLinux, null)
  const ownDarwin = readProcessStartSync(process.pid, { platform: "darwin" })
  assert.ok(ownDarwin === null || /^darwin:/u.test(ownDarwin))
  const ownWin32 = readProcessStartSync(process.pid, { platform: "win32" })
  assert.ok(ownWin32 === null || /^win32:/u.test(ownWin32))
})

test("this process's own start time is read once, and a failed read is not cached", async (t) => {
  t.after(resetOwnProcessStart)
  resetOwnProcessStart()
  let reads = 0
  const read = async (pid) => { reads += 1; return `test:${pid}` }
  assert.equal(await readOwnProcessStart({ pid: 5, read }), "test:5")
  assert.equal(await readOwnProcessStart({ pid: 6, read }), "test:5", "cached")
  assert.equal(reads, 1)

  resetOwnProcessStart()
  let attempts = 0
  assert.equal(await readOwnProcessStart({ read: async () => { attempts += 1; return null } }), null)
  assert.equal(await readOwnProcessStart({ read: async () => { attempts += 1; return "" } }), null)
  assert.equal(await readOwnProcessStart({ read: async () => { attempts += 1; throw new Error("boom") } }), null)
  assert.equal(await readOwnProcessStart({ read: () => { attempts += 1; throw new Error("sync boom") } }), null, "a reader that throws at once")
  assert.equal(await readOwnProcessStart({ pid: 7, read: async (pid) => { attempts += 1; return `recovered:${pid}` } }), "recovered:7")
  assert.equal(await readOwnProcessStart({ pid: 8, read: async () => { attempts += 1; return "should-not-run" } }), "recovered:7", "valid start stays cached")
  assert.equal(attempts, 5)

  // Concurrent callers share one in-flight read, and a stale failing read that settles after a reset never clears a newer cached read.
  resetOwnProcessStart()
  let releaseFirst
  const firstRead = new Promise((resolve) => { releaseFirst = resolve })
  let concurrentReads = 0
  const pendingA = readOwnProcessStart({ read: () => { concurrentReads += 1; return firstRead } })
  const pendingB = readOwnProcessStart({ read: () => { concurrentReads += 1; return Promise.resolve("duplicate") } })
  assert.equal(pendingA, pendingB, "in-flight read is shared")
  resetOwnProcessStart()
  assert.equal(await readOwnProcessStart({ read: async () => "replacement:1" }), "replacement:1")
  releaseFirst(null)
  assert.deepEqual(await Promise.all([pendingA, pendingB]), [null, null])
  assert.equal(concurrentReads, 1, "only the first concurrent reader ran")
  assert.equal(await readOwnProcessStart({ read: async () => "should-not-run" }), "replacement:1", "stale null settlement did not clear replacement")

  resetOwnProcessStart()
  assert.equal(await readOwnProcessStart(), await readProcessStart(process.pid), "the defaults read this process")
})

test("when a process started is never said to be later than it was, or not said at all", () => {
  const read = (ticks) => ({ platform: "linux", read: (file) => {
    if (file.endsWith("boot_id")) return "0f2e-boot\n"
    const start = ticks[file === `/proc/${process.pid}/stat` ? "own" : "other"]
    if (start === undefined) throw Object.assign(new Error("no"), { code: "ENOENT" })
    return `7 (a) S 1 7 7 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${start} 1000 10\n`
  } })
  // Linux: 500 hundredths of a second after this process, less the second it may be off by.
  assert.equal(processStartedAtSync(7, read({ own: 1_000, other: 1_500 })), performance.timeOrigin + 4_000)
  assert.equal(processStartedAtSync(7, read({ own: 1_000 })), null)
  assert.equal(processStartedAtSync(7, read({ other: 1_500 })), null)
  assert.equal(processStartedAtSync(7, { platform: "darwin", run: () => "Sat Jan  2 09:00:00 2027\n" }), Date.parse("2027-01-02T09:00:00Z"))
  assert.equal(processStartedAtSync(7, { platform: "win32", run: () => "2027-01-02T09:00:00.1239999Z\r\n" }), Date.parse("2027-01-02T09:00:00.123Z"))
})

test("this machine: this process didn't start after it started", () => {
  const started = processStartedAtSync(process.pid)
  assert.ok(started !== null && started <= performance.timeOrigin, `${started} is after ${performance.timeOrigin}`)
})
