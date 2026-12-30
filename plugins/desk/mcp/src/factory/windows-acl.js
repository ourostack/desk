// Native Windows ACL primitive for private state roots on this machine (the
// factory outbox via `factory/outbox.js`).
//
// POSIX hosts protect a store with owner-only 0700/0600 modes. Windows has no
// equivalent, so this module constrains the real NTFS DACL instead: exactly one
// access rule, allowing only the current user's SID FullControl, with inherited
// rules cut off. It uses the ACL APIs already present on every Windows install
// (Windows PowerShell over System.Security.AccessControl) — no new dependency,
// no crypto, and no pretence that a chmod protects anything here.
//
// This module owns one thing: applying and verifying that protection on paths
// the caller has already created and validated. It creates no files or
// directories, resolves no store location, and picks no namespace — every path
// it touches is one the caller handed it.
//
// `label` prefixes every error message (default `desk_feedback`, the name of
// this module's original caller); the factory outbox passes `desk_factory`
// so its own refusals read as its own. This lives under `src/factory/`, which
// may only import `node:` built-ins and other `src/factory/` files, so every
// caller (the readiness journal and the factory outbox) can import it.

import { spawn as nodeSpawn } from "node:child_process"
import { lstatSync, statSync } from "node:fs"
import * as path from "node:path"
import { performance } from "node:perf_hooks"

// Resolved from %SystemRoot%, never from PATH: the provider must be the one
// shipped with the operating system, not the first match on a search path.
// The script relies on this pin: GetAccessControl and SetAccessControl are
// instance methods of FileInfo and DirectoryInfo only on .NET Framework, which
// Windows PowerShell 5.1 runs on; PowerShell 7 does not have them.
const PROVIDER_SEGMENTS = ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"]

const DEFAULT_LABEL = "desk_feedback"
const MAX_PATHS = 64
// Covers a cold Windows PowerShell 5.1 start, measured up to about 20 s on hosted runners, plus the provider's own work (#626).
const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_IDLE_MS = 60_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const ENTRY_FIELDS = new Set(["path", "kind", "created"])
const KINDS = new Set(["directory", "file"])
const TRANSIENT_READBACK = new Set(["acl_inherited_rules", "acl_rule_count"])
const SID_PATTERN = /^S-1-[\d-]+$/u

// Loads the commands both programs use by name. Without this, PowerShell looks for the first one by reading every module on the machine,
// which took 12 to 33 s on a hosted runner whenever its record of them was not at hand, and under one second this way.
const LOAD_COMMANDS = `$PSModuleAutoLoadingPreference = 'None'
Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Security, Microsoft.PowerShell.Utility`

// The whole program, fixed at build time. Paths never appear in it — they
// arrive as JSON on stdin — so there is nothing for a path to inject into.
// It constrains the DACL, writes it, then re-reads it and proves the result,
// failing loudly rather than reporting an unverified success.
const ACL_PROGRAM = `
$ErrorActionPreference = 'Stop'
${LOAD_COMMANDS}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$self = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$administrators = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
# A refusal carries a stable code beside its words, so the parent decides what to retry from the code, not from the text.
function Fail($code, $message) {
  $failure = New-Object System.Exception($message)
  $failure.Data['code'] = $code
  throw $failure
}
function Protect-Request($request) {
  $results = @()
  foreach ($entry in $request.paths) {
    $target = $entry.path
    $ownerWait = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
      $item = Get-Item -LiteralPath $target -Force
      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        Fail 'acl_reparse_point' "Use a path that is not a reparse point: $target"
      }
      $isDirectory = $item.PSIsContainer
      if ($isDirectory -ne ($entry.kind -eq 'directory')) {
        Fail 'acl_wrong_kind' "Use a path that is a $($entry.kind): $target"
      }
      # Read only Access and Owner: writing the audit section needs SeSecurityPrivilege.
      $acl = $item.GetAccessControl('Access,Owner')
      $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
      if ($entry.created -or $owner -ne $administrators -or $ownerWait.ElapsedMilliseconds -ge 5000) { break }
      # Another caller may have just created this path and not yet handed its default group ownership to the user.
      # Wait without changing it; a different owner or an unfinished handoff still reaches the refusal below.
      Start-Sleep -Milliseconds 50
    }
    $reassigned = $false
    if ($owner -ne $self) {
      if ($entry.created -and $owner -eq $administrators) {
        $acl.SetOwner($self)
        $reassigned = $true
      } else {
        Fail 'acl_foreign_owner' "Use a path you own, not one owned by another user ($owner): $target"
      }
    }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($existing in @($acl.Access)) { [void]$acl.RemoveAccessRule($existing) }
    $inheritance = if ($isDirectory) {
      [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
      [System.Security.AccessControl.InheritanceFlags]::None
    }
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
      $self,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      $inheritance,
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow)))
    $item.SetAccessControl($acl)
    $applied = Get-Acl -LiteralPath $target
    if ($applied.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $self) {
      Fail 'acl_owner_not_applied' "Check the owner of the path, which was not applied: $target"
    }
    if (-not $applied.AreAccessRulesProtected) {
      Fail 'acl_inherited_rules' "Check the access rules, because inherited ones still apply: $target"
    }
    $rules = @($applied.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne 1) {
      Fail 'acl_rule_count' "Check the access rules, because exactly one was expected and $($rules.Count) were found: $target"
    }
    if ($rules[0].IdentityReference.Value -ne $self.Value) {
      Fail 'acl_rule_identity' "Check the access rule, because it grants another identity ($($rules[0].IdentityReference.Value)): $target"
    }
    if ($rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      Fail 'acl_rule_not_allow' "Check the access rule, because it is not an Allow rule: $target"
    }
    $full = [System.Security.AccessControl.FileSystemRights]::FullControl
    if (($rules[0].FileSystemRights -band $full) -ne $full) {
      Fail 'acl_rule_rights' "Check the access rule, because it does not grant FullControl: $target"
    }
    if ($rules[0].InheritanceFlags -ne $inheritance) {
      Fail 'acl_rule_inheritance' "Check the access rule, because it carries the wrong inheritance flags: $target"
    }
    $results += [pscustomobject]@{
      path = $target
      kind = $entry.kind
      owner_sid = $self.Value
      owner_reassigned = $reassigned
      protected = $true
      rule_count = $rules.Count
    }
  }
  return ,$results
}
# One request per line in, one response per line out, until the parent closes stdin. The process stays up between requests so
# the few hundred milliseconds it takes to start are paid once, not once per protected path. A request that throws answers
# with an error and leaves the next request unaffected: every request re-reads and re-proves its own paths from scratch.
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $request = $line | ConvertFrom-Json
    $results = Protect-Request $request
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{
      status = 'ok'
      results = @($results)
    })))
  } catch {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 3 -InputObject ([pscustomobject]@{
      status = 'error'
      message = $_.Exception.Message
      code = $_.Exception.Data['code']
    })))
  }
}
`



const ENCODED_PROGRAM = Buffer.from(ACL_PROGRAM, "utf16le").toString("base64")
const PRIVATE_PROGRAM = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${LOAD_COMMANDS}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
function Verify-Request($entries) {
  $s = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($e in @($entries)) {
    $i = Get-Item -LiteralPath $e.file -Force
    if ($i.PSIsContainer -ne $e.directory -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'refused' }
    $a = $i.GetAccessControl('Access,Owner')
    if ($a.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $s -or -not $a.AreAccessRulesProtected) { throw 'refused' }
    $r = @($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
    if ($r.Count -ne 1 -or $r[0].IdentityReference -ne $s -or $r[0].AccessControlType -ne 'Allow' -or
        ($r[0].FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'refused' }
  }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    Verify-Request ($line | ConvertFrom-Json)
    [Console]::Out.WriteLine('private')
  } catch {
    [Console]::Out.WriteLine('refused')
  }
}
`
const PRIVATE_ARGS = ["-NoProfile", "-NonInteractive", "-EncodedCommand",
  Buffer.from(PRIVATE_PROGRAM, "utf16le").toString("base64")]

function fail(label, message, code) {
  throw Object.assign(new Error(`${label}: ${message}`), code === undefined ? {} : { code })
}

/**
 * One environment variable by name, ignoring case. Windows names variables without regard to case, but a plain object
 * copy of `process.env` does not, and Git Bash hands a child `SYSTEMROOT` where the Windows shell hands `SystemRoot`.
 */
function windowsEnvironmentValue(env, name) {
  if (typeof env[name] === "string") return env[name]
  const wanted = name.toLowerCase()
  const found = Object.keys(env).find((key) => key.toLowerCase() === wanted && typeof env[key] === "string")
  return found === undefined ? undefined : env[found]
}

/**
 * Resolve the operating system's own ACL provider, or fail before the caller
 * creates anything. Returns the absolute provider path.
 */
export function assertWindowsAclAvailable({ env = process.env, label = DEFAULT_LABEL } = {}) {
  const systemRoot = (windowsEnvironmentValue(env, "SystemRoot") ?? "").trim()
  if (systemRoot === "") {
    fail(
      label,
      "Windows ACL protection needs %SystemRoot% to locate the system PowerShell; " +
        "it is unset, so the private feedback store cannot be protected",
    )
  }
  if (!path.isAbsolute(systemRoot)) {
    fail(label, "Windows ACL protection requires an absolute SystemRoot")
  }
  const providerPath = path.join(systemRoot, ...PROVIDER_SEGMENTS)
  let stats
  try {
    stats = statSync(providerPath)
  } catch (error) {
    fail(
      label,
      `Windows ACL protection is not available: ${providerPath} could not be read (${error.code})`,
    )
  }
  if (!stats.isFile()) {
    fail(label, `Windows ACL protection is not available: ${providerPath} is not a regular file`)
  }
  return providerPath
}

function validateBatch(paths, label) {
  if (!Array.isArray(paths)) fail(label, "Windows ACL protection expects an array of paths")
  if (paths.length === 0) fail(label, "Windows ACL protection needs at least one path")
  if (paths.length > MAX_PATHS) {
    fail(label, `Windows ACL protection refuses too many paths at once (${paths.length} > ${MAX_PATHS})`)
  }
  return paths.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail(label, "Windows ACL protection expects each path to be an object")
    }
    for (const field of Object.keys(entry)) {
      if (!ENTRY_FIELDS.has(field)) {
        fail(label, `Windows ACL protection received an unknown field: ${field}`)
      }
    }
    const { path: target, kind, created } = entry
    if (typeof target !== "string" || target.trim() === "" || target.includes("\0")) {
      fail(label, "Windows ACL protection expects a non-empty path string")
    }
    if (!path.win32.isAbsolute(target)) {
      fail(label, `Windows ACL protection expects an absolute path: ${target}`)
    }
    if (!KINDS.has(kind)) {
      fail(label, `Windows ACL protection expects kind 'directory' or 'file': ${target}`)
    }
    if (typeof created !== "boolean") {
      fail(label, `Windows ACL protection expects created to be a boolean: ${target}`)
    }
    return { path: target, kind, created }
  })
}

// One long-lived PowerShell per (provider, program) in this process, answering one request line at a time. Starting Windows
// PowerShell costs 130 to 550 ms (and under a loaded machine, seconds); a factory flush protects thousands of paths, so a
// process per call was the dominant cost of every private write. The session keeps the same guarantees as a process per call:
// requests run strictly one at a time, each is bounded by `timeoutMs` and `maxOutputBytes`, and anything unexpected (a
// timeout, too much output, an exit, a spawn error) kills the process and rejects, so the next request starts a fresh one and
// never reads a stale or half-written answer. It is unref'd, so it never keeps this process alive, and it exits by itself
// when this process ends (its stdin closes, so its read loop ends) or after `idleMs` without a request.
const sessions = new Map()
const MAX_STDERR_CHARS = 4096

// Ends the provider processes this process started. A test that ends its own fixture calls it, so the provider does not hold the
// fixture for its idle timeout.
export function closeWindowsAclSessions() {
  for (const session of [...sessions.values()]) session.retire(Object.assign(new Error("Run the command again: the Windows ACL provider closed"), { code: "windows_acl_provider_closed" }))
}

function createSession(executable, args, idleMs) {
  // Windows PowerShell cannot safely autoload PowerShell Core modules inherited from the host.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
  )
  env.PSModulePath = path.join(path.dirname(executable), "Modules")
  const child = nodeSpawn(executable, args, {
    env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.unref()
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref()
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  const session = { child, pending: null, queue: Promise.resolve(), idleTimer: null, dead: false, stderr: "",
    closeError: false, onIdle: null, spawned: false, exited: false, exitCode: null, requestCount: 0 }
  child.once("spawn", () => { session.spawned = true })
  child.once("exit", (code) => { session.exited = true; session.exitCode = code })
  session.closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })))
  const retire = (error) => {
    if (session.dead) return
    session.dead = true
    clearTimeout(session.idleTimer)
    sessions.delete(sessionKey(executable, args))
    child.kill("SIGKILL")
    const waiting = session.pending
    session.pending = null
    if (waiting) waiting.settle(error)
  }
  session.retire = retire
  session.idleMs = idleMs
  child.stdout.on("data", (chunk) => {
    const waiting = session.pending
    // Output nobody asked for (a banner, a late answer to a request already abandoned) is not an answer.
    if (!waiting) return retire(new Error("unexpected output"))
    waiting.outputBytes += Buffer.byteLength(chunk, "utf8")
    waiting.stdout += chunk
    if (waiting.outputBytes + waiting.stderrBytes > waiting.maxOutputBytes) {
      return retire(Object.assign(new Error(`${waiting.label}: Retry the request: the Windows ACL provider produced too much output`), { code: "windows_acl_stdout_too_large" }))
    }
    const newline = waiting.stdout.indexOf("\n")
    if (newline === -1) return
    session.pending = null
    // One line is one answer. Anything after it means the framing is broken, so the answer is not trusted either.
    if (waiting.stdout.slice(newline + 1).trim() !== "") {
      session.pending = waiting
      return retire(Object.assign(new Error(`${waiting.label}: Retry the request: the Windows ACL provider returned unreadable output`), { code: "windows_acl_output_unreadable" }))
    }
    waiting.settle(null, { code: 0, stdout: waiting.stdout.slice(0, newline), stderr: session.stderr })
  })
  child.stderr.on("data", (chunk) => {
    session.stderr = (session.stderr + chunk).slice(-MAX_STDERR_CHARS)
    const waiting = session.pending
    if (!waiting) return
    waiting.stderrBytes += Buffer.byteLength(chunk, "utf8")
    if (waiting.outputBytes + waiting.stderrBytes > waiting.maxOutputBytes) {
      retire(Object.assign(new Error(`${waiting.label}: Retry the request: the Windows ACL provider produced too much output`), { code: "windows_acl_stderr_too_large" }))
    }
  })
  const streamError = error => { session.closeError = true; retire(error) }
  child.on("error", streamError)
  child.stdin.on("error", streamError)
  child.on("close", (code) => {
    const diagnostic = session.stderr.trim().slice(0, 500) || "no diagnostic output"
    const label = session.pending?.label ?? DEFAULT_LABEL
    retire(Object.assign(new Error(`${label}: Retry the request: the Windows ACL provider exited with code ${code}: ${diagnostic}`), { code: "windows_acl_provider_exited" }))
  })
  return session
}

const sessionKey = (executable, args) => `${executable}\0${args.join("\0")}`

// Only request timeouts carry this closed, text-free snapshot. Spawn/exit are session facts; write acceptance means
// flushed to the pipe, not consumed by PowerShell. Byte counts and acceptance belong only to this request.
// Monotonic elapsed diagnostics do not change the wall-clock due used for queueing, restart or the request timer.
// The private verifier's separate closePrivateSession timer is not a request timeout and has no such details.
function timedOutError(label, timeoutMs, session, request) {
  const now = performance.now()
  const queued = request.askedAt === null
  const error = Object.assign(new Error(`${label}: Retry the request: the Windows ACL provider timed out after ${timeoutMs}ms`), { code: "windows_acl_provider_timed_out" })
  Object.defineProperty(error, "details", { value: Object.freeze({
    phase: queued ? "queued_expired" :
      !session.spawned ? "awaiting_spawn" :
      !request.writeAccepted ? "awaiting_write_accept" :
      request.outputBytes + request.stderrBytes === 0 ? "awaiting_first_output" : "awaiting_response",
    queueWaitMs: Math.floor((request.askedAt ?? now) - request.started),
    sinceAskMs: queued ? null : Math.floor(now - request.askedAt),
    spawned: session.spawned,
    writeAccepted: request.writeAccepted,
    stdoutBytes: request.outputBytes,
    stderrBytes: request.stderrBytes,
    exited: session.exited,
    exitCode: session.exitCode,
    requestIndex: request.requestIndex,
    sessionFresh: request.sessionFresh,
  }) })
  return error
}

function ask(session, { payload, timeoutMs, maxOutputBytes, label, due }, request) {
  return new Promise((resolve, reject) => {
    clearTimeout(session.idleTimer)
    session.stderr = ""
    request.askedAt = performance.now()
    const timer = setTimeout(() => session.retire(timedOutError(label, timeoutMs, session, request)), due - Date.now())
    session.pending = Object.assign(request, {
      stdout: "",
      outputBytes: 0,
      stderrBytes: 0,
      maxOutputBytes,
      label,
      settle: (error, value) => {
        clearTimeout(timer)
        if (error) return reject(error)
        session.idleTimer = setTimeout(() => session.onIdle ? session.onIdle() : session.retire(new Error("idle")), session.idleMs)
        session.idleTimer.unref()
        resolve(value)
      },
    })
    session.child.stdin.write(`${payload}\n`, (error) => {
      if (!error && session.pending === request) request.writeAccepted = true
    })
  })
}

function defaultRunner({ executable, args, payload, timeoutMs, maxOutputBytes, label, idleMs, due = Date.now() + timeoutMs, lifecycle,
  started = performance.now() }) {
  const key = sessionKey(executable, args)
  let session = sessions.get(key)
  const sessionFresh = session === undefined
  if (session === undefined) {
    session = createSession(executable, args, idleMs)
    sessions.set(key, session)
  }
  const current = session
  const request = { started, askedAt: null, writeAccepted: false, outputBytes: 0, stderrBytes: 0,
    requestIndex: ++current.requestCount, sessionFresh }
  if (lifecycle) {
    lifecycle.sessions.add(current)
    current.onIdle = () => {
      closePrivateSession(current, key, Date.now() + timeoutMs).then(
        () => { lifecycle.sessions.delete(current) },
        () => { lifecycle.failed = true },
      )
    }
  }
  // Requests to one session run one after another: the process answers lines in order, so two in flight would pair the wrong answers.
  // The deadline started when the caller asked, not when the request reached the front of the queue, so a hung provider costs every
  // waiting caller the one limit, never one limit per caller ahead of it. A request whose time ran out while it waited is never sent.
  const turn = current.queue.then(() => (
    lifecycle?.closed || lifecycle?.failed ? Promise.reject(new Error("NATIVE_PRIVATE_PATH_INVALID")) :
    due - Date.now() <= 0 ? Promise.reject(timedOutError(label, timeoutMs, current, request)) :
    current.dead ? defaultRunner({ executable, args, payload, timeoutMs, maxOutputBytes, label, idleMs, due, lifecycle, started }) :
    ask(current, { payload, timeoutMs, maxOutputBytes, label, due }, request)))
  current.queue = turn.then(() => undefined, () => undefined)
  return turn
}

function closePrivateSession(session, key, due) {
  if (session.closing) return session.closing
  session.dead = true
  clearTimeout(session.idleTimer)
  if (sessions.get(key) === session) sessions.delete(key)
  const pending = session.pending
  session.pending = null
  if (pending) pending.settle(new Error("NATIVE_PRIVATE_PATH_INVALID"))
  session.closing = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.child.kill("SIGKILL")
      reject(new Error("NATIVE_PRIVATE_PATH_CLOSE_UNKNOWN"))
    }, Math.max(0, due - Date.now()))
    session.closed.then(({ code, signal }) => {
      clearTimeout(timer)
      if (code === 0 && signal === null && !session.closeError) resolve()
      else reject(new Error("NATIVE_PRIVATE_PATH_CLOSE_UNKNOWN"))
    })
    session.child.ref()
    for (const stream of [session.child.stdin, session.child.stdout, session.child.stderr]) stream.ref()
    session.child.stdin.end()
  })
  return session.closing
}

// A separate, read-only session key: no repair, shared decision cache or path
// contents. Closing this owner waits for EOF and actual process close.
export function createWindowsPrivatePathVerifier({
  env = process.env,
  runner = defaultRunner,
  timeoutMs = 5000,
  idleMs = DEFAULT_IDLE_MS,
} = {}) {
  let executable
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 5000 ||
        !Number.isSafeInteger(idleMs) || idleMs <= 0) throw new Error()
    executable = assertWindowsAclAvailable({ env })
  } catch {
    throw new Error("NATIVE_PRIVATE_PATH_INVALID")
  }
  const lifecycle = { closed: false, failed: false, sessions: new Set() }
  let closing
  return {
    async verify(entries, due = Date.now() + timeoutMs) {
      try {
        if (lifecycle.closed || lifecycle.failed || !Number.isSafeInteger(due) ||
            due <= Date.now() || due > Date.now() + timeoutMs ||
            !Array.isArray(entries) || entries.length < 1 || entries.length > MAX_PATHS ||
            entries.some(entry => entry === null || typeof entry !== "object" || Array.isArray(entry) ||
              Object.keys(entry).length !== 2 || !Object.hasOwn(entry, "file") || !Object.hasOwn(entry, "directory") ||
              typeof entry.directory !== "boolean" ||
              typeof entry.file !== "string" || !path.win32.isAbsolute(entry.file) ||
              /[\x00-\x1f\x7f]/u.test(entry.file) || entry.file.length > 32768)) throw new Error()
        const payload = JSON.stringify(entries)
        if (Buffer.byteLength(payload) > DEFAULT_MAX_OUTPUT_BYTES) throw new Error()
        const completed = await runner({ executable, args: PRIVATE_ARGS, payload, due, timeoutMs,
          maxOutputBytes: 16384, idleMs, label: "NATIVE_PRIVATE_PATH_INVALID", lifecycle })
        if (lifecycle.closed || lifecycle.failed || Date.now() >= due || completed.code !== 0 ||
            (completed.stdout !== "private" && completed.stdout !== "private\r") || completed.stderr !== "") throw new Error()
      } catch {
        throw new Error("NATIVE_PRIVATE_PATH_INVALID")
      }
    },
    close() {
      if (!closing) {
        lifecycle.closed = true
        const key = sessionKey(executable, PRIVATE_ARGS)
        const due = Date.now() + timeoutMs
        closing = Promise.all([...lifecycle.sessions].map(session => closePrivateSession(session, key, due))).then(() => undefined)
      }
      return closing
    },
  }
}

function readResponse({ code, stdout, stderr }, label) {
  let parsed = null
  try {
    parsed = JSON.parse(stdout)
  } catch {
    parsed = null
  }
  if (parsed !== null && typeof parsed === "object" && parsed.status === "error") {
    fail(label, `Windows ACL protection failed: ${parsed.message}`, typeof parsed.code === "string" ? parsed.code : undefined)
  }
  if (code !== 0) {
    fail(
      label,
      `Windows ACL provider exited with code ${code}: ` +
        `${stderr.trim().slice(0, 500) || "no diagnostic output"}`,
    )
  }
  if (parsed === null || typeof parsed !== "object" || parsed.status !== "ok") {
    fail(label, "Windows ACL provider returned unreadable output")
  }
  if (!Array.isArray(parsed.results)) {
    fail(label, "Windows ACL provider returned no results array")
  }
  return parsed.results
}

function verify(requested, results, label) {
  if (results.length !== requested.length) {
    fail(
      label,
      `Windows ACL protection reported ${results.length} of ${requested.length} paths; ` +
        "refusing a partially verified batch",
    )
  }
  return requested.map((entry, index) => {
    const result = results[index]
    if (result === null || typeof result !== "object") {
      fail(label, `Windows ACL protection returned no result for ${entry.path}`)
    }
    if (result.path !== entry.path) {
      fail(label, `Windows ACL protection reported a different path than requested: ${entry.path}`)
    }
    if (result.kind !== entry.kind) {
      fail(label, `Windows ACL protection reported a different kind than requested: ${entry.path}`)
    }
    if (result.protected !== true) {
      fail(label, `Windows ACL protection did not report a protected DACL for ${entry.path}`)
    }
    if (result.rule_count !== 1) {
      fail(label, `Windows ACL protection did not leave exactly one access rule on ${entry.path}`)
    }
    if (typeof result.owner_sid !== "string" || !SID_PATTERN.test(result.owner_sid)) {
      fail(label, `Windows ACL protection reported no usable owner SID for ${entry.path}`)
    }
    if (typeof result.owner_reassigned !== "boolean") {
      fail(label, `Windows ACL protection reported no usable owner_reassigned flag for ${entry.path}`)
    }
    return {
      path: result.path,
      kind: result.kind,
      owner_sid: result.owner_sid,
      owner_reassigned: result.owner_reassigned,
    }
  })
}

/**
 * Constrain each already-created path to an owner-only protected DACL and read
 * the result back. Resolves with one verified descriptor per requested path, in
 * the order requested; rejects — never resolves — when anything is unproven.
 *
 * @param {Array<{path: string, kind: 'directory'|'file', created: boolean}>} paths
 */
export async function protectWindowsPaths(
  paths,
  {
    env = process.env,
    runner = defaultRunner,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    idleMs = DEFAULT_IDLE_MS,
    label = DEFAULT_LABEL,
    memoize = runner === defaultRunner,
  } = {},
) {
  const requested = validateBatch(paths, label)
  const executable = assertWindowsAclAvailable({ env, label })
  // Starting Windows PowerShell costs a few hundred milliseconds, and a factory operation protects the same folders
  // many times. A path this process already protected and verified is skipped while its identity and its change time
  // are unchanged: Windows moves the change time on any security change, so a loosened ACL is protected again.
  // Only the real provider is skipped by default; an injected runner always runs unless the caller asks to memoize.
  const memoized = memoize
  const stale = memoized ? requested.filter((entry) => entry.created || !isStillVerified(entry, verifiedPaths)) : requested
  if (stale.length === 0) return requested.map((entry) => verifiedPaths.get(entry.path).result)
  if (stale.length !== requested.length) {
    const done = await protectWindowsPaths(stale, { env, runner, timeoutMs, maxOutputBytes, idleMs, label, memoize })
    return requested.map((entry) => done.find((item) => item.path === entry.path) ?? verifiedPaths.get(entry.path).result)
  }
  // Sixteen callers protecting the same folders at once would start sixteen PowerShell processes that each rewrite the same ACLs, and
  // concurrent rewrites of one folder can read each other's half-applied state. Identical requests in flight share one run.
  const key = memoized ? requested.map((entry) => `${entry.kind}:${entry.created}:${entry.path}`).join("\n") : null
  if (key !== null && inFlight.has(key)) return inFlight.get(key)
  const attempt = async () => {
    const completed = await runner({
      executable,
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_PROGRAM],
      payload: JSON.stringify({ paths: requested }),
      timeoutMs,
      maxOutputBytes,
      idleMs,
      label,
    })
    return verify(requested, readResponse(completed, label), label)
  }
  const run = (async () => {
    // Another process rewriting the same folder's access list (a second Desk server on one state root, a hook) can make this
    // call read back a half-applied list: inherited rules not yet cut off, or a rule not yet removed. Protection is idempotent,
    // so one more pass on exactly those two refusals settles it; a second refusal, or any other one, is final.
    const verified = await attempt().catch((error) => {
      if (!TRANSIENT_READBACK.has(error.code)) throw error
      return attempt()
    })
    if (memoized) for (const result of verified) rememberVerified(result, verifiedPaths)
    return verified
  })()
  if (key === null) return run
  inFlight.set(key, run)
  const release = () => inFlight.delete(key)
  run.then(release, release)
  return run
}

const inFlight = new Map()
const verifiedPaths = new Map()

function identityOf(target) {
  try {
    const stats = lstatSync(target)
    return `${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.isDirectory() ? "d" : "f"}`
  } catch {
    return null
  }
}

function isStillVerified(entry, known) {
  const seen = known.get(entry.path)
  if (seen === undefined) return false
  const now = identityOf(entry.path)
  return now !== null && now === seen.identity && seen.result.kind === entry.kind
}

function rememberVerified(result, known) {
  const identity = identityOf(result.path)
  if (identity === null) known.delete(result.path)
  else known.set(result.path, { identity, result })
}
