import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"

const source = fileURLToPath(import.meta.url)
const plugin = fileURLToPath(new URL("../plugins/desk/", import.meta.url))
const phaseFor = (command, args) => {
  if (command === "mkdir") return "state-directory"
  if (command === "cat") return "input-copy"
  if (command === "node") return "node-work"
  if (command === "sleep") return { 3: "input-timer", 10: "handoff-timer", 5: "claim-timer" }[args[0]] ?? "other-sleep"
  return args.some(arg => arg.endsWith(".taken")) && args.length > 2 ? "answer-file" : "cleanup"
}

function event(data) {
  appendFileSync(process.env.PROBE_EVENTS, `${JSON.stringify({
    ms: Number(process.hrtime.bigint() - BigInt(process.env.PROBE_ORIGIN)) / 1e6,
    pid: process.pid,
    ...data,
  })}\n`)
}

async function fixture(command, args) {
  const phase = phaseFor(command, args)
  event({ event: "start", phase, deadlineMs: 45_000 })
  const extra = phase === process.env.PROBE_PHASE ? Number(process.env.PROBE_DELAY) : 0
  await wait(extra)
  if (command === "sleep") {
    await wait(Number(args[0]) * 1000)
  } else if (command === "cat") {
    await new Promise((resolve, reject) => {
      process.stdin.on("error", reject)
      process.stdout.on("error", reject)
      process.stdout.on("finish", resolve)
      process.stdin.pipe(process.stdout)
    })
  } else if (command === "node") {
    const inputBytes = readFileSync(0).length
    event({ event: "input", phase, inputBytes })
    await wait(Number(process.env.PROBE_NODE_WAIT))
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Synthetic startup answer. Call desk_status." },
    })}\n`)
  } else {
    const child = spawn(`/bin/${command}`, args, { stdio: "inherit", timeout: 5000 })
    event({ event: "command-start", phase, childPid: child.pid, deadlineMs: 5000 })
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    })
    assert.equal(code, 0, `${command} fixture failed`)
    event({ event: "command-end", phase, childPid: child.pid, code })
  }
  event({ event: "end", phase })
}

function readEvents(file) {
  const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
  assert.ok(lines.length <= 128, "phase event bound exceeded")
  return lines.map(line => JSON.parse(line))
}

function inventory(root) {
  const entries = [root]
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name)
    entries.push(...(entry.isDirectory() ? inventory(file) : [file]))
  }
  assert.ok(entries.length <= 512, "fixture inventory bound exceeded")
  return entries
}

async function measure(root, shell, phase, delayMs) {
  const dir = path.join(root, `${shell}-${phase}-${delayMs}`)
  const bin = path.join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const eventsFile = path.join(dir, "events.jsonl")
  writeFileSync(eventsFile, "")
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  for (const command of ["mkdir", "rm", "cat", "sleep", "node"]) {
    const file = path.join(bin, command)
    writeFileSync(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} --fixture ${command} "$@"\n`)
    chmodSync(file, 0o755)
  }
  const origin = process.hrtime.bigint()
  const elapsed = () => Number(process.hrtime.bigint() - origin) / 1e6
  const registration = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0]
  const openInput = phase === "input-timer"
  const child = spawn(`/bin/${shell}`, ["-c", registration.command], {
    cwd: dir,
    env: {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: dir,
      XDG_STATE_HOME: path.join(dir, "state"),
      CLAUDE_PLUGIN_ROOT: plugin,
      PROBE_EVENTS: eventsFile,
      PROBE_ORIGIN: String(origin),
      PROBE_PHASE: phase,
      PROBE_DELAY: String(delayMs),
      PROBE_NODE_WAIT: phase === "handoff-timer" ? "24000" : "250",
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const row = {
    shell, phase, delayMs, openInput, hostLimitMs: registration.timeout * 1000,
    shellPid: child.pid, shellDeadlineMs: 45_000,
    firstOutputMs: null, exitMs: null, closeMs: null, code: null, signal: null,
    stdoutBytes: 0, stderrBytes: 0, inputPipeError: null,
  }
  let stdout = ""
  child.stdout.on("data", chunk => {
    row.firstOutputMs ??= elapsed()
    row.stdoutBytes += chunk.length
    if (row.stdoutBytes <= 8192) stdout += chunk
  })
  child.stderr.on("data", chunk => { row.stderrBytes += chunk.length })
  child.stdin.on("error", error => { row.inputPipeError = error.code })
  child.once("exit", () => { row.exitMs = elapsed(); child.stdin.end() })
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => {
      Object.assign(row, { code, signal, closeMs: elapsed() })
      resolve()
    })
  })
  child.stdin.write('{"session_id":"synthetic-phase-probe","source":"startup"}')
  if (!openInput) child.stdin.end()
  const deadline = setTimeout(() => {
    child.stdin.end()
    // Verify the exact owned shell still belongs to this process before stopping it.
    const parent = execFileSync("/bin/ps", ["-p", String(child.pid), "-o", "ppid="], { encoding: "utf8" }).trim()
    if (parent === String(process.pid)) child.kill("SIGTERM")
  }, row.shellDeadlineMs)
  try {
    await closed
  } finally {
    clearTimeout(deadline)
    child.stdin.end()
  }
  let events
  while (true) {
    events = readEvents(eventsFile)
    const active = events.filter(item => item.event === "start" && !events.some(end => end.event === "end" && end.pid === item.pid))
    if (active.length === 0 || elapsed() >= 50_000) {
      row.cleanupPendingPids = active.map(item => item.pid)
      break
    }
    await wait(100)
  }
  const context = row.stdoutBytes <= 8192 && stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : ""
  row.answer = context.startsWith("Synthetic startup") ? "stand-in" : context.includes("Call desk_status") ? "shell-fallback" : "missing"
  row.sharedComputerGuidance = context.includes("Other agents may be working on this computer.")
  row.overBudget = row.closeMs >= row.hostLimitMs
  row.events = events
  row.resources = inventory(dir)
  return row
}

async function main() {
  assert.notEqual(process.platform, "win32", "Run this disposable probe on hosted Linux or macOS")
  const root = process.argv[2]
  assert.ok(root && path.isAbsolute(root), "Pass an absolute, new output directory")
  mkdirSync(root, { recursive: false })
  const output = path.join(root, "startup-phases.json")
  const report = {
    schemaVersion: 1,
    platform: process.platform,
    node: process.version,
    scope: "Synthetic phase isolation only; no observation of the original busy Mac or correction",
    sources: Object.fromEntries(["hooks.json", "session-start.sh", "lib/save-input"].map(file => [
      file, createHash("sha256").update(readFileSync(path.join(plugin, "hooks", file))).digest("hex"),
    ])),
    complete: false,
    cases: [],
    failures: [],
  }
  const save = () => writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
  save()
  for (const shell of ["sh", "bash"]) {
    for (const phase of ["state-directory", "answer-file", "input-copy", "input-timer", "handoff-timer"]) {
      for (const delayMs of [0, phase === "handoff-timer" ? 14_000 : 22_000]) {
        try {
          const row = await measure(root, shell, phase, delayMs)
          report.cases.push(row)
          assert.equal(row.code, 0, "hook shell must exit successfully")
          assert.equal(row.cleanupPendingPids.length, 0, "fixture processes must finish")
          assert.notEqual(row.answer, "missing", "the host must receive guidance")
          assert.ok(row.events.some(item => item.event === "start" && item.phase === phase), "the selected phase must run")
          if (delayMs === 0) assert.equal(row.overBudget, false, "undelayed control exceeded the host limit")
          if (row.answer === "shell-fallback") assert.equal(row.sharedComputerGuidance, true, "fallback lost shared-computer guidance")
        } catch (error) {
          report.failures.push({ shell, phase, delayMs, message: error.message })
        }
        save()
      }
    }
  }
  report.complete = true
  save()
  assert.equal(report.failures.length, 0, "Phase probe failed; inspect startup-phases.json")
}

if (process.argv[2] === "--fixture") {
  await fixture(process.argv[3], process.argv.slice(4))
} else {
  await main()
}
