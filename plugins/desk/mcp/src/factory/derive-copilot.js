// Copilot CLI deriver: turns one session's native `events.jsonl` (under
// `<copilotHome>/session-state/<sessionId>/`) plus that session's rows in the
// host's `session-store.db` into a local facts object
// (`desk.factory.local/1`; `jobs: []`, filled in by `binding.js`) and
// in-memory binding events for M3-4 to match against Desk tool calls, file
// writes and commits.
//
// What is read. Of each event only `type`, `timestamp`, the envelope
// `agentId` (present means a subagent's event; read for classification only)
// and these `data` fields: `session.start.copilotVersion`;
// `session.start.context.gitRoot`, where the session's short commit SHAs are
// resolved (never kept); for binding only, `session.start`/`session.resume` `context.cwd` and the
// `command` argument of a `bash` or `powershell` call, matched in memory for
// `git … commit` and `gh pr create` and never kept; of a successful `gh pr
// create` call, the first PR URL in `tool.execution_complete.result.content`
// (only the repository and number are kept);
// `session.shutdown.modelMetrics` (never `codeChanges`);
// `assistant.turn_start.{turnId, interactionId}` and `turn_end.turnId`;
// `user.message.{source, isAutopilotContinuation}` (classification only);
// the character count of `user.message.content` and root `assistant.message.content` (the length only, the text is dropped; see the human-turn rule below);
// `tool.execution_start.{toolCallId, toolName, parentToolCallId}` and, for
// binding only, the Desk task fields (`track`, `slug`, `person`, `status`)
// and file-write paths of its `arguments`; `tool.execution_complete.
// {toolCallId, success, error.code, shellExecution.exitCode}`;
// `permission.requested.requestId`, `permission.completed.{requestId,
// toolCallId, decisionSource}`; `subagent.started/completed/failed.
// {toolCallId, model}`; `session.compaction_complete.success`; the status
// fields of failures (`statusCode`, `failureKind`, and `errorType` matched
// against two fixed codes, never kept); and
// `skill.invoked.{pluginName, pluginVersion}`. Content fields (message and
// prompt text, other tool arguments, results other than that PR URL, `initialPrompt`, summaries,
// `codeChanges.filesModified`) are never read into facts, and no classifying
// value (`agentId`, `source`, `interactionId`) is ever copied into them. From
// the database: `assistant_usage_events`, `session_refs` and the `repository`
// and `cwd` columns of `sessions`, filtered by this session's id
// (`./copilot-usage.js`). Never `turns` (message text) or
// `session_files`.
//
// Every fact is a count, a duration, an enum bucket or a pattern-shaped id,
// and every copied value is checked against its schema pattern first. A value
// that fails is dropped with a matching `unavailable` entry, so the output
// always passes `validateLocalFacts`. Track, slug and file paths reach only
// `events`, which the caller keeps in memory and never writes.
//
// Single pass, small state. The log is read once through `readline`, and
// each parsed event is folded into small maps keyed by call, turn, request
// and subagent id, which empty as their pairs complete, then dropped.
// Intervals are capped at the schema limit. The one thing that grows with the
// log is the binding events (`deskToolCalls`, `fileWrites`): one small entry
// per Desk task call or successful write, which M3-4 needs in full.
//
// Rules, matching the Claude deriver's where they overlap (M3-2 rulings):
//   - `session.start` with a valid timestamp and `copilotVersion` is the
//     envelope. Without one: `{ facts: null, events: null, reason:
//     "source_unreadable" }`; a missing log is `reason: "log_missing"`.
//     `started_at`/`derived_through` are the earliest/latest valid
//     timestamps; `ended_at` is `derived_through` when `endReason` is set,
//     else `null` plus `{ended_at, session_open}`. Resumes stay one session.
//   - `entrypoint` is the caller's (`cli` or `launcher`, default `cli`) and
//     is never inferred: `producer` is always `copilot-agent` and
//     `context.hostType` names the repository host, so nothing in the log
//     identifies a launcher, so a `cli` entrypoint carries `{entrypoint, host_does_not_record}`. The end hook (M3-7) knows, because an Agency
//     session copies plugins under `~/.local/agency/plugins/sessions/`.
//   - A `turn` is one root interaction, as in the Claude deriver where a turn
//     runs from a human prompt to its last activity: from the first root
//     `assistant.turn_start` of an `interactionId` to the last root
//     `assistant.turn_end` of that interaction (Copilot starts one turn per
//     model iteration, tens per prompt, all sharing the prompt's
//     `interactionId`; a turn with none is its own interaction). Root events
//     are those with no envelope `agentId`. Subagent turn events never make
//     agent-0 turns or waits; a subagent's time is its `subagent` interval.
//     An interaction closed with a turn still open (lost at a crash or at the
//     end of the log) adds `{turns, session_open}` for an open session, else
//     `{turns, log_truncated}`.
//   - A human prompt is a root `user.message` whose `source` is absent and
//     that is not an autopilot continuation. Inter-agent (`agent-*`),
//     `autopilot`, scheduled (`schedule-*`) and any other sourced message is
//     not human. `human_wait` (agent 0 only) runs from the end of the last
//     interaction to the next human prompt, when no turn is open in between.
//     Its `stop` (published facts /4) is `interrupted` when a root `abort`
//     came after the root's last turn start; else `rate_limit` or
//     `api_error` when a root `session.error` or failed model call came after
//     it with no root reply since (`rate_limit` for status 429 or an
//     `errorType` of `rate_limit` or `quota`, which this machine's logs show
//     as status 402); else `end_turn`. `asks` is
//     whether the last root `assistant.message` text since the previous human
//     prompt ended in "?" (`null` with none); `pending_agents` is `null`,
//     because Copilot logs no background-agent count.
//   - Human turns (`human_turns`): each human prompt (as above) is one entry,
//     fed to `createHumanTurns` as a character count. A root `assistant.message`
//     adds its length to the reply size of the next prompt. The agent's stop is
//     the last root `assistant.turn_end` with no root `assistant.turn_start`
//     after it (Copilot starts a turn per model iteration, so an earlier turn
//     end is not a stop). A permission decision is no `user.message`, so it is
//     never a turn. Anything not provable fails closed: a prompt with no
//     readable time or text is not recorded, a reply with no readable text adds
//     nothing, and either, or a log with lost lines, flags `human_turns`
//     (`source_unreadable` or `log_truncated`) so the list reads as a lower
//     bound. No `agentId` event, `source`d message or autopilot continuation is
//     ever counted.
//   - `permission_wait` runs from `permission.requested` to its
//     `permission.completed` only when `decisionSource` is `human_response`,
//     on the agent whose tool call (`toolCallId`) asked.
//   - `session.resume` starts a new process lifetime: every pending turn,
//     call, subagent and permission is dropped (setting the same open-or-
//     truncated flags a pending item left at the end sets), and the wait,
//     retry and compaction starts are reset, so a wait never spans a resume.
//   - Tools pair start/complete by `toolCallId`. Outcome: `denied` when
//     `error.code` is `denied`, `error` when `success` is false or a shell
//     exit code is non-zero (a failing command is an error, as in Claude),
//     else `ok`. `tool_failures` counts every non-ok outcome. A retry is a
//     later call of the same kind by the same agent that starts after a
//     failed call ended, each failure retried at most once. A start with no
//     completion produces no interval and adds `{tool_durations,
//     session_open}` (open) or `{tool_durations, log_truncated}`.
//   - A `task` call (or any call a subagent started from) counts in
//     `tool_calls.agent` but gets no `tool` interval: the subagent's own span,
//     `subagent.started` to `subagent.completed`/`failed`, is the `subagent`
//     interval, on the agent that spawned it; an unreadable one is flagged
//     under `tool_durations`, since it stands in for that call's duration.
//     Each `subagent.started` gets the next agent number, its parent is the
//     agent whose call spawned it (0 at top level), its model is
//     `data.model` (`unknown` when absent or invalid). Tools with a
//     `parentToolCallId` belong to that subagent.
//   - Usage: the last `session.shutdown`'s `modelMetrics` (cumulative across
//     resumes) when nothing follows it. A shutdown followed by a
//     `session.resume` or any `assistant.turn_start` is stale: then this
//     session's database rows are used alone when any exist, since they cover
//     the whole session; otherwise the stale totals are kept with `{tokens,
//     session_open}` (open session) or `{tokens, log_truncated}`. With no
//     shutdown, the database rows; with neither, `{tokens, session_open}`.
//     The two sources are never added. The root agent's model is the model
//     with the most requests.
//   - API retries: each `model.turn_retry`/`assistant.turn_retry` counts one.
//     Its `api_retry` interval starts at the first retryable failure since
//     the last root turn end (or resume) — `model.model_call_failure`,
//     `model.call_failure` or `session.error` with status 429 or 5xx, or a
//     `failureKind` of `transport`. All retries sit on agent 0: the log's
//     subagent ids cannot be matched to agent numbers without reading more.
//   - Compactions count each successful `session.compaction_complete`, with
//     an interval from its `compaction_start` on agent 0. Compaction happens
//     inside an agent turn, so an unreadable compaction interval is flagged
//     under `turns` (the schema has no compaction field).
//   - Plugins: the caller's marker list merged with valid `skill.invoked`
//     name/version pairs, deduplicated.
//   - Refs (controller ruling, M3-5 fix round 1, from a structure-only probe
//     of real stores: `pr` values are bare numbers and `commit` values are
//     7–9 hex short SHAs). The session's repository is `sessions.repository`
//     when it matches the repository pattern, else none. A `pr` row is a
//     bare number, which takes the session's repository, or `owner/repo#n`
//     or a github.com PR URL, which name their own; a bare number with no
//     session repository is counted in `refs.unresolved.prs`. Every hex
//     `commit` row (4–40 characters) is looked up, in one batch, by the
//     injected `resolveCommits({ gitRoot, cwd, shas })` (`./commit-resolve.js`)
//     in the session's own repository: the `session.start` `context.gitRoot`,
//     else the repository holding `sessions.cwd`. A short SHA it finds
//     becomes its full SHA; one it does not find is counted in
//     `refs.unresolved.commits`; a 40-hex row is kept either way. A PR
//     is `created: true` only when a `bash` or `powershell` call of any
//     worker ran `gh pr create`, finished with `success` and exit code 0,
//     and printed that PR's URL; such a PR carries the worker and `at_ms`
//     (the result's time) and replaces the store's row for it, or is added
//     when the store does not name it. Every other PR is `created: false`.
//     On this machine's logs (2026-10-08), all 60 such calls printed a PR
//     that GitHub created 0.8 to 8.8 seconds before the result. A commit
//     carries `sessions.repository` only when that repository has it and
//     the repository's `origin` normalizes to
//     `https://github.com/<sessions.repository>` (review I2, fix round 2);
//     otherwise its repository is `null`, which the publishing transform
//     drops and counts as private. A kept commit carries `at_ms`, the
//     milliseconds from `started_at` to the earliest `session_refs.created_at`
//     of the rows that name it (when the session recorded it), only when that
//     time is readable and inside the session (`started_at` to
//     `derived_through`); the times are a query of their own, so a store
//     without the column still yields its commits, untimed. `issue` rows and malformed values are
//     ignored. The full SHAs also go to `events.commitShas` and
//     `events.nativeCommitShas` for M3-4. No database: `{commits,
//     log_missing}`; an unreadable one (including no `node:sqlite`):
//     `{commits, source_unreadable}`, and the same for tokens when they were
//     needed.
//   - Binding events: tool names ending `task_create|task_update|
//     task_archive|task_signoff` whose arguments carry string `track` and `slug`; file
//     writes are `create`/`edit` `arguments.path` and the `*** Add/Update/
//     Delete File:` headers of an `apply_patch` argument (parsed in memory),
//     kept only when the paired completion has `success: true`; `at` is the
//     start time. `shellGitCommits` holds `{ start, end, cwd }` for each
//     successful `bash`/`powershell` call whose command runs `git … commit`
//     (`./shell-git.js`): `success: true` and no non-zero
//     `shellExecution.exitCode` (a completion without an exit code counts
//     when `success` is true), so a failed or no-op commit gives no event.
//     M3-4 matches the desk's own commit reflog entries to these by time.
//     `cwd` is the latest `session.start`
//     or `session.resume` `context.cwd` (a resume without a readable one
//     makes it unknown), moved by a `-C` or an earlier `cd` in the same
//     command, or `null` when unknown. A `cd` in an earlier call is not
//     followed. Only the directory is kept, never the command. A call
//     without both times, or lost at a resume, gives no event.
//     The declared-focus events are in memory only: `focusCalls` (a successful
//     `task_focus`), `spawns` (`{ agent, parent, at, task }` at the
//     `subagent.started` time), `paths` on each `shellGitCommits` entry, shell
//     redirect writes and `desk_save` paths in `fileWrites`, and `prRefs`,
//     always empty (Copilot records no PR creation).
//     `nativeCommitShas` is the session's `session_refs` commits (the same
//     list as `commitShas`) as `{ sha, agent: 0 }`, which M3-4 binds
//     directly; `session_refs` names no worker, so they count as the root's.
//     Every `deskToolCalls`, `fileWrites` and `shellGitCommits` event carries
//     `agent`, its worker's index in `agents[]` (0 is the root). Refs carry
//     no `agent`. `spawnTasks` is `{ agent, track, slug }` for each subagent
//     whose `task` call's prompt holds one valid `Desk-Task:` line
//     (`./desk-task-line.js`); the prompt is matched and dropped.
//   - Capped arrays (intervals, agents, models, plugins, commits) are trimmed
//     to their schema limits with a `capped` entry (`log_truncated` is kept
//     for a log that ends mid-record); an interval whose end precedes its
//     start, or whose timestamp is invalid, is dropped with
//     `source_unreadable`.
//   - Local facts carry no contributor.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files.

import { createReadStream, existsSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createInterface } from "node:readline"

import { SHORT_SHA, createCommitResolver } from "./commit-resolve.js"
import { normalizeRow, readSessionCommitTimes, readSessionRecord, readSessionRefs, readSessionRows } from "./copilot-usage.js"
import { ENUMS, LIMITS, LOCAL_SCHEMA, PATTERNS, validPluginSource } from "./schema.js"
import { addNullable, compareByStart, createHumanTurns, comparePrRefs, countOrNull, declaredFocus, dedupePrRefs, deskCallStatus, deskSavePaths, flagEmptyUsage, madeNoCard, shellBinding, usageAbsent, withRequestedModel } from "./derive-common.js"
import { hostFlagsFor } from "./host-flags.js"
import { parseDeskTaskLine } from "./desk-task-line.js"
import { normalizeTimestamp } from "./time.js"
import { toolKind } from "./tool-kinds.js"

const HOST = "copilot-cli"
const DESK_TOOL = /(?:task_create|task_update|task_archive|task_signoff)$/u
const FOCUS_TOOL = /(task_focus|task_create)$/u
const SAVE_TOOL = /desk_save$/u
const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/gmu
const PR_SHORT = /^([^/#\s]+\/[^/#\s]+)#(\d+)$/u
const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/u
const PR_BARE = /^\d+$/u
const COMMIT = /^[0-9a-fA-F]{40}$/u
const TURN_RETRY = new Set(["model.turn_retry", "assistant.turn_retry"])
// The error types that mean a usage limit, which the stop facts call `rate_limit` like a 429.
const RATE_LIMIT_TYPES = new Set(["rate_limit", "quota"])
const CALL_FAILURE = new Set(["model.model_call_failure", "model.call_failure"])
const PR_CREATE = /\bgh\s+pr\s+create\b/u
const PR_URL_IN_TEXT = /github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/pull\/(\d+)/u
const SHELL_DIALECT = Object.freeze({ bash: "posix", powershell: "powershell" })

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const stringOrNull = (value) => (typeof value === "string" ? value : null)
const isValidModel = (value) => typeof value === "string" && PATTERNS.modelId.test(value)

function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function outcomeOf(data) {
  if (isObject(data.error) && data.error.code === "denied") return "denied"
  if (data.success === false) return "error"
  const exitCode = isObject(data.shellExecution) ? data.shellExecution.exitCode : undefined
  if (Number.isInteger(exitCode) && exitCode !== 0) return "error"
  return "ok"
}

function isRetryableFailure(data) {
  const status = data.statusCode
  return (Number.isInteger(status) && (status === 429 || status >= 500)) || data.failureKind === "transport"
}

function isHumanPrompt(data, root) {
  return root && data.isAutopilotContinuation !== true && (data.source === undefined || data.source === null)
}

// The character count of a message's text, or null when it holds no text. The text itself is never kept.
function textLength(content) {
  return typeof content === "string" ? Array.from(content).length : null
}

function deskCallOf(name, args, at) {
  if (name === null || at === null || !DESK_TOOL.test(name) || !isObject(args)) return null
  const track = stringOrNull(args.track)
  const slug = stringOrNull(args.slug)
  if (track === null || slug === null) return null
  const { status, statusOnly } = deskCallStatus(args)
  return { at, name, track, slug, person: stringOrNull(args.person), status: stringOrNull(status), statusOnly }
}

// The focus a `task_focus` call, or a `task_create` call with `focus: true`, declares, as `{ at, track, slug }` or `{ at, clear: true }`, else null.
function focusOf(name, args, at) {
  const verb = name === null ? undefined : FOCUS_TOOL.exec(name)?.[1]
  if (verb === undefined || at === null || !isObject(args)) return null
  const target = declaredFocus(verb, args)
  return target === null ? null : { at, ...target }
}

function fileWritesOf(name, args, at) {
  if (at === null) return null
  if (name !== null && SAVE_TOOL.test(name)) {
    const saved = isObject(args) ? deskSavePaths(args) : []
    return saved.length > 0 ? saved.map((savedPath) => ({ at, path: savedPath })) : null
  }
  if (name === "create" || name === "edit") {
    const filePath = isObject(args) ? stringOrNull(args.path) : null
    return filePath === null ? null : [{ at, path: filePath }]
  }
  if (name !== "apply_patch") return null
  let texts = []
  if (typeof args === "string") texts = [args]
  else if (isObject(args)) texts = Object.values(args).filter((value) => typeof value === "string")
  const writes = []
  for (const text of texts) {
    for (const match of text.matchAll(PATCH_HEADER)) writes.push({ at, path: match[1] })
  }
  return writes.length > 0 ? writes : null
}

// The `git … commit` runs (`{ cwd, paths }`) and the redirect writes of a shell call, or null. The command is read here and dropped.
function shellOf(name, args, cwd) {
  const dialect = name === null || !Object.hasOwn(SHELL_DIALECT, name) ? undefined : SHELL_DIALECT[name]
  if (dialect === undefined || !isObject(args) || typeof args.command !== "string") return null
  const { commits, writes } = shellBinding({ command: args.command, cwd, home: os.homedir(), dialect })
  return commits.length > 0 || writes.length > 0 ? { commits, writes } : null
}

// Whether a call is a shell `gh pr create`; the command is matched and dropped.
function isPrCreate(name, args) {
  return name !== null && Object.hasOwn(SHELL_DIALECT, name) && isObject(args) && typeof args.command === "string" && PR_CREATE.test(args.command)
}

// The first PR URL in a successful `gh pr create` result, as `{ repo, number }`, or `null`. Nothing else of the result is kept.
function createdPrOf(content) {
  const match = typeof content === "string" ? PR_URL_IN_TEXT.exec(content) : null
  if (match === null || !PATTERNS.prRepo.test(match[1])) return null
  const number = Number(match[2])
  return Number.isSafeInteger(number) && number > 0 ? { repo: match[1], number } : null
}

function contextCwd(data) {
  return isObject(data.context) ? stringOrNull(data.context.cwd) : null
}

function contextGitRoot(data) {
  return isObject(data.context) ? stringOrNull(data.context.gitRoot) : null
}

// A `pr` row as `{ repo, number }`; `undefined` for a bare number with no
// session repository (counted as unresolved); `null` for anything else.
function prRefOf(value, repository) {
  if (typeof value !== "string") return null
  if (PR_BARE.test(value)) {
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 1) return null
    return repository === null ? undefined : { repo: repository, number }
  }
  const match = PR_SHORT.exec(value) ?? PR_URL.exec(value)
  if (match === null) return null
  const number = Number(match[2])
  if (!PATTERNS.prRepo.test(match[1]) || !Number.isSafeInteger(number) || number < 1) return null
  return { repo: match[1], number }
}

function compareModels(a, b) {
  return a.id < b.id ? -1 : 1
}

// Exposed only so a unit test can drive the comparator through every
// direction; which pairs a sort compares depends on the input's incidental
// order, which a fixture cannot reliably force.
/** The `unavailable` list: every distinct flag, in the order raised. The schema limit equals the count of every field and reason pair, so nothing is cut. */
function unavailableList(flags) {
  return [...flags.values()]
}

export const __internals__ = { compareModels, unavailableList }

// ---------------------------------------------------------------------------
// The single streaming pass.
// ---------------------------------------------------------------------------

function createSessionFold() {
  const flags = new Map()
  const flag = (field, reason) => flags.set(`${field}|${reason}`, { field, reason })

  let hostVersion = null
  let earliest = null
  let latest = null

  const intervals = []
  const pushInterval = (interval, field) => {
    if (intervals.length >= LIMITS.intervals) flag(field, "capped")
    else intervals.push(interval)
  }
  const addTimed = (fields, start, end, field) => {
    if (start === null || end === null || end < start) flag(field, "source_unreadable")
    else pushInterval({ ...fields, start, end }, field)
  }

  // The root interaction in progress: `{ id, start, lastEnd, open }`, where
  // `open` holds the root turn ids started but not yet ended.
  let interaction = null
  let lastTurnEnd = null
  let lostTurns = false
  let lostCalls = false
  const pendingTools = new Map()
  const lastFinished = new Map()
  const pendingPermissions = new Map()
  const pendingSubagents = new Map()
  const subagentByCall = new Map()
  const agents = [{ n: 0, parent: null, model: "unknown" }]
  let retryStart = null
  let compactionStart
  let shutdown = null
  const skillPlugins = []

  const toolCalls = new Map()
  const toolFailures = new Map()
  let toolRetries = 0
  let apiRetries = 0
  let compactions = 0

  const deskToolCalls = []
  const fileWrites = []
  const shellGitCommits = []
  // The PRs a successful `gh pr create` printed, with the worker and the result's time.
  const createdPrs = []
  const spawnTasks = []
  const spawns = []
  const focusCalls = []
  let sessionCwd = null

  const agentOf = (parentCall) => (parentCall === null ? 0 : subagentByCall.get(parentCall) ?? 0)

  // The human turns, from character counts only. `stopAt` is the last root turn end with no root turn started since: the agent's stop.
  const humans = createHumanTurns()
  let stopAt = null
  let stopInteraction = null
  // A prompt that follows a stop waits here for the next root turn start: if that turn continues the interaction the stop closed, the prompt came between two iterations and the agent had not stopped. Anything else (a turn of a new interaction, or no turn start before another event) is read as a stop.
  let held = null
  // The stop facts of the next human wait: whether the operator aborted the root since its last turn started, and whether the root's last
  // reply text ended in a question mark (`null` with no reply text since the last human prompt). Copilot records no background-agent count.
  let aborted = false
  let replyAsks = null
  // The end an error gives the root's turn (`rate_limit` or `api_error`) when the root has not recovered from it: no turn start or reply since (a retry that succeeds replies).
  let errorEnd = null

  function settlePrompt(stopped) {
    if (held === null) return
    if (stopped) humans.agentStopped(held.stopAt)
    humans.prompt(held.at, held.chars)
    held = null
  }

  function recordHumanTurn(data, at) {
    settlePrompt(true)
    const chars = textLength(data.content)
    if (at === null || chars === null) {
      flag("human_turns", "source_unreadable")
      return
    }
    if (stopAt === null) humans.prompt(at, chars)
    else held = { at, chars, stopAt, stopId: stopInteraction }
    stopAt = null
  }

  function closeInteraction() {
    if (interaction.open.size > 0) lostTurns = true
    if (interaction.lastEnd !== null) {
      addTimed({ kind: "turn", agent: 0 }, interaction.start, interaction.lastEnd, "turns")
      lastTurnEnd = interaction.lastEnd
    }
    interaction = null
  }

  function endSubagent(data, at) {
    const toolCallId = stringOrNull(data.toolCallId)
    const pending = toolCallId === null ? undefined : pendingSubagents.get(toolCallId)
    if (pending === undefined) return
    pendingSubagents.delete(toolCallId)
    addTimed({ kind: "subagent", agent: pending.agent }, pending.start, at, "tool_durations")
    // The brief, if any, is timed by the spawning call's span.
    if (pending.spawn !== null && pending.start !== null && at !== null) Object.assign(pending.spawn, { start: pending.start, end: at })
  }

  function openRetry(data, at) {
    if (retryStart === null && isRetryableFailure(data)) retryStart = at
  }

  // A root error or failed model call. Only the status code and the error type's code are read; the message is not.
  function noteFailure(data, at, root) {
    openRetry(data, at)
    if (root) errorEnd = data.statusCode === 429 || RATE_LIMIT_TYPES.has(data.errorType) ? "rate_limit" : "api_error"
  }

  // Where the session's short commit SHAs are resolved.
  let gitRoot = null
  // The model the session was asked to start with, compared with the resolved root model at the end.
  let selectedModel = null

  const handlers = {
    "session.start"(data, at) {
      sessionCwd = contextCwd(data)
      gitRoot = contextGitRoot(data)
      if (hostVersion === null && at !== null && typeof data.copilotVersion === "string" && PATTERNS.semver.test(data.copilotVersion)) {
        hostVersion = data.copilotVersion
      }
      // The model the session was started with; the resolved root model comes from usage at the end.
      if (selectedModel === null && isValidModel(data.selectedModel)) selectedModel = data.selectedModel
    },
    "session.resume"(data) {
      sessionCwd = contextCwd(data)
      if (interaction !== null) closeInteraction()
      if (pendingTools.size + pendingSubagents.size > 0) lostCalls = true
      pendingTools.clear()
      pendingSubagents.clear()
      pendingPermissions.clear()
      lastTurnEnd = null
      aborted = false
      errorEnd = null
      retryStart = null
      compactionStart = undefined
      if (shutdown !== null) shutdown.stale = true
    },
    "session.shutdown"(data) {
      shutdown = { models: isObject(data.modelMetrics) ? parseModelMetrics(data.modelMetrics, flag) : [], stale: false }
      if (!isObject(data.modelMetrics)) flag("tokens", "source_unreadable")
    },
    "assistant.turn_start"(data, at, root) {
      if (shutdown !== null) shutdown.stale = true
      const turnId = stringOrNull(data.turnId)
      if (!root || turnId === null) return
      // A prompt logged right after a turn end is settled by this turn: one that continues the interaction the turn end closed means the agent had not stopped.
      settlePrompt(!(held !== null && held.stopId !== null && held.stopId === (stringOrNull(data.interactionId) ?? `turn:${turnId}`)))
      // The agent is working again, so an earlier turn end was not its stop, and an earlier abort did not end this turn.
      stopAt = null
      aborted = false
      errorEnd = null
      const id = stringOrNull(data.interactionId) ?? `turn:${turnId}`
      if (interaction !== null && interaction.id !== id) closeInteraction()
      if (interaction === null) {
        interaction = { id, start: at, lastEnd: null, open: new Set() }
        lastTurnEnd = null
      }
      interaction.open.add(turnId)
    },
    "assistant.turn_end"(data, at, root) {
      if (root) settlePrompt(true)
      if (root && at !== null) {
        stopAt = at
        stopInteraction = interaction === null ? null : interaction.id
      }
      const turnId = stringOrNull(data.turnId)
      if (!root || interaction === null || !interaction.open.has(turnId)) return
      interaction.open.delete(turnId)
      interaction.lastEnd = at
      retryStart = null
    },
    "assistant.message"(data, at, root) {
      if (!root) return
      settlePrompt(true)
      // The root replied after an error, so the error did not end its turn.
      errorEnd = null
      // A message that only asks for tools may carry no `content` key: it has no text, which is not a lost value.
      const toolOnly = data.content === undefined && Array.isArray(data.toolRequests) && data.toolRequests.length > 0
      const chars = toolOnly ? 0 : textLength(data.content)
      if (chars === null) flag("human_turns", "source_unreadable")
      else humans.addReply(chars)
      // Only the last character is looked at; the text is not kept.
      if (typeof data.content === "string" && data.content.trim().length > 0) replyAsks = data.content.trimEnd().endsWith("?")
    },
    abort(data, at, root) {
      if (root) aborted = true
    },
    "user.message"(data, at, root) {
      if (!isHumanPrompt(data, root)) return
      recordHumanTurn(data, at)
      if (interaction !== null && interaction.open.size === 0) closeInteraction()
      const stop = { end: aborted ? "interrupted" : errorEnd ?? "end_turn", asks: replyAsks, pending_agents: null }
      if (interaction === null && lastTurnEnd !== null) addTimed({ kind: "human_wait", agent: 0, stop }, lastTurnEnd, at, "human_waits")
      lastTurnEnd = null
      aborted = false
      errorEnd = null
      replyAsks = null
    },
    "tool.execution_start"(data, at) {
      const toolCallId = stringOrNull(data.toolCallId)
      if (toolCallId === null) return
      const name = stringOrNull(data.toolName)
      const kind = toolKind({ host: HOST, name })
      const parentCall = stringOrNull(data.parentToolCallId)
      const agent = agentOf(parentCall)
      const previous = lastFinished.get(`${agent}:${kind}`)
      if (previous && previous.outcome !== "ok" && !previous.retried && at !== null && previous.end !== null && at > previous.end) {
        toolRetries += 1
        previous.retried = true
      }
      pendingTools.set(toolCallId, {
        kind,
        start: at,
        agent,
        parentCall,
        spawns: name === "task",
        // The prompt is matched here and dropped; only a validated pair is kept.
        spawnTask: name === "task" && isObject(data.arguments) ? parseDeskTaskLine(data.arguments.prompt) : null,
        desk: deskCallOf(name, data.arguments, at),
        focus: focusOf(name, data.arguments, at),
        writes: fileWritesOf(name, data.arguments, at),
        shell: shellOf(name, data.arguments, sessionCwd),
        prCreate: isPrCreate(name, data.arguments),
      })
    },
    "tool.execution_complete"(data, at) {
      const toolCallId = stringOrNull(data.toolCallId)
      const pending = toolCallId === null ? undefined : pendingTools.get(toolCallId)
      if (pending === undefined) return
      pendingTools.delete(toolCallId)
      const outcome = outcomeOf(data)
      increment(toolCalls, pending.kind)
      if (outcome !== "ok") increment(toolFailures, pending.kind)
      lastFinished.set(`${pending.agent}:${pending.kind}`, { end: at, outcome, retried: false })
      if (!pending.spawns && !subagentByCall.has(toolCallId)) {
        addTimed({ kind: "tool", agent: pending.agent, tool: pending.kind, outcome }, pending.start, at, "tool_durations")
      }
      const didIt = outcome === "ok" && !(pending.desk !== null && madeNoCard(data.result?.content))
      if (pending.desk !== null) deskToolCalls.push({ ...pending.desk, agent: pending.agent, ok: didIt })
      if (pending.focus !== null && didIt) focusCalls.push({ agent: pending.agent, ...pending.focus })
      if (pending.writes !== null && data.success === true) fileWrites.push(...pending.writes.map((write) => ({ ...write, agent: pending.agent })))
      // Only a recognised exit code of 0 counts: a failed `gh pr create` can still print an existing PR's URL. The result is matched for a PR URL and dropped.
      if (pending.prCreate && data.success === true && data.shellExecution?.exitCode === 0) {
        const ref = createdPrOf(data.result?.content)
        if (ref !== null) createdPrs.push({ ...ref, agent: pending.agent, created: true, at })
      }
      if (pending.shell !== null && pending.start !== null && at !== null && data.success === true && outcome === "ok") {
        for (const { cwd, paths } of pending.shell.commits) shellGitCommits.push({ start: pending.start, end: at, cwd, paths, agent: pending.agent })
        if (pending.shell.writes.length > 0) fileWrites.push(...pending.shell.writes.map((written) => ({ at: pending.start, path: written, agent: pending.agent })))
      }
    },
    "permission.requested"(data, at) {
      const requestId = stringOrNull(data.requestId)
      if (requestId !== null) pendingPermissions.set(requestId, at)
    },
    "permission.completed"(data, at) {
      const requestId = stringOrNull(data.requestId)
      if (requestId === null || !pendingPermissions.has(requestId)) return
      const start = pendingPermissions.get(requestId)
      pendingPermissions.delete(requestId)
      if (data.decisionSource !== "human_response") return
      const toolCallId = stringOrNull(data.toolCallId)
      const agent = toolCallId === null ? 0 : pendingTools.get(toolCallId)?.agent ?? 0
      addTimed({ kind: "permission_wait", agent }, start, at, "permission_waits")
    },
    "subagent.started"(data, at) {
      const toolCallId = stringOrNull(data.toolCallId)
      if (toolCallId === null || subagentByCall.has(toolCallId)) return
      if (agents.length >= LIMITS.agents) {
        flag("turns", "capped")
        return
      }
      let model = "unknown"
      if (isValidModel(data.model)) model = data.model
      else if (data.model !== undefined) flag("models", "source_unreadable")
      const parent = agentOf(pendingTools.get(toolCallId)?.parentCall ?? null)
      const n = agents.length
      // Only `agentName` is read, and only when it passes the local pattern; the display name and description never are.
      const agent = { n, parent, model }
      if (typeof data.agentName === "string" && PATTERNS.agentType.test(data.agentName)) agent.agent_type = data.agentName
      withRequestedModel(agent, data.model)
      agents.push(agent)
      subagentByCall.set(toolCallId, n)
      const task = pendingTools.get(toolCallId)?.spawnTask ?? null
      const spawn = task === null ? null : { agent: n, track: task.track, slug: task.slug }
      if (spawn !== null) spawnTasks.push(spawn)
      spawns.push({ agent: n, parent, at, task })
      pendingSubagents.set(toolCallId, { start: at, agent: parent, spawn })
    },
    "subagent.completed": endSubagent,
    "subagent.failed": endSubagent,
    "session.error": noteFailure,
    "session.compaction_start"(data, at) {
      compactionStart = at
    },
    "session.compaction_complete"(data, at) {
      if (data.success !== false) {
        compactions += 1
        if (compactionStart !== undefined) addTimed({ kind: "compaction", agent: 0 }, compactionStart, at, "turns")
      }
      compactionStart = undefined
    },
    "skill.invoked"(data) {
      if (data.pluginName === undefined && data.pluginVersion === undefined) return
      const { pluginName: name, pluginVersion: version } = data
      if (typeof name === "string" && PATTERNS.pluginName.test(name) && typeof version === "string" && PATTERNS.semver.test(version)) {
        if (!skillPlugins.some((plugin) => plugin.name === name && plugin.version === version)) skillPlugins.push({ name, version })
      } else {
        flag("plugins", "source_unreadable")
      }
    },
  }

  for (const type of CALL_FAILURE) handlers[type] = noteFailure
  for (const type of TURN_RETRY) {
    handlers[type] = (data, at) => {
      apiRetries += 1
      if (retryStart !== null) addTimed({ kind: "api_retry", agent: 0 }, retryStart, at, "api_retries")
      retryStart = null
    }
  }

  return {
    push(event) {
      const at = normalizeTimestamp(event.timestamp)
      if (at !== null) {
        // Normalized timestamps share one fixed-width UTC shape, so string
        // order is time order.
        if (earliest === null || at < earliest) earliest = at
        if (latest === null || at > latest) latest = at
      }
      const handler = Object.hasOwn(handlers, event.type) ? handlers[event.type] : undefined
      if (handler !== undefined) {
        const root = event.agentId === undefined || event.agentId === null
        handler(isObject(event.data) ? event.data : {}, at, root)
      }
    },
    finish() {
      if (interaction !== null) closeInteraction()
      settlePrompt(true)
      const humanFlags = []
      const humanTurns = humans.finish(humanFlags)
      for (const { field, reason } of humanFlags) flag(field, reason)
      return {
        humanTurns,
        flags,
        gitRoot,
        selectedModel,
        hostVersion,
        earliest,
        latest,
        intervals,
        agents,
        shutdown,
        skillPlugins,
        toolCalls,
        toolFailures,
        toolRetries,
        apiRetries,
        compactions,
        deskToolCalls,
        fileWrites,
        shellGitCommits,
        createdPrs,
        spawnTasks,
        spawns,
        focusCalls,
        unfinishedCalls: lostCalls || pendingTools.size + pendingSubagents.size > 0,
        openTurns: lostTurns,
      }
    },
  }
}

function parseModelMetrics(metrics, flag) {
  const models = []
  for (const [id, metric] of Object.entries(metrics)) {
    if (!isValidModel(id)) {
      flag("models", "source_unreadable")
      continue
    }
    const requests = isObject(metric) && isObject(metric.requests) ? metric.requests.count : undefined
    const usage = isObject(metric) && isObject(metric.usage) ? metric.usage : {}
    const requestCount = countOrNull(requests)
    if (requestCount === null) flag("requests", usageAbsent(requests) ? "field_absent" : "source_unreadable")
    models.push({
      id,
      requests: requestCount,
      tokens: {
        input: countOrNull(usage.inputTokens),
        output: countOrNull(usage.outputTokens),
        cache_read: countOrNull(usage.cacheReadTokens),
        cache_write: countOrNull(usage.cacheWriteTokens),
        reasoning: countOrNull(usage.reasoningTokens),
      },
    })
  }
  return models
}

async function streamEvents(file, onEvent) {
  let lastLineFailed = false
  let earlierFailure = false
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity })
  for await (const raw of lines) {
    if (raw.trim().length === 0) continue
    if (lastLineFailed) earlierFailure = true
    lastLineFailed = false
    let event
    try {
      event = JSON.parse(raw)
    } catch {
      lastLineFailed = true
      continue
    }
    if (isObject(event)) onEvent(event)
  }
  return { truncated: lastLineFailed, earlierFailure }
}

// ---------------------------------------------------------------------------
// The session database.
// ---------------------------------------------------------------------------

function usageFromDatabase(sessionId, env, flag) {
  const result = readSessionRows({ sessionId, env })
  if (result.status === "unreadable") flag("tokens", "source_unreadable")
  const byModel = new Map()
  for (const row of result.rows) {
    const normalized = normalizeRow(row)
    if (normalized.malformed !== undefined) {
      flag("tokens", "source_unreadable")
      continue
    }
    const fact = normalized.fact
    if (!isValidModel(fact.model)) {
      flag("models", "source_unreadable")
      continue
    }
    if (!byModel.has(fact.model)) {
      byModel.set(fact.model, { id: fact.model, requests: 0, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 } })
    }
    const entry = byModel.get(fact.model)
    entry.requests += 1
    entry.tokens.input = addNullable(entry.tokens.input, fact.input_tokens)
    entry.tokens.output = addNullable(entry.tokens.output, fact.output_tokens)
    entry.tokens.cache_read = addNullable(entry.tokens.cache_read, fact.cache_read_tokens)
    entry.tokens.cache_write = addNullable(entry.tokens.cache_write, fact.cache_write_tokens)
    entry.tokens.reasoning = addNullable(entry.tokens.reasoning, fact.reasoning_tokens)
  }
  return [...byModel.values()]
}

// When the session recorded each commit row, as milliseconds from `startedAt`, keyed by the row's value, when it falls inside the
// session (`startedAt` to `derivedThrough`). A row without a readable time, or outside the session, gives none; so does a store that cannot say.
function commitTimes({ sessionId, env, startedAt, derivedThrough }) {
  const times = new Map()
  const startMs = Date.parse(startedAt)
  const endMs = Date.parse(derivedThrough)
  for (const { ref_value: value, created_at: createdAt } of readSessionCommitTimes({ sessionId, env }).rows) {
    const at = normalizeTimestamp(createdAt)
    // An unreadable time is NaN, which no comparison admits.
    const ms = at === null ? Number.NaN : Date.parse(at)
    if (!(ms >= startMs && ms <= endMs)) continue
    // The store keeps one row per session, kind and value, so each value has one time here.
    times.set(value, ms - startMs)
  }
  return times
}

function refsFromDatabase({ sessionId, env, flag, gitRoot, resolveCommits, startedAt, derivedThrough }) {
  const result = readSessionRefs({ sessionId, env })
  if (result.status === "missing") flag("commits", "log_missing")
  if (result.status === "unreadable") flag("commits", "source_unreadable")
  const record = result.status === "ok" ? readSessionRecord({ sessionId, env }) : { repository: null, cwd: null }
  const repository = record.repository !== null && PATTERNS.prRepo.test(record.repository) ? record.repository : null
  const prs = new Map()
  const commitValues = []
  const unresolved = { prs: 0, commits: 0 }
  for (const { ref_type: type, ref_value: value } of result.rows) {
    if (type === "pr") {
      const ref = prRefOf(value, repository)
      if (ref === undefined) unresolved.prs += 1
      else if (ref !== null) prs.set(`${ref.repo}#${ref.number}`, ref)
    } else if (type === "commit" && typeof value === "string" && SHORT_SHA.test(value)) {
      commitValues.push(value)
    }
  }

  const lookup = commitValues.length === 0 ? { origin: null, fulls: [] } : resolveCommits({ gitRoot, cwd: record.cwd, shas: commitValues })
  const labeled = repository !== null && lookup.origin === `https://github.com/${repository.toLowerCase()}`
  const commits = new Map() // full SHA -> repository or null
  commitValues.forEach((value, index) => {
    const found = lookup.fulls[index]
    if (typeof found === "string" && COMMIT.test(found)) commits.set(found.toLowerCase(), labeled ? repository : null)
    else if (!COMMIT.test(value)) unresolved.commits += 1
    else if (!commits.has(value.toLowerCase())) commits.set(value.toLowerCase(), null)
  })
  const sortedCommits = [...commits.keys()].sort()
  if (sortedCommits.length > LIMITS.commits) flag("commits", "capped")
  // Each kept commit's time: the earliest of the rows that name it, by their full SHA or the short value that resolved to it.
  const times = commitValues.length === 0 ? new Map() : commitTimes({ sessionId, env, startedAt, derivedThrough })
  const timeOf = new Map()
  commitValues.forEach((value, index) => {
    const found = lookup.fulls[index]
    const sha = (typeof found === "string" && COMMIT.test(found) ? found : value).toLowerCase()
    const at = times.get(value)
    if (at !== undefined && (!timeOf.has(sha) || at < timeOf.get(sha))) timeOf.set(sha, at)
  })
  return {
    // The store records which PRs a session named, never which it created; `withCreatedPrs` marks the ones the session's own calls created.
    prs: [...prs.values()].sort(comparePrRefs).map((ref) => ({ ...ref, created: false })),
    commits: sortedCommits.slice(0, LIMITS.commits).map((sha) => ({ repo: commits.get(sha), sha, ...(timeOf.has(sha) ? { at_ms: timeOf.get(sha) } : {}) })),
    unresolved,
  }
}

// The store's PRs with the ones the session created: a created PR replaces the store's row for it, and one the store does not name is added.
function withCreatedPrs(named, created) {
  const createdKeys = new Set(created.map((ref) => `${ref.repo}#${ref.number}`))
  return [...named.filter((ref) => !createdKeys.has(`${ref.repo}#${ref.number}`)), ...created].sort(comparePrRefs).slice(0, LIMITS.prs)
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

// A skill-invoked plugin takes its install source from a marker plugin of the same name; the event itself names no source.
function mergePlugins(input, skillPlugins, flag) {
  const merged = []
  const seen = new Set()
  const sourceOf = new Map()
  const add = (plugin, source) => {
    const key = `${plugin.name}@${plugin.version}`
    if (seen.has(key)) return
    seen.add(key)
    merged.push({ name: plugin.name, version: plugin.version, source })
  }
  for (const plugin of Array.isArray(input) ? input : []) {
    if (isObject(plugin) && typeof plugin.name === "string" && PATTERNS.pluginName.test(plugin.name) && typeof plugin.version === "string" && PATTERNS.semver.test(plugin.version) && validPluginSource(plugin)) {
      const source = plugin.source ?? null
      if (!sourceOf.has(plugin.name)) sourceOf.set(plugin.name, source)
      add(plugin, source)
    } else {
      flag("plugins", "source_unreadable")
    }
  }
  for (const plugin of skillPlugins) add(plugin, sourceOf.get(plugin.name) ?? null)
  if (merged.length > LIMITS.plugins) flag("plugins", "capped")
  return merged.slice(0, LIMITS.plugins)
}

function rootModel(models) {
  let best = null
  for (const model of models) {
    if (best === null || (model.requests ?? 0) > (best.requests ?? 0)) best = model
  }
  return best === null ? "unknown" : best.id
}

function selectUsage({ shutdown, sessionId, env, flags, flag, openOrTruncated }) {
  if (shutdown !== null && !shutdown.stale) return shutdown.models
  const fromDatabase = usageFromDatabase(sessionId, env, flag)
  if (fromDatabase.length > 0) return fromDatabase
  if (shutdown !== null) {
    flag("tokens", openOrTruncated)
    return shutdown.models
  }
  if (!flags.has("tokens|source_unreadable")) flag("tokens", "session_open")
  return []
}

/**
 * `deriveCopilotSession({ sessionId, copilotHome, plugins, endReason,
 * entrypoint, resolveCommits })`. `resolveCommits({ gitRoot, cwd, shas }) ->
 * { origin, fulls }` defaults to `createCommitResolver()`; tests inject a
 * fake.
 */
export async function deriveCopilotSession({ sessionId, copilotHome, plugins, endReason, entrypoint = "cli", resolveCommits = createCommitResolver() }) {
  if (typeof sessionId !== "string" || !PATTERNS.sessionId.test(sessionId)) {
    return { facts: null, events: null, reason: "source_unreadable" }
  }
  const home = copilotHome ?? process.env.COPILOT_HOME ?? path.join(os.homedir(), ".copilot")
  const env = { COPILOT_HOME: home }
  const eventsPath = path.join(home, "session-state", sessionId, "events.jsonl")
  if (!existsSync(eventsPath)) return { facts: null, events: null, reason: "log_missing" }

  const fold = createSessionFold()
  let read
  try {
    read = await streamEvents(eventsPath, (event) => fold.push(event))
  } catch {
    return { facts: null, events: null, reason: "source_unreadable" }
  }
  const state = fold.finish()
  if (state.hostVersion === null) return { facts: null, events: null, reason: "source_unreadable" }

  const flag = (field, reason) => state.flags.set(`${field}|${reason}`, { field, reason })
  const safeEndReason = ENUMS.endReason.includes(endReason) ? endReason : null
  const openOrTruncated = safeEndReason === null ? "session_open" : "log_truncated"

  let models = selectUsage({ shutdown: state.shutdown, sessionId, env, flags: state.flags, flag, openOrTruncated })
  models.sort(compareModels)
  if (models.length > LIMITS.models) flag("models", "capped")
  models = models.slice(0, LIMITS.models)
  const emptyUsage = [...state.flags.values()]
  flagEmptyUsage(emptyUsage, models)
  for (const { field, reason } of emptyUsage) flag(field, reason)
  state.agents[0].model = rootModel(models)
  withRequestedModel(state.agents[0], state.selectedModel)

  if (safeEndReason === null) flag("ended_at", "session_open")
  if (read.truncated) flag("turns", "log_truncated")
  if (read.earlierFailure) flag("turns", "source_unreadable")
  // A line that could not be read may have been a prompt, so the list is a lower bound.
  if (read.truncated) flag("human_turns", "log_truncated")
  if (read.earlierFailure) flag("human_turns", "source_unreadable")
  if (state.unfinishedCalls) flag("tool_durations", openOrTruncated)
  if (state.openTurns) flag("turns", openOrTruncated)

  const refs = refsFromDatabase({ sessionId, env, flag, gitRoot: state.gitRoot, resolveCommits, startedAt: state.earliest, derivedThrough: state.latest })
  const prs = withCreatedPrs(refs.prs, dedupePrRefs(state.createdPrs, { startedAt: state.earliest, derivedThrough: state.latest }))
  const mergedPlugins = mergePlugins(plugins, state.skillPlugins, flag)
  flag("ci_runs", "not_collected_in_slice_1")
  const sessionEntrypoint = entrypoint === "launcher" ? "launcher" : "cli"
  for (const { field, reason } of hostFlagsFor(HOST, { entrypoint: sessionEntrypoint })) flag(field, reason)

  const facts = {
    schema: LOCAL_SCHEMA,
    session: {
      host: HOST,
      id: sessionId,
      host_version: state.hostVersion,
      entrypoint: sessionEntrypoint,
      started_at: state.earliest,
      ended_at: safeEndReason === null ? null : state.latest,
      end_reason: safeEndReason,
      derived_through: state.latest,
    },
    plugins: mergedPlugins,
    models,
    agents: state.agents,
    intervals: state.intervals.sort(compareByStart),
    counts: {
      tool_calls: Object.fromEntries(state.toolCalls),
      tool_failures: Object.fromEntries(state.toolFailures),
      tool_retries: state.toolRetries,
      api_retries: state.apiRetries,
      compactions: state.compactions,
    },
    refs: { prs, commits: refs.commits, unresolved: refs.unresolved },
    human_turns: state.humanTurns,
    jobs: [],
    unavailable: unavailableList(state.flags),
  }

  const events = {
    deskToolCalls: state.deskToolCalls,
    fileWrites: state.fileWrites,
    commitShas: refs.commits.map((commit) => commit.sha),
    shellGitCommits: state.shellGitCommits,
    nativeCommitShas: refs.commits.map((commit) => ({ sha: commit.sha, agent: 0 })),
    spawnTasks: state.spawnTasks,
    focusCalls: state.focusCalls,
    spawns: state.spawns,
    prRefs: [],
  }

  return { facts, events }
}
