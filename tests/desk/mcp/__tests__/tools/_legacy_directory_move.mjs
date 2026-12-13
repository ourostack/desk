import { promises as fs } from "node:fs"
import path from "node:path"
import { spawn as spawnChild } from "node:child_process"
import { performance } from "node:perf_hooks"

// These cooked bytes are the qualified Windows PowerShell 5.1 Directory.Move program.
// The move runs through a pre-JITted CLR DynamicMethod so expected Directory.Move refusals
// never throw into PowerShell's MethodInvocationException/ErrorRecord cold-load path, and
// JSON uses JavaScriptSerializer directly so Microsoft.PowerShell.Utility is never loaded.
const PROGRAM = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Build-DirectoryMoveInvoker {
  $dm = New-Object System.Reflection.Emit.DynamicMethod(
    'DeskLegacyDirectoryMove', [object[]], [type[]]@([string], [string]))
  $il = $dm.GetILGenerator()
  $res = $il.DeclareLocal([object[]])
  $ex = $il.DeclareLocal([System.Exception])
  $move = [System.IO.Directory].GetMethod('Move', [type[]]@([string], [string]))
  $getBase = [System.Exception].GetMethod('GetBaseException', [type[]]@())
  $getType = [object].GetMethod('GetType', [type[]]@())
  $getFullName = [type].GetProperty('FullName').GetGetMethod()
  $getHResult = [System.Exception].GetProperty('HResult').GetGetMethod()
  $op = [System.Reflection.Emit.OpCodes]
  [void]$il.BeginExceptionBlock()
  $il.Emit($op::Ldarg_0)
  $il.Emit($op::Ldarg_1)
  $il.Emit($op::Call, $move)
  $il.Emit($op::Ldc_I4_3)
  $il.Emit($op::Newarr, [object])
  $il.Emit($op::Dup)
  $il.Emit($op::Ldc_I4_0)
  $il.Emit($op::Ldc_I4_1)
  $il.Emit($op::Box, [bool])
  $il.Emit($op::Stelem_Ref)
  $il.Emit($op::Stloc, $res)
  $il.BeginCatchBlock([System.Exception])
  $il.Emit($op::Callvirt, $getBase)
  $il.Emit($op::Stloc, $ex)
  $il.Emit($op::Ldc_I4_3)
  $il.Emit($op::Newarr, [object])
  $il.Emit($op::Dup)
  $il.Emit($op::Ldc_I4_0)
  $il.Emit($op::Ldc_I4_0)
  $il.Emit($op::Box, [bool])
  $il.Emit($op::Stelem_Ref)
  $il.Emit($op::Dup)
  $il.Emit($op::Ldc_I4_1)
  $il.Emit($op::Ldloc, $ex)
  $il.Emit($op::Callvirt, $getType)
  $il.Emit($op::Callvirt, $getFullName)
  $il.Emit($op::Stelem_Ref)
  $il.Emit($op::Dup)
  $il.Emit($op::Ldc_I4_2)
  $il.Emit($op::Ldloc, $ex)
  $il.Emit($op::Callvirt, $getHResult)
  $il.Emit($op::Box, [int])
  $il.Emit($op::Stelem_Ref)
  $il.Emit($op::Stloc, $res)
  $il.EndExceptionBlock()
  $il.Emit($op::Ldloc, $res)
  $il.Emit($op::Ret)
  $delegate = $dm.CreateDelegate([System.Func[string, string, object[]]])
  [System.Runtime.CompilerServices.RuntimeHelpers]::PrepareDelegate($delegate)
  return $delegate
}
$exitCode = 4
try {
  [void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  $script:json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $mover = Build-DirectoryMoveInvoker
  $line = [Console]::ReadLine()
  if ($null -eq $line -or $line.Length -gt 16384) { throw 'invalid_owned_input' }
  $request = $script:json.DeserializeObject($line)
  if ($request -isnot [Collections.IDictionary] -or !$request.ContainsKey('source') -or $request['source'] -isnot [string] -or
      !$request['source'] -or !$request.ContainsKey('destination') -or $request['destination'] -isnot [string] -or
      !$request['destination']) { throw 'invalid_owned_input' }
  $ready = @{
    state = 'ready'; pid = $PID
    powershell = $PSVersionTable.PSVersion.ToString()
    edition = [string]$PSVersionTable.PSEdition
    runtime = [Environment]::Version.ToString()
    api = 'System.IO.Directory.Move'
  }
  [Console]::WriteLine($script:json.Serialize($ready))
  [Console]::Out.Flush()
  if ([Console]::ReadLine() -cne 'move') {
    $exitCode = 2
  } else {
    $outcome = $mover.Invoke($request['source'], $request['destination'])
    $moved = [bool]$outcome[0]
    $answer = @{ state = 'result'; moved = $moved; exception = $outcome[1]; hresult = $outcome[2] }
    [Console]::WriteLine($script:json.Serialize($answer))
    [Console]::Out.Flush()
    if ($moved) { $exitCode = 0 } else { $exitCode = 3 }
  }
} catch {
  [Console]::WriteLine('{"state":"program_error"}')
  [Console]::Out.Flush()
  $exitCode = 4
}
exit $exitCode
`

function supported(file) {
  // Only qualified drive-absolute DOS paths, <248 UTF-16 units, not UNC,
  // device/verbatim namespaces or long-path normalization. Never repair a spelling.
  if (typeof file !== "string" || !/^[A-Za-z]:\\/u.test(file) || file.length >= 248 ||
      /[/:<>"|?*\u0000-\u001f]/u.test(file.slice(2)) ||
      file.slice(3).split("\\").some(component =>
        component === "." || component === ".." || /[. ]$/u.test(component) ||
        /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[ .]|$)/iu.test(component)))
    throw new Error("task_archive: unsupported Windows archive path; no native move was released")
}

const problem = reason => new Error(`task_archive: native directory move ${reason}`)
const version = value => typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}$/u.test(value)
const exception = value => typeof value === "string" &&
  /^System\.(?:IO\.[A-Za-z]{1,64}Exception|UnauthorizedAccessException|ArgumentException|NotSupportedException|Security\.SecurityException)$/u.test(value)

// PowerShell starts in up to about 7 s at p99 and 20 s at worst on a loaded hosted Windows runner (the ACL probe measured 7.2 s), so readiness gets its own bound; the move's acknowledgement stays at 5 s.
export const NATIVE_READINESS_MS = 30000

// Dependencies are internal JS seams for protocol tests, never MCP input.
export async function moveArchive(source, destination, beforeMove, {
  platform = process.platform, spawn = spawnChild, realpath = fs.realpath, env = process.env,
  setTimeout: startTimer = setTimeout, clearTimeout: stopTimer = clearTimeout,
} = {}) {
  if (platform !== "win32") {
    await beforeMove()
    await fs.rename(source, destination)
    return
  }
  supported(source)
  supported(destination)
  let physicalSource, physicalParent
  try {
    physicalSource = await realpath(source)
    physicalParent = await realpath(path.win32.dirname(destination))
  } catch { throw problem("path resolution unavailable; no native move was released") }
  supported(physicalSource)
  supported(physicalParent)
  supported(path.win32.join(physicalParent, path.win32.basename(destination)))
  const systemRoot = env.SystemRoot || env.SYSTEMROOT
  if (!systemRoot) throw problem("runtime unavailable; no native move was released")
  const timings = { spawnToReadyMs: null, releaseToResultMs: null, releaseToExitMs: null, releaseToCloseMs: null }
  const state = { released: false, closed: false, forced: false, movement: "not_released", retirement: "confirmed", timings }
  const elapsedMs = start => Math.max(0, Math.round((performance.now() - start) * 10) / 10)
  const spawnedAt = performance.now()
  let releasedAt = null
  let child
  try {
    child = spawn(path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PROGRAM],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env })
  } catch { throw Object.assign(problem("spawn unavailable"), { archiveMove: state }) }

  function bounded(promise, ms, label) {
    let timer
    return Promise.race([promise, new Promise((_, reject) => {
      timer = startTimer(() => reject(problem(label)), ms)
    })]).finally(() => stopTimer(timer))
  }
  let output = "", stdoutBytes = 0, stderrBytes = 0, issue = null, readyItem = null, result = null
  let readyResolve, readyReject, closeResolve, exitCode, exitSignal
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const closed = new Promise(resolve => { closeResolve = resolve })
  function fail(reason) {
    issue ??= problem(reason)
    readyReject(issue)
  }
  child.on("error", () => fail("spawn unavailable"))
  child.stdin.on("error", () => fail("input unavailable"))
  child.stdout.on("data", chunk => {
    stdoutBytes += chunk.length
    if (stdoutBytes > 16384) { fail("output exceeded its bound"); return }
    output += chunk.toString("utf8")
    for (;;) {
      const newline = output.indexOf("\n")
      if (newline === -1) break
      const line = output.slice(0, newline).trim()
      output = output.slice(newline + 1)
      let item
      try { item = JSON.parse(line) } catch { fail("response is not JSON"); continue }
      if (item?.state === "ready" && readyItem === null && !state.released && item.pid === child.pid &&
          version(item.powershell) && version(item.runtime) && item.edition === "Desktop" && item.api === "System.IO.Directory.Move") {
        readyItem = item
        timings.spawnToReadyMs = elapsedMs(spawnedAt)
        state.runtime = { powershell: item.powershell, runtime: item.runtime, edition: "Desktop" }
        readyResolve()
      } else if (item?.state === "result" && state.released && result === null &&
          (item.moved === true && item.exception === null && item.hresult === null ||
           item.moved === false && exception(item.exception) && Number.isInteger(item.hresult) &&
           item.hresult >= -2147483648 && item.hresult <= 2147483647)) {
        if (releasedAt !== null) timings.releaseToResultMs = elapsedMs(releasedAt)
        result = { moved: item.moved, exception: item.exception, hresult: item.hresult }
      } else fail("response has an unexpected state")
    }
  })
  child.stderr.on("data", chunk => {
    stderrBytes += chunk.length
    if (stderrBytes > 16384) fail("diagnostic output exceeded its bound")
  })
  child.once("exit", () => {
    if (releasedAt !== null) timings.releaseToExitMs = elapsedMs(releasedAt)
  })
  child.once("close", (code, signal) => {
    state.closed = true
    if (releasedAt !== null) timings.releaseToCloseMs = elapsedMs(releasedAt)
    exitCode = code
    exitSignal = signal
    if (readyItem === null) fail("closed before readiness")
    closeResolve()
  })
  let failure
  try {
    try { child.stdin.write(JSON.stringify({ source, destination }) + "\n") } catch { fail("input unavailable") }
    await bounded(ready, NATIVE_READINESS_MS, "readiness exceeded its bound")
    await beforeMove()
    if (issue || state.closed) throw issue || problem("closed before release")
    state.released = true
    releasedAt = performance.now()
    try { child.stdin.end("move\n") } catch { throw problem("input unavailable") }
    await bounded(closed, 5000, "acknowledgement exceeded its bound")
    if (issue) throw issue
    if (output.trim() || exitSignal !== null) throw problem("acknowledgement is invalid")
    if (result?.moved === false && exitCode === 3) {
      throw problem("was refused")
    }
    if (result?.moved !== true || exitCode !== 0) throw problem("acknowledgement is missing or invalid")
    state.movement = "confirmed"
  } catch (error) { failure = error }
  finally {
    if (!state.closed) {
      try { child.stdin.end() } catch {
        failure.native_close_failure = "native input closure failed"
      }
      try { await bounded(closed, 2000, "close is unconfirmed") } catch {
        state.forced = true
        try { child.kill() } catch { /* Retirement remains unconfirmed until this handle closes. */ }
        try { await bounded(closed, 2000, "retirement is unconfirmed") } catch {
          state.retirement = "unconfirmed"
        }
        if (state.closed) state.retirement = "forced"
        failure.native_close_failure = `native retirement ${state.retirement}`
      }
    }
    if (state.released) {
      if (!issue && !output.trim() && result?.moved === false && exitCode === 3 &&
          exitSignal === null && state.retirement === "confirmed") {
        state.movement = "refused"
        state.refusal = result
      } else if (failure) state.movement = "unconfirmed"
    }
  }
  if (failure) { failure.archiveMove = state; throw failure }
  return state
}
