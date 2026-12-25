// Run a plugin's hooks the way each host does: read the host's hook manifest, pick the command for this platform, expand the
// plugin root, pipe the host-shaped payload on stdin and enforce the manifest's timeout.

import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { WINDOWS } from "./world.mjs"

let gitBash
// Claude Code on Windows runs hook commands in Git Bash; the System32 bash.exe is the WSL relay, so it is skipped.
function bashPath() {
  if (!WINDOWS) return "bash"
  if (gitBash !== undefined) return gitBash
  const candidates = [
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ]
  const installed = () => candidates.find((file) => fs.existsSync(file))
  gitBash = installed()
  if (gitBash !== undefined) return gitBash
  const where = spawnSync("where.exe", ["git.exe"], { encoding: "utf8", windowsHide: true })
  if (where.status === 0) for (const line of where.stdout.split(/\r?\n/u).filter(Boolean)) candidates.push(path.join(path.dirname(path.dirname(line)), "bin", "bash.exe"))
  gitBash = installed() ?? "bash"
  return gitBash
}

/** Hook entries of one event in a manifest, flattened to { command, shell, timeoutMs }. */
export function hookEntries({ host, pluginRoot, manifestPath, event }) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const groups = manifest.hooks?.[event] ?? []
  const entries = []
  if (host === "copilot") {
    for (const entry of groups) {
      if (entry.type !== "command") continue
      const raw = WINDOWS ? entry.powershell : entry.bash
      if (typeof raw !== "string") continue
      entries.push({ command: raw.split("${PLUGIN_ROOT}").join(pluginRoot), shell: WINDOWS ? "powershell" : "bash", timeoutMs: (entry.timeoutSec ?? 30) * 1000, matcher: entry.matcher })
    }
  } else {
    for (const group of groups) {
      for (const entry of group.hooks ?? []) {
        if (entry.type !== "command") continue
        const windowsCommand = WINDOWS && typeof entry.commandWindows === "string"
        const raw = windowsCommand ? entry.commandWindows : entry.command
        entries.push({
          command: windowsCommand ? raw : raw.split("${CLAUDE_PLUGIN_ROOT}").join(pluginRoot.split(path.sep).join("/")),
          shell: windowsCommand ? "powershell" : "bash",
          timeoutMs: (entry.timeout ?? 60) * 1000,
          matcher: group.matcher,
        })
      }
    }
  }
  return entries
}

// Never copy a child-controlled record, command, path or payload into the report.
function nodeStages(file, started, ms) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 256) return null
    const row = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!Array.isArray(row) || row.length !== 6 || !row.every(n => Number.isFinite(n) && n >= 0)) return null
    const [origin, startupMs, readyMs, inputMs, exitMs, cpuMs] = row
    if (startupMs > readyMs || readyMs > inputMs || inputMs > exitMs) return null
    // Only an estimate: wall-clock alignment can drift. Never use it in the deadline check.
    const offset = origin - performance.timeOrigin - started
    return {
      nodeStartMs: offset >= 0 && offset + exitMs <= ms ? offset : null,
      node: { startupMs, readyMs, inputMs, exitMs, cpuMs },
    }
  } catch { return null }
}

function cpuTotals() {
  const cpus = os.cpus()
  let idle = 0, total = 0
  for (const { times } of cpus) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

/** Run one hook command. Resolves to { code, stdout, stderr, ms, timedOut }. */
export function runHook({ command, shell, timeoutMs }, { env, cwd, payload, timingDir, rss, windows }) {
  return new Promise((resolve) => {
    // Finding the shell can block for seconds and is the tester's own work, so the hook's clock starts after it.
    const [file, args] = shell === "powershell"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
      : [bashPath(), ["-c", command]]
    const timingFile = timingDir && env.NODE_OPTIONS === undefined && path.join(timingDir, `hook-${randomUUID()}.json`)
    const stages = timingFile && { stdinMs: null, stdoutMs: null, exitMs: null, nodeStartMs: null, node: null }
    if (timingFile) {
      const preload = path.join(import.meta.dirname, "skill-hook-timing.cjs").split(path.sep).join("/")
      env = { ...env, NODE_OPTIONS: `--require="${preload}"`, DESK_BLACKBOX_HOOK_TIMING: timingFile }
    }
    const cpu = stages && cpuTotals()
    const loop = stages && performance.eventLoopUtilization()
    const pollsFinished = rss?.finished
    const started = performance.now()
    const child = spawn(file, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs + 2000)
    if (stages) {
      stages.spawnMs = performance.now() - started
      child.stdin.once("finish", () => { stages.stdinMs = performance.now() - started })
      child.stdout.once("data", () => { stages.stdoutMs = performance.now() - started })
      child.once("exit", () => { stages.exitMs = performance.now() - started })
    }
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", (error) => { stderr += `spawn error: ${error.message}` })
    child.on("close", (code) => {
      clearTimeout(timer)
      const ms = performance.now() - started
      if (stages) {
        windows?.set(stages, [performance.timeOrigin + started, performance.timeOrigin + started + ms])
        stages.testerActiveMs = performance.eventLoopUtilization(loop).active
        const end = cpuTotals()
        const total = end.total - cpu.total
        const idle = end.idle - cpu.idle
        stages.busyPercent = total > 0 && idle >= 0 && idle <= total ? Math.round(100 * (1 - idle / total)) : null
        stages.rssPolls = rss ? rss.started - pollsFinished : null
        Object.assign(stages, nodeStages(timingFile, started, ms))
      }
      resolve({ code, stdout, stderr, ms, timedOut, overBudget: ms > timeoutMs, ...(stages && { stages }) })
    })
    child.stdin.on("error", () => {})
    child.stdin.end(payload === undefined ? "" : typeof payload === "string" ? payload : JSON.stringify(payload))
  })
}

/** The context text a hook handed the host, in either host's output shape. */
export function hookContext(stdout, { jsonOnly = false } = {}) {
  const text = stdout.trim()
  if (text === "") return ""
  try {
    const parsed = JSON.parse(text)
    return parsed.hookSpecificOutput?.additionalContext ?? parsed.additionalContext ?? parsed.additional_context ?? ""
  } catch {
    if (jsonOnly) throw new Error("Hook returned invalid JSON")
    return text
  }
}

// Only the public search counts cross into the artifact. Missing or contradictory data is not an idle index.
export function searchCounts(search) {
  const { state, sections_ready: ready, sections_total: total } = search ?? {}
  if (!Number.isSafeInteger(ready) || !Number.isSafeInteger(total) || ready < 0 || ready > total) return null
  if (state !== (ready === total ? "ready" : "preparing")) return null
  return { ready, total }
}

function skillFailure(sample, stdout) {
  if (!sample.applies) return sample.hook === 0 ? "does not match skill" : undefined
  if (sample.timedOut) return `timed out after ${Math.round(sample.ms)} ms`
  if (sample.code !== 0) return `exited ${sample.code}`
  if (sample.overBudget) return `took ${Math.round(sample.ms)} ms, over its ${sample.limitMs} ms manifest timeout`
  if (sample.hook !== 0) return
  let context
  try { context = hookContext(stdout, { jsonOnly: true }) } catch { return "returned invalid JSON" }
  sample.intake = typeof context === "string" && /intake/iu.test(context)
  if (sample.input === "match" && !sample.intake) return "brainstorming gave no intake context"
  if (sample.input === "other" && context !== "") return "another skill got the intake context"
}

function observedProgress(sample) {
  const { before, after } = sample ?? {}
  return before && after && before.total === after.total && after.ready > before.ready
}

/** Keep both events even if an early hook failed. The controls isolate the matching intake hook. */
export async function measureSkillIntake({ repeat, samples, entries, launch, status, phase = "normal", initial }) {
  if (!entries.length) throw new Error("Missing Copilot postToolUse intake hook")
  const observe = async () => {
    try { return searchCounts(await status()) } catch { return null }
  }
  const normal = phase === "normal"
  let before = normal ? await observe() : searchCounts(initial)
  const failures = []
  const measured = normal ? entries : entries.slice(0, 1)
  for (const input of normal ? ["match", "other"] : ["match"]) {
    for (const [hook, entry] of measured.entries()) {
      const { ms, timedOut, overBudget, code, stdout, stages } = await launch(entry, input === "match" ? "brainstorming" : "other")
      const after = await observe()
      const applies = !entry.matcher || new RegExp(`^(?:${entry.matcher})$`, "u").test("skill")
      const sample = { repeat, phase, input, hook, applies, ms, limitMs: entry.timeoutMs, timedOut, overBudget, code, before, after }
      if (stages) sample.stages = stages
      samples.push(sample)
      before = after
      const failure = skillFailure(sample, stdout)
      if (failure) failures.push(`postToolUse ${phase} ${input} #${hook} ${failure}`)
    }
  }
  if (failures.length) throw new Error(failures.join("; "))
  if (normal) return
  const control = samples.at(-1)
  if (phase === "reindex" && !observedProgress(control)) throw new Error("No indexing progress observed around the intake hook")
  if (phase === "idle") {
    const { before: start, after: end } = control
    if (!start || !end || start.total !== end.total || start.ready !== start.total || end.ready !== end.total) {
      throw new Error("Search did not stay ready around the intake hook")
    }
    const busy = samples.findLast(s => s.repeat === repeat && s.phase === "reindex")
    if (!observedProgress(busy) || busy.before.total !== start.total) throw new Error("Cannot pair idle with indexing progress on the same section count")
  }
}
