// Runs the Desk unit test files one process each, with a per-file time limit, and writes a JSON result.
// A file that hangs is killed (whole process tree) and recorded as a timeout instead of stalling the shard.
// Usage: node run-suite-files.mjs --shard 1/6 --out <results.json> [--pull-request] [--timeout-ms 1600000] [--only <file regex>] [--repeat <n>] [--tests-root <folder>] [--durations <table.json>]
// --repeat runs each file n times in a row (for measuring how often a file fails); the file's result is its first failing run, or its last run, with every run's outcome in `runs`.
// --out is rewritten as each file starts and finishes (complete: false, with all running files) and last with complete: true, so a cancelled shard still reports what finished.
// Exit code: 1 when any file failed, timed out or reported a failed test, so a job that runs this script is red whenever the suite is. 0 only when every file passed.
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { suiteFiles } from "./suite-files.mjs"
import { assignShards, loadDurations, windowsPullRequestJobs } from "./suite-shards.mjs"
import { driftedFiles } from "./suite-durations.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const isolatedEnv = path.join(repoRoot, "tests", "desk", "mcp", "__tests__", "_isolated_env.mjs")
const mcpRoot = path.join(repoRoot, "plugins", "desk", "mcp")

// Parses Windows CIM CreationDate values (`/Date(1797180525696)/`), ISO strings, or numeric epoch milliseconds.
export const parseCreatedMs = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string") return null
  const msDate = /^\/Date\((-?\d+)(?:[+-]\d+)?\)\/$/u.exec(value.trim())
  if (msDate) return Number(msDate[1])
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Pure Windows process-tree selector: requires monotonic CreationDate lineage and excludes the caller's own ancestor chain so recycled dead parent PIDs (such as wininit.exe's dead ParentProcessId or an already-exited child.pid) never adopt unrelated or ancestor processes.
export const selectWindowsDescendants = (processes, rootPid, {
  selfPid = process.pid,
  selfPpid = process.ppid,
  spawnedAtMs = null,
  childExited = false,
  childExitedAtMs = null,
  clockSkewMs = 2000,
} = {}) => {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { text: "", pids: [] }
  const normalized = []
  const byPid = new Map()
  for (const raw of [].concat(processes ?? [])) {
    if (!raw || typeof raw !== "object") continue
    const pid = Number(raw.ProcessId)
    if (!Number.isInteger(pid) || pid <= 0) continue
    const ppidRaw = Number(raw.ParentProcessId)
    const ppid = Number.isInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : null
    const entry = {
      pid,
      ppid,
      name: String(raw.Name ?? ""),
      createdMs: parseCreatedMs(raw.CreationDate),
      commandLine: String(raw.CommandLine ?? ""),
    }
    normalized.push(entry)
    byPid.set(pid, entry)
  }

  // Never target our own process or any ancestor up the live process tree.
  const protectedPids = new Set()
  if (Number.isInteger(selfPid) && selfPid > 0) protectedPids.add(selfPid)
  if (Number.isInteger(selfPpid) && selfPpid > 0) protectedPids.add(selfPpid)
  const walkAncestorsFrom = (startPid) => {
    let curPid = startPid
    const seen = new Set()
    while (Number.isInteger(curPid) && curPid > 0 && !seen.has(curPid)) {
      seen.add(curPid)
      protectedPids.add(curPid)
      const cur = byPid.get(curPid)
      if (!cur || !Number.isInteger(cur.ppid) || cur.ppid <= 0) break
      const parent = byPid.get(cur.ppid)
      if (!parent) break
      // Stop walking if the recorded ParentProcessId now belongs to a younger process (recycled dead parent PID).
      if (cur.createdMs !== null && parent.createdMs !== null && parent.createdMs > cur.createdMs + clockSkewMs) break
      curPid = parent.pid
    }
  }
  walkAncestorsFrom(selfPid)
  walkAncestorsFrom(selfPpid)

  const minCreatedMs = typeof spawnedAtMs === "number" && Number.isFinite(spawnedAtMs) ? spawnedAtMs - clockSkewMs : null
  const maxDirectChildCreatedMs = childExited && typeof childExitedAtMs === "number" && Number.isFinite(childExitedAtMs) ? childExitedAtMs + clockSkewMs : null
  const meetsFloor = (createdMs) => minCreatedMs === null || (createdMs !== null && createdMs >= minCreatedMs)
  const meetsParentOrder = (childCreatedMs, parentCreatedMs) => parentCreatedMs === null || (childCreatedMs !== null && childCreatedMs >= parentCreatedMs - clockSkewMs)

  const kept = new Map()
  const rootRow = byPid.get(rootPid)
  if (!childExited && rootRow) {
    if (!protectedPids.has(rootPid) && meetsFloor(rootRow.createdMs)) {
      kept.set(rootPid, rootRow.createdMs)
    }
  } else {
    // Either childExited is already true (so any live process with rootPid is a recycled PID and must not be killed) or child exited between timeout and snapshot: seed only genuine direct children created during child's lifetime.
    for (const p of normalized) {
      if (p.ppid !== rootPid || p.pid === rootPid || protectedPids.has(p.pid)) continue
      if (!meetsFloor(p.createdMs)) continue
      if (maxDirectChildCreatedMs !== null && (p.createdMs === null || p.createdMs > maxDirectChildCreatedMs)) continue
      kept.set(p.pid, p.createdMs)
    }
  }

  for (let grew = true; grew;) {
    grew = false
    for (const p of normalized) {
      if (kept.has(p.pid) || protectedPids.has(p.pid) || p.ppid === null || !kept.has(p.ppid)) continue
      if (!meetsFloor(p.createdMs) || !meetsParentOrder(p.createdMs, kept.get(p.ppid))) continue
      kept.set(p.pid, p.createdMs)
      grew = true
    }
  }

  const matched = normalized.filter((p) => kept.has(p.pid))
  // Return leaves/newest first so termination stops descendants before their parents.
  const pids = [...new Set(matched.slice().reverse().map((p) => p.pid).filter((id) => !protectedPids.has(id)))]
  const text = matched.map((p) => `${p.pid}<-${p.ppid ?? "?"} ${p.name} ${p.commandLine.slice(0, 300)}`).join("\n")
  return { text, pids }
}

// What is still running under the test process when it hit its time limit, so a hang names the stuck command and orphaned Windows descendants can be killed by PID without trusting recycled ParentProcessId links.
export const inspectDescendants = (rootPid, options = {}) => {
  if (process.platform !== "win32" || !Number.isInteger(rootPid) || rootPid <= 0) return { text: "", pids: [], ok: true }
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress"],
  { encoding: "utf8", timeout: 30000, windowsHide: true })
  if (probe.error || probe.status !== 0) return { text: "(process list unavailable)", pids: [], ok: false }
  try {
    const all = [].concat(JSON.parse(probe.stdout || "[]"))
    return { ...selectWindowsDescendants(all, rootPid, options), ok: true }
  } catch { return { text: "(process list unavailable)", pids: [], ok: false } }
}

// Builds taskkill arguments for Windows: kills validated PIDs directly without `/T` (avoiding taskkill /T's recycled-ParentProcessId adoption hazard and never killing a dead rootPid), falling back to `/T` on a live root only when the process listing was unavailable.
export const buildWindowsKillArgs = (pid, extraPids = [], {
  childExited = false,
  descendantsTrusted = false,
  selfPid = process.pid,
  selfPpid = process.ppid,
  excludePids = [],
} = {}) => {
  const excluded = new Set([selfPid, selfPpid, ...excludePids].map(Number).filter((id) => Number.isInteger(id) && id > 0))
  const cleanExtra = [...new Set(extraPids.map(Number).filter((id) => Number.isInteger(id) && id > 0 && !excluded.has(id)))]
  const rootNum = Number(pid)
  const cleanRoot = Number.isInteger(rootNum) && rootNum > 0 && !excluded.has(rootNum) ? rootNum : null
  if (descendantsTrusted) {
    return cleanExtra.length > 0 ? ["/F", ...cleanExtra.flatMap((id) => ["/PID", String(id)])] : null
  }
  if (cleanExtra.length > 0) {
    const targets = childExited || cleanRoot === null ? cleanExtra : [...new Set([...cleanExtra, cleanRoot])]
    return targets.length > 0 ? ["/F", ...targets.flatMap((id) => ["/PID", String(id)])] : null
  }
  if (!childExited && cleanRoot !== null) {
    return ["/PID", String(cleanRoot), "/T", "/F"]
  }
  return null
}

export const killTree = (pid, extraPids = [], options = {}) => {
  if (process.platform === "win32") {
    const killArgs = buildWindowsKillArgs(pid, extraPids, options)
    if (killArgs) spawnSync("taskkill", killArgs, { stdio: "ignore", timeout: 30000, windowsHide: true })
  } else {
    const excluded = new Set([process.pid, process.ppid, ...(options.excludePids ?? [])].map(Number).filter((id) => Number.isInteger(id) && id > 0))
    const rootNum = Number(pid)
    if (!Number.isInteger(rootNum) || rootNum <= 0 || excluded.has(rootNum)) return
    try { process.kill(-rootNum, "SIGKILL") } catch { /* already gone */ }
    if (!options.childExited) {
      try { process.kill(rootNum, "SIGKILL") } catch { /* already gone */ }
    }
  }
}

// execFile puts the entire command before stderr. Read the refusal before clipping it, but never copy command text, paths or account IDs into the report.
const aclReasons = [
  ["Use a path that is not a reparse point", "acl_reparse_point"],
  ["Use a path that is a directory", "acl_wrong_kind"],
  ["Use a path that is a file", "acl_wrong_kind"],
  ["Use a path you own, not one owned by another user", "acl_foreign_owner"],
  ["Check the owner of the path, which was not applied", "acl_owner_not_applied"],
  ["Check the access rules, because inherited ones still apply", "acl_inherited_rules"],
  ["Check the access rules, because exactly one was expected", "acl_rule_count"],
  ["Check the access rule, because it grants another identity", "acl_rule_identity"],
  ["Check the access rule, because it is not an Allow rule", "acl_rule_not_allow"],
  ["Check the access rule, because it does not grant FullControl", "acl_rule_rights"],
  ["Check the access rule, because it carries the wrong inheritance flags", "acl_rule_inheritance"],
]

function factoryAclDiagnostic(body) {
  const message = /^[ \t]*(?:error:[ \t]*['"]?)?(?:Error: )?desk_factory: Windows ACL protection failed:[ \t]*([^\r\n]*)/mu.exec(body)
  if (!message) return null
  const refusal = message[1].trim().replace(/['"]$/u, "")
  const reason = aclReasons.find(([text]) => refusal.startsWith(text))
  const target = /[\\/]factory[\\/](?:(consent\.json|status\.json|jobs-index\.json|visibility\.json)|markers[\\/][^\\/]+\.json)(\.[a-f0-9-]{36}\.tmp[\\/][a-f0-9-]{36})?$/u.exec(refusal)
  const file = target ? `${target[2] ? "staged " : ""}${target[1] ?? "marker"}` : "factory state"
  const detail = reason ? `${reason[0]} (${reason[1]})` : "unknown reason (details withheld)"
  const frames = []
  for (const frame of body.slice(message.index).matchAll(/(?:windows-acl|outbox)\.js:\d{1,5}:\d{1,4}\b/gu)) {
    frames.push(frame[0])
    if (frames.length === 3) break
  }
  return { error: `desk_factory: Windows ACL protection failed for ${file}: ${detail}`, stack: frames.join(" | "), factoryAcl: true }
}

function assertionFailure(name, body) {
  const error = /^\s*error: ([\s\S]*?)^\s*code:/m.exec(body)?.[1]?.trim() ?? ""
  const frames = (/^\s*stack: \|-\n([\s\S]*?)^\s*\.\.\./m.exec(body)?.[1] ?? "").split("\n").map((l) => l.trim().replace(/file:\/\/\/[A-Z]:\/a\/desk\/desk\//g, "")).filter(Boolean)
  // The first frames show where it failed; the first frames in the test files show what the test was doing.
  const stack = [...frames.slice(0, 3), ...frames.filter((l) => l.includes("__tests__") && !l.includes("_isolated_env")).slice(0, 3)].join(" | ")
  return { name, error: error.slice(0, 3000), stack: stack.slice(0, 700) }
}

// TAP indents the diagnostic delimiters two spaces below the result. Deeper lines, even another "not ok", can be child stderr.
function* tapBlocks(output) {
  let start = 0
  let failureIndent = null
  for (const match of output.matchAll(/^([ \t]*)(# Subtest|(?:not )?ok \d+|1\.\.|\.\.\.[ \t]*(?:\r?\n|$))/gmu)) {
    const [, indent, tag] = match
    const closing = tag.startsWith("...")
    if (failureIndent !== null && indent.length > failureIndent + (closing ? 2 : 0)) continue
    const end = closing ? match.index + match[0].length : match.index
    if (end > start) yield output.slice(start, end)
    start = end
    failureIndent = tag.startsWith("not ok") ? indent.length : null
  }
  // A timeout can leave the last block unfinished.
  if (start < output.length) yield output.slice(start)
}

function failureReport(output) {
  const reports = []
  const failed = new Set()
  const first = []
  let tail = ""
  for (let block of tapBlocks(output)) {
    const header = /^[ \t]*not ok \d+ - ([^\r\n]+?)(?: # [^\r\n]*)?(?:\r?\n|$)/u.exec(block)
    if (header) failed.add(header[1])
    const diagnostic = factoryAclDiagnostic(block)
    if (diagnostic) {
      reports.push({ name: header?.[1] ?? "Factory access rules", ...diagnostic })
      block = `${header?.[0] ?? ""}  error: ${diagnostic.error}\n`
    } else if (header) {
      reports.push(assertionFailure(header[1], block))
    }
    if ((header || diagnostic) && first.length < 3) first.push(block.slice(0, 1500))
    tail = (tail + block.slice(-4000)).slice(-4000)
  }
  return { reports, failedTests: [...failed], tail, firstFailures: first.join("\n----\n") || tail.slice(-1500) }
}

export const failures = (output) => failureReport(output).reports

export const runChild = ({ command, args, cwd, env, timeoutMs, relativeFile, settleGraceMs = Math.min(5000, Math.max(500, timeoutMs)) }) => new Promise((resolve) => {
  const started = Date.now()
  const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32", windowsHide: true })
  let output = ""
  let timedOut = false
  let stuck = ""
  let exitCode = null
  let exitSignal = null
  let childExited = false
  let childExitedAtMs = null
  let settled = false
  let settleTimer = null
  const finish = (code, signal = exitSignal) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (settleTimer) clearTimeout(settleTimer)
    child.stdout?.removeAllListeners("data")
    child.stderr?.removeAllListeners("data")
    child.stdout?.destroy()
    child.stderr?.destroy()
    const count = (key) => Number(new RegExp(`^# ${key} (\\d+)`, "m").exec(output)?.[1] ?? 0)
    const failedRun = code !== 0 || timedOut
    const { reports, failedTests, tail, firstFailures } = failureReport(output)
    resolve({
      file: relativeFile,
      exitCode: code,
      ...(signal ? { signal } : {}),
      timedOut, ms: Date.now() - started,
      pass: count("pass"), fail: count("fail"), skipped: count("skipped"), failedTests,
      failures: reports,
      stuck, tail: timedOut ? tail.slice(-2500) : "",
      // A file that exits non-zero with no failing assertion (a native abort) leaves its reason only in the raw output.
      outputTail: code !== 0 && !timedOut ? tail : "",
      firstFailures: failedRun ? firstFailures : "",
    })
  }
  child.stdout?.on("data", (chunk) => { if (!settled) output += chunk })
  child.stderr?.on("data", (chunk) => { if (!settled) output += chunk })
  child.on("exit", (code, signal) => {
    exitCode = code
    exitSignal = signal
    childExited = true
    childExitedAtMs = Date.now()
  })
  child.on("error", (error) => { output += `\n${error.message}\n`; finish(exitCode, exitSignal) })
  const timer = setTimeout(() => {
    timedOut = true
    const descendants = inspectDescendants(child.pid, { spawnedAtMs: started, childExited, childExitedAtMs })
    stuck = descendants.text
    killTree(child.pid, descendants.pids, { childExited, descendantsTrusted: descendants.ok })
    // If a detached or orphaned descendant still holds stdout/stderr open after killTree, `close` never arrives; bound the wait so one leaking file cannot stall the shard until the job limit.
    settleTimer = setTimeout(() => {
      child.unref()
      finish(exitCode, exitSignal)
    }, settleGraceMs)
  }, timeoutMs)
  child.on("close", (code, signal) => finish(code, signal ?? exitSignal))
})

const failedRun = (result) => result.exitCode !== 0 || result.timedOut

async function main() {
  const args = process.argv.slice(2)
  const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
  const [index, total] = arg("--shard", "1/1").split("/").map(Number)
  const out = arg("--out", "suite-results.json")
  // Eight times the usual time of the longest file (191 s). On the slowest machine seen, a file was stopped at 600 s after more than six times its usual time, on a pull request that only changed the README (#3885).
  const timeoutMs = Number(arg("--timeout-ms", "1600000"))
  // --tests-root points the runner at another folder of test files (the gate test uses a synthetic one).
  const testsRoot = path.resolve(arg("--tests-root", path.join(repoRoot, "tests", "desk", "mcp", "__tests__")))

  // The same file list the verdict job checks against (suite-files.mjs). Which shard runs which file comes from suite-shards.mjs: longest first by the measured times in suite-durations.json, so the shards finish together.
  // --only <regex> narrows the run to matching files (relative to the tests folder, forward slashes) for quick investigation runs.
  const only = String(arg("--only", "") ?? "")
  const durations = loadDurations(arg("--durations", undefined))
  const files = suiteFiles(testsRoot, only)
  const plan = args.includes("--pull-request") ? windowsPullRequestJobs(files, durations) : assignShards(files, total, durations).map(group => [group])
  const groups = plan[index - 1]
  if (plan.length !== total || !groups) throw new Error(`shard ${index}/${total} does not match the plan for ${plan.length} jobs`)
  const expectedFiles = groups.flatMap(group => group.files)
  const minutes = job => Math.round(Math.max(...job.map(group => group.seconds)) / 60)
  console.log(`shard ${index}/${total}: ${expectedFiles.length} files, predicted ${minutes(groups)} min; all shards predicted (min): ${plan.map(minutes).join(" ")}`)
  const unlisted = files.filter((file) => !(file in durations.files))
  if (unlisted.length > 0) console.log(`::warning::${unlisted.length} test files are not in suite-durations.json and use the default weight of ${durations.defaultSeconds}s; refresh the table: ${unlisted.slice(0, 5).join(", ")}`)

  // One writer replaces the results atomically across groups. Only the last write marks the shard complete.
  const writeResults = (body) => {
    const staged = `${out}.${process.pid}.tmp`
    fs.writeFileSync(staged, JSON.stringify({ shard: `${index}/${total}`, platform: process.platform, aclProbe, ...body }, null, 1))
    fs.renameSync(staged, out)
  }

  // A progress write that fails (a scanner holding the file on Windows) must not stop the remaining files from running, but it is an error: the shard exits non-zero and the final write is not allowed to fail.
  let progressFailures = 0
  const writeProgress = (body) => {
    for (let attempt = 1; ; attempt += 1) {
      try { writeResults(body); return } catch (error) {
        if (attempt < 3) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); continue }
        progressFailures += 1
        console.log(`::error::could not write progress to ${out}: ${error.message}`)
        return
      }
    }
  }

  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
  // The isolation preload reuses a parent test's home unless we let each process create its own.
  if (groups.length > 1) delete env.DESK_TEST_RUN_DIR
  const runFile = (relativeFile) => runChild({
    command: process.execPath,
    args: ["--import", pathToFileURL(isolatedEnv).href, "--test", "--test-reporter=tap", path.join(testsRoot, relativeFile)],
    cwd: mcpRoot,
    env,
    timeoutMs,
    relativeFile,
  })

  // How long Windows PowerShell and Desk's own ACL provider take here, because every protected write starts one.
  const probeAcl = async () => {
    if (process.platform !== "win32") return null
    const timed = (fn) => { const t = Date.now(); const value = fn(); return [Date.now() - t, value] }
    const plain = Array.from({ length: 3 }, () => timed(() => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8" }).status)[0])
    const { protectWindowsPaths } = await import(pathToFileURL(path.join(mcpRoot, "src", "factory", "windows-acl.js")).href)
    const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "acl-probe-"))
    const provider = []
    for (let i = 0; i < 3; i += 1) {
      const t = Date.now()
      try { await protectWindowsPaths([{ path: dir, kind: "directory", created: false }]); provider.push(Date.now() - t) } catch (error) { provider.push(`${Date.now() - t}ms ${error.message.slice(0, 200)}`) }
    }
    fs.rmSync(dir, { recursive: true, force: true })
    return { powershellStartMs: plain, desk_acl_provider_ms: provider }
  }
  const aclProbe = args.includes("--probe-acl") ? await probeAcl() : null
  console.log("acl probe:", JSON.stringify(aclProbe))

  const repeat = Math.max(1, Number(arg("--repeat", "1")) || 1)
  const results = []
  const active = new Map()
  const progress = () => {
    const runningFiles = [...active.values()]
    writeProgress({ complete: false, expectedFiles, running: runningFiles[0], runningFiles, results })
  }
  const runOne = async (file) => {
    active.set(file, { file, startedAt: new Date().toISOString() })
    progress()
    console.log(`start   ${file} (${results.length + active.size} of ${expectedFiles.length})`)
    const runs = []
    for (let i = 0; i < repeat; i += 1) runs.push(await runFile(file))
    const result = { ...(runs.find(failedRun) ?? runs.at(-1)), ...(repeat > 1 ? { runs: runs.map(({ exitCode, timedOut, ms, fail, failedTests }) => ({ exitCode, timedOut, ms, fail, failedTests })) } : {}) }
    results.push(result)
    active.delete(file)
    progress()
    if (repeat > 1) console.log(`        ${result.file}: ${runs.filter((r) => !failedRun(r)).length} of ${repeat} runs passed`)
    console.log(`${result.timedOut ? "TIMEOUT" : result.exitCode === 0 ? "ok     " : "FAIL   "} ${result.file} pass=${result.pass} fail=${result.fail} ${result.ms}ms`)
    // The failure itself goes in the log too: a full rerun replaces the run's artifacts, and with them the earlier attempt's results.json.
    for (const f of result.failures) console.log(`        not ok: ${f.name}\n          ${f.error.replace(/\s+/gu, " ").slice(0, 800)}${f.stack ? `\n          at ${f.stack}` : ""}`)
    if (result.exitCode !== 0 && !result.timedOut && result.failures.length === 0 && result.outputTail) {
      console.log(`        abrupt exit (code=${result.exitCode}${result.signal ? ` signal=${result.signal}` : ""}): ${result.outputTail.replace(/\s+/gu, " ").slice(-600)}`)
    }
  }
  await Promise.all(groups.map(async group => {
    for (const file of group.files) await runOne(file)
  }))
  writeResults({ complete: true, expectedFiles, results })
  const drifted = driftedFiles(results, durations)
  if (drifted.length > 0) console.log(`::warning::${drifted.length} files took far longer or shorter than their weight in suite-durations.json, so the shards no longer finish together; refresh the table: ${drifted.slice(0, 5).map((d) => `${d.file} ${Math.round(d.actual)}s vs ${Math.round(d.weight)}s`).join(", ")}`)
  const bad = results.filter(failedRun)
  const timeouts = results.filter((r) => r.timedOut)
  const sum = (key) => results.reduce((n, r) => n + r[key], 0)
  const summary = `files=${results.length} failing-files=${bad.length} timeouts=${timeouts.length} tests-pass=${sum("pass")} tests-fail=${sum("fail")}`
  console.log(`\n${summary}`)
  // Written beside the results; the workflow appends it to the job summary, because a standard user cannot write the runner's summary file.
  const lines = [
    "| Files | Files with a failure | Timeouts | Tests passed | Tests failed |",
    "|---|---|---|---|---|",
    `| ${results.length} | ${bad.length} | ${timeouts.length} | ${sum("pass")} | ${sum("fail")} |`,
    "",
  ]
  if (timeouts.length > 0) lines.push(`Timed out: ${timeouts.map((r) => `\`${r.file}\``).join(", ")}`, "")
  const refusals = new Set(results.flatMap((r) => r.failures.filter((f) => f.factoryAcl).map((f) => f.error)))
  for (const refusal of refusals) lines.push(`- ${refusal}`)
  fs.writeFileSync(out.replace(/\.json$/u, "") + "-summary.md", lines.join("\n") + "\n")
  // The job result is the gate: any failing file, timeout or failed test makes it red. The results and summary are written first so a red job still shows what failed.
  process.exit(bad.length > 0 || timeouts.length > 0 || sum("fail") > 0 || progressFailures > 0 ? 1 : 0)
}

const canonical = (file) => { try { return fs.realpathSync(file) } catch { return path.resolve(file) } }
const isDirectRun = Boolean(process.argv[1]) && (
  process.platform === "win32"
    ? canonical(process.argv[1]).toLowerCase() === canonical(fileURLToPath(import.meta.url)).toLowerCase()
    : canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))
)
if (isDirectRun) await main()
