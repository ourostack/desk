// Claude Code deriver: turns one session's native JSONL transcript into a
// local facts object (`desk.factory.local/1`; `jobs: []`, filled in by
// `binding.js`) plus in-memory binding events for M3-4 to match against Desk
// tool calls, file writes and commits.
//
// Nothing here ever copies transcript text, prompt text, tool input or tool
// output into the returned `facts`: every fact is a count, a duration, an
// enum bucket (`toolKind`) or a pattern-shaped id, and every such value is
// checked against its schema pattern (or the shared enums) before it is
// used — a value that fails is dropped, with a matching `unavailable` entry
// where one exists, rather than ever producing facts that fail
// `validateLocalFacts`. The richer per-call detail (Desk tool track/slug, file
// paths, commit SHAs) only ever reaches `events`, which is kept in memory by
// the caller and never written to disk.
//
// True single pass, small state: each transcript (root or subagent) is read
// once via `readline` and each parsed line is handed to a per-agent
// processor that folds it into a handful of small Maps/scalars, then lets it
// go — nothing keeps the full parsed-line array, a raw tool-output string or
// a prompt around after the line that carried it has been processed. A
// session's total memory footprint tracks the number of turns/tool
// calls/messages, never the size of its transcript.
//
// Every line shape is treated as untrusted: an unexpected `content` type, a
// missing `message`, a non-GitHub PR URL, a subagent with no readable
// `.meta.json` are all skipped or defaulted rather than thrown — one odd
// line must never cost the whole session's facts. Unrecognized line types
// (`attachment`, `last-prompt`, `queue-operation`, `custom-title`,
// `agent-setting`, `cost-state`, and anything else this file doesn't name)
// are silently skipped.
//
// Semantic choices recorded here for M3-3 (the Copilot deriver) to match:
//   - `tool_failures` counts every outcome other than `ok` (not just `error`).
//   - An `Agent`/`Task` call counts in `counts.tool_calls.agent` (and
//     `tool_failures.agent` if it didn't end `ok`) the same as any other
//     tool call; its *interval* is always `kind: "subagent"`, never
//     `kind: "tool"`. (`SendMessage` is also in the `agent` bucket, but it
//     resumes an existing subagent rather than spawning one, so it stays a
//     `tool` interval.)
//   - A retry is a later call of the same kind that starts after a failed
//     (non-`ok`) same-kind call ended — not necessarily the very next call
//     issued. It is decided when the later call starts, against the most
//     recent same-kind call finished by then, and each failure is retried
//     at most once (two parallel calls after one failure count one retry).
//   - A tool_use with no paired tool_result, or whose use or result line
//     has no readable timestamp, produces no interval and no count. If any
//     such call exists anywhere in the session, `unavailable` gains
//     `{tool_durations, session_open}` when `endReason` is `null`, else
//     `{tool_durations, log_truncated}`.
//   - `human_wait` is emitted for agent 0 only: a subagent's next prompt
//     (a `SendMessage` resume) waits on the parent, not on a human.
//   - Every `human_wait` carries `stop: { end, asks, pending_agents }`
//     (published facts /4): `end` from the turn's last root reply
//     (`STOP_REASON_END`), `rate_limit` or `api_error` when the turn ended on
//     an API error, `interrupted` for the wait the interrupt marker ends and
//     the one after it while the agent did nothing, else `not_recorded`;
//     `asks` whether the last reply text ended in "?" (`null` with no text);
//     `pending_agents` from the turn's `system/turn_duration` line (`null`
//     with none). A root `AskUserQuestion` or `ExitPlanMode` call that got
//     its result is also a `human_wait` over the call (`ask_question`,
//     `ask_plan`). Only a reply's last character is read; no text and no
//     tool name reaches the facts.
//   - `refs.prs[].created` is true only for a `gitOperation.pr` with action
//     `created`; a `pr-link` line never makes it true (`derive-common.js`).
//   - `started_at`/`derived_through` are the earliest/latest valid root
//     timestamps (the first/last line in a well-ordered transcript). An
//     interval whose end is before its start (clock skew between lines) is
//     dropped with `{<field>, source_unreadable}`. Every capped array is
//     trimmed to its schema limit rather than failing validation: over-cap
//     intervals, models, agents or plugins add `{<field>, capped}`
//     (`log_truncated` is kept for a log that ends mid-record); over-cap PR
//     refs (no `unavailable` field exists for them) are dropped, and invalid
//     plugin entries are dropped with `{plugins, source_unreadable}`.
//   - A transcript whose file name is not a session UUID, or with no root
//     line carrying both a valid timestamp and a valid `version`, yields
//     `{ facts: null, events: null, reason: "source_unreadable" }`.
//   - `session.id` is the transcript's file name, which is what hooks and
//     the session marker identify; lines copied into a resumed session can
//     carry an older `sessionId`.
//   - `events.fileWrites` holds `Write`/`Edit`/`MultiEdit` `file_path` and
//     `NotebookEdit` `notebook_path` only when the paired result was `ok`,
//     plus every `file-history-delta.trackingPath`.
//   - `events.shellGitCommits` holds `{ start, end, cwd }` for each
//     successful `Bash` call whose command runs `git … commit`
//     (`./shell-git.js`), from the `tool_use` time to its paired
//     `tool_result` time. Successful means the result is `ok` (not
//     `is_error`, interrupted or timed out) and does not start with a
//     non-zero `Exit code`; a failed or no-op commit ("nothing to commit"
//     exits 1) gives no event. `cwd` is the line's `cwd`, moved by a `-C` or
//     an earlier `cd` in the same command, or `null` when unknown. The
//     command and the result text are matched in memory and never kept: only
//     the directory is. A call with no readable time or no paired result
//     gives no event. M3-4 matches the desk's own commit reflog entries to
//     these by time, because `git commit -q` prints no hash.
//   - `events.nativeCommitShas` is always `[]`: Claude Code records no
//     commit refs of its own. `events.commitShas` (40-hex tokens in Bash
//     output) is kept for reference only; binding never uses it, since a
//     `git log` would put other sessions' commits there.
//   - Local facts carry no contributor: the published form has no who, and
//     nothing local needs one.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files.

import { createReadStream, existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import * as os from "node:os"
import { createInterface } from "node:readline"
import * as path from "node:path"

import { hostFlagsFor } from "./host-flags.js"
import { toolKind } from "./tool-kinds.js"
import { addNullable, addUnavailable, applyLimits, createHumanTurns, dedupePrRefs, declaredFocus, deskCallStatus, deskSavePaths, flagEmptyUsage, madeNoCard, sanitizePlugins, shellBinding, usageAbsent, usageOrNull, withRequestedModel } from "./derive-common.js"
import { ENUMS, LIMITS, LOCAL_SCHEMA, PATTERNS } from "./schema.js"
import { parseDeskTaskLine } from "./desk-task-line.js"
import { normalizeTimestamp } from "./time.js"

const HOST = "claude-code"
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"])
const SUBAGENT_SPAWN_TOOLS = new Set(["Agent", "Task"])
const DESK_CALL_PATTERN = /^mcp__.*desk.*__(task_create|task_update|task_archive|task_focus|desk_save|task_signoff)$/u
const COMMIT_SHA_PATTERN = /\b[0-9a-f]{40}\b/gu
const PR_URL_PATTERN = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/pull\/\d+/u
const SYNTHETIC_MODEL = "<synthetic>"
// The ask tools: an open call waits on the operator, so it is also a human wait (`stop.end` names which). The tool's name never leaves this file.
const ASK_TOOL_END = new Map([["AskUserQuestion", "ask_question"], ["ExitPlanMode", "ask_plan"]])
// How a root reply's `stop_reason` ends the agent's turn (`stop.end`). A stop sequence is a normal end; any other reason (`tool_use`, a
// thinking line's `null`, a reason this file does not know) says the turn did not end on its own reply, so the end is `not_recorded`.
const STOP_REASON_END = new Map([["end_turn", "end_turn"], ["stop_sequence", "end_turn"], ["max_tokens", "max_tokens"], ["refusal", "refusal"]])

// ---------------------------------------------------------------------------
// Small, defensive helpers. None of these ever throw on an unexpected shape.
// ---------------------------------------------------------------------------

// A usage field the log leaves out or carries as no safe non-negative integer is unknown (`null`), never 0. `usageGap` tells the two apart.
function usageGap(value) {
  return usageAbsent(value) ? "absent" : "malformed"
}

// The larger of two counts; an unknown one yields to a readable one, so a malformed repeat of a message never erases a good value.
function maxReadable(a, b) {
  if (a === null) return b
  return b === null ? a : Math.max(a, b)
}

function repoFromPrUrl(url) {
  // `RegExp.exec` coerces a non-string argument via `ToString` rather than
  // throwing, so a missing or malformed `url` safely yields no match.
  const match = PR_URL_PATTERN.exec(url)
  return match ? match[1] : null
}

function isValidPrRef(repo, number) {
  return typeof repo === "string" && PATTERNS.prRepo.test(repo) && Number.isInteger(number) && number > 0
}

function isValidModelId(model) {
  return typeof model === "string" && model !== SYNTHETIC_MODEL && PATTERNS.modelId.test(model)
}

function computeOutcome(resultBlock, toolUseResult) {
  if (toolUseResult?.interrupted) return "interrupted"
  if (toolUseResult?.timedOutAfterMs != null) return "timeout"
  if (resultBlock.is_error) return "error"
  return "ok"
}

// A Bash result whose text starts `Exit code <n>` with n > 0. The text is
// read here and dropped.
function exitedNonZero(resultBlock) {
  const content = resultBlock.content
  let text = typeof content === "string" ? content : ""
  if (Array.isArray(content)) text = content.find((block) => block?.type === "text")?.text ?? ""
  const match = /^Exit code (\d+)/u.exec(typeof text === "string" ? text : "")
  return match !== null && Number(match[1]) !== 0
}

function mapEntrypoint(raw) {
  if (raw === "claude-desktop") return "desktop"
  if (raw === "cli") return "cli"
  if (typeof raw === "string" && raw.startsWith("sdk")) return "sdk"
  return "unknown"
}

// A user line's `content` may be a string, an array of blocks, or (on a
// malformed line) anything else. Real Claude Code content arrays are mostly
// `tool_result` blocks, with a minority of `text` or `image`+`text` blocks.
function classifyUserContent(content) {
  if (typeof content === "string") return { hasTextOrImage: true, isAllToolResult: false }
  if (!Array.isArray(content) || content.length === 0) return { hasTextOrImage: false, isAllToolResult: false }
  let hasTextOrImage = false
  let isAllToolResult = true
  for (const block of content) {
    const type = block?.type
    if (type === "text" || type === "image") hasTextOrImage = true
    if (type !== "tool_result") isAllToolResult = false
  }
  return { hasTextOrImage, isAllToolResult }
}

function toolResultBlocksOf(line) {
  const content = line.message?.content
  return Array.isArray(content) ? content.filter((block) => block?.type === "tool_result") : []
}

// The text of a human prompt's content (a string, or its text blocks joined
// by newlines; `isHumanPromptLine` guarantees one of the two). Only ever
// handed to `parseDeskTaskLine`, never kept.
function promptText(content) {
  if (typeof content === "string") return content
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n")
}

// Whether a message's last text ends in a question mark (ignoring trailing white space), or `null` when it holds no text. Only the one
// character is looked at, and nothing is kept.
function endsInQuestion(content) {
  if (typeof content === "string") return content.trim().length > 0 ? content.trimEnd().endsWith("?") : null
  const blocks = Array.isArray(content) ? content : []
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const text = blocks[index]?.type === "text" ? blocks[index].text : undefined
    if (typeof text === "string" && text.trim().length > 0) return text.trimEnd().endsWith("?")
  }
  return null
}

// The number of text characters in a message's content: the whole string, or the text blocks (an image adds nothing). The text itself is never returned.
function textLength(content) {
  if (typeof content === "string") return content.length
  if (!Array.isArray(content)) return 0
  return content.reduce((sum, block) => sum + (block?.type === "text" && typeof block.text === "string" ? block.text.length : 0), 0)
}

function isToolResultLine(line) {
  return line.type === "user" && toolResultBlocksOf(line).length > 0
}

// A user line is a human prompt when: it isn't a hook/system/meta/compact
// injection; its `origin.kind`, if present, is "human"; it carries real
// content (text, image, or string); and it isn't made up only of tool
// results. Only ever called on a line already known to be `type: "user"`
// (from `handleUserLine`).
function isHumanPromptLine(line) {
  if (line.isMeta || line.isCompactSummary) return false
  if (line.promptSource === "system") return false
  const originKind = line.origin?.kind
  if (originKind !== undefined && originKind !== "human") return false
  const { hasTextOrImage, isAllToolResult } = classifyUserContent(line.message?.content)
  return hasTextOrImage && !isAllToolResult
}

// Child resumes are marked meta and are not human attention. Their native
// coordinator/completion inputs still delimit execution, unlike injections.
function isChildResumeLine(line) {
  if (line.isCompactSummary || line.promptSource === "system") return false
  if (line.origin?.kind !== "coordinator" && line.origin?.kind !== "task-notification") return false
  const { hasTextOrImage, isAllToolResult } = classifyUserContent(line.message?.content)
  return hasTextOrImage && !isAllToolResult
}

// A root line that starts a human turn: it passes `isHumanPromptLine` and carries every positive mark of a human prompt, `origin.kind` must be exactly "human": the interrupt marker and a headless prompt carry no origin and are not turns.
function isHumanTurnLine(line) {
  if (line.isSidechain === true || line.isMeta === true) return false
  if (Object.hasOwn(line, "scheduledTaskId") || Object.hasOwn(line, "scheduledFireId")) return false
  if (line.origin?.kind !== "human") return false
  if (Object.hasOwn(line, "turnOrigin") && line.turnOrigin !== "human") return false
  return isHumanPromptLine(line)
}

// The fixed host marker for an interrupted turn: a prefix test, so no text is kept.
const INTERRUPT_MARKER = "[Request interrupted by user"

function isInterruptMarker(content) {
  // Only called on a prompt-like line, whose content is a string or an array.
  const first = typeof content === "string" ? content : content.find((block) => block?.type === "text")?.text
  return typeof first === "string" && first.startsWith(INTERRUPT_MARKER)
}

// A prompt-like line that should have said who wrote it and did not: not the interrupt marker, and not a headless prompt (`promptSource: "sdk"`, which no human typed).
function isUnmarkedPrompt(line) {
  return !Object.hasOwn(line, "origin") && line.promptSource !== "sdk" && !isInterruptMarker(line.message?.content)
}

// ---------------------------------------------------------------------------
// Streaming. Blank/whitespace-only lines are skipped before parsing (never
// counted as a parse failure or as truncation); a line that fails
// `JSON.parse` is otherwise skipped and counted, and only a failure on the
// last non-blank line read is treated as truncation.
// ---------------------------------------------------------------------------

async function streamJsonlFile(filePath, onLine) {
  let parseFailures = 0
  let lastLineFailed = false
  const rl = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity })
  for await (const raw of rl) {
    if (raw.trim().length === 0) continue
    lastLineFailed = false
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parseFailures += 1
      lastLineFailed = true
      continue
    }
    if (parsed !== null && typeof parsed === "object") onLine(parsed)
    // `parsed` (and `raw`) fall out of scope here; nothing retains them.
  }
  return { parseFailures, truncated: lastLineFailed }
}

// A session with no `subagents` folder has no workers, which is no gap; a folder that cannot be read is one.
async function listSubagentFiles(transcriptPath) {
  const sessionDir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), "subagents")
  let entries
  try {
    entries = await readdir(sessionDir)
  } catch (error) {
    return { files: [], unreadable: error?.code !== "ENOENT" }
  }
  const files = entries
    .filter((name) => /^agent-.+\.jsonl$/u.test(name))
    .sort()
    .map((name) => ({
      jsonlPath: path.join(sessionDir, name),
      metaPath: path.join(sessionDir, name.replace(/\.jsonl$/u, ".meta.json")),
    }))
  return { files, unreadable: false }
}

async function readSubagentMeta(metaPath) {
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8"))
    return meta !== null && typeof meta === "object" ? meta : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Per-agent processor: folds one transcript's lines, one at a time, into
// small aggregate state. Used identically for the root transcript (agent 0)
// and every subagent transcript (agent 1, 2, ...).
// ---------------------------------------------------------------------------

function createAgentProcessor({ agentIndex }) {
  const usageById = new Map() // id -> { model, input, output, cache_read, cache_write }
  const modelCounts = new Map()
  const modelOrder = []
  const pendingCalls = new Map() // tool_use id -> { name, kind, start, isSubagentCall }
  const pendingDeskCalls = new Map()
  const pendingFileWrites = new Map() // tool_use id -> [{ at, path }]
  const pendingFocusCalls = new Map() // tool_use id -> { at, track, slug } | { at, clear }
  const pendingGitCommits = new Map() // tool_use id -> { start, commits: [{ cwd, paths }] }
  const lastFinishedByKind = new Map() // kind -> { end, outcome, retried }
  const issuedIds = new Set()
  const spawnTaskById = new Map() // spawn tool_use id -> { track, slug } from its prompt
  const spawnSpanById = new Map() // spawn tool_use id -> { start, end } of the spawning call
  const spawnStartById = new Map() // spawn tool_use id -> time of the spawning call, answered or not
  let firstPromptSeen = false
  let firstPromptTask = null
  // Human turns are the root agent's only: a subagent's prompt comes from its parent.
  const humanTurns = agentIndex === 0 ? createHumanTurns() : null
  let humanSeen = false
  let promptLikeSeen = false
  let originSeen = false
  let unmarkedSeen = false
  let humanTurnUndated = false
  // The stop facts of the root's current turn (`human_wait.stop`): how its last reply ended, whether its last text asked, whether its own
  // background agents were still running (from `turn_duration`), and whether the turn is the operator's interrupt with no work since.
  let stopEnd = null
  let stopAsks = null
  let stopPending = null
  let interruptRun = false

  const intervals = []
  const toolCallCounts = new Map()
  const toolFailureCounts = new Map()
  const prRefs = []
  const fileWrites = []
  const commitShas = new Set()
  const deskToolCalls = []
  const shellGitCommits = []
  const focusCalls = []
  let toolRetries = 0
  let apiRetries = 0
  let compactions = 0
  let pendingApiRetryStarts = []
  let hadUnresolvedCall = false
  let invalidModelSeen = false
  let tokensUnreadable = false

  let currentPromptStart = null
  let lastActivityTs = null
  let childStopped = false
  let turnBoundaryUndated = false

  let earliestTimestamp = null
  let latestTimestamp = null
  let hadUsableEnvelope = false
  let firstUsableVersion = null
  let firstEntrypointRaw

  function closePendingApiRetries(endTs) {
    if (pendingApiRetryStarts.length === 0) return
    if (endTs !== null) {
      for (const start of pendingApiRetryStarts) {
        intervals.push({ kind: "api_retry", agent: agentIndex, start, end: endTs })
      }
    }
    pendingApiRetryStarts = []
  }

  function finalizeToolResult(block, toolUseResult, ts) {
    const id = block.tool_use_id
    const pending = pendingCalls.get(id)
    if (!pending) return
    pendingCalls.delete(id)
    const deskCall = pendingDeskCalls.get(id)
    const writes = pendingFileWrites.get(id)
    const focus = pendingFocusCalls.get(id)
    const gitCommit = pendingGitCommits.get(id)
    pendingDeskCalls.delete(id)
    pendingFileWrites.delete(id)
    pendingFocusCalls.delete(id)
    pendingGitCommits.delete(id)
    if (ts === null) {
      // A result with no readable time: the call can't be measured, so it is
      // dropped like an unresolved one rather than given an invented end.
      hadUnresolvedCall = true
      return
    }
    const outcome = computeOutcome(block, toolUseResult)

    if (pending.isSubagentCall) {
      intervals.push({ kind: "subagent", agent: agentIndex, start: pending.start, end: ts })
      spawnSpanById.set(id, { start: pending.start, end: ts })
    } else {
      intervals.push({ kind: "tool", agent: agentIndex, tool: pending.kind, outcome, start: pending.start, end: ts })
    }
    // The operator answered an ask tool: the call's span is also a wait on them. Its text, and the question's, are not read.
    if (pending.ask !== undefined) intervals.push({ kind: "human_wait", agent: 0, start: pending.start, end: ts, stop: { end: pending.ask, asks: null, pending_agents: null } })
    toolCallCounts.set(pending.kind, (toolCallCounts.get(pending.kind) ?? 0) + 1)
    if (outcome !== "ok") toolFailureCounts.set(pending.kind, (toolFailureCounts.get(pending.kind) ?? 0) + 1)
    lastFinishedByKind.set(pending.kind, { end: ts, outcome, retried: false })

    const gitPr = toolUseResult?.gitOperation?.pr
    if (gitPr) {
      const repo = repoFromPrUrl(gitPr.url)
      if (repo !== null && isValidPrRef(repo, gitPr.number)) prRefs.push({ repo, number: gitPr.number, agent: agentIndex, created: gitPr.action === "created", at: ts })
    }

    if (pending.name === "Bash") {
      const text = `${toolUseResult?.stdout ?? ""}\n${toolUseResult?.stderr ?? ""}`
      for (const match of text.matchAll(COMMIT_SHA_PATTERN)) commitShas.add(match[0])
    }

    const didIt = outcome === "ok" && !(deskCall && madeNoCard(block.content))
    if (deskCall) deskToolCalls.push({ ...deskCall, agent: agentIndex, ok: didIt })
    if (focus && didIt) focusCalls.push({ agent: agentIndex, ...focus })
    if (writes && outcome === "ok") for (const write of writes) fileWrites.push({ ...write, agent: agentIndex })
    if (gitCommit && outcome === "ok" && !exitedNonZero(block)) {
      for (const { cwd, paths } of gitCommit.commits) shellGitCommits.push({ start: gitCommit.start, end: ts, cwd, paths, agent: agentIndex })
    }
  }

  function handleAssistantLine(line, ts) {
    // An assistant line is activity in its own right — a turn's end is "the
    // last assistant OR tool-result line before the next human prompt", not
    // only the tool-result side (a plain text reply with no tool call must
    // still extend the turn).
    if (ts !== null) lastActivityTs = ts

    const message = line.message
    if (!message) return

    if (agentIndex !== 0 && !line.isApiErrorMessage && message.model !== SYNTHETIC_MODEL) childStopped = STOP_REASON_END.has(message.stop_reason)

    if (line.isApiErrorMessage) {
      closePendingApiRetries(ts)
      const status = line.apiErrorStatus
      if (status === 429 || (typeof status === "number" && status >= 500)) {
        apiRetries += 1
        if (ts !== null) pendingApiRetryStarts.push(ts)
      }
    } else {
      closePendingApiRetries(ts)
    }

    const id = message.id
    const model = message.model
    if (id !== undefined && !line.isApiErrorMessage && model !== SYNTHETIC_MODEL) {
      const usage = message.usage ?? {}
      const raw = { input: usage.input_tokens, output: usage.output_tokens, cache_read: usage.cache_read_input_tokens, cache_write: usage.cache_creation_input_tokens }
      const fields = {}
      const gaps = {}
      for (const [key, value] of Object.entries(raw)) {
        fields[key] = usageOrNull(value)
        if (fields[key] === null) {
          gaps[key] = usageGap(value)
          if (gaps[key] === "malformed") tokensUnreadable = true
        }
      }
      if (!usageById.has(id)) {
        if (isValidModelId(model)) {
          usageById.set(id, { model, ...fields, gaps })
          if (!modelCounts.has(model)) modelOrder.push(model)
          modelCounts.set(model, (modelCounts.get(model) ?? 0) + 1)
        } else {
          invalidModelSeen = true
        }
      } else {
        const existing = usageById.get(id)
        for (const key of Object.keys(raw)) {
          existing[key] = maxReadable(existing[key], fields[key])
          if (existing[key] !== null) delete existing.gaps[key]
          else existing.gaps[key] = gaps[key] === "malformed" || existing.gaps[key] === "malformed" ? "malformed" : "absent"
        }
      }
    }

    if (agentIndex === 0 && line.isSidechain !== true) {
      if (line.isApiErrorMessage) stopEnd = line.apiErrorStatus === 429 || line.error === "rate_limit" ? "rate_limit" : "api_error"
      else if (message.model !== SYNTHETIC_MODEL) {
        stopEnd = STOP_REASON_END.get(message.stop_reason) ?? "not_recorded"
        const asks = endsInQuestion(message.content)
        if (asks !== null) stopAsks = asks
      }
    }

    // The reply's size only: the text is measured here and not kept.
    if (humanTurns !== null && humanSeen && line.isSidechain !== true && !line.isApiErrorMessage && message.model !== SYNTHETIC_MODEL) humanTurns.addReply(textLength(message.content))

    const content = Array.isArray(message.content) ? message.content : []
    for (const block of content) {
      if (!block || block.type !== "tool_use" || typeof block.id !== "string") continue
      const name = block.name
      // Recorded even without a readable time, so a subagent spawned here
      // still finds its parent.
      issuedIds.add(block.id)
      if (SUBAGENT_SPAWN_TOOLS.has(name)) {
        // The prompt is matched here and dropped; only a validated pair is kept.
        const task = parseDeskTaskLine(block.input?.prompt)
        if (task !== null) spawnTaskById.set(block.id, task)
        if (ts !== null) spawnStartById.set(block.id, ts)
      }
      if (ts === null) {
        // A call with no readable start can't be measured: dropped like an
        // unresolved one rather than given an invented start.
        hadUnresolvedCall = true
        continue
      }
      const kind = toolKind({ host: HOST, name })
      const isSubagentCall = SUBAGENT_SPAWN_TOOLS.has(name)
      const ask = agentIndex === 0 && line.isSidechain !== true ? ASK_TOOL_END.get(name) : undefined
      pendingCalls.set(block.id, { name, kind, start: ts, isSubagentCall, ask })
      const previous = lastFinishedByKind.get(kind)
      if (previous && previous.outcome !== "ok" && !previous.retried && ts > previous.end) {
        toolRetries += 1
        previous.retried = true
      }
      const input = block.input ?? {}
      if (FILE_WRITE_TOOLS.has(name)) {
        const filePath = name === "NotebookEdit" ? input.notebook_path : input.file_path
        if (typeof filePath === "string") pendingFileWrites.set(block.id, [{ at: ts, path: filePath }])
      }
      if (name === "Bash" && typeof input.command === "string") {
        // The command is matched here and dropped; only paths and directories are kept.
        const { commits, writes } = shellBinding({ command: input.command, cwd: line.cwd, home: os.homedir() })
        if (commits.length > 0) pendingGitCommits.set(block.id, { start: ts, commits })
        if (writes.length > 0) pendingFileWrites.set(block.id, writes.map((written) => ({ at: ts, path: written })))
      }
      const deskVerb = typeof name === "string" ? DESK_CALL_PATTERN.exec(name)?.[1] : undefined
      if (deskVerb === "desk_save") {
        const saved = deskSavePaths(input)
        if (saved.length > 0) pendingFileWrites.set(block.id, saved.map((savedPath) => ({ at: ts, path: savedPath })))
      } else if (deskVerb !== undefined) {
        const target = declaredFocus(deskVerb, input)
        if (target !== null) pendingFocusCalls.set(block.id, { at: ts, ...target })
        // `task_focus` itself is no task tool call; a `task_create` that focuses is both.
        if (deskVerb !== "task_focus") pendingDeskCalls.set(block.id, {
          at: ts,
          name,
          track: input.track,
          slug: input.slug,
          person: input.person ?? null,
          ...deskCallStatus(input),
        })
      }
    }
  }

  function handleUserLine(line, ts) {
    const childInput = agentIndex !== 0 && isChildResumeLine(line)
    // A delivered message is not evidence that an unfinished response or
    // pending tool stopped. Only a confirmed stopped child starts afresh.
    const childResume = childInput && (currentPromptStart === null || (childStopped && pendingCalls.size === 0))
    if (!firstPromptSeen && isHumanPromptLine(line)) {
      firstPromptSeen = true
      firstPromptTask = parseDeskTaskLine(promptText(line.message?.content))
    }
    for (const block of toolResultBlocksOf(line)) {
      if (typeof block.tool_use_id === "string") finalizeToolResult(block, line.toolUseResult, ts)
    }
    if (agentIndex !== 0 && ts !== null && isToolResultLine(line)) {
      lastActivityTs = ts
      childStopped = false
    }

    if (humanTurns !== null && line.isSidechain !== true && isHumanPromptLine(line)) {
      promptLikeSeen = true
      if (Object.hasOwn(line, "origin")) originSeen = true
      else if (isUnmarkedPrompt(line)) unmarkedSeen = true
    }
    if (ts === null) {
      if (humanTurns !== null && isHumanTurnLine(line)) humanTurnUndated = true
      if (childInput) {
        turnBoundaryUndated = true
        if (childResume && currentPromptStart !== null) {
          intervals.push({ kind: "turn", agent: agentIndex, start: currentPromptStart, end: lastActivityTs ?? currentPromptStart })
          currentPromptStart = null
          lastActivityTs = null
          childStopped = false
        }
      }
      return
    }
    if (isHumanPromptLine(line) || childResume) {
      const marker = isInterruptMarker(line.message?.content)
      if (currentPromptStart !== null) {
        const end = lastActivityTs ?? currentPromptStart
        intervals.push({ kind: "turn", agent: agentIndex, start: currentPromptStart, end })
        // The wait the operator's interrupt ends, and the one after it while the agent did nothing, are the operator's redirect.
        const stoppedBy = marker || (interruptRun && lastActivityTs === null) ? "interrupted" : stopEnd ?? "not_recorded"
        if (agentIndex === 0) intervals.push({ kind: "human_wait", agent: agentIndex, start: end, end: ts, stop: { end: stoppedBy, asks: stopAsks, pending_agents: stopPending } })
        // The agent stopped where the wait starts, if it did anything after the last prompt. A prompt the human queued while it worked is written after, but typed during the turn.
        if (humanTurns !== null && lastActivityTs !== null && line.promptSource !== "queued") humanTurns.agentStopped(end)
      }
      if (humanTurns !== null && isHumanTurnLine(line)) {
        humanTurns.prompt(ts, textLength(line.message?.content))
        humanSeen = true
      }
      currentPromptStart = ts
      lastActivityTs = null
      childStopped = false
      stopEnd = null
      stopAsks = null
      stopPending = null
      interruptRun = marker
    } else if (isToolResultLine(line)) {
      lastActivityTs = ts
    }
  }

  return {
    pushLine(line) {
      const ts = normalizeTimestamp(line.timestamp)
      if (ts !== null) {
        // Normalized timestamps share one fixed-width UTC shape, so string
        // order is time order.
        if (earliestTimestamp === null || ts < earliestTimestamp) earliestTimestamp = ts
        if (latestTimestamp === null || ts > latestTimestamp) latestTimestamp = ts
        if (!hadUsableEnvelope && typeof line.version === "string" && PATTERNS.semver.test(line.version)) {
          hadUsableEnvelope = true
          firstUsableVersion = line.version
        }
      }
      if (firstEntrypointRaw === undefined && line.entrypoint !== undefined) firstEntrypointRaw = line.entrypoint

      if (line.type === "assistant") {
        handleAssistantLine(line, ts)
      } else if (line.type === "system" && line.subtype === "compact_boundary") {
        compactions += 1
      } else if (line.type === "system" && line.subtype === "turn_duration" && agentIndex === 0 && line.isSidechain !== true) {
        // The host writes the count only when it is above zero (on this machine's transcripts, 2.1.274 to 2.1.290, never as 0), so a line
        // without it means none were running. A count that is no whole number does not say.
        const pending = Object.hasOwn(line, "pendingBackgroundAgentCount") ? line.pendingBackgroundAgentCount : 0
        stopPending = Number.isSafeInteger(pending) && pending >= 0 ? pending > 0 : null
      } else if (line.type === "pr-link") {
        if (isValidPrRef(line.prRepository, line.prNumber)) prRefs.push({ repo: line.prRepository, number: line.prNumber, agent: agentIndex, created: false, at: ts })
      } else if (line.type === "file-history-delta") {
        if (ts !== null && typeof line.trackingPath === "string") fileWrites.push({ at: ts, path: line.trackingPath, agent: agentIndex })
      } else if (line.type === "user") {
        handleUserLine(line, ts)
      }
      // Any other type (attachment, last-prompt, queue-operation,
      // custom-title, agent-setting, cost-state, ...) is silently skipped.
    },
    finish() {
      if (pendingCalls.size > 0) hadUnresolvedCall = true
      if (currentPromptStart !== null) {
        const end = lastActivityTs ?? currentPromptStart
        intervals.push({ kind: "turn", agent: agentIndex, start: currentPromptStart, end })
      }
      const rootModel = modelOrder.length === 0
        ? "unknown"
        : modelOrder.reduce((best, candidate) => (modelCounts.get(candidate) > modelCounts.get(best) ? candidate : best), modelOrder[0])
      return {
        usageById,
        rootModel,
        intervals,
        toolCallCounts,
        toolFailureCounts,
        toolRetries,
        apiRetries,
        compactions,
        prRefs,
        fileWrites,
        commitShas,
        deskToolCalls,
        shellGitCommits,
        focusCalls,
        issuedIds,
        spawnTaskById,
        spawnSpanById,
        spawnStartById,
        firstPromptTask,
        hadUnresolvedCall,
        invalidModelSeen,
        tokensUnreadable,
        tokensAbsent: [...usageById.values()].some((entry) => Object.values(entry.gaps).includes("absent")),
        earliestTimestamp,
        latestTimestamp,
        hadUsableEnvelope,
        firstUsableVersion,
        entrypoint: mapEntrypoint(firstEntrypointRaw),
        humanTurns,
        humanTurnUndated,
        turnBoundaryUndated,
        // Prompt-like lines exist but none carries an `origin` key (an older host): who typed them cannot be told.
        humanTurnsAbsent: promptLikeSeen && !originSeen,
        // Some prompt lines say who wrote them and some that should do not: the list is a lower bound.
        humanTurnsPartial: originSeen && unmarkedSeen,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Session-wide aggregation.
// ---------------------------------------------------------------------------

function aggregateModels(usageById) {
  const byModel = new Map()
  for (const { model, input, output, cache_read: cacheRead, cache_write: cacheWrite } of usageById.values()) {
    if (!byModel.has(model)) byModel.set(model, { requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 })
    const entry = byModel.get(model)
    entry.requests += 1
    entry.input = addNullable(entry.input, input)
    entry.output = addNullable(entry.output, output)
    entry.cache_read = addNullable(entry.cache_read, cacheRead)
    entry.cache_write = addNullable(entry.cache_write, cacheWrite)
  }
  return [...byModel.keys()].sort().map((id) => {
    const entry = byModel.get(id)
    return {
      id,
      requests: entry.requests,
      tokens: { input: entry.input, output: entry.output, cache_read: entry.cache_read, cache_write: entry.cache_write, reasoning: null },
    }
  })
}

function mergeCounts(target, source) {
  for (const [key, value] of source) target.set(key, (target.get(key) ?? 0) + value)
}

function countsToObject(map) {
  return Object.fromEntries(map)
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

export async function deriveClaudeSession({ transcriptPath, plugins, endReason }) {
  if (!existsSync(transcriptPath)) {
    return { facts: null, events: null, reason: "log_missing" }
  }

  const sessionId = path.basename(transcriptPath, ".jsonl")
  if (!PATTERNS.sessionId.test(sessionId)) {
    return { facts: null, events: null, reason: "source_unreadable" }
  }

  const safeEndReason = endReason === null || ENUMS.endReason.includes(endReason) ? endReason : null

  const rootProcessor = createAgentProcessor({ agentIndex: 0 })
  const rootRead = await streamJsonlFile(transcriptPath, (line) => rootProcessor.pushLine(line))
  const rootResult = rootProcessor.finish()

  if (!rootResult.hadUsableEnvelope) {
    return { facts: null, events: null, reason: "source_unreadable" }
  }

  const agentResults = [rootResult]
  const agents = [{ n: 0, parent: null, model: rootResult.rootModel }]
  const spawnIds = [null]

  let truncatedAny = rootRead.truncated
  let turnBoundaryUndatedAny = rootResult.turnBoundaryUndated
  let totalParseFailures = rootRead.parseFailures
  let hadUnresolvedAny = rootResult.hadUnresolvedCall
  let invalidModelSeen = rootResult.invalidModelSeen

  const { files: subagentFiles, unreadable: subagentsUnreadable } = await listSubagentFiles(transcriptPath)
  let agentsUnreadable = subagentsUnreadable
  for (let index = 0; index < subagentFiles.length; index += 1) {
    const agentIndex = index + 1
    const { jsonlPath, metaPath } = subagentFiles[index]
    const meta = await readSubagentMeta(metaPath)
    if (meta === null) agentsUnreadable = true
    const processor = createAgentProcessor({ agentIndex })
    const read = await streamJsonlFile(jsonlPath, (line) => processor.pushLine(line))
    const result = processor.finish()

    truncatedAny = truncatedAny || read.truncated
    turnBoundaryUndatedAny = turnBoundaryUndatedAny || result.turnBoundaryUndated
    totalParseFailures += read.parseFailures
    hadUnresolvedAny = hadUnresolvedAny || result.hadUnresolvedCall
    invalidModelSeen = invalidModelSeen || result.invalidModelSeen

    // What the worker itself ran on beats what its meta says it was asked for.
    // A meta model of `inherit` means "use the parent's model", so it is no request and no fallback.
    const metaModel = meta?.model === "inherit" ? undefined : meta?.model
    let model = "unknown"
    if (result.rootModel !== "unknown" && isValidModelId(result.rootModel)) model = result.rootModel
    else if (meta !== null && isValidModelId(metaModel)) model = metaModel
    if (model === "unknown") invalidModelSeen = true

    // Only values that pass the local patterns are stored; the meta `description` is never read.
    const agent = { n: agentIndex, parent: 0, model }
    if (typeof meta?.agentType === "string" && PATTERNS.agentType.test(meta.agentType)) agent.agent_type = meta.agentType
    withRequestedModel(agent, metaModel)
    agents.push(agent)
    agentResults.push(result)
    spawnIds.push(typeof meta?.toolUseId === "string" ? meta.toolUseId : null)
  }

  // Parents are resolved once every transcript has been read, so a nested
  // subagent's file may sort before or after its parent's.
  const spawnOwners = [-1]
  for (let index = 1; index < agents.length; index += 1) {
    const owner = spawnIds[index] === null ? -1 : agentResults.findIndex((result) => result.issuedIds.has(spawnIds[index]))
    spawnOwners.push(owner)
    if (owner !== -1) agents[index].parent = owner
  }

  // Each spawned worker's task: its spawn prompt's line, else its own first prompt's.
  const spawnTasks = []
  const spawns = []
  for (let index = 1; index < agents.length; index += 1) {
    const owner = spawnOwners[index]
    const task = (owner === -1 ? null : agentResults[owner].spawnTaskById.get(spawnIds[index]) ?? null) ?? agentResults[index].firstPromptTask
    // The spawning call's own span times the brief on its parent's clock.
    const span = owner === -1 ? undefined : agentResults[owner].spawnSpanById.get(spawnIds[index])
    const at = (owner === -1 ? undefined : agentResults[owner].spawnStartById.get(spawnIds[index])) ?? agentResults[index].earliestTimestamp
    spawns.push({ agent: index, parent: agents[index].parent, at, task })
    if (task !== null) spawnTasks.push({ agent: index, track: task.track, slug: task.slug, ...(span === undefined ? {} : span) })
  }

  const mergedUsage = new Map()
  for (const result of agentResults) {
    for (const [id, entry] of result.usageById) mergedUsage.set(id, entry)
  }

  const toolCallCounts = new Map()
  const toolFailureCounts = new Map()
  let toolRetries = 0
  let apiRetries = 0
  let compactions = 0
  for (const result of agentResults) {
    mergeCounts(toolCallCounts, result.toolCallCounts)
    mergeCounts(toolFailureCounts, result.toolFailureCounts)
    toolRetries += result.toolRetries
    apiRetries += result.apiRetries
    compactions += result.compactions
  }

  const startedAt = rootResult.earliestTimestamp
  const derivedThrough = rootResult.latestTimestamp
  const endedAt = safeEndReason !== null ? derivedThrough : null

  const unavailable = []
  if (safeEndReason === null) addUnavailable(unavailable, "ended_at", "session_open")
  const models = aggregateModels(mergedUsage)
  if ((models.length === 0 && totalParseFailures > 0) || invalidModelSeen) {
    addUnavailable(unavailable, "models", "source_unreadable")
  }
  const tokensAbsent = agentResults.some((result) => result.tokensAbsent)
  const tokensNull = models.some(({ tokens }) => [tokens.input, tokens.output, tokens.cache_read, tokens.cache_write].includes(null))
  // A null the log's own gaps do not explain (a sum past the safe range) is unreadable too.
  if (agentResults.some((result) => result.tokensUnreadable) || (tokensNull && !tokensAbsent)) addUnavailable(unavailable, "tokens", "source_unreadable")
  if (tokensAbsent) addUnavailable(unavailable, "tokens", "field_absent")
  if (agentsUnreadable) addUnavailable(unavailable, "agents", "source_unreadable")
  flagEmptyUsage(unavailable, models)
  for (const { field, reason } of hostFlagsFor(HOST)) addUnavailable(unavailable, field, reason)
  addUnavailable(unavailable, "permission_waits", "host_does_not_record")
  addUnavailable(unavailable, "ci_runs", "not_collected_in_slice_1")
  addUnavailable(unavailable, "commits", "host_does_not_record")
  if (truncatedAny) addUnavailable(unavailable, "turns", "log_truncated")
  if (turnBoundaryUndatedAny) addUnavailable(unavailable, "turns", "source_unreadable")
  const humanTurnList = rootResult.humanTurns.finish(unavailable)
  if (rootResult.humanTurnsAbsent) addUnavailable(unavailable, "human_turns", "field_absent")
  if (rootResult.humanTurnUndated) addUnavailable(unavailable, "human_turns", "source_unreadable")
  if (rootResult.humanTurnsPartial) addUnavailable(unavailable, "human_turns", "host_records_partly")
  // A line that could not be read may have been a prompt, so the list is a lower bound.
  if (rootRead.truncated) addUnavailable(unavailable, "human_turns", "log_truncated")
  else if (rootRead.parseFailures > 0) addUnavailable(unavailable, "human_turns", "source_unreadable")
  if (hadUnresolvedAny) addUnavailable(unavailable, "tool_durations", safeEndReason === null ? "session_open" : "log_truncated")

  const safePlugins = sanitizePlugins(plugins, LIMITS, unavailable)
  const limited = applyLimits({
    agents,
    intervals: agentResults.flatMap((result) => result.intervals),
    models,
    prs: dedupePrRefs(agentResults.flatMap((result) => result.prRefs), { startedAt, derivedThrough }),
  }, unavailable)

  const facts = {
    schema: LOCAL_SCHEMA,
    session: {
      host: HOST,
      id: sessionId,
      host_version: rootResult.firstUsableVersion,
      entrypoint: rootResult.entrypoint,
      started_at: startedAt,
      ended_at: endedAt,
      end_reason: safeEndReason,
      derived_through: derivedThrough,
    },
    plugins: safePlugins,
    models: limited.models,
    agents: limited.agents,
    intervals: limited.intervals,
    counts: {
      tool_calls: countsToObject(toolCallCounts),
      tool_failures: countsToObject(toolFailureCounts),
      tool_retries: toolRetries,
      api_retries: apiRetries,
      compactions,
    },
    refs: { prs: limited.prs, commits: [], unresolved: { prs: 0, commits: 0 } },
    jobs: [],
    ...(rootResult.humanTurnsAbsent ? {} : { human_turns: humanTurnList }),
    unavailable,
  }

  const events = {
    deskToolCalls: agentResults.flatMap((result) => result.deskToolCalls),
    fileWrites: agentResults.flatMap((result) => result.fileWrites),
    commitShas: [...new Set(agentResults.flatMap((result) => [...result.commitShas]))],
    shellGitCommits: agentResults.flatMap((result) => result.shellGitCommits),
    nativeCommitShas: [],
    spawnTasks,
    focusCalls: agentResults.flatMap((result) => result.focusCalls),
    spawns,
    prRefs: agentResults.flatMap((result) => result.prRefs).map(({ agent, at, repo, created }) => ({ agent, at, repo, created })),
  }

  return { facts, events }
}
