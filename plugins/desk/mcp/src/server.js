// desk MCP server registration.
//
// Registers every tool in tool-names.js as stdio MCP handlers. Units 3 + 5 wire every
// tool to a real implementation:
//   - Unit 3: task_create, task_update, task_archive, track_create,
//             track_update, friction_add, lesson_add
//   - Crew teammate notes: note
//   - M4-2 (cheap moves): task_update with a move, track_update with a rename
//   - M4-6 Part 2: desk_save (commits hand-written files the same way every
//     other write tool commits its own)
//   - Unit 5: desk_search (also the newest-first listing), desk_recall
//   - Index mgmt: desk_doctor `reindex` (re-reads the desk into this session's search engine)
//   - Health/status: desk_status and desk_doctor (session-start-safe, non-mutating)
//
// There is no qualitative feedback tool here. Preview feedback a participant
// chooses to offer is written as Markdown in their own desk
// (`_meta/preview-feedback.md`); the private store under src/feedback/ stays a
// protected-storage primitive for records that already exist, with no route
// from this server and none to be added without its own approval.

import { withStuckSaves } from "./runtime/unmerged-saves.js"
import { logConflictFields as checkLogConflicts } from "./runtime/log-conflicts.js"
import { withQueuedLogs } from "./runtime/log-entries.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { fileURLToPath } from "node:url"
import { types } from "node:util"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

import { TOOL_NAMES, TOOL_DESCRIPTIONS } from "./tool-names.js"
import { TOOL_ANNOTATIONS } from "./runtime/hosted.js"
import { unknownToolMessage } from "./tool-refusal.cjs"
import { TOOL_INPUT_SCHEMAS } from "./tool-schemas.js"
import { ACTION_TOOLS } from "./actions/served.js"
import { deskVersion } from "./package-metadata.js"
import {
  task_create,
  task_update,
  task_archive,
} from "./tools/task.js"
import { taskFocus, findCard } from "./tools/task-focus.js"
import { validateWriteSegment } from "./util/paths.js"
import { taskSignoff } from "./tools/task-signoff.js"
import { track_create, track_update } from "./tools/track.js"
import { taskMoveRequested, moveTaskWith, trackRenameRequested, renameTrackWith } from "./tools/move.js"
import { friction_add } from "./tools/friction.js"
import { friction_rollup } from "./tools/friction-rollup.js"
import { improvement_open, improvement_next, improvement_update } from "./tools/improvement.js"
import { lesson_add } from "./tools/lesson.js"
import { desk_save } from "./tools/desk-save.js"
import { saveReceipt as queuedSaveAnswer } from "./util/route-around.js"
import { note } from "./tools/note.js"
import {
  desk_search,
  desk_recall,
} from "./tools/search.js"
import { desk_ready } from "./tools/ready.js"
import { desk_context } from "./tools/context.js"
import { deskSkill } from "./runtime/skills.js"
import { desk_status, trackStatusCall } from "./tools/status.js"
export { waitForStatusInspection } from "./tools/status.js"
export { settleMember } from "./desk/crew-member.js"
import { doctorRuntime } from "./tools/doctor.js"
import { withCardElsewhere } from "./tools/card-elsewhere.js"
import { cardsFirst } from "./tools/cards-first.js"
import { SIBLING_DESK_TOOLS, isBoundDesk, resolveSiblingDesk } from "./tools/sibling-desk.js"
import { inspectWriteBranch, runGit, writeBranchProblem } from "./runtime/state-branch.js"
import { withWorktreePublication } from "./runtime/worktree-publication.js"
import { liftHoldHint, publicationDeferred, withPublicationMode } from "./runtime/publication-mode.js"
import { markOwnCopy } from "./runtime/old-runtimes.js"
export { createSearchEngine } from "./search/engine.js"
// task_update here says what it is about to write (`saveReceipt`), and from 2 on so does desk_save. A session can be running an older release that does not.
export const SAVE_RECEIPT = 2

markOwnCopy(fileURLToPath(import.meta.url))

/**
 * Whether the task's card exists for this person in this desk, read only: what a restored focus is checked against.
 * Returns `{ found: boolean }`; a track or slug that is not a task folder name is `{ found: false }`.
 */
export async function checkFocusCard({ deskRoot, person = null, track, slug }) {
  try {
    validateWriteSegment(track)
    validateWriteSegment(slug)
  } catch {
    return { found: false }
  }
  return { found: (await findCard({ deskRoot, person, track, slug })) !== null }
}
import { searchRouter } from "./search/files-router.js"
import { headlessRefusal } from "./factory/headless-flag.js"
import { withSaveReceipt } from "./tools/task-late-save.js"
import { NATIVE_STAGES, NATIVE_STAGE_MAX_US, nativeStageTraceEnabled, runWithNativeStageScope } from "./tools/native-stage-context.js"


const NON_WRITE_TOOLS = new Set(["desk_status", "desk_doctor", "desk_skill", "desk_search", "desk_recall", "desk_ready", "desk_context", "task_focus"])

// Map tool name → implementation. Every tool now has a real body.
// Exported so tests can register a probe impl to assert dispatch threading.
export const TOOL_IMPLS = {
  task_create: (args) => task_create({ ...args, cardsFirst }),
  task_update: (args) => withSaveReceipt(args, (call) => (taskMoveRequested(call.input) ? moveTaskWith(task_update, call) : task_update(call))),
  task_archive,
  task_focus: taskFocus,
  task_signoff: taskSignoff,
  track_create,
  track_update: (args) => (trackRenameRequested(args.input) ? renameTrackWith(track_update, args) : track_update(args)),
  friction_add,
  friction_rollup,
  lesson_add,
  desk_save,
  note,
  desk_search,
  desk_recall,
  desk_ready,
  desk_context,
  desk_status,
  desk_doctor: doctorRuntime,
  desk_skill: ({ input }) => deskSkill(input),
  improvement_open,
  improvement_next,
  improvement_update,
}

const TRACE_PREFIX = "DESK_NATIVE_RECEIPT_V1 "
const TRACE_FRAME_BYTES = 65536
const TRACE_MISSING = Symbol("missing")
const TRACE_EVENTS = new Set(["native_spawn", "capture_requested", "native_captured", "admission_requested", "native_ready",
  "callback_started", "callback_completed", "GO_attempted", "native_result", "close_requested", "native_exit", "native_close", "session_settled"])
const TRACE_ISSUES = new Set(["events_oversized", "invalid_or_unexpected_protocol", "stdin_error", "spawn_error", "stdout_error",
  "stderr_error", "stdout_oversized", "stderr_oversized", "stderr_nonempty", "malformed_json", "unterminated_output", "closed_before_requested_stage"])
const TRACE_SIGNALS = new Set(["SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGIOT", "SIGBUS", "SIGFPE",
  "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP",
  "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPOLL",
  "SIGPWR", "SIGSYS", "SIGBREAK", "SIGINFO", "SIGEMT", "SIGLOST", "SIGUNUSED"])

function traceObject(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function") || types.isProxy(value)) throw new Error("unavailable")
  return value
}

function traceData(value, key) {
  traceObject(value)
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor) return TRACE_MISSING
  if (!Object.hasOwn(descriptor, "value")) throw new Error("unavailable")
  return descriptor.value
}

export function nativeReceiptTraceEnabled(env) {
  try {
    return traceData(env, "CI") === "true" && traceData(env, "GITHUB_ACTIONS") === "true" &&
      traceData(env, "DESK_BLACKBOX_NATIVE_RECEIPT_TRACE") === "1"
  } catch { return false }
}

export function nativeReceiptRequestId(extra) {
  try {
    const id = traceData(extra, "requestId")
    return Number.isSafeInteger(id) && id >= 0 ? id : null
  } catch { return null }
}

/** Untrusted structural observations only; never used for archive admission or verdicts. */
export function projectNativeReceipt(error) {
  const unavailable = () => ({ schemaVersion: 1, observationalOnly: true, tool: "task_archive", status: "unavailable", code: "receipt_unavailable", incomplete: true })
  try {
    const receipt = traceData(error, "handleReceipt")
    const scope = traceData(receipt, "scope")
    if (typeof scope !== "string" || scope.length !== "archive_native_preadmission_session".length || scope !== "archive_native_preadmission_session") return unavailable()
    const out = { schemaVersion: 1, observationalOnly: true, tool: "task_archive", status: "available", scope: "archive_native_preadmission_session",
      incomplete: false, truncated: false, originComplete: false, fieldStatus: {} }
    const primitive = (object, key, label, valid) => {
      const value = traceData(object, key)
      const status = value === TRACE_MISSING ? "absent" : value === null ? "unknown" : valid(value) ? "present" : "invalid"
      out.fieldStatus[label] = status
      if (status !== "present") out.incomplete = true
      return status === "present" ? value : null
    }
    const integer = value => Number.isSafeInteger(value) && value >= 0
    const boolean = value => typeof value === "boolean"
    const member = (object, key) => {
      const value = traceData(object, key)
      if (value === TRACE_MISSING || value === null) {
        out.fieldStatus[key] = value === TRACE_MISSING ? "absent" : "unknown"
        out.incomplete = true
        return {}
      }
      return traceObject(value)
    }
    const array = (key, max) => {
      const value = traceData(receipt, key)
      if (value === TRACE_MISSING || value === null) {
        out.fieldStatus[key] = value === TRACE_MISSING ? "absent" : "unknown"
        out.incomplete = true
        return []
      }
      traceObject(value)
      if (!Array.isArray(value)) throw new Error("unavailable")
      const length = traceData(value, "length")
      out.fieldStatus[key] = length > max ? "truncated" : "present"
      if (length > max) { out.truncated = true; out.incomplete = true }
      const selected = []
      for (let i = 0; i < Math.min(length, max); i++) selected.push(traceData(value, `${i}`))
      return selected
    }
    for (const key of ["helperSha256", "programSha256", "executedProgramSha256"])
      out[key] = primitive(receipt, key, key, value => typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/u.test(value))
    for (const key of ["capturedValidated", "admissionValidated", "operationFailure", "cleanupFailure", "cleanupConfirmed", "uncertain", "settled"])
      out[key] = primitive(receipt, key, key, boolean)
    for (const key of ["droppedEvents", "stdoutBytes", "stderrBytes"]) out[key] = primitive(receipt, key, key, integer)
    const bounds = member(receipt, "bounds")
    out.bounds = {}
    for (const key of ["readinessMs", "ackAndCloseMs", "closeGraceMs", "retirementMs", "stdoutBytes", "stderrBytes", "events"])
      out.bounds[key] = primitive(bounds, key, `bounds.${key}`, integer)
    const handles = member(receipt, "handles")
    out.handles = {}
    for (const key of ["opened", "closeAttempts", "closed"]) out.handles[key] = primitive(handles, key, `handles.${key}`, integer)
    out.handles.confirmedDisposed = primitive(handles, "confirmedDisposed", "handles.confirmedDisposed", boolean)
    const move = member(receipt, "archiveMove")
    out.archiveMove = {}
    for (const key of ["released", "closed", "forced"]) out.archiveMove[key] = primitive(move, key, `archiveMove.${key}`, boolean)
    for (const [key, choices] of [["movement", ["not_released", "confirmed", "refused", "unconfirmed"]], ["retirement", ["unconfirmed", "forced", "confirmed"]]])
      out.archiveMove[key] = primitive(move, key, `archiveMove.${key}`, value => typeof value === "string" && value.length <= 32 && choices.includes(value))
    for (const key of ["exit", "close"]) {
      const value = traceData(receipt, key)
      const observed = value !== TRACE_MISSING && value !== null
      out.fieldStatus[key] = value === TRACE_MISSING ? "absent" : value === null ? "unknown" : "present"
      if (!observed) out.incomplete = true
      out[key] = { observed, code: null, signal: null }
      if (observed) {
        out[key].code = primitive(value, "code", `${key}.code`, code => Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647)
        out[key].signal = primitive(value, "signal", `${key}.signal`, signal => typeof signal === "string" && signal.length <= 16 && TRACE_SIGNALS.has(signal))
      }
    }
    let origin = null, previousTime = null, previousSequence = 0
    out.events = array("events", 128).map((event, index) => {
      traceObject(event)
      const type = primitive(event, "type", `events.${index}.type`, value => typeof value === "string" && value.length <= 32 && TRACE_EVENTS.has(value))
      const sequence = primitive(event, "sequence", `events.${index}.sequence`, value => integer(value) && value > previousSequence)
      if (sequence !== null) previousSequence = sequence
      const time = traceData(event, "monotonicNs")
      let qualified = null
      if (typeof time === "string" && time.length >= 1 && time.length <= 30 && /^[0-9]+$/u.test(time)) qualified = BigInt(time)
      if (index === 0 && qualified !== null) { origin = qualified; out.originComplete = true }
      let elapsedMs = null
      if (qualified !== null && origin !== null && qualified >= origin && (previousTime === null || qualified >= previousTime)) {
        const delta = qualified - origin
        if (delta <= 900000000000n) elapsedMs = Number(delta) / 1000000
      }
      if (qualified !== null && (previousTime === null || qualified >= previousTime)) previousTime = qualified
      if (elapsedMs === null) out.incomplete = true
      return { type, sequence, elapsedMs, timeStatus: elapsedMs === null ? "unavailable" : "present",
        sequenceStatus: out.fieldStatus[`events.${index}.sequence`] }
    })
    if (!out.events.length) out.incomplete = true
    out.protocolIssues = []
    for (const code of array("protocolIssues", 16)) {
      if (typeof code === "string" && code.length <= 40 && TRACE_ISSUES.has(code)) out.protocolIssues.push(code)
      else { out.incomplete = true; out.fieldStatus.protocolIssues = "invalid" }
    }
    if (traceData(receipt, "programVariant") !== TRACE_MISSING) {
      out.programVariant = primitive(receipt, "programVariant", "programVariant", value => value === "stage_diag")
      out.nativeStages = []
      let previous = null
      for (const [index, entry] of array("nativeStages", NATIVE_STAGES.length).entries()) {
        traceObject(entry)
        const stage = traceData(entry, "stage"), nativeUs = traceData(entry, "nativeUs"), wrapperUs = traceData(entry, "wrapperUs")
        const bounded = value => integer(value) && value <= NATIVE_STAGE_MAX_US
        if (stage !== NATIVE_STAGES[index] || !bounded(nativeUs) || !bounded(wrapperUs) ||
            previous && (nativeUs < previous.nativeUs || wrapperUs < previous.wrapperUs)) {
          out.incomplete = true
          out.fieldStatus.nativeStages = "invalid"
          break
        }
        previous = { stage, nativeUs, wrapperUs }
        out.nativeStages.push(previous)
      }
    }
    return out
  } catch { return unavailable() }
}

export function writeBoundedDiagnosticFrame(serializedFrame, sink) {
  if (typeof serializedFrame !== "string" || typeof sink !== "function" || serializedFrame.length > TRACE_FRAME_BYTES) return false
  if (Buffer.byteLength(serializedFrame, "utf8") > TRACE_FRAME_BYTES) return false
  try {
    sink(serializedFrame)
    return true // Invocation is not confirmed channel delivery.
  } catch { return false }
}

function emitNativeReceipt(error, requestId, write) {
  if (!Number.isSafeInteger(requestId) || requestId < 0) return
  const line = `${TRACE_PREFIX}${JSON.stringify({ requestId, receipt: projectNativeReceipt(error) })}\n`
  writeBoundedDiagnosticFrame(line, write)
}

// Success margins use the same frame and projector, scoped to this request by the call's own async context.
function emitNativeStageSummary(summary, requestId, write) {
  emitNativeReceipt({ handleReceipt: summary }, requestId, write)
}


export { savesStillWaiting } from "./runtime/waiting-saves.js"

export function logConflictFields(options) {
  return trackStatusCall(options.signal, checkLogConflicts(options))
}

/**
 * Dispatch a single MCP call. Pulled out from startServer so tests can
 * exercise the dispatch table directly (no stdio transport needed).
 */
export async function callTool({ deskRoot, name, input, person = null, statusContext = {}, signal, env = process.env,
  traceRequestId = null, traceWrite = line => process.stderr.write(line, () => {}), saveReceipt }) {
  if (!TOOL_NAMES.includes(name)) {
    return {
      content: [{ type: "text", text: unknownToolMessage(name, TOOL_NAMES, "Desk's") }],
      structuredContent: { code: "unknown_door" },
      isError: true,
    }
  }
  const refused = headlessRefusal(name, env)
  if (refused) return { content: [{ type: "text", text: JSON.stringify(refused) }], isError: true }
  const impl = TOOL_IMPLS[name]
  if (!impl) {
    // Every tool wired; this branch only fires if a name exists in
    // TOOL_NAMES but is missing from TOOL_IMPLS — i.e. a wiring bug.
    // Return a structured payload that points at the cause.
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "not_implemented",
            tool: name,
            note: `tool registered in TOOL_NAMES but missing from TOOL_IMPLS (wiring bug). desk root = ${deskRoot}`,
          }),
        },
      ],
    }
  }
  let target = { deskRoot, input: input ?? {}, statusContext, search: statusContext.search ?? null }
  try {
    // The session's search engine (src/search/engine.js), once admission has started it: writes tell it what they changed, and searches use it.
    // A selected sibling has its own search index and focus, so the call takes neither of this session's.
    // Agents often name the session's own desk by its folder, which is the same as leaving `desk` out.
    const { desk, ...rest } = target.input
    if (SIBLING_DESK_TOOLS.includes(name) && isBoundDesk(desk, deskRoot)) target.input = rest
    else if (SIBLING_DESK_TOOLS.includes(name) && desk !== undefined) {
      const sibling = await resolveSiblingDesk({ tool: name, desk, boundRoot: deskRoot, person, env })
      const linked = statusContext.root?.worktree
      if (linked && [linked.primary, deskRoot].includes(sibling.deskRoot)) {
        if (sibling.person !== person) throw Object.assign(new Error("Reopen the registered desk as the same member: the worktree and desk roster disagree about who can write."), { code: "desk_worktree_member_mismatch" })
        target.input = rest
      } else target = { deskRoot: sibling.deskRoot, person: sibling.person, input: rest, statusContext: { desk, waitedMs: statusContext.waitedMs }, search: null }
      if (target.deskRoot !== deskRoot && publicationDeferred(env)) {
        throw Object.assign(new Error(`${name}: Omit \`desk\` to write in this session's own desk. Another desk may sync automatically. Nothing was written.${liftHoldHint(env)}`), { code: "deferred_desk_override" })
      }
      // Session admission checked the bound checkout. Its state branch does not apply to a sibling.
      if (name === "desk_save" && target.deskRoot !== deskRoot) {
        const branch = await inspectWriteBranch({ root: target.deskRoot, git: runGit })
        if (!branch.ok) {
          const { code, fix } = writeBranchProblem(branch)
          throw Object.assign(new Error(fix), { code })
        }
      }
    }
    const targetPerson = target.person === undefined ? person : target.person
    const invoke = () => impl({
      deskRoot: target.deskRoot, input: target.input, person: targetPerson, statusContext: target.statusContext, search: target.search,
      queryRouter: searchRouter(target.search), signal, env, saveReceipt,
      session: { deskRoot, person, primary: statusContext.root?.worktree?.primary },
    })
    let stageStore = null
    const run = () => name === "task_archive" && nativeStageTraceEnabled(env)
      ? runWithNativeStageScope(store => { stageStore = store; return invoke() })
      : invoke()
    const binding = target.statusContext.root?.worktree
    const sibling = statusContext.siblingLogs && name === "task_update" && target.deskRoot !== deskRoot && target.input.log !== undefined
    const queued = sibling ? new Set() : null
    const dispatch = () => binding && !NON_WRITE_TOOLS.has(name) ? withWorktreePublication(deskRoot, binding, env, run) : run()
    let result = await withPublicationMode(env, () => queued ? withQueuedLogs(queued, dispatch) : dispatch())
    if (name === "desk_save" || name === "task_update") result = queuedSaveAnswer(result)
    const reportRoot = target.deskRoot !== deskRoot || (name === "desk_save" && desk !== undefined)
    if (reportRoot && result !== null && typeof result === "object") result = { ...result, desk_root: target.deskRoot }
    if (target.deskRoot === deskRoot && !NON_WRITE_TOOLS.has(name) && typeof statusContext.root?.cwd_mismatch?.warning === "string") {
      result = { ...result, cwd_mismatch: statusContext.root.cwd_mismatch.warning }
    }
    if (stageStore?.summaries.length === 1) emitNativeStageSummary(stageStore.summaries[0], traceRequestId, traceWrite)
    // desk_skill answers with the skill's own text: its result is already an MCP answer.
    if (name === "desk_skill" && Array.isArray(result?.content)) return result
    // Read the tool's other notices before releasing the operation queue for the log check.
    result = withStuckSaves(result, { root: deskRoot, env, now: Date.now })
    // Doctor reports can leave this desk.
    if (name !== "desk_doctor" && !(name === "desk_status" && statusContext.separateLogCheck) && result !== null && typeof result === "object" && !Array.isArray(result)) {
      const { siblingLogs } = statusContext
      if (queued?.size && (result.log ?? result).commit === "queued") {
        if (!siblingLogs.has(target.deskRoot)) siblingLogs.set(target.deskRoot, { name: desk, ids: new Set() })
        for (const id of queued) siblingLogs.get(target.deskRoot).ids.add(id)
      }
      const check = statusContext.checkLogs ?? logConflictFields
      // Selecting another desk authorizes this write, not a report on that desk's other logs.
      result = { ...result, ...await check({ root: deskRoot, env, person, signal, excerpts: name !== "desk_status", siblingLogs }) }
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
    }
  } catch (thrown) {
    const err = await withCardElsewhere(thrown, { tool: name, deskRoot: target.deskRoot, person: target.person === undefined ? person : target.person, primary: target.statusContext.root?.worktree?.primary, writer: person, input: target.input, env })
    if (name === "task_archive" && nativeReceiptTraceEnabled(env)) emitNativeReceipt(err, traceRequestId, traceWrite)
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "error",
            tool: name,
            message: err?.message ?? String(err),
            // The error's stable code (see the tools' errors), so an agent can branch on the failure without parsing prose.
            ...(typeof err?.code === "string" ? { code: err.code } : {}),
          }),
        },
      ],
      isError: true,
    }
  }
}

export function createMcpServer() {
  return new Server(
    {
      name: "desk-mcp",
      version: deskVersion() ?? "0.0.0",
    },
    {
      capabilities: { tools: {} },
    },
  )
}

export function createMcpTransport() {
  return new StdioServerTransport()
}

export async function startServer({
  deskRoot,
  person = null,
  statusContext = {},
  server,
  transport,
  createServer = createMcpServer,
  createTransport = createMcpTransport,
}) {
  const activeServer = server ?? createServer()
  const activeTransport = transport ?? createTransport()
  activeServer.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_NAMES.map((name) => ({
      name,
      description: TOOL_DESCRIPTIONS[name],
      inputSchema: TOOL_INPUT_SCHEMAS[name],
      annotations: TOOL_ANNOTATIONS[name],
      ...(ACTION_TOOLS[name] ? { title: ACTION_TOOLS[name].title } : {}),
    })),
  }))

  activeServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params?.name
    const input = request.params?.arguments ?? {}
    const traceRequestId = nativeReceiptTraceEnabled(process.env) ? nativeReceiptRequestId(extra) : null
    return callTool({ deskRoot, name, input, person, statusContext, signal: extra?.signal, traceRequestId })
  })

  await activeServer.connect(activeTransport)
}
