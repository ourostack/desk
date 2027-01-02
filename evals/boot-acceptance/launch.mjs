// Finding an agent's CLI and starting it, so that nothing the agent started outlives its run.
//
// macOS and Linux: the CLI is the leader of its own process group, and a child that leaves the group ends with the run (lib.mjs `reapRunProcesses`). Windows has no groups, so the CLI runs under a small PowerShell launcher that puts itself in a
// job object first: whatever is started from then on belongs to the job, and Windows ends it all when the launcher ends, however that happens.

import { spawn, spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs"
import * as path from "node:path"
import * as process from "node:process"

const NOT_STARTED = "boot-acceptance could not start the agent: "
const FILE_VAR = "BOOT_ACCEPTANCE_LAUNCH_FILE"
const ARGS_VAR = "BOOT_ACCEPTANCE_LAUNCH_ARGS"

const LAUNCHER = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$code = 1
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Job {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long ProcessTime, JobTime; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Extended info = new Extended();
    info.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(info)) || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new System.ComponentModel.Win32Exception();
  }
}
'@
  [Job]::Enter()
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $env:${FILE_VAR}
  $start.Arguments = $env:${ARGS_VAR}
  $start.WorkingDirectory = (Get-Location).ProviderPath
  $start.UseShellExecute = $false
  $start.EnvironmentVariables.Remove('${FILE_VAR}')
  $start.EnvironmentVariables.Remove('${ARGS_VAR}')
  $start.EnvironmentVariables.Remove('PSModulePath') # PowerShell's own addition
  $agent = [System.Diagnostics.Process]::Start($start)
  $agent.WaitForExit()
  $code = $agent.ExitCode
} catch {
  [Console]::Error.WriteLine('${NOT_STARTED}' + $_.Exception.GetBaseException().Message)
}
[Environment]::Exit($code)
`

const runnable = (file, platform) => {
  try {
    if (!statSync(file).isFile()) return false
    if (platform !== "win32") accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The file that `name` starts from `searchPath`, as an absolute path, or null. Windows adds `.exe` or, for a program npm installed, `.cmd`. */
export function findOnPath(name, { searchPath = process.env.PATH, platform = process.platform, exists = (file) => runnable(file, platform) } = {}) {
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`] : [name]
  const { join, resolve, delimiter } = platform === "win32" ? path.win32 : path.posix
  for (const entry of String(searchPath ?? "").split(delimiter)) {
    const dir = platform === "win32" ? entry.replaceAll('"', "") : entry
    if (dir === "") continue
    for (const file of names) if (exists(join(dir, file))) return resolve(dir, file)
  }
  return null
}

/** Claude Code's CLI: on PATH, or on Windows where its own installer puts it, which isn't always on PATH. */
export function findClaudeBinary({ env = process.env, home, platform = process.platform, exists = (file) => runnable(file, platform) } = {}) {
  const found = findOnPath("claude", { searchPath: env.PATH ?? "", platform, exists })
  if (found !== null || platform !== "win32") return found
  const own = path.win32.join(home, ".local", "bin", "claude.exe")
  return exists(own) ? own : null
}

/**
 * The program and leading arguments that `file` stands for. npm installs a program on Windows as a `.cmd` file, which only `cmd.exe` can run, and `cmd.exe` would
 * read a prompt's `&`, `%` and quotes as its own; so the program that file names is started instead.
 */
export function resolveProgram(file, { read = (name) => readFileSync(name, "utf8"), exists = existsSync, node = process.execPath } = {}) {
  if (!/\.(?:cmd|bat)$/iu.test(file)) return { file, args: [] }
  const dir = path.win32.dirname(file)
  const target = [...read(file).matchAll(/"%(?:~dp0|dp0%)\\?([^"]+\.(?:exe|[cm]?js))"[^"\r\n]*%\*/giu)].at(-1)?.[1]
  if (target === undefined) throw new Error(`no agent was started: ${file} isn't a program npm installed, so the harness can't tell what it runs. Put the agent's own .exe first on PATH.`)
  const program = path.win32.join(dir, target)
  if (/\.exe$/iu.test(program)) return { file: program, args: [] }
  const beside = path.win32.join(dir, "node.exe")
  return { file: exists(beside) ? beside : node, args: [program] }
}

/** One argument as Windows programs read it from their command line. */
const quoted = (arg) => (/^[^\s"]+$/u.test(arg) ? arg : `"${arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`)

/** What to hand to `spawn` or `spawnSync` to run `binary`. */
export function launchCommand({ binary, args, env, platform = process.platform }) {
  if (platform !== "win32") return { command: binary, args, options: { env, detached: true } }
  const program = resolveProgram(binary)
  const powershell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  return {
    command: powershell,
    args: ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(LAUNCHER, "utf16le").toString("base64")],
    options: { env: { ...env, [FILE_VAR]: program.file, [ARGS_VAR]: [...program.args, ...args].map(quoted).join(" ") }, windowsHide: true },
  }
}

/** Why the agent never started, or null when it did. */
export const startProblem = ({ stderr = "", error }) => error?.message ?? (stderr.includes(NOT_STARTED) ? stderr.slice(stderr.indexOf(NOT_STARTED) + NOT_STARTED.length).split(/\r?\n/u)[0] : null)

/** Runs `binary` to its end. */
export function startSync({ binary, args, cwd, env }) {
  const launch = launchCommand({ binary, args, env })
  return spawnSync(launch.command, launch.args, { ...launch.options, detached: false, cwd, encoding: "utf8" })
}

/** Runs `binary` for at most `timeoutMs`, then ends it and what it started. What an agent left running is ended too, except on macOS and Linux a child that left its process group: that ends with the run (lib.mjs `reapRunProcesses`). `startError` says why it never started. */
export function runBinary({ binary, args, cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const launch = launchCommand({ binary, args, env })
    const child = spawn(launch.command, launch.args, { ...launch.options, cwd, stdio: ["ignore", "pipe", "pipe"] })
    const end = () => {
      if (process.platform === "win32") child.kill()
      else try { process.kill(-child.pid, "SIGKILL") } catch { /* none left */ }
    }
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", (d) => { stdout += d })
    child.stderr.on("data", (d) => { stderr += d })
    const timer = setTimeout(() => {
      timedOut = true
      end()
      // A child that left the group can hold the agent's output open, and the call would wait for it.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 1000).unref()
    }, timeoutMs)
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut, startError: error.message }) })
    child.on("close", (status, signal) => {
      clearTimeout(timer)
      end()
      resolve({ status, signal, stdout, stderr, timedOut, startError: startProblem({ stderr }) })
    })
  })
}
