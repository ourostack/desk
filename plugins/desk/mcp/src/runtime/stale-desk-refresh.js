// Refreshing a stale Desk on the host that cached it, so the next session runs the newer version. Boot's stale-Desk check
// (`./stale-desk.js`) finds that the running Desk is behind its channel; this module picks the host's own refresh command and
// starts it fully detached, after boot has written its output, so boot never waits for it.
//
// - One attempt an hour per machine, so a host whose update keeps failing is not asked again at every boot. The attempt is stamped
//   before anything is spawned, and a boot that sees the stamp starts nothing. Boots that miss each other's stamp each run the host's
//   own update command, which does nothing the second time.
// - A tiny detached runner (a `node -e` script) stops the host's command at its deadline, then records the outcome in the
//   stamp and `repairs.log`. On POSIX it kills the whole process group so no grandchild from a launcher shim survives.
//   The limit holds without the boot process, which has exited by then.
// - Boot reports what it started. A failure shows in the next boot, from the stamp, as the manual step; it is never shown as an error.
//
// Per host (verified against `copilot plugin update --help` and `claude plugin update --help`):
// - Agency: nothing. Agency refreshes its cached Desk in the background at each session start, and serves that cached copy when
//   GitHub refuses a fetch. Removing the entry (`agency plugin cache remove`) took that fallback away: after a reboot under a
//   GitHub rate limit, Desk alone was skipped while every other plugin loaded from its stale copy.
// - Copilot run directly (Desk under Copilot's installed-plugins directory): `copilot plugin update desk`.
// - Claude Code: `claude plugin update desk@<marketplace>`, the marketplace read from where this Desk is installed.

import { spawn as nodeSpawn } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { appendRepairLog, resolveDeskStateDir } from "./last-start.js"
import { behindText, channelLabel } from "./stale-desk.js"
import { claudeMarketplace, isAgencySession } from "./desk-channel.js"
import { assertNotRealStateUnderTest, looksLikeNodeTestRunner } from "./test-state-guard.js"
import { updateFileSync } from "../util/update-file.js"

// Nothing waits for the update, so the limit only has to end one that hangs, before the next attempt an hour later. Busy Macs took up to
// 19 seconds when it worked, and sometimes ran past 30.
const REFRESH_TIMEOUT_MS = 5 * 60_000
export const REFRESH_TTL_MS = 60 * 60 * 1000
export const REFRESH_STAMP_FILE = "desk-refresh.json"
export const REFRESH_SWITCH = "DESK_BOOT_AUTO_REFRESH"

export { claudeMarketplace }

/** True when `pluginRoot` is inside Copilot's installed-plugins directory (`$COPILOT_HOME`, else `~/.copilot`), not a `--plugin-dir` or a dev checkout. */
export function copilotInstalled({ env, pluginRoot, homeDir }) {
  const base = path.resolve(typeof env.COPILOT_HOME === "string" && env.COPILOT_HOME.trim() !== "" ? env.COPILOT_HOME : path.join(homeDir, ".copilot"), "installed-plugins")
  const relative = path.relative(base, path.resolve(pluginRoot))
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/** `{ host, command, args, doing }` for the host's own refresh, or null when none can be derived and the manual step stands. */
export function refreshPlan({ env, pluginRoot, agentHost, homeDir }) {
  if (isAgencySession({ env, pluginRoot })) return null
  if (agentHost === "copilot") return copilotInstalled({ env, pluginRoot, homeDir }) ? { host: "copilot", command: "copilot", args: ["plugin", "update", "desk"], doing: "running copilot plugin update desk" } : null
  if (agentHost === "claude") {
    const marketplace = claudeMarketplace({ pluginRoot })
    return marketplace === null ? null : { host: "claude", command: "claude", args: ["plugin", "update", `desk@${marketplace}`], doing: `running claude plugin update desk@${marketplace}` }
  }
  return null
}

// The detached runner. It is a string, run with `node -e`, so it needs no file beside the plugin and nothing of Desk loaded.
// argv[1] is its JSON config. The command gets its own process group (POSIX), and the group is killed at the deadline and after
// the command exits, so no grandchild survives; then the stamp and the log line are written.
const RUNNER_SOURCE = `
const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path")
const cfg = JSON.parse(process.argv[1])
const posix = process.platform !== "win32"
let finished = false, child, timer
function killGroup() {
  try { if (posix) process.kill(-child.pid, "SIGKILL"); else child.kill() } catch (e) {}
}
function finish(ok, reason, code) {
  if (finished) return
  finished = true
  clearTimeout(timer)
  const now = new Date().toISOString()
  try {
    const stamp = JSON.stringify({ schema_version: 1, attempted_at: cfg.attemptedAt, finished_at: now, host: cfg.host, running: cfg.running, latest: cfg.latest, ok, reason })
    const temporary = cfg.stamp + "." + process.pid + ".run.tmp"
    fs.writeFileSync(temporary, stamp + "\\n", { mode: 0o600 })
    fs.renameSync(temporary, cfg.stamp)
  } catch (e) {}
  try {
    const took = "; took " + ((Date.parse(now) - Date.parse(cfg.attemptedAt)) / 1000).toFixed(1) + "s"
    const line = (ok ? "stale Desk refresh ran (" + cfg.host + ": " + cfg.shown + "); " + cfg.running + " -> " + cfg.latest : "stale Desk refresh failed (" + cfg.host + ": " + cfg.shown + "): " + reason + (code == null ? "" : " exit " + code) + "; Desk " + cfg.running + " tried for " + cfg.latest) + took
    fs.appendFileSync(cfg.log, now + " " + cfg.root + " " + line + "\\n", { mode: 0o600 })
  } catch (e) {}
  process.exit(0)
}
timer = setTimeout(() => { killGroup(); finish(false, "timeout", null) }, cfg.timeoutMs)
try {
  child = cp.spawn(cfg.command, cfg.args, { stdio: "ignore", detached: posix, windowsHide: true })
  child.once("error", (error) => finish(false, error.code === "ENOENT" ? "not_installed" : "spawn_failed", null))
  child.once("exit", (code) => { killGroup(); finish(code === 0, code === 0 ? "ok" : "nonzero_exit", code) })
} catch (e) { finish(false, "spawn_failed", null) }
`

function parseStamp(text) {
  try {
    const stamp = JSON.parse(text)
    return Number.isFinite(Date.parse(stamp.attempted_at)) ? stamp : null
  } catch {
    return null
  }
}

function readStamp(file) {
  try {
    return parseStamp(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function freshStamp(stamp, now) {
  const age = stamp === null ? Infinity : now() - Date.parse(stamp.attempted_at)
  return age >= 0 && age < REFRESH_TTL_MS
}

/**
 * Decides, without changing anything, what a boot should say and do about a stale finding: `{ state: "ready", plan, dir }`,
 * `{ state: "running", line }` while an earlier boot's update of this host may still be going, or a state meaning the manual step stands: `disabled`, `skipped` (an attempt in the last hour), `failed` (that attempt failed),
 * `unavailable` (no command can be derived). Never throws. `allowInTest` lifts the node:test off switch.
 */
export function planStaleRefresh({ finding, env, pluginRoot, agentHost, homeDir, now = Date.now, stateDir, allowInTest = false }) {
  try {
    if (String(env[REFRESH_SWITCH] ?? "").trim() === "0") return { state: "disabled" }
    if (!allowInTest && looksLikeNodeTestRunner(env)) return { state: "disabled" }
    const dir = stateDir ?? resolveDeskStateDir({ env })
    const stamp = readStamp(path.join(dir, REFRESH_STAMP_FILE))
    if (freshStamp(stamp, now)) {
      const endsBy = Date.parse(stamp.attempted_at) + REFRESH_TIMEOUT_MS
      if (stamp.ok === null && stamp.host === agentHost && now() < endsBy) return { state: "running", line: runningLine(finding, endsBy) }
      return { state: stamp.ok === false ? "failed" : "skipped" }
    }
    const plan = refreshPlan({ env, pluginRoot, agentHost, homeDir: homeDir ?? os.homedir() })
    return plan === null ? { state: "unavailable" } : { state: "ready", plan, dir }
  } catch {
    return { state: "unavailable" }
  }
}

/** The finding's line while another session's update runs. A runner that died leaves the same stamp, so it also says what to do after the limit. */
function runningLine(finding, endsBy) {
  return `Desk ${finding.running} is ${behindText(finding.behind)} ${channelLabel(finding.channel)} (${finding.latest}); an update that another session started may still be running, until ${new Date(endsBy).toISOString().slice(11, 19)} UTC at the latest. Leave it to finish, then start a new session. If that session is behind too, ${finding.refresh}.`
}

/** The finding's line for a refresh that has started: what boot reports, in place of the manual step. */
export function startedLine(finding, plan) {
  return `Desk ${finding.running} is ${behindText(finding.behind)} ${channelLabel(finding.channel)} (${finding.latest}); ${plan.doing} in the background, so a new session will run ${finding.latest}.`
}

/**
 * Starts a ready plan, detached, and returns at once: `{ state: "started" }`, `{ state: "started_elsewhere" }` when another boot
 * has stamped an attempt, or `{ state: "failed" }` when it could not start. Never throws and never waits; the runner outlives this process. `spawn` is for tests.
 */
export function startStaleRefresh({
  prepared, finding, env, root, now = Date.now, spawn = nodeSpawn,
  timeoutMs = REFRESH_TIMEOUT_MS,
}) {
  const { plan, dir } = prepared
  const stamp = path.join(dir, REFRESH_STAMP_FILE)
  const attemptedAt = new Date(now()).toISOString()
  try {
    assertNotRealStateUnderTest(dir, { env })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const mine = `${JSON.stringify({ schema_version: 1, attempted_at: attemptedAt, host: plan.host, running: finding.running, latest: finding.latest, ok: null })}\n`
    if (updateFileSync(stamp, (text) => (freshStamp(parseStamp(text), now) ? null : mine)) === null) return { state: "started_elsewhere" }
    const config = { command: plan.command, args: plan.args, timeoutMs, stamp, log: path.join(dir, "repairs.log"), root: root ?? "-", host: plan.host, running: finding.running, latest: finding.latest, attemptedAt, shown: `${plan.command} ${plan.args.join(" ")}` }
    const child = spawn(process.execPath, ["-e", RUNNER_SOURCE, JSON.stringify(config)], { cwd: dir, detached: true, stdio: "ignore", env, windowsHide: true })
    child.unref()
    return { state: "started" }
  } catch (error) {
    // The stamp stays, so a broken host is not retried every boot.
    try {
      appendRepairLog({ stateDir: dir, line: `stale Desk refresh could not start (${plan.host}): ${error.message}`, root: root ?? "-", now: () => new Date(now()) })
    } catch {
      // The log is for later diagnosis only.
    }
    return { state: "failed" }
  }
}
