// The session boot, run by Desk itself so no agent is ever told to run a script.
//
// A startup hook (or, with no hook, the Desk server's first tool reply) starts `scripts/session-boot.js --deliver <file>` as a
// detached process and the result lands in a file keyed by the session. One of three places hands the finished text to the agent,
// whichever is first and exactly once: the first-prompt hook (Copilot), the session-start hook (Claude, and a resumed Copilot
// session), or the first Desk tool reply (the server, which can wait longer than a hook's time limit). Small files per
// session, all in Desk's state folder:
//
//   <hash>.current    on a retry, the suffix of the current attempt; a detached older boot can only write its own files
//   <hash>.retired    the old start, renamed out of the way before a retry needs space for a new file
//   <hash>.start      claimed with an exclusive create by whoever starts the boot, so two starters start one boot
//   <hash>.txt        the boot's text, written to a temporary name and renamed, so a reader never sees half of it
//   <hash>.delivered  claimed with an exclusive create by whoever hands the text to the agent; the first-prompt hook's claim is
//                     free again when the host stopped that hook before it ended (given-once.cjs)
//   <hash>.ended      only for an interrupted boot: report it once without claiming a result that might still arrive
//
// The key is the Copilot session id (the hooks get it as `sessionId`, the server as COPILOT_AGENT_SESSION_ID) and otherwise the
// session's folder (Claude: CLAUDE_PROJECT_DIR for both). Nothing here throws: a session must start whether or not its boot did.
// A boot that cannot start or finish never blocks the agent; the text says so and `desk_status` reports the desk's state.

import { createHash, randomBytes } from "node:crypto"
import { execFile, spawn as nodeSpawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { claimTelling, isTold } from "./given-once.cjs"
import { resolveDeskStateDir } from "./last-start.js"
import { sessionHost } from "./other-sessions.js"
import { publicationArgs } from "./publication-mode.js"
import { bootKey, serverBootKey } from "./session-key.js"
import { assertNotRealStateUnderTest, looksLikeNodeTestRunner } from "./test-state-guard.js"
import { TOOLS_LATE } from "./tools-late.cjs"
import { renameWithRetry } from "../util/rename-retry.js"

export { bootKey, serverBootKey }

const BOOT_RESULT_DIR = "boot-results"
const AUTO_BOOT_SWITCH = "DESK_AUTO_BOOT"
/** How long the server's first tool reply waits for a boot that is still running (on Windows the hooks start none, so it is the whole wait): short, so the first Desk call is not held for a slow boot; a later reply carries the result. The boot's own budget is 15 s. */
const SERVER_WAIT_MS = 4000
// A starter claims the boot before probing the host and spawning. It can die between that claim and recording the child's PID.
const START_GRACE_MS = 3000
const POLL_MS = 50
const STALE_MS = 7 * 24 * 60 * 60 * 1000

const hasText = (value) => typeof value === "string" && value.trim() !== ""
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The session script this module starts: `<plugin>/mcp/scripts/session-boot.js`, found from this file's own place in the plugin. */
const BOOT_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "session-boot.js")

/** False when the operator turned automatic boots off (`DESK_AUTO_BOOT=0`), for a headless evaluator session, or inside a node:test run that did not ask for one. */
export function autoBootEnabled(env, { allowInTest = false } = {}) {
  if (String(env[AUTO_BOOT_SWITCH] ?? "").trim() === "0") return false
  const headless = String(env.DESK_FACTORY_HEADLESS ?? "")
  if (headless !== "" && headless !== "0") return false
  return allowInTest || !looksLikeNodeTestRunner(env)
}

/** The files of a session's boot. */
export function bootPaths({ stateDir, key }) {
  const base = path.join(stateDir, BOOT_RESULT_DIR, createHash("sha256").update(String(key)).digest("hex").slice(0, 32))
  return attemptPaths(base, currentAttempt(base))
}

function currentAttempt(base) {
  try {
    const attempt = readFileSync(`${base}.current`, "utf8")
    if (!/^[a-f0-9]{16}$/u.test(attempt)) throw Object.assign(new Error("Check Desk's saved startup state before retrying. The boot attempt identifier is invalid."), { code: "boot_attempt_invalid" })
    return attempt
  } catch (error) {
    if (error.code === "ENOENT") return ""
    throw error
  }
}

function attemptPaths(base, attempt) {
  const name = attempt ? `${base}.${attempt}` : base
  return { base, attempt, text: `${name}.txt`, start: `${name}.start`, delivered: `${name}.delivered`, ended: `${name}.ended`, retired: `${name}.retired` }
}

function pruneStale(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      try {
        const file = path.join(dir, name)
        if (now - statSync(file).mtimeMs > STALE_MS) unlinkSync(file)
      } catch {
        // Gone already, or not ours: skip it.
      }
    }
  } catch {
    // No folder yet.
  }
}

function claim(file, content) {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const fd = openSync(file, "wx", 0o600)
    try {
      writeFileSync(fd, content)
    } finally {
      closeSync(fd)
    }
    return true
  } catch {
    return false
  }
}

function writeText(file, text) {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameWithRetry(temp, file)
}

// An MCP boot inherits the server's stable working directory. The project path and current binding travel together, even when the project path now belongs to another checkout.
function bootProcess(env, cwd, launch) {
  return launch ? { env: { ...env, DESK_MCP_BOOT_CONTEXT: JSON.stringify(launch) } } : { env, cwd }
}

function bootStartReason(error) {
  const line = String(error.message).split(/[\r\n]/u, 1)[0]
  // Keep the code at one end, even if a newline in "spawn <path> <code>" cut it off.
  const code = hasText(error.code) ? error.code : ""
  const reason = line.endsWith(code) || line.startsWith(code) ? line : `${code}: ${line}`
  return reason.length <= 120 ? reason : `${reason.slice(0, 60)}...${reason.slice(-57)}`
}

/**
 * Starts the session's boot unless one is already started: returns `{ state: "started" | "already" | "failed", paths }`.
 * `fresh` first forgets an earlier boot under the same key (a resumed session, or a new Claude session in the same folder).
 * Hooks start the detached `session-boot.js` in the session folder. The server passes its launch context instead.
 * A boot that cannot be spawned leaves a one-sentence result in its place.
 */
export function startBoot({ key, folder, sessionId, env, launch, stateDir = resolveDeskStateDir({ env }), script = BOOT_SCRIPT, spawn = nodeSpawn, now = Date.now, fresh = false, hostOptions }) {
  if (key === null || key === undefined) return { state: "failed", paths: null }
  try {
    assertNotRealStateUnderTest(stateDir)
    let paths = bootPaths({ stateDir, key })
    if (fresh) {
      const previous = [paths.start, paths.text, paths.delivered, paths.ended]
      const existing = previous.find(existsSync)
      if (existing || existsSync(paths.retired)) {
        // Renaming the old claim first needs no new file data, even when writing the selector fails.
        if (existing && !existsSync(paths.retired)) renameWithRetry(existing, paths.retired)
        for (const file of previous) rmSync(file, { force: true })
        const next = attemptPaths(paths.base, randomBytes(8).toString("hex"))
        try {
          writeText(`${next.base}.current`, next.attempt)
        } catch {
          return { state: "failed", paths }
        }
        rmSync(paths.retired, { force: true })
        paths = next
      }
    }
    if (existsSync(paths.retired)) return { state: "failed", paths }
    if (!claim(paths.start, JSON.stringify({ at: now(), pid: null }))) return { state: "already", paths }
    pruneStale(path.dirname(paths.start), now())
    const childEnv = { ...env }
    if (hasText(sessionId)) childEnv.COPILOT_AGENT_SESSION_ID = sessionId
    const host = sessionHost(hostOptions)
    delete childEnv.DESK_SESSION_HOST_PID
    delete childEnv.DESK_SESSION_HOST_START
    if (host?.started) {
      childEnv.DESK_SESSION_HOST_PID = String(host.pid)
      childEnv.DESK_SESSION_HOST_START = host.started
    }
    const failed = (error) => {
      try {
        writeText(paths.text, `Desk boot: it could not start because Node reported ${bootStartReason(error)}. Call desk_status for the desk's state.\n`)
      } catch {
        // The reader times out and says so.
      }
      return { state: "failed", paths }
    }
    try {
      const child = spawn(process.execPath, [script, "--deliver", paths.text, ...(launch ? publicationArgs(env) : [])], {
        ...bootProcess(childEnv, hasText(folder) && existsSync(folder) ? folder : undefined, launch),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      })
      // Node reports most spawn failures here, after spawn returned a child with no pid. Unsaid, a reader takes that for a boot still running.
      child.on?.("error", failed)
      child.unref?.()
      if (typeof child.pid === "number") writeFileSync(paths.start, JSON.stringify({ at: now(), pid: child.pid, host: host?.started ? `${host.pid}:${host.started}` : undefined }))
      return { state: "started", paths }
    } catch (error) {
      return failed(error)
    }
  } catch {
    return { state: "failed", paths: null }
  }
}

function startRecord(paths) {
  try {
    const record = JSON.parse(readFileSync(paths.start, "utf8"))
    return {
      at: Number.isFinite(record.at) ? record.at : null,
      pid: Number.isInteger(record.pid) && record.pid > 0 ? record.pid : null,
      host: record.host,
    }
  } catch {
    return { at: null, pid: null }
  }
}

// Copilot can submit a resumed prompt before sessionStart tells us it is a resume. Only reuse a prior session's
// unclaimed result in the same host process. An uncertain result stays available to Desk after sessionStart.
export function promptCanDeliver(paths, hostOptions) {
  const { pid, host } = startRecord(paths)
  if (pid === null || !host) return false
  const current = sessionHost(hostOptions)
  return Boolean(current?.started && host === `${current.pid}:${current.started}`)
}

function running(paths, { at, pid }, now) {
  if (pid === null) {
    // Even a starter interrupted mid-write leaves a timestamp on the file.
    try {
      return now() - (at ?? statSync(paths.start).mtimeMs) < START_GRACE_MS
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function readText(paths) {
  try {
    return readFileSync(paths.text, "utf8")
  } catch {
    return null
  }
}

/**
 * The boot's text as `{ text, seconds }`, once it exists; waits up to `waitMs` for it. Null when it is not there yet, or when the
 * starter never recorded a PID or the boot ended without a result (`reason: "ended"`).
 */
export async function awaitBoot({ paths, waitMs = 0, now = Date.now, pause = sleep }) {
  if (paths === null || paths === undefined) return { boot: null, reason: "none" }
  const deadline = now() + Math.max(0, waitMs)
  for (;;) {
    if (existsSync(paths.retired)) return { boot: null, reason: "ended" }
    const record = startRecord(paths)
    let text = readText(paths)
    if (text === null) {
      if (!existsSync(paths.start)) return { boot: null, reason: "none" }
      if (!running(paths, record, now)) {
        // The boot can publish and exit between the first read and the process check.
        text = readText(paths)
        if (text === null) return { boot: null, reason: "ended" }
      }
    }
    if (text !== null) {
      if (paths.attempt !== currentAttempt(paths.base)) return { boot: null, reason: "none" }
      const { at } = record
      let seconds = null
      try {
        if (at !== null) seconds = Math.max(0, (statSync(paths.text).mtimeMs - at) / 1000)
      } catch {
        // The duration is a nicety.
      }
      return { boot: { text, seconds }, reason: "ready" }
    }
    if (now() >= deadline) return { boot: null, reason: "running" }
    await pause(Math.min(POLL_MS, Math.max(1, deadline - now())))
  }
}

// Session hooks can finish too late or before a resume is known. Only a Desk reply gives the warning.
export const CHECK_BOOT_LINE = "Call desk_status to check whether Desk finished starting before you rely on this copy."
export const BOOT_WARNING = "Desk boot: Desk could not confirm a result for this session. This desk may be out of date. Start a new session to retry."

/** True for one caller per session: the one that may hand the boot to the agent. With `hold`, only until that process ends without having answered. */
export function claimDelivery(paths, { hold = false } = {}) {
  return paths !== null && paths !== undefined && paths.attempt === currentAttempt(paths.base) && !existsSync(paths.retired) && claimTelling(paths.delivered, { hold })
}

/** Whether the text was already handed over (without claiming it). */
export function wasDelivered(paths) {
  return paths !== null && paths !== undefined && isTold(paths.delivered)
}

/**
 * The text a hook puts in the agent's context. The boot's own report, behind one framing line: it ran at session start, and its
 * instructions belong to the operator's session. `maxChars` keeps it inside a host's context limit: a longer text is cut at a
 * line and the rest comes with the first Desk tool reply (`whole: false`, so the caller leaves the delivery unclaimed).
 */
export function bootContext({ boot, maxChars = Infinity }) {
  const took = boot.seconds === null ? "" : `, ${boot.seconds.toFixed(1)} s`
  const frame = `Desk boot (session start${took}; not for a child agent with a bounded brief):`
  const whole = boot.text.length + frame.length + 2 <= maxChars
  if (whole) return { whole, text: `${frame}\n\n${boot.text.trimEnd()}` }
  const note = "[The rest of the boot arrives with your first Desk tool reply.]"
  const room = Math.max(0, maxChars - frame.length - note.length - 6)
  const cut = boot.text.lastIndexOf("\n", room)
  return { whole, text: `${frame}\n\n${boot.text.slice(0, cut > 0 ? cut : room).trimEnd()}\n\n${note}` }
}

/**
 * What a hook says on Windows, where it starts no boot: a child it spawned would inherit the hook's own stdout pipe, and a host that
 * waits for that pipe to close would wait for the whole boot. The Desk server starts the boot with the first Desk tool reply instead.
 */
export const WINDOWS_BOOT_LINE = `Desk's boot starts with your first Desk tool reply, and that reply carries its result. Call desk_status before you say anything about the desk's state. ${TOOLS_LATE}`

/** What a hook says when the boot has not finished within its time budget. */
export function pendingBootLine({ seconds } = {}) {
  const ago = typeof seconds === "number" ? ` (it started ${seconds.toFixed(1)} s ago)` : ""
  return `Desk's boot is still running${ago}. Call desk_status for its result (that reply waits for it and carries it) before you say anything about the desk's state; it also comes with your next message. ${TOOLS_LATE}`
}

/** Seconds since the boot started, for the pending line. */
export function bootAgeSeconds(paths, now = Date.now) {
  const { at } = startRecord(paths)
  return at === null ? undefined : Math.max(0, (now() - at) / 1000)
}

const TASK_FOCUS = "task_focus"

/**
 * The Desk server's half. The first tool reply of a session carries the boot text when no hook handed it over (waiting up to
 * `waitMs` for a boot still running, and starting one when no hook did); every later reply only checks for a result that arrived
 * late. A `task_focus` reply also carries the task's push route and repos, which the boot checks for one named task only
 * (`taskBoot`, `runtime/boot.js`'s `--task --task-only`), once per task per session. Replies are only ever appended to.
 * Never throws and never changes an error reply.
 */
export function withStartupBoot({
  callTool,
  env,
  cwd,
  launch,
  stateDir,
  waitMs = SERVER_WAIT_MS,
  allowInTest = false,
  start = startBoot,
  taskBoot = defaultTaskBoot,
  pause = sleep,
  servingRoot = () => null,
}) {
  const key = autoBootEnabled(env, { allowInTest }) ? serverBootKey(env) : null
  if (key === null) return callTool
  let waited = false
  let warned = null
  const routed = new Set()
  const append = (result, text) => ({ ...result, content: [...(Array.isArray(result?.content) ? result.content : []), { type: "text", text }] })
  return async (call) => {
    let result = await callTool(call)
    if (result?.isError || call?.signal?.aborted) return result
    try {
      const first = !waited
      waited = true
      // The boot's text is the runtime's: when the server swapped to a newer release, that release's own boot script writes it, not the copy the host cached.
      const served = bootScriptOf(servingRoot())
      const pluginRoot = hasText(env.DESK_PLUGIN_ROOT) ? env.DESK_PLUGIN_ROOT : null
      const paths = bootPaths({ stateDir, key })
      if (first && !existsSync(paths.start)) {
        start({ key, folder: env.CLAUDE_PROJECT_DIR || cwd, sessionId: env.COPILOT_AGENT_SESSION_ID, env, launch, stateDir, script: served ?? (pluginRoot === null ? BOOT_SCRIPT : path.join(pluginRoot, "mcp", "scripts", "session-boot.js")) })
      }
      let observed = wasDelivered(paths) ? null : await awaitBoot({ paths, waitMs: first ? waitMs : 0, pause })
      if (call?.signal?.aborted) return result
      let route
      if (call?.name === TASK_FOCUS) {
        const track = call?.input?.track
        const slug = call?.input?.slug
        const id = `${track}/${slug}`
        if (hasText(track) && hasText(slug) && call.input.clear !== true && !routed.has(id)) {
          routed.add(id)
          try {
            route = await taskBoot({ env, cwd, launch, track, slug, script: served })
            if (observed && !call?.signal?.aborted) observed = await awaitBoot({ paths })
          } finally {
            if (call?.signal?.aborted) routed.delete(id)
          }
          if (call?.signal?.aborted) return result
        }
      }
      // Nothing that can suspend the reply belongs between taking a delivery claim and returning it.
      if (observed && paths.attempt === currentAttempt(paths.base) && !wasDelivered(paths)) {
        const { boot, reason } = observed
        if (boot !== null && claimDelivery(paths)) {
          result = append(result, bootContext({ boot }).text)
        } else if (reason === "ended") {
          // If the disk is full, remember the warning here and retry saving the claim on a later reply.
          if ((claimTelling(paths.ended) || !isTold(paths.ended)) && warned !== paths.ended) {
            warned = paths.ended
            result = append(result, BOOT_WARNING)
          }
        } else if (boot === null && first && existsSync(paths.start)) {
          result = append(result, "Desk's boot has not finished or did not leave a result. Carry on with the operator's request; desk_status reports the desk's state, and the boot's result arrives with a later Desk reply if it finishes.")
        }
      }
      if (hasText(route)) result = append(result, route)
    } catch {
      // The reply is the tool's own, unchanged.
    }
    return result
  }
}

// The boot script of a plugin folder, when it has one.
function bootScriptOf(root) {
  if (!hasText(root)) return null
  const script = path.join(root, "mcp", "scripts", "session-boot.js")
  return existsSync(script) ? script : null
}

// The boot for one named task, as text: what `session-boot.js --task <track/slug> --task-only` printed. Loaded when needed, so the
// server's start never loads the boot's modules. With `script`, a newer release's own boot script prints it, as its own process.
export async function defaultTaskBoot({ env, cwd, launch, track, slug, waitMs = 10_000, bootFn, script = null, exec = execFile }) {
  if (script !== null && script !== BOOT_SCRIPT) {
    const printed = await new Promise((resolve) => {
      try {
        exec(process.execPath, [script, "--task", `${track}/${slug}`, "--task-only", ...(launch ? publicationArgs(env) : [])], { ...bootProcess(env, cwd, launch), timeout: waitMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout)))
      } catch {
        resolve(null)
      }
    })
    if (hasText(printed)) return printed
  }
  try {
    const run = bootFn ?? (await import("./boot.js")).bootOnce
    const { formatBootText } = await import("./boot-text.js")
    const result = await Promise.race([
      run({ env, cwd, launch, taskQuery: `${track}/${slug}`, taskOnly: true }),
      new Promise((resolve) => setTimeout(resolve, waitMs, null)),
    ])
    return result === null ? `Push route and repos for ${track}/${slug} were not checked in time; run gh auth status before you push.` : formatBootText(result)
  } catch {
    return ""
  }
}
