// The boot script: one call that does session-start's mechanical steps and
// returns one JSON result, instead of a chain of prose steps the agent
// re-derives and re-runs by hand each session (boot-in-one-call, scope items
// 2, 3, 4, 5, 6, 8, 9, 11, 13).
//
// What it fixes:
//   - the missing `--root` bug: `session-sync.js`'s CLI only reads `--root`
//     or `$DESK`, but the hook's own root resolution never exports `$DESK`
//     and never passes `--root`, so sync silently no-ops whenever the root
//     comes from activation-config or host-project source. This module
//     resolves the root itself and calls `syncWorkspace` in-process, so
//     there is no argv boundary to drop the root across.
//   - the RECOVERING-vs-ready contradiction: this module never calls the
//     admission-controller readiness convergence `desk_status` does (slow,
//     network-bound). It reports one `status` word derived only from the
//     checks it actually ran, and lists what it could not finish under
//     `pending` rather than blocking or guessing.
//   - the opaque "1 task card with unreadable repos" line: `card_validation`
//     below names the task (by redacted track/slug and stable handle) and
//     the specific reason for every corrupted card, mirroring
//     `runtime/workspace-tidy.js`'s `skippedIssue`/`cardLabel` pattern.
//
// Every step is independently wrapped: a step that throws degrades only
// that part of the result (an entry in `degraded`, the field left `null` or
// empty) and never stops the others from reporting. `active_tasks` and
// `card_validation` come from a plain filesystem walk (this module's own,
// mirroring `desk/active-tasks.js`'s scan without its terminal-status
// filter, since every card needs validating, not just the open ones) —
// never from the slow runtime status. A step that needs the network (the
// prereq probe's `gh auth status`, and push-account resolution) is bounded
// by an overall wall-clock budget; anything still unresolved when the
// budget runs out is reported under `pending`, never left to hang the
// whole call.
//
// `bootOnce` returns `{ boot_complete: true, status, degraded, pending,
// instructions, root, host, prereqs, sync, sync_summary, agents_md, agents_md_in_host_instructions, notes, active_tasks,
// card_validation, push_accounts }` (among others); `notes` is the open notes teammates left in this
// person's `_inbox/` (`inbox.js`), or null. The CLI prints it as readable
// text (`boot-text.js`) unless `--json` asks for this structure. `status` is one of "ready", "degraded" or
// "setup_required" — never two words, and `degraded` always lists why.
// `instructions` is the one list of next steps an agent acts on, each naming
// the task, repo or file it is about (it used to be mirrored by an `actions`
// list; nothing read that, and agents saw every line twice, so it is gone).
// There is no `export DESK` line either: an environment variable does not
// survive an agent's separate shell calls, so the instructions give the
// desk's absolute path to use directly. `boot_complete` is always `true`: it marks that
// the script finished and returned a complete result, not that everything
// it found is healthy.

import { execFile, spawn as nodeSpawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { axCli } from "./ax-cli.js"
import { normalizeRemote } from "../factory/binding.js"
import { ghReportedAuthFailure, ghRunner, ghStatusProblem, chooseAccount, signedInAccounts } from "../factory/flush.js"
import { PATTERNS } from "../factory/schema.js"
import { activeTasks } from "../desk/active-tasks.js"
import { folderHandle } from "../desk/handles.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import {
  claudeBindingPath,
  DESK_ROOT_NOT_FOUND,
  resolveLocalPath,
} from "../util/paths.js"
import { redactCredentialLikeText, redactName } from "../util/redact.js"
import { shellQuote, shellQuotePath } from "../util/shell-quote.js"
import { readSmallText } from "../factory/marker.js"
import { readRemotes } from "../util/git-config-file.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { isNoninteractive } from "../factory/session-kind.js"
import { improvementPerson } from "../desk/improvement-person.js"
import { ghConfigDir, githubUsesKeychain, MAX_HOSTS_BYTES } from "../desk/gh-logins.js"
import { memberMessage, resolveMember } from "../desk/crew-member.js"
import { personAgentsCap } from "./agents-md.js"
import { shelfIndex } from "./lessons-shelf.js"
import { openNotes } from "./inbox.js"
import { runtimeResolverFailure } from "../desk/runtime-resolver.js"
import { LIFECYCLE_STATES, TERMINAL_STATES } from "../desk/lifecycle.js"
import { healthWord, syncDegradation } from "./health.js"
import { pendingMigrations, migrationLine, bashHint, runnableRoot } from "./pending-migrations.js"
import { runner } from "./deliver.js"
import { hasGitDir } from "./fast-refs.js"
import { startBackgroundFetch, syncWorkspace } from "./session-sync.js"
import { staleCheckoutWarning } from "./sync-worker.js"
import { recordLocalOnlyOnCards } from "../tools/local-only.js"
import { resolveSessionDeskRoot, resolveStartupDeskRoot, resolveStartupStateBranch } from "./startup-resolve.js"
import { installCardGuard } from "../desk/card-commit-guard.js"
import { NEW_WORK_INSTRUCTION, NEW_WORK_INSTRUCTION_UNATTENDED, NO_TASK_INSTRUCTION, NO_TASK_INSTRUCTION_TEXT, ROUTE_CHECKED, UNMATCHED_TASK_INSTRUCTION, UNMATCHED_TASK_INSTRUCTION_TEXT, formatBootText, lastSyncedAt, notesInstruction, pushCheckSummary, pushRoute, readAgentsMd, shownRepoPath, syncSummary } from "./boot-text.js"
import { checkStaleDesk } from "./stale-desk.js"
import { healReleaseCopies } from "./newest-release.js"
import { checkPluginUpdate } from "./plugin-update.js"
import { checkReleaseAlert } from "./release-alert.js"
import { planStaleRefresh, startStaleRefresh, startedLine } from "./stale-desk-refresh.js"
import { deferredToolsHint, deferredToolsHintShort } from "../util/deferred-tools.js"
import { recordUnsigned, signoffInstructions } from "../desk/unsigned-deliveries.js"
import { noteSignoffListed } from "./signoff-listed.js"
import { ownerWarningNote, stuckSaves } from "./unmerged-saves.js"
import { logConflictFields } from "./log-conflicts.js"
import { otherSessions } from "./other-sessions.js"
import { readMachineDesks } from "../desk/machine-desks.js"
import { readDesks } from "../desk/read-desks.js"
import { shownPauseReason } from "../desk/pause-reason.js"
import { unpushedWork } from "../desk/unpushed-work.js"
import { deliveredWaits, landedIssues, waitedLinks } from "../desk/delivered-waits.js"
import { resolveDeskStateDir } from "./last-start.js"
import { applyPublicationMode } from "./publication-mode.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { readOnlyEnv } from "../util/read-only-git.js"

const parseFrontmatter = loadFrontmatterParser()
// Without gray-matter (a plugin run straight from its install folder) the
// dependency-free reader stands in; it does not parse nested values, so `repos`
// lists cannot be validated on that path.
const NESTED_CARD_FIELDS = parseFrontmatter !== parseFrontmatterLite
const DESK_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

// ── Root resolution ─────────────────────────────────────────────────────

/**
 * The desk root, classified for boot: `{ status: "ready", path, source,
 * binding_path }`, `{ status: "setup_required", binding_path, tried }` (no
 * source names a desk at all — a first run, not an outage), or
 * `{ status: "degraded", binding_path, tried, reason, message, path?,
 * source? }` (a source names a desk whose folder is missing, unreadable or
 * malformed). Mirrors `scripts/resolve-desk-root.js`'s `resolveHookDeskRoot`
 * but keeps the thrown error's `code` so boot can tell the two failure
 * shapes apart instead of collapsing them into one message string.
 */
export function resolveBootRoot({
  env = process.env,
  launch,
  cwd = launch?.cwd ?? process.cwd(),
  homeDir = env.HOME || os.homedir(),
  readActivationConfig = (file) => readSmallText(file),
} = {}) {
  const bindingPath = claudeBindingPath(env)
  try {
    // The tool server's own resolver: the Copilot session record, CLAUDE_PROJECT_DIR, then this process's folder (a weak
    // hint unless it is a Crew workspace clone), so the boot and the server never name different desks.
    const options = { args: launch?.args ?? {}, env, cwd, homeDir, readActivationConfig }
    const resolved = launch?.launchBinding
      ? resolveSessionDeskRoot({ ...options, launchBinding: launch.launchBinding, retain: true }).root
      : resolveStartupDeskRoot(options)
    return {
      status: "ready", path: resolved.root, source: resolved.source, binding_path: bindingPath,
      ...(resolved.worktree ? { worktree: true, primary: resolved.worktree.primary } : {}),
      ...(resolved.cwd_mismatch === undefined ? {} : { cwd_mismatch: resolved.cwd_mismatch }),
    }
  } catch (error) {
    const status = error.code === DESK_ROOT_NOT_FOUND ? "setup_required" : "degraded"
    return {
      status,
      path: error.path ?? null,
      source: error.source ?? null,
      binding_path: bindingPath,
      tried: error.tried ?? [],
      // Every throw out of the shared resolver (`resolveDeskRootWithSource`) — including through
      // the injectable `readActivationConfig` seam, which `loadActivationConfig`
      // always re-wraps in a `codedError` — sets `.code` (see `util/paths.js`),
      // so this never falls back to a message-only reason.
      reason: error.code,
      message: error.message,
    }
  }
}

// ── The session's person ────────────────────────────────────────────────

// How long the boot waits for each GitHub answer about which signed-in account is this session's member.
const MEMBER_BUDGET_MS = 3000

/**
 * The person this session writes as in a Crew workspace, as `desk_status` reports it in `write_scope`:
 * `{ alias, source, identity, write_path, problem }`, or null on a personal desk. `problem` is the one plain message
 * when no person is known, and then the session is read-only.
 */
export function personSummary(member) {
  if (member?.crew !== true) return null
  return {
    alias: member.person,
    source: member.source,
    identity: member.identity ?? null,
    write_path: member.person === null ? null : `desks/${member.person}`,
    problem: memberMessage(member),
  }
}

// ── Host identity ───────────────────────────────────────────────────────

/** `{ hostname, user, cwd, platform, release, probed_at }`. Never throws. */
export function probeHost({
  env = process.env,
  hostname = os.hostname,
  userInfo = os.userInfo,
  cwd = process.cwd,
  platform = os.platform,
  release = os.release,
  now = Date.now,
} = {}) {
  const envUser = typeof env.USER === "string" && env.USER !== "" ? env.USER : env.USERNAME
  let user = typeof envUser === "string" && envUser !== "" ? envUser : null
  if (user === null) {
    try {
      user = userInfo().username
    } catch {
      user = null
    }
  }
  let host
  try {
    host = hostname()
  } catch {
    host = null
  }
  return {
    hostname: host,
    user,
    cwd: cwd(),
    platform: platform(),
    release: release(),
    probed_at: new Date(now()).toISOString(),
  }
}

// ── Prerequisite probe ──────────────────────────────────────────────────

const ENDINGS = ["exit", "SIGTERM", "SIGINT", "SIGHUP"]

/** Returns `(child) => void`, which stops that child when `host`, the process it is given, ends or is told to end. It listens only while a child runs. */
export function stopsWith(host) {
  const children = new Set()
  const stop = (ending) => {
    for (const child of children) child.kill("SIGKILL")
    children.clear()
    for (const name of ENDINGS) host.off(name, stop)
    // A signal someone else still listens for is theirs to act on. Otherwise it is sent again, so it still ends the process.
    if (typeof ending === "string" && host.listenerCount(ending) === 0) host.kill(host.pid, ending)
  }
  return (child) => {
    // First in line, and gone before the others hear it: a listener that ends the process only when nobody else listens would otherwise wait for this one while this one waits for it.
    if (children.size === 0) for (const ending of ENDINGS) host.prependListener(ending, stop)
    children.add(child)
    const ended = () => {
      children.delete(child)
      if (children.size === 0) for (const ending of ENDINGS) host.off(ending, stop)
    }
    child.once("close", ended)
    child.once("error", ended)
  }
}

const stopWithProcess = stopsWith(process)

/** A generic subprocess runner shaped like `factory/flush.js`'s `ghRunner`, for commands other than `gh`. */
export function commandRunner(cmd, { spawn = nodeSpawn, env = process.env, maxOutput = 1024 * 1024 } = {}) {
  // With `background`, a command still running doesn't keep this process open, and stops when it ends.
  return (args, { timeoutMs = 5000, background = false } = {}) => new Promise((resolve) => {
    const stdout = []
    const stderr = []
    let size = 0
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const text = (chunks) => Buffer.concat(chunks).toString("utf8")
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ code: null, stdout: text(stdout), stderr: text(stderr), timedOut: true })
    }, timeoutMs)
    const collect = (into) => (chunk) => {
      size += chunk.length
      if (size <= maxOutput) into.push(Buffer.from(chunk))
    }
    child.stdout.on("data", collect(stdout))
    child.stderr.on("data", collect(stderr))
    child.on("error", (error) => finish({ code: null, stdout: "", stderr: "", spawnError: error.code ?? "spawn_failed" }))
    child.on("close", (code) => finish({ code, stdout: text(stdout), stderr: text(stderr) }))
    if (background) {
      stopWithProcess(child)
      for (const held of [child, child.stdout, child.stderr, timer]) held.unref()
    }
  })
}

const GH_VERSION_FLOOR = [2, 40]

function parseGhVersion(stdout) {
  const match = /gh version (\d+)\.(\d+)\.(\d+)/u.exec(stdout ?? "")
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function meetsGhFloor([major, minor]) {
  return major > GH_VERSION_FLOOR[0] || (major === GH_VERSION_FLOOR[0] && minor >= GH_VERSION_FLOOR[1])
}

function trimmed(text, limit = 300) {
  return (text ?? "").trim().slice(0, limit)
}

function evaluateGh(result) {
  if (result.spawnError) return { ok: false, reason: "gh_missing", detail: "the `gh` binary was not found on PATH" }
  if (result.timedOut) return { ok: false, reason: "gh_timeout", detail: "`gh --version` did not respond in time" }
  if (result.code !== 0) return { ok: false, reason: "gh_error", detail: trimmed(result.stderr || result.stdout) }
  const version = parseGhVersion(result.stdout)
  if (version === null) return { ok: false, reason: "gh_version_unparseable", detail: trimmed(result.stdout) }
  const versionText = version.join(".")
  if (!meetsGhFloor(version)) {
    return {
      ok: false,
      reason: "gh_too_old",
      version: versionText,
      detail: `gh ${versionText} is older than the 2.40 floor \`gh auth switch -u\` needs`,
    }
  }
  return { ok: true, version: versionText }
}

function evaluateJq(result) {
  if (result.spawnError) return { ok: false, reason: "jq_missing", detail: "the `jq` binary was not found on PATH" }
  if (result.timedOut) return { ok: false, reason: "jq_timeout", detail: "`jq --version` did not respond in time" }
  if (result.code !== 0) return { ok: false, reason: "jq_error", detail: trimmed(result.stderr || result.stdout) }
  return { ok: true }
}

function evaluateAuth(result, problem) {
  if (!problem) return { ok: true }
  if (problem === "gh_missing") return { ok: false, reason: problem, detail: "the `gh` binary was not found on PATH" }
  if (problem === "signed_out") return { ok: false, reason: "auth_stale", detail: "gh reports no signed-in account" }
  const why = { deadline: "timed out", rate_limited: "rate limited", access_denied: "GitHub denied the request (HTTP 403)", offline: "network error" }[problem]
    ?? (ghReportedAuthFailure(result) ? "gh reported a login problem without confirming it sent a token" : "gh auth status gave no clear reason")
  return { ok: false, reason: "auth_unverified", soft: true, why }
}

// Only gh's normal github.com profile with no alternative token source points to the login keychain.
async function loginKeychainFault({ platform, homeDir, env, security }, timeoutMs) {
  if (platform !== "darwin" || !homeDir || !env || env.GH_TOKEN || env.GITHUB_TOKEN) return false
  let profile
  try {
    // Don't ask macOS to open a keychain under a substituted HOME.
    if (!security && os.userInfo().homedir !== homeDir) return false
    profile = readSmallText(path.join(ghConfigDir({ platform, homeDir, env }), "hosts.yml"), MAX_HOSTS_BYTES)
  } catch {
    return false
  }
  if (!githubUsesKeychain(profile)) return false
  const info = security ?? commandRunner("/usr/bin/security", { env, maxOutput: 0 })
  const result = await info(["show-keychain-info", path.join(homeDir, "Library", "Keychains", "login.keychain-db")], { timeoutMs: Math.min(timeoutMs, 1000) })
  return result.timedOut === true || (typeof result.code === "number" && result.code !== 0)
}

const AUTH_RETRY_BACKOFF_MS = 750
const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Whether gh is signed in for github.com. The offline check comes first (`gh auth token`, which reads the stored token
 * and asks GitHub nothing, so a rate limit or a bad network cannot fail it); only when that does not show a token does
 * `gh auth status` (an online check) run. A failure that is not "not logged in" gets one retry after a short backoff, then
 * resolves as `auth_unverified` (a warning, never a hard stop). The token itself is never read into the result.
 */
export async function checkAuth(ghAuth, { timeoutMs = 8000, sleep = sleepFor, backoffMs = AUTH_RETRY_BACKOFF_MS, ...host } = {}) {
  // The three calls share the one budget the old single call had (`timeoutMs`), so a slow GitHub never makes boot slower than it was:
  // the offline check gets a quarter, the online check half, and the retry what is left after the backoff.
  const offlineMs = Math.floor(timeoutMs / 4)
  const onlineMs = Math.floor(timeoutMs / 2)
  const offline = await ghAuth(["auth", "token", "--hostname", "github.com"], { timeoutMs: offlineMs })
  if (offline.spawnError === undefined && offline.code === 0 && offline.timedOut !== true && String(offline.stdout ?? "").trim() !== "") return { ok: true }
  let status = await ghAuth(["auth", "status", "--hostname", "github.com"], { timeoutMs: onlineMs })
  let problem = ghStatusProblem(status)
  // Overlap the metadata check with the retry. Don't override a recovery or a specific GitHub answer.
  const possibleKeychain = new Set(["account_unverified", "deadline", "signed_out"])
  const keychain = possibleKeychain.has(problem)
    ? loginKeychainFault(host, Math.max(1, timeoutMs - offlineMs - onlineMs)) : false
  if (problem && problem !== "gh_missing" && problem !== "signed_out" && problem !== "access_denied") {
    await sleep(backoffMs)
    status = await ghAuth(["auth", "status", "--hostname", "github.com"], { timeoutMs: Math.max(1, timeoutMs - offlineMs - onlineMs - backoffMs) })
    problem = ghStatusProblem(status)
  }
  if (await keychain && possibleKeychain.has(problem)) return { ok: false, reason: "auth_keychain", soft: true, why: "gh returned no token and the login keychain check did not succeed. The keychain may be locked or unresponsive" }
  return evaluateAuth(status, problem)
}

/**
 * The five-part prereq probe (`session-start/SKILL.md` Step 0.75), as one
 * call: `{ gh: {ok, version?, reason?, detail?}, jq: {...}, auth: {...} }`.
 * Every check resolves rather than rejects — a missing binary, a timeout or
 * a nonzero exit all come back as `{ ok: false, reason, detail }`, never a
 * thrown error.
 */
export async function checkPrereqs({ gh = ghRunner(), jq = commandRunner("jq"), ghAuth = gh, timeoutMs = 8000, authOptions = {} } = {}) {
  // `ghAuth` runs with the ambient environment: `gh` itself honors GH_TOKEN,
  // so a host signed in only through that variable is healthy. (`gh`, the
  // factory's runner, strips ambient tokens on purpose.)
  const [ghVersion, jqVersion, auth] = await Promise.all([
    gh(["--version"], { timeoutMs }),
    jq(["--version"], { timeoutMs }),
    checkAuth(ghAuth, { timeoutMs, ...authOptions }),
  ])
  return { gh: evaluateGh(ghVersion), jq: evaluateJq(jqVersion), auth }
}

// ── Task-card frontmatter validation ────────────────────────────────────

const MAX_CARD_BYTES = 64 * 1024
const UNPUSHED_BUDGET_MS = 10_000
// How much longer it may take once everything else is ready, so a remote that never answers doesn't hold up the report. The Claude Code
// hook gives boot 7 seconds and leaves it to finish in the background after that, so this wait must not be what makes boot miss them.
const UNPUSHED_LAST_WAIT_MS = 1500
const HOOK_WAIT_MS = 7000
export const unpushedLastWait = (elapsedMs) => elapsedMs >= HOOK_WAIT_MS ? UNPUSHED_LAST_WAIT_MS : Math.max(0, Math.min(UNPUSHED_LAST_WAIT_MS, HOOK_WAIT_MS - 500 - elapsedMs))
// The same for the issues tasks wait on. Past the hook's wait the report is late already, so a slow GitHub gets a little longer there.
const LANDED_LAST_WAIT_MS = 4000
export const landedLastWait = (elapsedMs) => elapsedMs >= HOOK_WAIT_MS ? LANDED_LAST_WAIT_MS : Math.max(0, HOOK_WAIT_MS - 500 - elapsedMs)
const VALID_STATUSES = new Set(LIFECYCLE_STATES)
const TERMINAL_STATUSES = new Set(TERMINAL_STATES)
const REQUIRED_TEXT_FIELDS = ["title", "status", "created", "updated", "track"]

function isTimestampField(field) {
  return field === "created" || field === "updated"
}

function isNumericKeyedObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => /^\d+$/u.test(key))
}

/**
 * Every problem with a task card's already-parsed frontmatter, in plain
 * language naming the field: numeric-string-keyed objects where a list was
 * expected (the corruption pattern the faster-desk-pr-flow card hit, a
 * pre-#51 bug — generalized here to every field, not just `repos`), missing
 * or malformed required fields, an unrecognized `status`, unparseable
 * `created`/`updated`, and malformed `repos[]` entries. `[]` when the card
 * is healthy.
 */
export function cardProblems(data, { nested = true } = {}) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return ["frontmatter did not parse as a YAML mapping"]
  }
  const problems = []
  const corrupted = new Set()
  for (const [field, value] of Object.entries(data)) {
    if (isNumericKeyedObject(value)) {
      corrupted.add(field)
      const keys = Object.keys(value).slice(0, 5).join(", ")
      problems.push(`\`${field}\` is an object with numeric-string keys (${keys}) where a list was expected — frontmatter is likely corrupted`)
    }
  }
  for (const field of REQUIRED_TEXT_FIELDS) {
    if (corrupted.has(field)) continue
    // An unquoted YAML timestamp parses as a Date; that is a valid timestamp.
    if (isTimestampField(field) && data[field] instanceof Date) continue
    if (typeof data[field] !== "string" || data[field].trim() === "") problems.push(`\`${field}\` is missing or not a string`)
  }
  if (typeof data.status === "string" && !VALID_STATUSES.has(data.status)) {
    problems.push(`\`status: ${data.status}\` is not one of the task-lifecycle states`)
  }
  for (const field of ["created", "updated"]) {
    const value = data[field]
    const unparseable = value instanceof Date ? Number.isNaN(value.getTime()) : typeof value === "string" && Number.isNaN(Date.parse(value))
    if (unparseable) problems.push(`\`${field}\` is not a parseable timestamp`)
  }
  // A card with no `repos` field touches no code repository, the same as `repos: []`: plain hand-written cards stay healthy.
  if (nested && !corrupted.has("repos") && data.repos !== undefined) {
    if (!Array.isArray(data.repos)) {
      problems.push("`repos` is not a list")
    } else {
      data.repos.forEach((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          problems.push(`repos[${index}] is not an object`)
          return
        }
        // A remote repo has no local checkout, so `local_path` is required only for a local (or unset) mode.
        const needsLocalPath = entry.mode !== "remote"
        for (const field of ["name", "local_path", "mode"]) {
          if (field === "local_path" && !needsLocalPath && entry[field] === undefined) continue
          if (typeof entry[field] !== "string") problems.push(`repos[${index}].${field} is missing or not a string`)
        }
        if (entry.url !== undefined && typeof entry.url !== "string") problems.push(`repos[${index}].url is not a string`)
        if (typeof entry.mode === "string" && entry.mode !== "local" && entry.mode !== "remote") {
          problems.push(`repos[${index}].mode is "${entry.mode}", not "local" or "remote"`)
        }
      })
    }
  }
  return problems
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function readCardText(filePath) {
  let fd
  try {
    fd = openSync(filePath, "r")
  } catch {
    return null
  }
  try {
    const buffer = Buffer.alloc(MAX_CARD_BYTES)
    const bytesRead = readSync(fd, buffer, 0, MAX_CARD_BYTES, 0)
    return buffer.toString("utf8", 0, bytesRead)
  } finally {
    closeSync(fd)
  }
}

// Only the parser's own cause counts, never text from the card: js-yaml (gray-matter) sets `reason` apart from the formatted
// message, which quotes the offending line; the dependency-free reader throws exactly this message and quotes nothing.
function isRepeatedKeyError(error) {
  return error?.reason === "duplicated mapping key" || error?.message === "frontmatter: a duplicate key"
}

const REPEATED_KEY_LOCAL_PROBLEM = "frontmatter repeats a key, so the YAML parser refuses the card and none of its fields can be read; Desk left the card unchanged"
const REPEATED_KEY_REPAIR_OFFER = 'call desk_doctor with {"repair":"repair_card_frontmatter"} to repair safe duplicate keys'
const REPEATED_KEY_PROBLEM = `${REPEATED_KEY_LOCAL_PROBLEM} — ${REPEATED_KEY_REPAIR_OFFER}`
const OBJECT_ID = /^[0-9a-f]{40,64}$/u

function repeatedKeyProblem(card, owner) {
  if (owner !== null && card.desk !== null && card.desk !== owner) {
    return `${REPEATED_KEY_LOCAL_PROBLEM} (owned by ${redactName(card.desk)}, who can ${REPEATED_KEY_REPAIR_OFFER})`
  }
  return REPEATED_KEY_PROBLEM
}

function committedCardValid(text, { nested }) {
  try {
    return cardProblems(parseFrontmatter(text).data, { nested }).length === 0
  } catch {
    return false
  }
}

function resolveCommittedBaseline(root, spawnGit) {
  if (spawnGit === spawnSync && !hasGitDir(root)) return { state: "not_git" }
  const git = runner(spawnGit, root)
  const inside = git(["rev-parse", "--is-inside-work-tree"])
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return /not a git repository/iu.test(inside.stderr)
      ? { state: "not_git" }
      : { state: "unreadable", reason: "git rev-parse --is-inside-work-tree failed" }
  }
  const prefixResult = git(["rev-parse", "--show-prefix"])
  if (prefixResult.status !== 0) return { state: "unreadable", reason: "git rev-parse --show-prefix failed" }
  const prefix = prefixResult.stdout.replace(/\r?\n$/u, "")

  const commitOf = (ref) => {
    const res = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    const sha = res.stdout.trim()
    return res.status === 0 && OBJECT_ID.test(sha) ? sha : null
  }

  // Prefer a cached remote-tracking baseline (`@{u}`, `origin/HEAD`, or `origin/main`), labeled explicitly as cached;
  // fall back to local `HEAD` when no remote-tracking ref exists.
  const resolveRemote = () => {
    const candidates = []
    const upstream = git(["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"])
    if (upstream.status === 0 && upstream.stdout.trim().startsWith("refs/remotes/")) {
      candidates.push(upstream.stdout.trim().slice("refs/remotes/".length))
    }
    const originHead = git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
    if (originHead.status === 0 && originHead.stdout.trim().startsWith("origin/")) {
      candidates.push(originHead.stdout.trim())
    }
    candidates.push("origin/main")
    for (const name of new Set(candidates)) {
      const sha = commitOf(`refs/remotes/${name}`)
      if (sha !== null) return { ref: name, commit: sha, cached: true }
    }
    return null
  }

  const headCommit = commitOf("HEAD")
  const remote = resolveRemote()
  const chosen = remote ?? (headCommit === null ? null : { ref: "HEAD", commit: headCommit, cached: false })
  if (chosen === null) {
    return { state: "unreadable", reason: "no committed baseline ref (origin/main or HEAD) could be resolved" }
  }
  return { state: "ready", git, prefix, ...chosen, headCommit }
}

function inspectBlobAt(git, commit, repoRelPath, { nested }) {
  const listed = git(["ls-tree", "--full-tree", "-z", commit, "--", repoRelPath])
  if (listed.status !== 0) return { state: "unreadable", reason: "git ls-tree failed for baseline" }
  const entry = listed.stdout.split("\0").find((line) => {
    const tab = line.indexOf("\t")
    return tab !== -1 && line.slice(tab + 1) === repoRelPath
  })
  if (entry === undefined) return { state: "missing" }
  const [, type, sha] = entry.split("\t")[0].split(" ")
  if (type !== "blob" || !OBJECT_ID.test(sha)) return { state: "unreadable", reason: "baseline entry is not a readable blob" }
  const blob = git(["cat-file", "blob", sha])
  if (blob.status !== 0) return { state: "unreadable", reason: "git cat-file failed for baseline card" }
  return { state: committedCardValid(blob.stdout.slice(0, MAX_CARD_BYTES), { nested }) ? "valid" : "corrupt" }
}

function classifyCardBaseline(root, card, baselineCtx, { nested }) {
  if (baselineCtx.state === "not_git") return { classification: "working_tree_only", baseline: null }
  if (baselineCtx.state === "unreadable") {
    return { classification: "baseline_unreadable", baseline: { state: "unreadable", reason: baselineCtx.reason } }
  }
  const relPath = path.relative(root, card.file).split(path.sep).join("/")
  const repoRelPath = `${baselineCtx.prefix}${relPath}`
  const baseCheck = inspectBlobAt(baselineCtx.git, baselineCtx.commit, repoRelPath, { nested })
  const baseline = {
    state: baseCheck.state,
    ref: baselineCtx.ref,
    commit: baselineCtx.commit,
    cached: baselineCtx.cached,
    ...(baseCheck.reason === undefined ? {} : { reason: baseCheck.reason }),
  }
  if (baseCheck.state === "missing") return { classification: "baseline_missing", baseline }
  if (baseCheck.state === "unreadable") return { classification: "baseline_unreadable", baseline }
  if (baseCheck.state === "corrupt") return { classification: "committed_corrupt", baseline }

  // Committed copy at the baseline validates cleanly. When the baseline is a cached remote-tracking ref and local HEAD
  // is at a different commit, also check HEAD so a locally-committed malformed card is not mislabeled as uncommitted.
  if (baselineCtx.cached && baselineCtx.headCommit !== null && baselineCtx.headCommit !== baselineCtx.commit) {
    const headCheck = inspectBlobAt(baselineCtx.git, baselineCtx.headCommit, repoRelPath, { nested })
    baseline.head = {
      state: headCheck.state,
      commit: baselineCtx.headCommit,
      ...(headCheck.reason === undefined ? {} : { reason: headCheck.reason }),
    }
    if (headCheck.state === "corrupt") return { classification: "committed_corrupt", baseline }
    if (headCheck.state === "unreadable") return { classification: "baseline_unreadable", baseline }
  }
  return { classification: "local_divergence", baseline }
}

function scanTracks(scanRoot, deskRaw) {
  const cards = []
  for (const track of listDirs(scanRoot)) {
    if (deskRaw === null && track === "desks") continue
    const trackDir = path.join(scanRoot, track)
    for (const slug of listDirs(trackDir)) {
      const file = path.join(trackDir, slug, "task.md")
      const text = readCardText(file)
      if (text === null) continue
      let data
      let parseError
      try {
        data = parseFrontmatter(text).data
      } catch (error) {
        data = {}
        // Only a repeated key is carried on: it is the one parse failure whose cause the card findings can state.
        if (isRepeatedKeyError(error)) parseError = REPEATED_KEY_PROBLEM
      }
      cards.push({ track, slug, desk: deskRaw, file, data, ...(parseError === undefined ? {} : { parseError }) })
    }
  }
  return cards
}

// The open cards' text, for the worktrees their `## Resources` rows name.
function openCardBodies(cards) {
  return cards.filter((card) => !TERMINAL_STATUSES.has(card.data.status)).flatMap((card) => {
    // Whole, because a later note that says not to push is at the end.
    try {
      return [{ name: `${redactName(card.track)}/${redactName(card.slug)}`, slug: card.slug, card, body: readFileSync(card.file, "utf8") }]
    } catch {
      return []
    }
  })
}

// The open cards as desk/delivered-waits.js reads them: their text without its frontmatter, and their times as numbers, 0 for one that can't be read.
function waitingCards(cards) {
  const pauseWords = (reason) => [reason?.operator_words, ...Object.values(reason?.blocker ?? {})].filter(Boolean).join(" ")
  const time = (value) => Date.parse(value instanceof Date ? value.toISOString() : value) || 0
  return openCardBodies(cards).map(({ name, body, card: { desk, data } }) => ({
    card: desk === null ? name : `desks/${redactName(desk)}/${name}`,
    created: time(data.created), updated: time(data.updated), repos: data.repos, pause: pauseWords(shownPauseReason(data.pause_reason)),
    body: body.replace(/^---\r?\n[\s\S]*?\n---\r?\n/u, ""),
  }))
}

/**
 * Every task card under `root`, raw (unredacted) `{ track, slug, desk,
 * file, data }` tuples — the desk root plus every `desks/<alias>/` subtree,
 * skipping `_` and `.` folders, same layout as `desk/active-tasks.js`'s
 * scan, but without its terminal-status filter: every card is read, not
 * only the open ones, since a `done` card's frontmatter can be corrupted
 * too. `data` is `{}` when a card's frontmatter fails to parse at all; `parseError` is then set when the cause is a repeated key.
 */
export function walkTaskCards(root) {
  const cards = scanTracks(root, null)
  for (const alias of listDirs(path.join(root, "desks"))) {
    cards.push(...scanTracks(path.join(root, "desks", alias), alias))
  }
  return cards
}

/**
 * `card_validation`: every card `walk(root)` finds with `cardProblems(card.data).length > 0`, named by redacted
 * track/slug/desk plus a stable handle — never by re-opening a redacted name. Each failing working-tree card is
 * classified against a named committed Git baseline (cached remote-tracking ref or `HEAD`) without mutating the
 * working tree, recording file `mtime` and Crew member ownership so cross-member repair prompts stay suppressed.
 */
export function cardValidation(root, walk = walkTaskCards, { nested = NESTED_CARD_FIELDS, owner = null, spawnGit = spawnSync } = {}) {
  const results = []
  let baselineCtx = null
  for (const card of walk(root)) {
    const rawProblems = card.parseError === undefined ? cardProblems(card.data, { nested }) : null
    if (rawProblems !== null && rawProblems.length === 0) continue
    baselineCtx ??= resolveCommittedBaseline(root, spawnGit)
    const { classification, baseline } = classifyCardBaseline(root, card, baselineCtx, { nested })
    const foreign = owner !== null && card.desk !== null && card.desk !== owner
    const readOnlyCrew = owner === "" && !foreign
    const problems = rawProblems ?? [classification === "local_divergence" ? REPEATED_KEY_LOCAL_PROBLEM : repeatedKeyProblem(card, owner)]
    let mtime = null
    try {
      mtime = statSync(card.file).mtime.toISOString()
    } catch {
      mtime = null
    }
    const entry = {
      track: redactName(card.track),
      slug: redactName(card.slug),
      ...(card.desk === null ? {} : { desk: redactName(card.desk) }),
      handle: folderHandle("task", root, path.dirname(card.file)),
      ...(mtime === null ? {} : { mtime }),
      classification,
      ...(foreign ? { owner: redactName(card.desk), foreign: true } : {}),
      ...(readOnlyCrew ? { read_only_crew: true } : {}),
      ...(baseline === null ? {} : { baseline }),
      problems,
    }
    entry.path = `${cardLocation(entry)}/task.md`
    results.push(entry)
  }
  return results
}

// ── Per-task-repo push-account resolution ───────────────────────────────

const MIN_ACCOUNT_CALL_MS = 3000

// `spawnGit` follows `runtime/session-sync.js`'s own convention: its result
// shape (`status`, `stdout`), never an exception, is the contract every
// caller in this codebase trusts. `normalizeRemote` throws only for a
// non-string or blank remote (`factory/binding.js`), which the `url === ""`
// check above already rules out, so neither call needs its own try/catch —
// a card whose `local_path` cannot be read still degrades cleanly, one
// level up, through `resolvePushAccounts`'s own caller in `bootOnce`.
function resolveLocalStore(localPath, { spawnGit, homeDir, deskRoot, timeoutMs, fileOnly = false }) {
  if (typeof localPath !== "string" || localPath.trim() === "") return null
  const resolved = resolveLocalPath(localPath, { homeDir, deskRoot })
  // The clone's own config file answers without a git process; git is asked only when the file cannot say.
  const found = readRemotes(resolved)
  let url = found === null ? null : found.remotes.origin ?? null
  if (found === null && !fileOnly) {
    const result = spawnGit("git", ["-C", resolved, "config", "--get", "remote.origin.url"], { windowsHide: true, encoding: "utf8", timeout: timeoutMs })
    if (!result || result.status !== 0 || typeof result.stdout !== "string") return null
    url = result.stdout
  }
  url = (url ?? "").trim()
  if (url === "") return null
  const normalized = normalizeRemote(url)
  const match = /^https:\/\/github\.com\/(.+)$/u.exec(normalized)
  return match !== null && PATTERNS.prRepo.test(match[1]) ? match[1] : null
}

// Only a URL git would clone as a remote: https://, ssh:// or scp-style git@host:path, with nothing a shell or git
// option parser could read as anything else. Credentials embedded in the URL are dropped first.
const CLONE_URL = /^(?:https:\/\/[\w.-]+(?::\d+)?\/[\w.~%+@:/-]+|ssh:\/\/(?:[\w.-]+@)?[\w.-]+(?::\d+)?\/[\w.~%+@:/-]+|git@[\w.-]+:[\w.~%+/-]+)$/u

/** A repo entry's `url` (where to clone it from) as a safe clone URL, or null when it has none or it is not one. */
function cloneUrl(value) {
  if (typeof value !== "string") return null
  const text = value.trim().replace(/^(https:\/\/)[^/@\s]*@/u, "$1")
  return CLONE_URL.test(text) ? redactCredentialLikeText(text) : null
}

function repoLabel(card, repo) {
  return {
    track: redactName(card.track),
    slug: redactName(card.slug),
    ...(card.desk === null ? {} : { desk: redactName(card.desk) }),
    repo: typeof repo.name === "string" ? redactCredentialLikeText(repo.name) : null,
  }
}

/**
 * The push account for every repo of every non-terminal task card, reusing
 * `factory/flush.js`'s `chooseAccount` — the same per-store, per-signed-in-
 * account resolution the factory's account choice uses, asking each
 * account's own token about push/fork permission rather than assuming
 * `gh`'s active account. A repo entry that resolves to a real `owner/repo`
 * slug (a `remote`-mode `name` matching `PATTERNS.prRepo`, or a
 * `local`-mode clone's own `git remote` normalized the same way) gets one
 * `chooseAccount` call per distinct store, shared by every task that
 * references it; a repo with no resolvable slug is reported with
 * `result: "not_a_github_repo"` and no network call. A store whose call
 * would not fit in the remaining wall-clock budget is reported with
 * `result: "pending"` instead of blocking the rest of boot.
 */
export async function resolvePushAccounts({
  root,
  cards,
  runner,
  now = Date.now,
  deadlineMs = 20000,
  spawnGit = spawnSync,
  homeDir = os.homedir(),
  perCallTimeoutMs = 12000,
}) {
  const deadline = now() + deadlineMs
  const results = []
  const entries = []
  for (const card of cards) {
    if (TERMINAL_STATUSES.has(card.data?.status)) continue
    if (!Array.isArray(card.data?.repos)) continue
    for (const repo of card.data.repos) {
      if (repo === null || typeof repo !== "object") continue
      const label = repoLabel(card, repo)
      let store = null
      if (repo.mode === "remote" && typeof repo.name === "string" && PATTERNS.prRepo.test(repo.name)) {
        store = repo.name
      } else if (repo.mode === "local") {
        store = resolveLocalStore(repo.local_path, { spawnGit, homeDir, deskRoot: root, timeoutMs: 5000 })
      }
      if (store === null) {
        results.push({ ...label, result: "not_a_github_repo" })
        continue
      }
      entries.push({ label, store })
    }
  }

  // Every store is asked at once, so boot waits for the slowest store, not the sum of them. `chooseAccount` resolves
  // every failure of its own into a `{ result }` code (see `factory/flush.js`); a card whose data makes this
  // itself throw is still caught one level up, by `resolvePushAccounts`'s caller in `bootOnce`.
  const stores = [...new Set(entries.map((entry) => entry.store))]
  const remaining = deadline - now()
  const answers = await Promise.all(stores.map((store) => (remaining < MIN_ACCOUNT_CALL_MS
    ? { result: "pending", reason: "boot_budget_exceeded" }
    : chooseAccount({ store, runner, deadlineMs: Math.min(remaining, perCallTimeoutMs), now }))))
  const resolved = new Map(stores.map((store, index) => [store, answers[index]]))
  for (const entry of entries) results.push({ ...entry.label, store: entry.store, ...resolved.get(entry.store) })
  return results
}

// ── Ambient GitHub token as one account ─────────────────────────────────

export const ENV_TOKEN_ACCOUNT = "env-token"

function ambientToken(env) {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    if (typeof env[name] === "string" && env[name].trim() !== "") return env[name].trim()
  }
  return null
}

/**
 * Wraps the factory's account runner (which strips ambient tokens on purpose)
 * so a host signed in to `gh` only through `GH_TOKEN`/`GITHUB_TOKEN` counts
 * as one account, `env-token`, instead of as no account at all. Accounts
 * `gh` itself lists are left alone; the token only ever stays in memory and
 * answers `gh auth token --user env-token`.
 */
export function withAmbientToken(runner, env) {
  const token = ambientToken(env)
  if (token === null) return runner
  return async (args, options) => {
    const result = await runner(args, options)
    if (args[0] === "auth" && args[1] === "status" && signedInAccounts([result.stdout, result.stderr].join("\n")).length === 0) {
      return { code: 0, stdout: `github.com\n  ✓ Logged in to github.com account ${ENV_TOKEN_ACCOUNT} (environment token)\n  - Active account: true\n`, stderr: "" }
    }
    if (args[0] === "auth" && args[1] === "token" && args[3] === ENV_TOKEN_ACCOUNT) return { code: 0, stdout: `${token}\n`, stderr: "" }
    return result
  }
}

// ── Named task ──────────────────────────────────────────────────────────

/**
 * Resolves `--task <query>` against the open task cards: an exact match on a
 * handle, slug, `track/slug` or title (case-insensitive) wins; otherwise a
 * substring match on those, which must be unique. Returns `{ status:
 * "resolved", task }`, `{ status: "ambiguous", candidates }` or `{ status:
 * "not_found" }`; names in the answer are redacted like every other field.
 */
export function resolveTaskQuery(query, cards, root) {
  const needle = String(query).trim().toLowerCase()
  if (needle === "") return { status: "not_found" }
  const open = cards.filter((card) => !TERMINAL_STATUSES.has(card.data.status))
  const keys = (card) => [
    folderHandle("task", root, path.dirname(card.file)),
    card.slug,
    `${card.track}/${card.slug}`,
    typeof card.data.title === "string" ? card.data.title : "",
  ].map((key) => key.toLowerCase())
  const summary = (card) => ({
    track: redactName(card.track),
    slug: redactName(card.slug),
    ...(card.desk === null ? {} : { desk: redactName(card.desk) }),
    title: typeof card.data.title === "string" ? redactCredentialLikeText(card.data.title) : null,
    status: card.data.status ?? null,
    handle: folderHandle("task", root, path.dirname(card.file)),
  })
  let matches = open.filter((card) => keys(card).includes(needle))
  // `--task` takes whatever the operator typed ("resume valve-firmware-flasher"): one open task whose slug or track/slug stands in the phrase as a whole token is the task;
  // two make it ambiguous. A partial slug ("flasher") never matches.
  if (matches.length === 0) {
    const whole = (key) => new RegExp(`(?<![\\w-])${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-])`, "u").test(needle)
    matches = open.filter((card) => [card.slug, `${card.track}/${card.slug}`].some((key) => key !== "" && whole(key.toLowerCase())))
  }
  // What is left is a partial match on a title only; a partial slug or handle is never a match.
  if (matches.length === 0) matches = open.filter((card) => typeof card.data.title === "string" && card.data.title.toLowerCase().includes(needle))
  if (matches.length === 0) return { status: "not_found" }
  if (matches.length > 1) return { status: "ambiguous", candidates: matches.map(summary) }
  return { status: "resolved", task: { ...summary(matches[0]), card: `${cardLocation({ desk: matches[0].desk, track: matches[0].track, slug: matches[0].slug })}/task.md`, file: matches[0].file } }
}

// `$DESK/.machine-local.yml`'s `repos:` map (repo name to the path of this machine's clone), read with a small line parser
// because boot runs before any YAML dependency is certain to be installed. A missing, unreadable or malformed file is an
// empty map. Only `name: path` lines indented under `repos:` count; quotes and trailing comments are dropped.
function machineLocalRepos(root) {
  let text
  try {
    text = readSmallText(path.join(root, ".machine-local.yml"))
  } catch {
    return new Map()
  }
  const repos = new Map()
  let inRepos = false
  for (const line of text.split(/\r?\n/u)) {
    if (/^\S/u.test(line)) inRepos = /^repos:\s*(?:#.*)?$/u.test(line)
    else if (inRepos) {
      const entry = /^\s+["']?([^:"'#]+?)["']?\s*:\s*(?:"([^"]*)"|'([^']*)'|([^#\s][^#]*?))\s*(?:#.*)?$/u.exec(line)
      const value = entry?.[2] ?? entry?.[3] ?? entry?.[4]
      if (entry !== null && value !== undefined && value !== "") repos.set(entry[1], value)
    }
  }
  return repos
}

/**
 * Names of the card's repos that are remote-only: recorded as `mode: remote`, or with no local path, and with no clone
 * this machine's `.machine-local.yml` points at (a `repos:` entry under the repo's name, or its name after the owner, whose path exists).
 */
function remoteRepoNames(card, { root, homeDir }) {
  let repos
  try {
    repos = Array.isArray(card.data.repos) ? card.data.repos : []
  } catch {
    // An unreadable repos list names no repo here; card validation and the push-route check report it.
    repos = []
  }
  const overrides = machineLocalRepos(root)
  const hasLocalClone = (repo) => {
    if (typeof repo.name !== "string" || repo.name === "") return false
    const target = overrides.get(repo.name) ?? overrides.get(repo.name.split("/").at(-1))
    return target !== undefined && existsSync(resolveLocalPath(target, { homeDir, deskRoot: root }))
  }
  return repos
    .filter((repo) => repo !== null && typeof repo === "object" && (repo.mode === "remote" || typeof repo.local_path !== "string" || repo.local_path.trim() === "") && !hasLocalClone(repo))
    .map((repo) => (typeof repo.name === "string" && repo.name !== "" ? redactCredentialLikeText(repo.name) : "a repo without a name"))
}

function hostLineHostname(cardText) {
  const match = /^Host: `([^`]+)`/mu.exec(cardText)
  return match === null ? null : match[1]
}

// ── Code repos and open pull requests ───────────────────────────────────

const REPO_FETCH_TIMEOUT_MS = 10000

/** A `git fetch` run off the event loop; its caller reads only whether it succeeded (`status` 0). */
function fetchAsync(cmd, args, { timeout }) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (error) => resolve({ status: error ? 1 : 0 }))
  })
}

/**
 * `git fetch` plus branch and dirty state for every locally-cloned repo of every open task, within the deadline. The
 * fetches run at once and off the event loop: run one after another with `spawnSync`, they held up the push checks
 * started beside them, so a task-only boot waited for every fetch and then ran out of time for the push checks.
 */
export async function repoStates({ cards, root, spawnGit = spawnSync, homeDir = os.homedir(), now, deadline }) {
  // The real `spawnSync` fetches asynchronously; a test's stand-in answers as it is.
  const fetchGit = spawnGit === spawnSync ? fetchAsync : async (...args) => spawnGit(...args)
  const repos = []
  const pending = []
  for (const card of cards) {
    if (TERMINAL_STATUSES.has(card.data?.status) || !Array.isArray(card.data?.repos)) continue
    for (const repo of card.data.repos) {
      if (repo === null || typeof repo !== "object" || repo.mode !== "local" || typeof repo.local_path !== "string") continue
      const label = repoLabel(card, repo)
      if (deadline - now() < MIN_ACCOUNT_CALL_MS) {
        pending.push(`repo state for ${label.repo} (${cardLocation(card)}): boot_budget_exceeded`)
        continue
      }
      repos.push({ repo, label, dir: resolveLocalPath(repo.local_path, { homeDir, deskRoot: root }) })
    }
  }
  const fetches = await Promise.all(repos.map(({ dir }) => fetchGit("git", ["-C", dir, "fetch", "--quiet", "origin"], { encoding: "utf8", timeout: REPO_FETCH_TIMEOUT_MS })))
  const states = []
  for (const [index, { repo, label, dir }] of repos.entries()) {
    const fetched = fetches[index]
    const status = spawnGit("git", ["-C", dir, "status", "--porcelain", "-b"], { env: readOnlyEnv(), windowsHide: true, encoding: "utf8", timeout: 5000 })
    if (!status || status.status !== 0 || typeof status.stdout !== "string") {
      states.push({ ...label, local_path: repo.local_path, path: dir, ...(cloneUrl(repo.url) === null ? {} : { url: cloneUrl(repo.url) }), present: false })
      continue
    }
    const lines = status.stdout.split("\n").filter((line) => line !== "")
    // A clone with no remote at all has nowhere to push: its commits are the delivered work (`done-evidence.js`).
    const remotes = spawnGit("git", ["-C", dir, "remote"], { windowsHide: true, encoding: "utf8", timeout: 5000 })
    states.push({
      ...label,
      present: true,
      local_path: repo.local_path,
      path: dir,
      branch: (lines[0] ?? "").replace(/^## (?:No commits yet on )?/u, "").split("...")[0] || null,
      dirty: lines.length > 1,
      fetched: Boolean(fetched) && fetched.status === 0,
      ...(remotes?.status === 0 && typeof remotes.stdout === "string" && remotes.stdout.trim() === "" ? { local_only: true } : {}),
    })
  }
  return { states, pending }
}

const PR_SEARCH_QUERY = "query($q: String!) { search(query: $q, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { number title url isDraft reviewDecision repository { nameWithOwner } } } } }"
const PR_SEARCH_TIMEOUT_MS = 8000

/**
 * The open pull requests the signed-in account authored, in the repos of open tasks (`stores`): one GitHub search for
 * all of them, never one call per repo, so a desk with many repos costs what a desk with one does. GitHub returns the
 * 100 most recently updated; `pending` says so when there were more, and says a failed or slow search in one line.
 */
export async function openPullRequests({ stores, runner, timeoutMs = PR_SEARCH_TIMEOUT_MS }) {
  const wanted = new Set(stores.map((store) => store.toLowerCase()))
  if (wanted.size === 0) return { prs: [], pending: [] }
  const result = await runner(["api", "graphql", "-f", `query=${PR_SEARCH_QUERY}`, "-f", "q=is:pr is:open author:@me archived:false sort:updated-desc"], { timeoutMs })
  if (result.timedOut) return { prs: [], pending: ["open pull requests: timeout"] }
  if (result.code !== 0) {
    const said = `${result.stderr ?? ""}\n${result.stdout ?? ""}`
    if (ghReportedAuthFailure(result)) return { prs: [], pending: [`auth: Pull request search failed${/HTTP 401\b/iu.test(said) ? " (HTTP 401)" : ""}. Check whether gh sent a token before reporting a refusal.`] }
    return { prs: [], pending: ["open pull requests: GitHub search failed"] }
  }
  let search
  try {
    search = JSON.parse(result.stdout)?.data?.search
  } catch {
    search = null
  }
  if (search === null || typeof search !== "object" || !Array.isArray(search.nodes)) return { prs: [], pending: ["open pull requests: GitHub search failed"] }
  const prs = []
  for (const entry of search.nodes) {
    const store = entry?.repository?.nameWithOwner
    if (typeof store !== "string" || !wanted.has(store.toLowerCase())) continue
    prs.push({ store, number: entry.number, title: redactCredentialLikeText(String(entry.title ?? "")), url: entry.url, draft: entry.isDraft === true, review: entry.reviewDecision ?? null })
  }
  const more = Number(search.issueCount) > search.nodes.length ? [`open pull requests: only the ${search.nodes.length} most recently updated of ${search.issueCount} were checked`] : []
  return { prs, pending: more }
}

// ── Orchestrator ────────────────────────────────────────────────────────

/** A push route that could not be found or checked, as a `degraded` or `pending` line, and a stored token GitHub refused, once per account, as a warning. */
function notePushAccounts(pushAccounts, degraded, pending) {
  for (const entry of pushAccounts) {
    const where = cardLocation(entry)
    if (entry.result === "no_account_can_deliver") {
      degraded.push(`push account: no signed-in account can push ${entry.store} for ${where}`)
    } else if (entry.result === "pending") {
      pending.push(`push account for ${entry.store} (${where}): ${entry.reason}`)
    } else if (entry.result !== "account_found" && entry.result !== "not_a_github_repo") {
      degraded.push(`push account: ${entry.store} (${where}) — ${entry.result}`)
    }
  }
  const warnings = new Set()
  for (const { account, reason } of pushAccounts.flatMap((entry) => entry.accounts ?? [])) {
    if (reason === "auth_failed") warnings.add(`auth: gh returned no token for ${account}, so Desk never sent the access check to GitHub. Check the credential store on this machine.`)
    if (reason === "token_refused") warnings.add(`auth: GitHub refused the token for ${account} (HTTP 401). Check which credential source gh used.`)
  }
  pending.push(...warnings)
}

/** `result.task` for `--task <query>`: the resolved task with its remote-only repos and whether its Host line names another host, or why none resolved. */
function namedTaskResult(taskQuery, cards, { root, host, homeDir }) {
  const resolved = resolveTaskQuery(taskQuery, cards, root.path)
  if (resolved.status !== "resolved") return resolved
  const { file, ...shown } = resolved.task
  const recorded = hostLineHostname(readCardText(file) ?? "")
  return { status: "resolved", task: { ...shown, remote_repos: remoteRepoNames(cards.find((card) => card.file === file), { root: root.path, homeDir }) }, host_line_changed: recorded !== null && recorded !== host.hostname }
}

/** The cards of the task `resolveTaskQuery` resolved, or none. */
function namedCards(resolved, cards) {
  return resolved.status === "resolved" ? cards.filter((card) => card.file === resolved.task.file) : []
}

/** The GitHub `owner/repo` of every repo of every open task, read from the cards and the clones' config files, never by running git. */
function taskStores(cards, { root, homeDir }) {
  const stores = new Set()
  for (const card of cards) {
    // A card that cannot be read here names no repo; card validation reports it.
    try {
      if (TERMINAL_STATUSES.has(card.data.status) || !Array.isArray(card.data.repos)) continue
      for (const repo of card.data.repos) {
        if (repo === null || typeof repo !== "object") continue
        if (repo.mode === "remote" && typeof repo.name === "string" && PATTERNS.prRepo.test(repo.name)) stores.add(repo.name)
        else if (repo.mode === "local") {
          const store = resolveLocalStore(repo.local_path, { homeDir, deskRoot: root, fileOnly: true })
          if (store !== null) stores.add(store)
        }
      }
    } catch {
      continue
    }
  }
  return [...stores]
}

/**
 * `--task <query> --task-only`: what a session that already booted needs once the operator picks a task, and nothing it
 * already has. The task's push routes and repo state, and the instructions about that task; no sync, migrations, task
 * list, pull requests, factory lines or AGENTS.md.
 */
async function taskOnlyBoot({ taskQuery, root, host, degraded, pending, walkFn, repoFn, gh, now, deadline, spawnGit, homeDir }) {
  let cards = []
  try {
    cards = walkFn(root.path)
  } catch (error) {
    degraded.push(`cards: ${error.message}`)
  }
  const task = namedTaskResult(taskQuery, cards, { root, host, homeDir })
  const named = namedCards(resolveTaskQuery(taskQuery, cards, root.path), cards)
  const routes = resolvePushAccounts({ root: root.path, cards: named, runner: gh, now, deadlineMs: Math.max(deadline - now(), 0), spawnGit, homeDir })
  // The routes run while the repos are fetched; a failure is reported where they are awaited, below.
  routes.catch(() => {})
  let repoStateList = []
  try {
    const found = await repoFn({ cards: named, root: root.path, spawnGit, homeDir, now, deadline })
    repoStateList = found.states
    pending.push(...found.pending)
  } catch (error) {
    degraded.push(`repo_states: ${error.message}`)
  }
  let pushAccounts = []
  try {
    pushAccounts = await routes
  } catch (error) {
    degraded.push(`push_accounts: ${error.message}`)
  }
  notePushAccounts(pushAccounts, degraded, pending)
  const blockers = blockingClones(task, repoStateList)
  const ask = blockers.length > 0 ? [askThenHandOff(blockers, task.task)] : []
  const items = namedTaskInstructions({ task, repoStateList, root, host, blocked: blockers.length > 0, taskOnly: true })
  return {
    ...emptyResult({ status: healthWord(degraded), degraded, pending, instructions: [...ask, ...pushLines(pushAccounts), ...items.map((item) => item.text)], root, host }),
    task_only: true,
    task,
    push_accounts: pushAccounts,
    repo_states: repoStateList,
    // The text boot prints the routes in their own section, as the full boot prints them on each task.
    text_instructions: [...ask, ...items.map((item) => item.plain)],
  }
}

// The checks' ceiling: each network check has its own, shorter limit, and they run at once, during the sync. The sync
// has its own 20 s limit (`session-sync.js`) and is never cut short; its budget here is only a backstop above it.
const DEFAULT_BUDGET_MS = 15000
const SYNC_BUDGET_MS = 25000
const AGENT_HOSTS = Object.freeze(["claude", "copilot"])

const HOST_ENV = Object.freeze({
  claude: ["CLAUDECODE", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PROJECT_DIR"],
  copilot: ["COPILOT_AGENT_SESSION_ID", "COPILOT_CLI", "GITHUB_COPILOT_CLI"],
})

/** Which of the covered agent hosts this process runs under, from the variables each host sets; "unknown" otherwise. */
export function detectAgentHost(env) {
  // A Copilot session started from a Claude Code shell inherits CLAUDECODE, so the session id Copilot itself sets wins.
  if (env.COPILOT_AGENT_SESSION_ID) return "copilot"
  const found = Object.entries(HOST_ENV).find(([, names]) => names.some((name) => Boolean(env[name])))
  return found === undefined ? "unknown" : found[0]
}

/**
 * Whether the host has already put the desk's AGENTS.md into the model's instructions, so boot need not print it again.
 * Copilot loads the AGENTS.md of the folder it starts in; only that exact file, read by a Copilot boot run from that
 * folder, counts. Any other case, or a path that cannot be resolved, prints the file as before.
 */
export function hostLoadsAgentsMd({ agent, cwd, agentsMd }) {
  if (agent !== "copilot" || !agentsMd) return false
  try {
    return realpathSync(path.join(cwd, "AGENTS.md")) === realpathSync(agentsMd.path)
  } catch {
    return false
  }
}

function parserName(nested) {
  return nested ? "gray-matter" : "lite"
}

// A gh that can't run fails its sign-in check too: one fault, so one line.
function sameGhFault(name, prereqs) {
  return name === "auth" && ["gh_missing", "gh_error"].includes(prereqs.gh.reason)
}

function prereqAction(name, check) {
  if (name === "gh" && check.reason === "gh_missing") {
    return "Install gh: macOS `brew install gh`, Windows `winget install --id GitHub.cli`, Linux see https://cli.github.com/."
  }
  if (name === "gh" && check.reason === "gh_too_old") {
    return `Upgrade gh (found ${check.version}, need >= 2.40): brew upgrade gh / winget upgrade GitHub.cli / sudo apt upgrade gh.`
  }
  if (name === "jq" && check.reason === "jq_missing") {
    return "Install jq: `brew install jq`, `winget install jqlang.jq`, or `sudo apt install jq`."
  }
  if (name === "auth" && check.reason === "auth_stale") {
    return `Re-authenticate: run \`gh auth login --hostname github.com\` (${check.detail}).`
  }
  return `Repair ${name} (${[check.reason, check.detail.replace(/\s+/gu, " ")].filter(Boolean).join(": ")}).`
}

function cardLocation(entry) {
  return entry.desk ? `desks/${entry.desk}/${entry.track}/${entry.slug}` : `${entry.track}/${entry.slug}`
}

function baselineLabel(baseline) {
  const shortSha = baseline.commit.slice(0, 9)
  return baseline.cached ? `cached remote-tracking ref ${baseline.ref} (${shortSha})` : `${baseline.ref} (${shortSha})`
}

function baselineSummary(entry) {
  const { classification, baseline } = entry
  if (classification === "local_divergence") {
    return `committed copy at ${baselineLabel(baseline)} validates cleanly; local working-tree file has an uncommitted divergence`
  }
  if (classification === "committed_corrupt") {
    if (baseline.head?.state === "corrupt") {
      return `committed copy at HEAD (${baseline.head.commit.slice(0, 9)}) is malformed (${baselineLabel(baseline)} validates cleanly)`
    }
    return `committed copy at ${baselineLabel(baseline)} is also malformed`
  }
  if (classification === "baseline_missing") {
    return `not present at ${baselineLabel(baseline)}; local working-tree frontmatter fails validation`
  }
  if (classification === "baseline_unreadable") {
    if (baseline.head?.state === "unreadable") {
      return `committed HEAD (${baseline.head.commit.slice(0, 9)}) could not be read (${baseline.head.reason}); ${baselineLabel(baseline)} validates cleanly`
    }
    const where = baseline.ref ? `${baselineLabel(baseline)} ` : ""
    return `committed baseline ${where}could not be read (${baseline.reason})`
  }
  return null
}

function cardValidationInstruction(entry) {
  const filePath = `${cardLocation(entry)}/task.md`
  const problems = entry.problems.join("; ")
  const mtimePart = entry.mtime ? `, local mtime ${entry.mtime}` : ""
  const summary = baselineSummary(entry)

  if (entry.foreign) {
    const detail = summary === null ? problems : `${summary} (${problems})`
    return `Leave ${filePath} (handle ${entry.handle}, owned by ${entry.owner}${mtimePart}) untouched: ${detail}. Do not edit or reset another member's desk.`
  }
  if (entry.read_only_crew) {
    const detail = summary === null ? problems : `${summary} (${problems})`
    return `Leave ${filePath} (handle ${entry.handle}${mtimePart}) untouched (read-only team workspace session): ${detail}.`
  }
  if (entry.classification === "local_divergence") {
    return `Uncommitted local divergence in ${filePath} (handle ${entry.handle}${mtimePart}): ${summary} (${problems}). Inspect the local diff before changing or discarding uncommitted edits.`
  }
  const meta = summary === null ? `handle ${entry.handle}` : `handle ${entry.handle}${mtimePart}; ${summary}`
  return `Fix the frontmatter of ${filePath} (${meta}): ${problems}.`
}

function emptyResult({ status, degraded, pending, instructions = [], root, host }) {
  return {
    boot_complete: true,
    status,
    degraded,
    pending,
    instructions,
    covers_hosts: AGENT_HOSTS,
    root,
    host,
    migrations: [],
    prereqs: null,
    sync: null,
    sync_summary: null,
    needs_operator: null,
    agents_md: null,
    person_agents_md: null,
    lessons_shelf: null,
    notes: null,
    active_tasks: null,
    card_parser: parserName(NESTED_CARD_FIELDS),
    card_validation: [],
    push_accounts: [],
    repo_states: [],
    open_prs: [],
    delivered_waits: null,
    task: null,
    stale_desk: null,
    plugin_update: null,
    other_sessions: null,
    machine_desks: [],
    release_alert: null,
    desk_problems: null,
    unmerged_saves: [],
    unmerged_warnings: "",
  }
}

export { isNoninteractive }

// The helper's result is evidence, not a permanent reporting rule after independent recovery.
function syncInstruction(sync, root) {
  if (sync !== null && sync !== undefined && sync.state !== "unresolved") return null
  const git = `git -C ${shellQuote(root.path)}`
  return `Verify desk sync with direct Git before reporting local-only state (desk-problem, "Direct Git sync recovery"). Helper expiry means pending, effects unknown; it does not establish absent effects. Read back actual HEAD/index/files and observed Git-operation/conflict markers; do not race a checkout mutation. Through the established account-scoped Git transport, run \`${git} fetch --no-tags origin\`, then \`${git} rev-list --left-right --count 'HEAD...@{upstream}'\` on the confirmed state branch and origin upstream. Clean status or cached origin refs are not currentness evidence. A successful fresh fetch and 0 ahead and 0 behind, with no observed Git-operation/conflict barrier, establish current commits even with unrelated dirty files and an unknown helper outcome: do not report working from local state or repeat the helper-timeout banner. This does not prove helper settlement, publication of dirty files or binary/LFS readiness. Otherwise recover only within safe writer ownership; preserve authentication, access, conflict and unknown-effect barriers and report the remaining limitation, continuing independent authorized work. Never stash, rebase, reset, move or overwrite another writer's work, or bypass a lock.`
}

// A push route worth telling the agent about: no account can deliver, the route goes through a fork, or the only
// account with access is not the one gh has active (the agent would push with the wrong login). A plain direct push
// by the active account needs no line. `accounts` lists gh's active account first.
function pushInstruction(entry, where) {
  const store = entry.store
  if (entry.result === "no_account_can_deliver") {
    const reasons = entry.accounts.map((item) => `${item.account}: ${item.reason}`).join("; ")
    return `Do not push ${store} (${where}): no signed-in account can (${reasons}). Ask the operator which account to use, or fork, and say so in one line when you report on the task.`
  }
  if (entry.result === "account_found") {
    const active = entry.accounts[0].account
    if (entry.route === "fork") {
      const notActive = entry.account === active ? "" : ` Push as ${entry.account} (\`GH_TOKEN=$(gh auth token --user ${entry.account})\` for the git or gh call), and write ${entry.account}, never ${active}, as the push account in any note.`
      const route = pushRoute(entry)
      return `Push route for ${store} (${where}): ${route}${route.endsWith(".") ? " Account" : "; account"} ${entry.account} cannot push to it directly. Push your branch to ${entry.account}'s fork and open the pull request from there; never push to ${store} itself.${notActive} Tell the operator this route in one line when you report on this task; it is one line of your report, not the whole of it. ${ROUTE_CHECKED}`
    }
    if (entry.account !== active) {
      return `Push route for ${store} (${where}): account ${entry.account} is the one with push access (route ${entry.route}), but gh's active account is ${active}. Push as ${entry.account} (\`GH_TOKEN=$(gh auth token --user ${entry.account})\` for the git or gh call), not with the active login. Tell the operator this in one line when you report on the task. ${ROUTE_CHECKED}`
    }
    return null
  }
  if (entry.result === "pending" || entry.result === "not_a_github_repo") return null
  return `Push access for ${store} (${where}) is unknown (${pushCheckSummary(entry)}). Only if you come to push there, call task_focus again: it checks every account.`
}

// One line per store and outcome: boot checks push routes only for the task the operator named, so every line is that task's.
function pushLines(pushAccounts) {
  const lines = new Map()
  for (const entry of pushAccounts) {
    const line = pushInstruction(entry, `task ${cardLocation(entry)}`)
    if (line !== null) lines.set([entry.store, entry.result, entry.account, entry.route].join("|"), line)
  }
  return [...lines.values()]
}

// What to do about a recorded local clone that is not on this machine: the exact clone command when the card carries
// the repo's `url` (or its name is owner/repo), otherwise exactly what to ask the operator (boot acceptance round A:
// "no remote" left the agent guessing between inventing a repo and asking an open question).
function hasCloneSource(missing) {
  return typeof missing.url === "string" || (typeof missing.repo === "string" && /^[\w.-]+\/[\w.-]+$/u.test(missing.repo))
}

function missingCloneInstruction(missing) {
  const where = shellQuotePath(missing.path ?? missing.local_path)
  const lead = `The named task's local repo ${missing.repo} is not at its recorded path ${shownRepoPath(missing)}`
  if (typeof missing.url === "string") {
    return `${lead}: only if the next step needs its code, clone it with \`git clone -- ${shellQuote(missing.url)} ${where}\` (the card's recorded url); otherwise do not clone it.`
  }
  return `${lead}: only if the next step needs its code, clone it with \`gh repo clone ${shellQuote(missing.repo)} ${where}\`; otherwise do not clone it.`
}

// A missing clone with no source to clone from blocks the hand-off: the agent has to ask first. So the hand-off and the question are ONE instruction, in
// the order they happen, never two parallel steps (boot acceptance round O: "I can't hand off to session-resumption if I first need to ask about the missing repo").
// The one question boot makes the agent ask before any work, or null when nothing blocks. The text boot prints it right after the headline and
// `--json` carries it as `needs_operator`; the consent line is left out of that boot (the operator has one question to answer first).
function needsOperator(ctx) {
  const { taskQuery, task, repoStateList } = ctx
  if (taskQuery === null || task?.status !== "resolved") return null
  const blockers = repoStateList.filter((state) => state.present === false && state.track === task.task.track && state.slug === task.task.slug && !hasCloneSource(state))
  if (blockers.length === 0) return null
  const names = blockers.map((missing) => missing.repo)
  // The headline names at most three repos; the question may name them all but stays within 400 characters.
  const summary = `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} not on this machine`
  const each = names.map((name) => `Where is ${name} cloned, or what URL should I clone it from?`).join(" ")
  if (each.length <= 400) return { question: each, summary }
  let listed = names
  const together = (list) => `Where are ${list.join(", ")}${list.length < names.length ? ` and ${names.length - list.length} more` : ""} cloned, or what URLs should I clone them from?`
  while (listed.length > 1 && together(listed).length > 400) listed = listed.slice(0, -1)
  return { question: together(listed), summary }
}

function askThenHandOff(blockers, task) {
  const named = blockers.length === 1 ? `its local repo ${blockers[0].repo} is not at its recorded path ${shownRepoPath(blockers[0])}` : `its local repos are not at their recorded paths (${blockers.map((missing) => `${missing.repo} at ${shownRepoPath(missing)}`).join("; ")})`
  const questions = blockers.map((missing) => `"Where is ${missing.repo} cloned, or what URL should I clone it from?"`).join(" and ")
  const finish = blockers.map((missing) => `clone ${missing.repo} to ${missing.path ?? missing.local_path} (or record the path they give)`).join(" and ")
  return `The operator named a task (${task.card}, handle ${task.handle}), but ${named}, and the card records no usable clone url for ${blockers.length === 1 ? "it" : "them"}. Do not invent the repo or any progress in it. Before anything else, ask the operator one question and stop until they answer: ${questions} Once they answer, ${finish}, save the answer on the card with task_update (a \`url\` or \`local_path\` on that repos entry) so the next session does not ask, and only then hand off to desk:session-resumption for ${task.card} (handle ${task.handle}), skipping the status block. Every other instruction below still applies.`
}

// A repo the card records as remote-only, or with no local path: it is read through the hosting service, and cloned only
// when the next step needs its code (an agent once cloned a public repo into the shared /tmp just to look at it).
function remoteRepoInstruction(names, root) {
  return `The named task's remote-only repos (no local clone): ${names.join(", ")}. Do not clone any of them unless the next step needs its code. If it does, clone into the operator's code location (\`defaults.clone_root\` in ${root.path}/.machine-local.yml, default ~/code/), never /tmp, and record the clone on the card with task_update (the repo's \`local_path\`, with \`mode: local\`).`
}

// The instructions as `{ text, plain }` pairs: `text` is what `--json` carries, `plain` the shorter wording the text boot
// prints, or null when the text boot says it elsewhere (a push route sits on its task) or not at all.
/** The named task's missing clones with no source to clone them from: the agent has to ask the operator before it hands off. */
function blockingClones(task, repoStateList) {
  return task?.status === "resolved" ? repoStateList.filter((state) => state.present === false && state.track === task.task.track && state.slug === task.task.slug && !hasCloneSource(state)) : []
}

// A `--task-only` run comes after a boot that printed the task list, so it points back at that list.
const TASK_ONLY_UNMATCHED = "The name matches no open task: use the task list from this session's first boot and ask what to resume or start."

/**
 * The instructions about the task `--task` named, as `{ text, plain }` items: hand off, clone what is missing, read the
 * remote repos, fix the Host line; or ask which task when the name matched several or none. `blocked` means an
 * ask-first instruction already leads (`askThenHandOff`), which carries the hand-off itself.
 */
function namedTaskInstructions({ task, repoStateList, root, host, noninteractive, blocked, taskOnly = false }) {
  const items = []
  const add = (text, plain = text) => items.push({ text, plain })
  if (task?.status === "resolved") {
    const named = repoStateList.filter((state) => state.present === false && state.track === task.task.track && state.slug === task.task.slug)
    if (!blocked) add(taskOnly ? `Hand off to desk:session-resumption for ${task.task.card} (handle ${task.task.handle}). Every instruction from this session's first boot still applies.` : `The operator named a task: hand off to desk:session-resumption for ${task.task.card} (handle ${task.task.handle}) and skip the status block. Every check above still applies.`)
    for (const missing of named.filter(hasCloneSource)) add(missingCloneInstruction(missing))
    if (task.task.remote_repos.length > 0) add(remoteRepoInstruction(task.task.remote_repos, root))
    if (task.host_line_changed) add(`That card's Host line names a different host; replace it with: Host: \`${host.hostname}\` / user: \`${host.user}\` / cwd: \`${host.cwd}\` / OS: \`${host.platform}\` / probed: ${host.probed_at}.`)
  } else if (task?.status === "ambiguous") {
    add(`The name matches more than one open task (${task.candidates.map((c) => c.handle).join(", ")}): ask which one, in one line.`)
  } else if (taskOnly) {
    add(TASK_ONLY_UNMATCHED)
  } else {
    add(UNMATCHED_TASK_INSTRUCTION, UNMATCHED_TASK_INSTRUCTION_TEXT)
    add(noninteractive ? NEW_WORK_INSTRUCTION_UNATTENDED : NEW_WORK_INSTRUCTION)
  }
  return items
}

function buildInstructionItems(ctx) {
  const { root, prereqResults, pushAccounts, cardValidationResult, sync, task, host, migrationEntries, taskQuery, agentHost, noninteractive, repoStateList } = ctx
  const body = []
  const add = (text, plain = text) => body.push({ text, plain })
  // A question for the operator comes first, before the desk path and the tool names: the agent must not start anything until it is asked.
  const namedBlockers = taskQuery !== null ? blockingClones(task, repoStateList) : []
  if (namedBlockers.length > 0) add(askThenHandOff(namedBlockers, task.task))
  for (const entry of migrationEntries) {
    add(migrationLine([entry], ctx.pluginRoot, ctx.platform, ctx.env).replace(/^Desk migrations: /u, ""))
  }
  add(
    `Use the absolute path ${root.path} for the desk in every command and tool call. Each shell call starts fresh, so an exported \`$DESK\` would not persist; where a Desk skill says \`$DESK\`, it means this path.`,
    `Use ${root.path} as \`$DESK\` in every command and tool call.`,
  )
  if (ctx.notes) add(notesInstruction(ctx.notes))
  for (const [name, check] of Object.entries(prereqResults)) {
    if (check.ok || check.soft === true || check.reason.endsWith("_timeout")) continue
    if (sameGhFault(name, prereqResults)) continue
    add(`Prerequisite unavailable: ${prereqAction(name, check)} Do this only when a step needs ${name === "jq" ? "jq" : "GitHub"}; until then, don't check it again. Do not use an unverified identity, bypass a real access denial or protected write, or claim this check passed. Continue independent authorized work through available trusted tools.`)
  }
  const syncLine = syncInstruction(sync, root)
  if (syncLine !== null) add(syncLine)
  for (const entry of cardValidationResult) {
    add(cardValidationInstruction(entry))
  }
  // The named task's push routes. The text boot prints each route on its task instead, so these are `--json`-only.
  for (const line of pushLines(pushAccounts)) add(line, null)
  add(deferredToolsHint(agentHost), deferredToolsHintShort(agentHost))
  if (taskQuery !== null) {
    body.push(...namedTaskInstructions({ task, repoStateList, root, host, noninteractive, blocked: namedBlockers.length > 0 }))
  } else {
    add(NO_TASK_INSTRUCTION, NO_TASK_INSTRUCTION_TEXT)
    add(noninteractive ? NEW_WORK_INSTRUCTION_UNATTENDED : NEW_WORK_INSTRUCTION)
  }
  signoffInstructions(ctx.unsigned, { noninteractive, seen: ctx.signoffSeen === true }).forEach((text) => add(text))
  add("If the next step needs something that is not on this machine (a branch, a file, a clone), say what is missing and stop; never recreate or simulate it. Never clone or fetch to look for something the card says is on another machine, and never clone inside the desk folder; clone a missing repo only where an instruction above says to, at the path it gives.", null)
  add("When you report on a task, say its real status; say 'done' only for a task whose status is done.", null)
  add(`This boot covers the ${AGENT_HOSTS.join(", ")} hosts${agentHost === "unknown" ? "" : `; this session looks like ${agentHost}`}.`, null)
  return body
}

function buildInstructions(ctx) {
  return buildInstructionItems(ctx).map((item) => item.text)
}

// The three closing rules that `--json` carries as separate lines, as one instruction, plus the step-heading rule.
const CLOSING_RULES = "Missing: say so and stop; never recreate, clone or fetch it. Report real status. Durable work (reports, evidence, images others must find) goes in the focused task's desk folder; host session files/ is scratch, overriding its artifacts rule."

// What the plain-text boot says before its instructions: what Desk is, where its RFC is and the two boundaries.
function introInstruction(pluginRoot) {
  return `Desk RFC: ${path.join(pluginRoot, "docs", "agentic-engineering-v3-rfc.md")}. Never do anything irreversible or contact anyone without approval.`
}

// The plain-text wording of the same instructions, in the order the text boot prints them: the closing rules last.
function buildTextInstructions(ctx) {
  return [...buildInstructionItems(ctx).map((item) => item.plain).filter((line) => line !== null), CLOSING_RULES]
}

function withinBudget(promise, ms, timeoutValue) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeoutValue), Math.max(ms, 0))
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * One call replacing session-start's mechanical steps (migration check, host
 * probe, prereq probe, sync, active-task scan, card validation, push-account
 * resolution, repo fetch and open-PR lookup, named-task resolution): see the module header for the full result shape
 * and the design choices behind it. `taskQuery`, when given, names the task
 * the operator wants to resume.
 */
export async function bootOnce({
  env = process.env,
  launch,
  cwd = launch?.cwd ?? process.cwd(),
  now = Date.now,
  budgetMs = DEFAULT_BUDGET_MS,
  syncBudgetMs = SYNC_BUDGET_MS,
  taskQuery = null,
  taskOnly = false,
  spawnGit = spawnSync,
  homeDir = env.HOME || os.homedir(),
  gh: ghArg,
  ghAuth: ghAuthArg,
  authOptions = {},
  jq = commandRunner("jq"),
  pluginRoot = DESK_PLUGIN_ROOT,
  migrationsFn = pendingMigrations,
  platform = process.platform,
  syncFn = syncWorkspace,
  backgroundFetchFn = startBackgroundFetch,
  activeTasksFn = activeTasks,
  walkFn = walkTaskCards,
  repoFn = repoStates,
  localOnlyFn = recordLocalOnlyOnCards,
  stateBranchFn = resolveStartupStateBranch,
  prFn = openPullRequests,
  landedFn = landedIssues,
  lastSyncFn = lastSyncedAt,
  cardGuardFn = installCardGuard,
  agentsFn = readAgentsMd,
  shelfFn = shelfIndex,
  notesFn = openNotes,
  personFn = improvementPerson,
  memberFn = resolveMember,
  staleDeskFn = checkStaleDesk,
  healCopiesFn = healReleaseCopies,
  pluginUpdateFn = checkPluginUpdate,
  otherSessionsFn = otherSessions,
  unpushedFn = unpushedWork,
  releaseAlertFn = checkReleaseAlert,
  nestedCards = NESTED_CARD_FIELDS,
  unsignedFn = recordUnsigned,
  signoffListedFn = noteSignoffListed,
} = {}) {
  const gh = ghArg ?? ghRunner({ env })
  const ghAuth = ghAuthArg ?? (ghArg ?? commandRunner("gh", { env }))
  const startedAt = now()
  const deadline = startedAt + budgetMs
  const host = { ...probeHost({ env, now, cwd: () => cwd }), agent: detectAgentHost(env) }

  const degraded = []
  const pending = []

  // Migrations settle before anything touches `$DESK/`: a stale pre-migration
  // path must never be scanned or synced.
  let migrationEntries = []
  // A release copy an older loader made lacks the migrations folder. A boot served from that copy (pluginRoot is the copy, so the
  // release step sees nothing newer) would detect no migration at all, and the runner the line names would not exist: add the folder
  // first. Bounded by its own budget, never rejects, and does nothing once the folder is there. A failure is said below; the migration stays pending.
  let heal = null
  const healNow = async () => { heal ??= await Promise.resolve().then(() => healCopiesFn({ env, pluginRoot, agentHost: host.agent })).catch(() => ({ state: "none" })) }
  if (!(taskOnly && taskQuery !== null) && !startupChangesNothing(env) && !existsSync(path.join(pluginRoot, "migrations"))) {
    await healNow()
    if (heal.state === "failed") pending.push(`migrations: not checked, the ${heal.version} release copy has no migrations and Desk could not add them (${heal.reason})`)
    if (heal.state === "superseded") pending.push(`migrations: not checked, the ${heal.version} release copy has no migrations and ${heal.latest} is newer; they are checked once Desk runs a release that has them`)
  }
  try {
    // A task-only boot follows a full boot of the same session, which ran the migration checks.
    migrationEntries = taskOnly && taskQuery !== null ? [] : await migrationsFn({ pluginRoot, env, cwd })
  } catch (error) {
    degraded.push(`migrations: ${error.message}`)
  }
  for (const entry of migrationEntries) {
    if (entry.state === "unchecked") pending.push(`migration ${entry.id}: not checked in time`)
    if (entry.state === "bash_unavailable") degraded.push(`migration ${entry.id}: not checked, bash could not run (${bashHint(platform)})`)
    if (entry.state === "folder_unusable") degraded.push(`migration ${entry.id}: not checked, ${entry.reason}`)
    if (entry.state === "restart" || entry.state === "run") degraded.push(`migration ${entry.id}: ${entry.state === "restart" ? "needs a restart" : entry.reason}`)
  }
  const migrationSummary = migrationEntries.map((entry) => ({ id: entry.id, state: entry.state }))
  const stopForMigration = migrationEntries.some((entry) => entry.state === "restart" || entry.state === "run")

  const root = resolveBootRoot({ env, cwd, homeDir, launch })
  if (root.status === "setup_required") {
    return { ...emptyResult({ status: root.status, degraded, pending, root, host }), migrations: migrationSummary, instructions: [
      "No desk is bound on this host: this is a first run, not an outage. Hand off to desk:first-run-bootstrap Entrance A (or the onboarding path desk_status names in `onboarding_skill`, such as an overlay's own) and skip the rest of session-start.",
    ] }
  }
  if (root.status === "degraded") {
    // `resolveBootRoot` only ever reaches "degraded" through a thrown error
    // that `util/paths.js` (directly, or via `loadActivationConfig`'s
    // `codedError` wrapping) always attaches both `.message` and `.path` to,
    // so neither field falls back to a placeholder here.
    degraded.push(`root: ${root.message}`)
    const carryOn = "Continue independent authorized work through trusted available tools."
    return { ...emptyResult({ status: root.status, degraded, pending, root, host }), migrations: migrationSummary, instructions: [
      root.reason === "project_unopenable"
        ? `Desk operations unavailable: ${root.message} ${carryOn}`
        : `Desk operations unavailable: the desk configured at ${root.path} is missing or unreadable. Never use a different desk to work around this. ${carryOn} Preserve the binding and diagnostic; restoration or rebinding is separate scoped work, not a prerequisite for the independent task.`,
    ] }
  }
  if (stopForMigration) {
    // Detection found a migration but no runner on disk can run it: the pluginRoot has migrations, the copy the line would name has none.
    if (!startupChangesNothing(env) && migrationEntries.some((entry) => runnableRoot(pluginRoot, entry.id, env) === null)) await healNow()
    const instructions = migrationEntries.map((entry) => migrationLine([entry], pluginRoot, platform, env).replace(/^Desk migrations: /u, ""))
    if (heal?.state === "failed") instructions.push(`Desk could not add the migration runner to its ${heal.version} release copy (${heal.reason}); no runner is available yet, so the migration stays pending and the next session start tries again.`)
    return { ...emptyResult({ status: "degraded", degraded, pending, root, host }), instructions, migrations: migrationSummary }
  }

  if (taskOnly && taskQuery !== null) {
    return taskOnlyBoot({ taskQuery, root, host, degraded, pending, walkFn, repoFn, gh: withAmbientToken(gh, env), now, deadline, spawnGit, homeDir })
  }

  // A headless evaluator session or a read-only child (DESK_READ_ONLY_CHILD) changes nothing in the desk: no card guard, no sync, no stale refresh.
  const headless = startupChangesNothing(env)
  // The stale-Desk lookup runs alongside everything below; it has its own hard budget and never rejects.
  const staleDesk = Promise.resolve()
    .then(() => (headless ? null : staleDeskFn({ env, pluginRoot, agentHost: host.agent, now })))
    .catch(() => null)
  // Who else works in this repo on this machine (`./other-sessions.js`): a few local reads with their own budget.
  const others = Promise.resolve()
    .then(() => (headless ? null : otherSessionsFn({ env, cwd, now, platform, home: homeDir })))
    .catch(() => null)

  // The network checks start now and run while the card guard and the sync run, so boot waits
  // for the slowest of them, not their sum. None of them reads the desk's content after the sync:
  //   - the prerequisite probe (gh, jq, sign-in);
  //   - one GitHub search for the operator's open pull requests, only when an open task names a GitHub repo;
  //   - the push route of the named task's repos, only when the operator named a task. A boot that names no task
  //     checks no push routes: the route matters only before a push, and the task_focus reply carries it (runtime/startup-boot.js
  //     runs `--task <track/slug> --task-only` for it) once the operator picks one.
  // The card list read here, before the sync, only decides what to start; everything shown is read after the sync.
  const prereqsStarted = checkPrereqs({ gh, jq, ghAuth, authOptions: { platform, homeDir, env, ...authOptions } })
  let earlyCards = []
  try {
    earlyCards = walkFn(root.path)
  } catch {
    earlyCards = []
  }
  const earlyStores = taskStores(earlyCards, { root: root.path, homeDir })
  // Called now (a promise executor runs at once), not in a later microtask: the card guard below blocks the event loop
  // for a moment, and the search must already be under way.
  const prsStarted = earlyStores.length === 0 ? null : new Promise((resolve) => resolve(prFn({ stores: earlyStores, runner: ghAuth }))).catch((error) => ({ error }))
  // The issues open cards wait on (desk/delivered-waits.js). In a shared workspace this waits until boot knows whose cards to ask about.
  const askLanded = async (list) => {
    const links = waitingCards(list).flatMap(waitedLinks)
    try {
      return links.length === 0 ? { landed: new Map(), pending: [] } : await landedFn({ links, runner: ghAuth })
    } catch (error) {
      return { error }
    }
  }
  const earlyLanded = earlyCards.some(({ desk }) => desk !== null) ? null : askLanded(earlyCards)
  const pushRunner = withAmbientToken(gh, env)
  const pushFor = (selected) => resolvePushAccounts({ root: root.path, cards: selected, runner: pushRunner, now, deadlineMs: Math.max(deadline - now(), 0), spawnGit, homeDir })
  const earlyNamed = taskQuery === null ? [] : namedCards(resolveTaskQuery(taskQuery, earlyCards, root.path), earlyCards)
  const pushStarted = earlyNamed.length === 0 ? null : pushFor(earlyNamed)
  // A failure is reported where the routes are awaited, below; this only keeps it from being an unhandled rejection meanwhile.
  pushStarted?.catch(() => {})

  // The desk's own pre-commit hook (prints a note on a hand commit that changes a task card; see desk/card-commit-guard.js). Installing is idempotent and quiet;
  // only a failure to install is worth a line.
  try {
    const guard = headless || root.worktree ? { state: "skipped" } : cardGuardFn(root.path, { spawnGit })
    if (guard.state === "failed") degraded.push(`card guard: ${guard.reason}`)
    // A tracked hooks folder is the team's choice, not a fault: one note with the manual remedy, nothing degraded.
    if (guard.state === "tracked") pending.push(`card guard not installed: ${guard.reason}; ${guard.remedy}`)
  } catch (error) {
    degraded.push(`card guard: ${error.message}`)
  }

  let sync = null
  let syncTimedOut = false
  try {
    const synced = headless ? { state: "skipped", nothingToSync: "headless" } : await withinBudget(syncFn({ root: root.path, env }), syncBudgetMs, { timedOut: true })
    if (synced.timedOut === true) {
      syncTimedOut = true
      pending.push("sync: boot_budget_exceeded")
    } else sync = synced
    // Keep the upstream fetched while this server lives, so the next pull is a local fast-forward.
    if (sync?.state === "synced" && sync.nothingToSync === undefined) backgroundFetchFn({ root: root.path, env })
  } catch (error) {
    degraded.push(`sync: ${error.message}`)
  }

  const prereqs = await prereqsStarted
  for (const [name, check] of Object.entries(prereqs)) {
    if (check.ok || sameGhFault(name, prereqs)) continue
    if (check.reason === "auth_keychain") {
      pending.push(`auth: On ${host.hostname ?? "this Mac"}, ${check.why}. Join the existing card or issue for that Mac. Don't request a sign-in. For authorized publication, push the branch over verified SSH and open the pull request as the same account on another machine you already have permission to use. Respect access denials.`)
    } else if (check.soft === true) {
      pending.push(`${name}: Could not verify GitHub sign-in (${check.why}); only steps that need GitHub are affected, so check it then`)
    } else if (check.reason.endsWith("_timeout")) {
      pending.push(`${name}: ${check.reason}`)
    } else {
      degraded.push(`${name}: ${check.reason}`)
    }
  }

  const checkoutWarning = sync === null && !headless ? staleCheckoutWarning({ root: root.path, env }) : sync?.checkout_warning
  const syncProblem = checkoutWarning ? `sync: ${checkoutWarning}` : syncDegradation(sync)
  if (syncProblem !== null) degraded.push(syncProblem)
  let lastSyncAt = null
  try {
    lastSyncAt = lastSyncFn({ root: root.path, env })
  } catch {
    lastSyncAt = null
  }
  const syncSummaryText = syncSummary({ sync, timedOut: syncTimedOut, lastSyncAt, checkoutWarning })
  // The desk's own rules, read after the sync so a pull that changed them is already in. Never throws.
  let agentsMd = null
  try {
    agentsMd = agentsFn(root.path)
  } catch {
    agentsMd = null
  }
  const agentsMdInHostInstructions = hostLoadsAgentsMd({ agent: host.agent, cwd, agentsMd })
  // The person the Desk tools resolve (crew-member.js, the same resolver as the tool server's admission), worked out once:
  // it is printed on the status line and picks the person's own AGENTS.md. GitHub is
  // asked only when several signed-in accounts are on the roster, within a short budget. A bad DESK_PERSON never stops the boot.
  let member = null
  try {
    member = await memberFn({ deskRoot: root.path, env, homeDir, gh, timeoutMs: MEMBER_BUDGET_MS })
  } catch {
    member = null
  }
  let who = null
  try {
    who = await personFn({ deskRoot: root.path, env, now: now(), member })
  } catch {
    who = null
  }
  // In a shared workspace the root AGENTS.md is the team's; the person's own lessons and preferences are in theirs. The
  // two share one size budget, the desk's file first, so session start stays short enough for every host to show whole;
  // the person's file keeps a floor of that budget however large the team's file grows.
  let personAgentsMd = null
  try {
    if (who?.status === "ok" && who.personPrefix !== "") personAgentsMd = agentsFn(path.join(root.path, who.personPrefix), { cap: personAgentsCap(agentsMdInHostInstructions ? null : agentsMd) })
  } catch {
    personAgentsMd = null
  }
  // The shelf sits beside this person's AGENTS.md (the desk's own on a solo desk).
  let lessonsShelf = null
  try {
    if (who?.status === "ok") lessonsShelf = shelfFn(path.join(root.path, who.personPrefix))
  } catch {
    lessonsShelf = null
  }
  // The notes teammates left in this person's inbox (note), in a shared workspace only: the open ones, oldest first.
  let notes = null
  try {
    if (who?.status === "ok" && who.personPrefix !== "") notes = notesFn(root.path, who.personPrefix)
  } catch {
    notes = null
  }

  let tasks = null
  try {
    tasks = await activeTasksFn(root.path)
  } catch (error) {
    degraded.push(`active_tasks: ${error.message}`)
  }

  let cards = []
  let cardValidationResult = []
  const cardOwner = member?.crew === false ? null : member?.person ?? ""
  try {
    cards = walkFn(root.path)
    cardValidationResult = cardValidation(root.path, () => cards, { nested: nestedCards, owner: cardOwner, spawnGit })
  } catch (error) {
    degraded.push(`card_validation: ${error.message}`)
  }
  // The release-alert lookup runs alongside the rest of boot, with its own hard budget; it never rejects.
  const releaseAlert = Promise.resolve()
    .then(() => (headless ? null : releaseAlertFn({ env, cards, now })))
    .catch(() => null)
  if (!nestedCards) {
    const why = runtimeResolverFailure()
    pending.push(`card repos: not validated, gray-matter is not installed (the dependency-free reader cannot parse repos lists)${why === null ? "" : `; restoring the runtime dependencies failed: ${redactCredentialLikeText(why)}`}`)
  }
  const localDivergences = cardValidationResult.filter((entry) => entry.classification === "local_divergence")
  const corruptCards = cardValidationResult.filter((entry) => entry.classification !== "local_divergence")
  if (localDivergences.length > 0) {
    degraded.push(`${localDivergences.length} task card${localDivergences.length === 1 ? "" : "s"} with local uncommitted frontmatter divergence`)
  }
  if (corruptCards.length > 0) {
    degraded.push(`${corruptCards.length} task card${corruptCards.length === 1 ? "" : "s"} with corrupted frontmatter`)
  }

  // The named task's repos are the only ones whose state and push route boot checks.
  const named = taskQuery === null ? [] : namedCards(resolveTaskQuery(taskQuery, cards, root.path), cards)
  let repoStateList = []
  if (named.length > 0) {
    try {
      const found = await repoFn({ cards: named, root: root.path, spawnGit, homeDir, now, deadline })
      repoStateList = found.states
      pending.push(...found.pending)
    } catch (error) {
      degraded.push(`repo_states: ${error.message}`)
    }
  }
  // A clone seen with no remote and no card url is recorded on its card as local-only, once: the only record the done
  // check trusts for a commit with nowhere to push (`tools/local-only.js`).
  // In a Crew workspace only the member's own cards are written, the scope the tool server gives this session; with no
  // member, or when the member lookup failed, none are.
  const ownDesk = member?.crew === true && member.person !== null ? path.join(root.path, "desks", member.person) : null
  const isOwn = (card) => {
    const rel = path.relative(ownDesk, card.file)
    return !rel.startsWith("..") && !path.isAbsolute(rel)
  }
  const own = member?.crew === false ? cards : ownDesk === null ? [] : cards.filter(isOwn)
  const landedStarted = earlyLanded ?? askLanded(own)
  // Runs alongside the rest of boot, with its own limit; it never rejects.
  const unpushedStop = new AbortController()
  const unpushed = headless ? Promise.resolve([]) : Promise.resolve().then(() => unpushedFn(openCardBodies(own), { env, budgetMs: UNPUSHED_BUDGET_MS, stop: unpushedStop.signal })).catch(() => [])
  try {
    if (!root.worktree) await localOnlyFn({ cards: own, deskRoot: root.path, spawnGit, homeDir, stateBranch: stateBranchFn({ args: launch?.args, env, cwd, homeDir }) })
  } catch {
    // Recording is a convenience and never a reason to degrade a boot.
  }

  // The delivered tasks that await the operator's sign-off; the counts go to status.json.
  let unsigned = null
  try {
    unsigned = await unsignedFn(env, root.path, now())
  } catch {
    unsigned = null
  }
  // Whether an earlier boot of this session (a resume, a compaction) listed the same deliveries: then they are not raised again.
  const signoffSeen = isNoninteractive(env) ? undefined : signoffListedFn(env, unsigned, { stateDir: resolveDeskStateDir({ env, homeDir }), now })

  let pushAccounts = []
  try {
    // The routes started before the sync stand unless the sync changed the named task's repos.
    const reposOf = (list) => JSON.stringify(list.map((card) => [card.file, card.data.repos ?? null]))
    const reuse = pushStarted !== null && reposOf(named) === reposOf(earlyNamed)
    pushAccounts = named.length === 0 ? [] : await (reuse ? pushStarted : pushFor(named))
    // A dropped early check may still have `gh` children; the script exits right after its output, which would leave them running. It started first and has the same limits.
    if (!reuse && pushStarted !== null) await Promise.allSettled([pushStarted])
  } catch (error) {
    degraded.push(`push_accounts: ${error.message}`)
  }
  notePushAccounts(pushAccounts, degraded, pending)

  let openPrs = []
  try {
    const found = prsStarted === null ? { prs: [], pending: [] } : await prsStarted
    if (found.error) throw found.error
    // Only the pull requests in repos that open tasks still name after the sync.
    const wanted = new Set(taskStores(cards, { root: root.path, homeDir }).map((store) => store.toLowerCase()))
    openPrs = found.prs.filter((pr) => typeof pr.store !== "string" || wanted.has(pr.store.toLowerCase()))
    pending.push(...found.pending)
  } catch (error) {
    degraded.push(`open_prs: ${error.message}`)
  }

  let delivered = null
  try {
    const found = await withinBudget(landedStarted, landedLastWait(now() - startedAt), { landed: new Map(), pending: ["issues that open tasks wait on: GitHub was slow to answer, so ones that have closed aren't listed"] })
    if (found.error) throw found.error
    // The cards as they are after the sync, so one that another session has brought up to date is left out.
    delivered = deliveredWaits(waitingCards(own), found.landed)
    pending.push(...found.pending)
  } catch (error) {
    degraded.push(`delivered_waits: ${error.message}`)
  }

  const task = taskQuery === null ? null : namedTaskResult(taskQuery, cards, { root, host, homeDir })

  const staleFinding = await staleDesk
  // Plugins other than Desk's tools load once per app process: when Agency has fetched a newer release of one, say so (the stale-Desk line already covers Desk itself).
  const pluginUpdate = headless ? null : (() => { try { return pluginUpdateFn({ env, pluginRoot, agentHost: host.agent, homeDir, skip: staleFinding === null ? [] : ["desk"] }) ?? null } catch { return null } })()
  const otherWork = await others
  const releaseFinding = await releaseAlert
  const lastWait = setTimeout(() => unpushedStop.abort(), unpushedLastWait(now() - startedAt))
  const unpushedFound = await unpushed
  clearTimeout(lastWait)
  const status = healthWord(degraded)
  const instructionContext = { root, prereqResults: prereqs, pushAccounts, cardValidationResult, sync, task, host, migrationEntries, pluginRoot, platform, env, taskQuery, agentHost: host.agent, noninteractive: isNoninteractive(env), repoStateList, syncSummaryText, unsigned, signoffSeen, notes }
  const instructions = buildInstructions(instructionContext)
  return {
    boot_complete: true,
    status,
    degraded,
    pending,
    instructions,
    covers_hosts: AGENT_HOSTS,
    root,
    host,
    migrations: migrationSummary,
    prereqs,
    sync,
    sync_summary: syncSummaryText,
    agents_md: agentsMd,
    agents_md_in_host_instructions: agentsMdInHostInstructions,
    person_agents_md: personAgentsMd,
    lessons_shelf: lessonsShelf,
    notes,
    person: personSummary(member),
    active_tasks: tasks,
    card_parser: parserName(nestedCards),
    card_validation: cardValidationResult,
    push_accounts: pushAccounts,
    repo_states: repoStateList,
    open_prs: openPrs,
    delivered_waits: delivered,
    task,
    stale_desk: staleFinding,
    plugin_update: pluginUpdate,
    other_sessions: otherWork,
    unpushed_commits: unpushedFound,
    machine_desks: readMachineDesks({ homeDir, root: root.path, env }),
    recall_desks: readDesks({ deskRoot: root.path, homeDir, env, person: member?.person, primary: root.primary }).targets.map(desk => desk.name),
    release_alert: releaseFinding?.release_alert ?? null,
    desk_problems: releaseFinding?.desk_problems ?? null,
    unmerged_saves: headless ? [] : stuckSaves({ root: root.path, env, now: Date.now }),
    unmerged_warnings: headless ? "" : ownerWarningNote({ root: root.path, env }),
    ...await logConflictFields({ root: root.path, env, person: member?.person, excerpts: true }),
    needs_operator: needsOperator(instructionContext),
    // Only for the plain-text boot (`runBootCli` leaves it out of `--json`).
    text_instructions: buildTextInstructions(instructionContext),
    text_intro: introInstruction(instructionContext.pluginRoot),
    unsigned_deliveries: unsigned,
  }
}

function deliverText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameWithRetry(temp, file)
}

/**
 * The CLI entrypoint, defined with Ouro AX: prints `bootOnce`'s result as readable text (or, with `--json`, as JSON for tools and
 * tests). A boot never fails on what it finds -- a failed boot is a degraded result -- so the exit code is 0 unless the command line is
 * wrong (one stderr line and exit 2).
 */
export async function runBootCli({ argv = [], env = process.env, io = process, bootFn = bootOnce, refreshOptions = {} }) {
  let quiet = false
  let full = null
  let refresh = null
  const { defineCli, defineCommand, runCli } = axCli()
  const command = defineCommand({
    name: "boot",
    summary: "Run the session-start boot: migrations, host, prerequisites, workspace sync, active tasks, push accounts and open PRs.",
    effect: "private",
    output: "the boot result",
    flags: {
      task: { type: "string", placeholder: "<name>", description: "The task to open; a blank name is no task." },
      "task-only": { type: "boolean", description: "Check only the named task." },
      publication: { type: "string", description: "How commits reach the remote; `deferred` leaves the push for later." },
      deliver: { type: "string", placeholder: "<file>", description: "Write the text to this file, renamed into place, and print nothing." },
    },
    run: async (input) => {
      applyPublicationMode({ publication: input.publication }, env)
      const taskQuery = typeof input.task === "string" && input.task.trim() !== "" ? input.task : null
      const taskOnly = input["task-only"] === true
      const deliverTo = typeof input.deliver === "string" && input.deliver !== "" ? input.deliver : null
      let result
      try {
        const context = env.DESK_MCP_BOOT_CONTEXT
        delete env.DESK_MCP_BOOT_CONTEXT
        result = await bootFn({ env, taskQuery, taskOnly, launch: context ? JSON.parse(context) : undefined })
      } catch (error) {
        result = emptyResult({
          status: "degraded",
          degraded: [`boot: ${error.message}`],
          pending: [],
          instructions: ["The boot script failed unexpectedly: check `gh --version`, `jq --version` and `gh auth status` by hand, and record the failure as friction."],
          root: null,
          host: null,
        })
      }
      const finding = result.stale_desk ?? null
      // A stale Desk is refreshed on its own host, but only after the boot output is written, and by a detached runner: boot never waits for it.
      const options = { finding, env, pluginRoot: DESK_PLUGIN_ROOT, agentHost: result.host?.agent, root: result.root?.path ?? null, ...refreshOptions }
      const prepared = finding === null ? { state: "unavailable" } : planStaleRefresh(options)
      if (finding !== null) {
        const started = prepared.state === "ready"
        result = { ...result, stale_desk: { ...finding, auto_refresh: started ? "started" : prepared.state, line: started ? startedLine(finding, prepared.plan) : prepared.line ?? finding.line } }
      }
      const { text_instructions: _textOnly, text_intro: _introOnly, ...structured } = result
      full = result
      if (deliverTo !== null) {
        quiet = true
        // This text can be attached much later, even to a doctor report. Only live replies may show excerpts and recovery commands.
        const output = formatBootText({ ...result, desk_log_conflicts: undefined, check_waiting_logs: Boolean(result.desk_log_conflicts?.length) })
        try {
          deliverText(deliverTo, output)
        } catch (error) {
          try {
            deliverText(deliverTo, `Desk boot: its result could not be written (${String(error.message).split("\n")[0].slice(0, 120)}). desk_status reports the desk's state.\n`)
          } catch {
            // The waiting reader sees the boot end without a result and says so.
          }
        }
      }
      if (prepared.state === "ready") refresh = { ...options, prepared }
      return structured
    },
    text: () => formatBootText(full),
  })
  const stdout = { write: (chunk) => (quiet ? undefined : io.stdout.write(chunk)) }
  const code = await runCli(defineCli({ name: "session-boot", about: "The one-call session-start boot.", command }), argv, { stdout, stderr: io.stderr ?? process.stderr })
  if (refresh !== null) startStaleRefresh(refresh)
  return code
}
