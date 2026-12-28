// Run a plugin's hooks the way each host does: read the host's hook manifest, pick the command for this platform, expand the
// plugin root, pipe the host-shaped payload on stdin and enforce the manifest's timeout.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { McpRequestTimeout } from "./mcp.mjs"
import { WINDOWS } from "./world.mjs"

let gitBash
// Claude Code on Windows runs hook commands in Git Bash; the System32 bash.exe is the WSL relay, so it is skipped.
function bashPath() {
  if (!WINDOWS) return "bash"
  if (gitBash === undefined) {
    gitBash = findGitBash()
    // A fresh Windows machine takes seconds to launch a program the first time, and a host's own Git Bash and Node have run before.
    spawnSync(gitBash, ["-c", "node --version"], { windowsHide: true })
  }
  return gitBash
}

function findGitBash() {
  const candidates = [
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ]
  const installed = () => candidates.find((file) => fs.existsSync(file))
  const found = installed()
  if (found !== undefined) return found
  const where = spawnSync("where.exe", ["git.exe"], { encoding: "utf8", windowsHide: true })
  if (where.status === 0) for (const line of where.stdout.split(/\r?\n/u).filter(Boolean)) candidates.push(path.join(path.dirname(path.dirname(line)), "bin", "bash.exe"))
  return installed() ?? "bash"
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

/** Run one hook command. Resolves to { code, stdout, stderr, ms, timedOut }. */
export function runHook({ command, shell, timeoutMs }, { env, cwd, payload }) {
  return new Promise((resolve) => {
    // Finding and first launching the shell can block for seconds and is the tester's own work, so the hook's clock starts after it.
    const [file, args] = shell === "powershell"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
      : [bashPath(), ["-c", command]]
    const started = performance.now()
    const child = spawn(file, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs + 2000)
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", (error) => { stderr += `spawn error: ${error.message}` })
    child.on("close", (code) => {
      clearTimeout(timer)
      const ms = performance.now() - started
      resolve({ code, stdout, stderr, ms, timedOut, overBudget: ms > timeoutMs })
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

// Missing or contradictory data is not an idle index.
export function searchCounts(search) {
  const { state, sections_ready: ready, sections_total: total } = search ?? {}
  if (!Number.isSafeInteger(ready) || !Number.isSafeInteger(total) || ready < 0 || ready > total) return null
  if (state !== (ready === total ? "ready" : "preparing")) return null
  return { ready, total }
}

// Replies and transport errors can include private text, including the server's stderr.
export async function observeIntakeStatus(status) {
  const started = performance.now()
  const failed = reason => ({ counts: null, failure: { reason, ms: performance.now() - started } })
  try {
    const response = await status()
    if (response?.isError) return failed(response.protocolError ? "protocol_error" : "tool_error")
    if (response?.json == null) return failed("missing_json")
    const search = response.json.search
    if (search == null) return failed("missing_search")
    if (search.sections_ready == null || search.sections_total == null) return failed("missing_counts")
    if (search.state == null) return failed("missing_state")
    const counts = searchCounts(search)
    return counts ? { counts, search } : failed("inconsistent_search")
  } catch (error) {
    return failed(error instanceof McpRequestTimeout ? "timeout" : "request_error")
  }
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
  const normal = phase === "normal"
  let before = normal ? (await observeIntakeStatus(status)).counts : searchCounts(initial)
  const failures = []
  const measured = normal ? entries : entries.slice(0, 1)
  for (const input of normal ? ["match", "other"] : ["match"]) {
    for (const [hook, entry] of measured.entries()) {
      const { ms, timedOut, overBudget, code, stdout } = await launch(entry, input === "match" ? "brainstorming" : "other")
      const { counts: after, failure: afterFailure } = await observeIntakeStatus(status)
      const applies = !entry.matcher || new RegExp(`^(?:${entry.matcher})$`, "u").test("skill")
      const sample = { repeat, phase, input, hook, applies, ms, limitMs: entry.timeoutMs, timedOut, overBudget, code, before, after }
      if (afterFailure) sample.afterFailure = afterFailure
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
