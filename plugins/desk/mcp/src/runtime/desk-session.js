// One Desk MCP session after the handshake: the admission pipeline, the tool gates, desk_status and desk_doctor.
//
// index.js answers the handshake through the front door first, then hands every tools/call here. Admission runs in the background (see admission.js) and fills a context as it goes: the desk root, activation, the runtime (restored from the offline pack), the state-branch check, admitted write authority and the session's search engine (src/search/engine.js, in this process). Nothing here blocks the thread that answers the host: file reads and the runtime restore run on a worker thread (admission-worker.js), Git is asynchronous, and desk_status answers within a bounded time whatever admission is doing.
//
// Each tool needs part of that context:
// - desk_status and desk_doctor always answer, and each desk_status retries admission when Desk is not ready;
// - reads (search, recall) need the runtime and a root; before the search engine has started, exact-word search and the newest-first listing read the files directly;
// - desk_doctor with `reindex` also needs the search engine;
// - writes (task_*, track_*, friction_add, lesson_add) need admitted authority and the checkout on its state branch, checked again right before each write. They never wait for the search engine: a write tells it which files changed when it has started, and its file watcher or first read picks the change up otherwise.
// A tool whose needs are not met answers `{ status: "degraded", code, fix }` with a fix the agent can act on in this session, and a tool that throws answers the same way instead of failing the call.
//
// This module must not import anything from the runtime pack: it runs before the pack is restored.

import { statSync, unwatchFile, watchFile, promises as headFileSystem, constants as headConstants } from "node:fs"
import { createHash } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"

import { validateAdmissionAuthority, verifyAdmissionAuthority } from "../activation/admit.js"
import { createAdmission, exceptionOutcome } from "./admission.js"
import { redactMachineText } from "./argv-safe-reason.js"
import { CARD_FRONTMATTER_REPAIR, DOCTOR_REPAIRS } from "./front-door.js"
import { hostedRefusal, isHosted } from "./hosted.js"
import { deskSkill } from "./skills.js"
import { appendRepairLog, createLastStartWriter, lastStartPath, lastStartRootKey } from "./last-start.js"
import { diagnosticFormat, previewRuntimeSnapshot } from "./preview-snapshot.js"
import { launchedDeferred } from "./publication-mode.js"
import { canHoldPushes, heldBy, LIFT_HOLD, pushesHeld, setPushHold } from "./push-hold.js"
import { compactStatus, serverNote, startingStatus } from "./status-compact.js"
import { memberMessage, settleMember } from "../desk/crew-member.js"
import { readMachineDesks, resolveMachineDesk } from "../desk/machine-desks.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { runtimeIdentity } from "./runtime-identity.js"
import { checkPluginUpdate } from "./plugin-update.js"
import { deskPluginRoot, deskVersion } from "../package-metadata.js"
import { GATE_WAIT_MS } from "./gate-wait.js"
import { ANSWER_BUDGET_MS, createSaveReceipt } from "./save-receipt.js"
import lateAnswer from "./late-answer.cjs"
import { createStaleCardLead, withStaleCardLead } from "./stale-card-lead.js"
import { inspectStateBranch, inspectWriteBranch, writeBranchProblem, repairStateBranch, runGit, stateBranchProblem, isStateBranchName, STATE_BRANCH_REPAIR } from "./state-branch.js"
import { removeReadinessLeftovers } from "../readiness/leftovers.js"
import { removeOldRuntimes } from "./old-runtimes.js"
import { TOOL_NAMES } from "../tool-names.js"
import { unknownToolMessage } from "../tool-refusal.cjs"
import { EXACT } from "../util/file-identity.js"

const READ_TOOLS = new Set(["desk_search", "desk_recall", "desk_ready", "desk_context"])
// Resolver sources, weakest first, in the shared resolver's order (util/paths.js). The host's project folder, when it is a desk,
// outranks the saved binding and $DESK; a bare launch folder (`hint`, reported as "host-project" too) stays below them, so losing an
// association never reselects it. Neither kind of folder replaces another of its kind.
const ROOT_SOURCE_PRIORITY = Object.freeze([
  "home_fallback", "overlay_home_fallback", "repo_owner_desk", "launch-folder", "env:DESK",
  "activation-config", "host-project", "host-session-root", "explicit-root",
])
const rootRank = (root) => ROOT_SOURCE_PRIORITY.indexOf(root.hint === true ? "launch-folder" : root.source)
// Every field desk_doctor reads off `input`: both are read by the
// `deskDoctor` function below, not by tools/doctor.js's `doctorRuntime`
// (the module server.js registers for this tool name) — `deskDoctor` is the
// session-layer dispatcher every desk_doctor call actually reaches first,
// and it forwards only `{ format }` on to `doctorRuntime`, never `repair`.
// Kept here, at module scope next to `deskDoctor`, so a field added to its
// reads is a field added here in the same diff.
// __tests__/tool_schema_parity.test.js checks this against the tool's
// declared schema in tool-schemas.js.
export const DESK_DOCTOR_FIELDS = ["format", "repair", "reindex", "factory_consent", "hold_pushes"]
const STATUS_WAIT_MS = 50
// The most desk_status spends on its own waits (a new admission attempt, then the runtime status), well inside the 200 ms it must answer in.
const STATUS_BUDGET_MS = 90
// A live reply can afford a cold Git worker and more than one read. The whole check shares this budget, not each log.
const LOG_CHECK_BUDGET_MS = 500
// What Git gets to confirm which saves still wait, on top of the budget above, when a reply's detail is not its own. This check holds up the whole process, so it has to be short.
const WAITING_SAVES_BUDGET_MS = 60
// A hosted Desk has no startup hook waiting on its status and a much smaller machine, so there desk_status waits for a detail that started after the call: one from before it can predate the chat's own last save.
const HOSTED_STATUS_BUDGET_MS = 10000
// How long one runtime status computation may run before desk_status stops waiting on it and starts another, in case it is stuck (a filesystem read that never returns, say). Slow work looks the same, so each one replaced doubles the time the next one gets: work that needs less than STATUS_RUN_LIMIT_MAX_MS finishes, however often desk_status is called (#4475).
const STATUS_RUN_LIMIT_MS = 10000
// The longest that limit grows to, however long earlier work took or the computer slept, so stuck work is still replaced.
const STATUS_RUN_LIMIT_MAX_MS = 10 * 60_000
// How many background attempts that start between a gated call's own admission check and its dispatch it joins before refusing.
const GATE_REJOINS = 3
const GATE_RETRY = Symbol("gate retry")
// How long task_focus waits for a session that is still admitting: short, because the call is a declaration, not work.
const FOCUS_WAIT_MS = 2000
// How long the branch repair waits for Desk to check the branch it switched to. The call may have waited for a start already, and its answer is lost if the host gives up.
const BRANCH_CHECK_WAIT_MS = 10_000
// The most a focus restore may wait, whatever the proxy asks for: the same as RESTORE_WAIT_MS in idle-proxy.cjs.
const RESTORE_WAIT_MS = 10000
// How long the idle proxy keeps a server for a call it turned away: the same as STARTING_KEEP_MS in idle-proxy.cjs.
const KEEP_MS = 30 * 60_000
// The most calls a server names to the one that replaces it, the newest ones. An agent chose 200 on 31 December 2026: the list travels in an environment variable, which Windows cuts at 32,767 characters, and 200 calls take about 7,000.
const MAX_OWED = 200
const HEAD_DEBOUNCE_MS = 100
// How often the HEAD watch checks .git/HEAD. A HEAD change is noticed within this time plus the debounce.
const HEAD_POLL_MS = 500
// How long closing the session waits for a running admission attempt (Git in the desk, the runtime import) to finish, so a closed session has stopped touching the desk. Below the front door's shutdown limit, and bounded because an attempt can wait on something that never answers.
const DISPOSE_ADMISSION_WAIT_MS = 2000
// How long after start the session removes the folders older Desk versions' readiness controllers left (src/readiness/leftovers.js) and the unpacked releases nothing uses (old-runtimes.js): late enough not to compete with admission.
const LEFTOVERS_DELAY_MS = 30000

// Launcher codes (--degraded) that still allow reads: write identity or the checkout state is unproven. Every other code is an integrity failure: the running code or its authority data cannot be trusted, so every data tool refuses.
export const LAUNCHER_READ_ONLY_CODES = Object.freeze([
  "crew_state_unavailable", "crew_state_not_main", "repository_mismatch", "authority_invalid",
  "identity_unavailable", "identity_not_emu", "identity_unregistered", "identity_ambiguous",
])

/**
 * The task this session's main agent declared it is working on, held in memory for the life of the session (module
 * state in the runtime pack can reset when the pack is reloaded; this closure cannot). `get()` is `{ track, slug }` or
 * null; `set(value)` replaces it (null clears) and counts as a declaration; `declared()` is false until the first one, so
 * the no-focus hint is repeated on task tool results until the session sets a focus or clears it on purpose. Never
 * written to disk: the transcript is the record.
 */
export function createFocusHolder({ onDeclare } = {}) {
  let current = null
  let declared = false
  let note = null
  return {
    get: () => current,
    set(value) {
      current = value
      declared = true
      note = null
      onDeclare?.()
    },
    declared: () => declared,
    /** After an idle restart that could not carry the focus over: `{ kind: "unknown" | "scope_changed" | "card_missing", task? }`, or null. Any declaration clears it. */
    note: () => note,
    setNote(value) {
      if (!declared && note === null) note = value
    },
    /** Puts back a focus carried over an idle restart, only while nothing has been declared in this session. */
    restore(value) {
      current = value
      declared = true
      note = null
      onDeclare?.()
    },
  }
}

/** What a tool needs from admission: "status", "doctor", "focus", "read", "search" or "write". */
export function toolRequirement(name) {
  if (name === "desk_status" || name === "desk_doctor") return name.slice(5)
  // Focus reads the card in the session's scope without writing it.
  if (name === "task_focus") return "focus"
  if (READ_TOOLS.has(name)) return "read"
  return "write"
}

/** Whether the admitted context meets a requirement. */
export function requirementMet(requirement, context) {
  if (context.resolutionFailed) return false
  if (context.launcher?.mode === "refuse") return false
  const readable = Boolean(context.runtimeServer && context.root)
  if (requirement === "focus") return readable && (!context.crewMemberRequired || context.person != null)
  if (requirement === "read") return readable
  if (requirement === "search") return readable && Boolean(context.search)
  const authorized = readable && context.authorityAdmitted === true
  if (requirement === "authority") return authorized
  return authorized && context.stateBranch?.ok !== false && !context.launcher?.blocksWrites
}

// The default HEAD watch polls .git/HEAD's metadata instead of watching the .git folder. A folder watch is closed synchronously on the event loop, and on macOS (FSEvents) closing one took from 0.5 s to over 2 s when a destination change dropped the old desk's watch, holding every desk_status call far past its 200 ms. Stopping a poll only stops a timer. Git replaces HEAD by renaming a lock file over it, and a poll by path follows each new file. Any change to HEAD's metadata is reported through the same callback a folder watch uses, and the admission refresh it starts is debounced.
// watchFile takes its first stat in the background, so a HEAD replaced before that stat would never be reported. The watch therefore takes its own baseline synchronously and, one interval later, reports a change if HEAD's inode or modification time no longer matches it.
export function watchGitHead(gitDir, options, listener) {
  const head = path.join(gitDir, "HEAD")
  const identity = () => {
    try {
      // Read as BigInts: a Windows file id can exceed 2^53, where a Number cannot tell the old HEAD from its replacement.
      const stats = statSync(head, EXACT)
      return `${stats.dev}:${stats.ino}:${stats.mtimeNs}`
    } catch {
      return "missing"
    }
  }
  const baseline = identity()
  const onChange = () => listener("change", "HEAD")
  watchFile(head, { persistent: options.persistent, interval: HEAD_POLL_MS }, onChange)
  const firstCheck = setTimeout(() => { if (identity() !== baseline) onChange() }, HEAD_POLL_MS)
  firstCheck.unref()
  return {
    close() {
      clearTimeout(firstCheck)
      unwatchFile(head, onChange)
    },
  }
}

/**
 * Build a session. `deps` carries everything index.js resolved or was given:
 * resolveInputs() (async; `{ root, activation }` or `{ rootError }` / `{ root, activationError }`), loadRuntime(activation) (async; `{ runtimeServer, runtimeStatus }` or `{ outcome }`), setupDiagnostic(error),
 * replaceStalled (`{ afterMs, owed, ask(owed), keep(until, owed) }` when the idle proxy can keep or replace this server, otherwise null. Every call turned away is owed until it is sent again or KEEP_MS passes, a start desk_status told of until it ends, and the detail of a desk_status with `detail: true` until it has been worked out. `keep` says until when to keep this server for them, 0 for no longer. After `afterMs` in one step, `ask` asks for a new server instead, which gets the same `owed`),
 * args, authorityProviders, readinessStateHome, deskStateDir, git, filesInWay, watch, timers, stderr, notifyToolsChanged, launcher,
 * answerBudgetMs (how long task_update and desk_save may take before it answers with what it has saved),
 * updates ({ keyFor(callId), report(key, progress) }, when the idle proxy also answers for a late task_update and says which answers were read).
 */
function switchFailureReason(snapshot) {
  const observed = snapshot.diagnostic?.observed
  return {
    summary: redactMachineText(snapshot.summary),
    ...(observed ? { diagnostic: { observed: {
      name: observed.name,
      message: redactMachineText(observed.message),
      ...(observed.failure_code ? { failure_code: observed.failure_code } : {}),
    } } } : {}),
  }
}

export function createDeskSession(deps) {
  const {
    args,
    authorityProviders = {},
    readinessStateHome,
    deskStateDir,
    git = runGit,
    filesInWay,
    watch = watchGitHead,
    timers,
    stderr = process.stderr,
    notifyToolsChanged = () => {},
    launcher = null,
    statusRunLimitMs = STATUS_RUN_LIMIT_MS,
    answerBudgetMs = ANSWER_BUDGET_MS,
    updates = null,
    removeLeftovers = removeReadinessLeftovers,
    removeRuntimes = removeOldRuntimes,
    env = process.env,
    headIO = headFileSystem,
    runtimeRefresher = null,
    pluginUpdateFn = checkPluginUpdate,
    answerFactoryConsent = async (request) => (await import("../factory/consent-answer.js")).answerFactoryConsent(request),
  } = deps
  const context = { pendingRepairs: [], exceptions: [], launcher, phase: null, search: null }
  const launchVersion = deskVersion(env)
  let loadedVersion = null
  // The scope a focus was declared in, so a later change of person or authority cannot relabel it as the new owner's.
  // When focus is declared before authority settles (task_focus only needs a readable root and runtime), record the
  // pending binding so it settles only if authority admits that exact same root, policy and person.
  let declaredScope = null
  let declaredPending = null
  const focus = createFocusHolder({
    onDeclare: () => {
      declaredScope = focusScope()
      declaredPending = declaredScope === null && focus.get() !== null
        ? { root: context.root.root, policyKey: context.policyKey, personInput: context.personInput, person: context.person ?? null }
        : null
    },
  })
  const staleCard = createStaleCardLead({ env, focus, context })
  const siblingLogs = new Map()
  let headWatch = null
  let headTimer = null
  let headBinding = null
  let headSample = null
  let headGeneration = 0
  const headDescriptors = new Set()
  let disposed = false
  let leftoversTimer = null
  // The latest runtime status detail, served (and marked cached) when a fresh one does not arrive within desk_status's budget. `at` is when its computation started and `seq` orders computations, so a detail is only ever replaced by a newer one.
  let lastStatusDetail = null
  // The one runtime status computation allowed at a time, so repeated desk_status calls on a slow machine never pile up work: `{ promise, at, started, seq }`. One older than `statusLimit` is abandoned in favor of a new one.
  let statusRun = null
  let statusLimit = statusRunLimitMs
  const statusReaders = new Set()
  const logReaders = new Set()
  let statusSeq = 0
  let contextGeneration = 0
  // An idle child starts with its predecessor's destination for the replacement guard, never its authority.
  let resolvedInputs = deps.resumedBinding ?? null
  let resolvedOwnershipKey = null
  // Admission may resolve in parallel, but never replaces a destination while
  // an operation is using its authority, search engine, or write branch.
  let operationTail = Promise.resolve()
  // The part of it a read waits for: up to the last operation that runs alone.
  let aloneTail = operationTail
  // Whether the running admission is only checking the destination. Until it finds another one, no call goes to the back of the queue for it.
  let onlyChecking = false
  let operationsInFlight = 0

  function invalidateStatus() {
    contextGeneration += 1
    for (const reader of logReaders) {
      reader.controller.abort()
      retainStatusReader(reader)
    }
    retireStatusRun(Object.assign(new Error("Call desk_status again: runtime status context ended"), { code: "desk_session_call_desk_status_again_runtime_2" }))
    statusRun = null
    lastStatusDetail = null
    detailEnded()
  }

  function retireStatusRun(reason) {
    if (!statusRun) return
    statusRun.controller.abort(reason)
    retainStatusReader(statusRun)
  }

  function retainStatusReader(run) {
    if (typeof run.runtimeServer.waitForStatusInspection === "function") statusReaders.add(run)
  }

  async function statusReaderOutcome() {
    const outcomes = await Promise.all([...statusReaders].map(async (run) => {
      try {
        await run.runtimeServer.waitForStatusInspection(run.signal)
        statusReaders.delete(run)
        return null
      } catch (error) {
        // Keep the captured runtime and signal: a failed deadline is not exit
        // proof, but a later real exit may release this exact owned reader.
        return error
      }
    }))
    return outcomes.find((error) => error !== null) ?? null
  }

  // Reads run beside each other; anything else runs alone, in the order it came.
  // The places of calls that stopped waiting for their turn, by what they save. The same call sent again takes its own place back, so on a busy computer it isn't sent to the end of the line each time.
  const leftPlaces = new Map()
  function inPlace(place, work) {
    const left = leftPlaces.get(place.key)
    if (left !== undefined) {
      leftPlaces.delete(place.key)
      place.slot = left
      left.work = work
      return new Promise((resolve, reject) => { Object.assign(left, { resolve, reject }) })
    }
    const slot = { work, began: false }
    place.slot = slot
    return new Promise((resolve, reject) => {
      Object.assign(slot, { resolve, reject })
      operation(async (release) => {
        slot.began = true
        if (leftPlaces.get(place.key) === slot) leftPlaces.delete(place.key)
        if (slot.work !== null) slot.resolve(await slot.work(release))
      }).catch((error) => slot.reject(error))
    })
  }
  // The call wrote nothing and won't. Its turn stays for the same call, and passes at once if nobody has come back for it.
  function leavePlace({ key, slot }, answer) {
    if (!slot || slot.began || slot.work === null) return
    slot.work = null
    leftPlaces.set(key, slot)
    slot.resolve(answer)
  }

  function operation(work, read = false) {
    let release
    const done = new Promise((resolve) => { release = resolve })
    const previous = read ? aloneTail : operationTail
    operationTail = Promise.all([operationTail, previous.then(() => done)])
    if (!read) aloneTail = operationTail
    operationsInFlight += 1
    return previous.then(() => work(release)).finally(() => { operationsInFlight -= 1; release() })
  }

  function rememberLoadedVersion(runtime) {
    const root = typeof runtime?.plugin_root === "string" && runtime.plugin_root !== "" ? runtime.plugin_root : deskPluginRoot(env)
    loadedVersion = typeof runtime?.plugin_version === "string" && runtime.plugin_version !== ""
      ? runtime.plugin_version
      : deskVersion({ DESK_PLUGIN_ROOT: root })
  }

  // Who is serving, as desk_status reports it: the runtime's own identity, and what the refresher knows of the last check and swap.
  function servingIdentity() {
    return {
      ...runtimeIdentity({ env, runtime: context.runtime, fallbackVersion: context.runtime ? loadedVersion : launchVersion }),
      ...(runtimeRefresher?.describe() ?? {}),
    }
  }

  // Starts the background check for a newer release, once a runtime is serving. It never delays the call that started it.
  function pokeRefresher(name) {
    if (runtimeRefresher === null || !context.runtimeServer) return
    const serving = servingIdentity()
    // When the serving copy's on-disk manifest vanished, pass null so the refresher replaces it even at the same release version.
    const running = serving.plugin_manifest === "missing" ? null : serving.plugin.version
    runtimeRefresher.poke({ running, soon: name === "desk_status" || name === "desk_doctor" })
  }

  // Swaps in the runtime the refresher prepared, between calls: it takes its turn behind every operation already running, so those finish on the code they started with. A status call never waits for that turn, so it swaps only an idle session.
  async function swapPendingRuntime(name) {
    if (runtimeRefresher === null || !runtimeRefresher.ready) return
    if (name === "desk_status" && operationsInFlight > 0) return
    const next = runtimeRefresher.take()
    // Read before anything changes, so a runtime that cannot say what it is leaves the serving one untouched.
    let nextIdentity
    try {
      nextIdentity = runtimeIdentity({ env, runtime: next.loaded.runtimeStatus })
    } catch (error) {
      runtimeRefresher.abandoned(`the ${next.latest} runtime could not say what it is (${describe(error)})`, next.latest)
      return
    }
    const to = nextIdentity.plugin.version
    if (to === null || nextIdentity.plugin_manifest === "missing") {
      runtimeRefresher.abandoned(`the ${next.latest} runtime could not say what it is (its plugin.json version was not readable)`, next.latest)
      return
    }
    await operation(async () => {
      onlyChecking = false
      const from = servingIdentity().plugin.version
      // The old runtime's search engine and authority stay with it; the next admission builds both with the new one.
      forgetAuthority()
      // A queued revalidation can absorb the forced refresh below. It must rebuild authority even with identical inputs.
      resolvedOwnershipKey = null
      context.runtimeServer = next.loaded.runtimeServer
      context.runtime = next.loaded.runtimeStatus
      rememberLoadedVersion(context.runtime)
      runtimeRefresher.swapped({ from, to })
      log(`runtime swapped: ${from ?? "unreadable"} to ${to}`)
      // Started inside this turn, so the calls behind it join the new admission instead of finding no authority.
      await admission.refresh({ force: true, waitMs: 0 })
    })
  }

  const log = (line) => stderr.write(`[desk-mcp] ${line}\n`)

  // Written in order without the event loop waiting on the disk, so a slow file create on Windows never delays a tool call; dispose waits for them.
  const lastStart = createLastStartWriter({
    onError: (error) => log(`could not record last-start.json in ${deskStateDir}: ${error.message}`),
  })

  function recordLastStart(snapshot) {
    if (disposed) return
    lastStart.record({ stateDir: deskStateDir, snapshot, root: context.root?.root ?? null })
  }

  const admission = createAdmission({
    context,
    timers,
    attempt: () => admitOnce(),
    revalidate: () => admitOnce(true),
    onTransition(snapshot) {
      log(snapshot.state === "ready"
        ? `state: ready${snapshot.repair ? ` (${snapshot.repair})` : ""}`
        : `state: ${snapshot.state} — ${snapshot.fix}`)
      recordLastStart(snapshot)
      if (snapshot.state === "ready") notifyToolsChanged()
    },
  })

  function recordRepair(line) {
    log(line)
    try {
      // Repairs only happen once a root is resolved.
      appendRepairLog({ stateDir: deskStateDir, line, root: context.root.root })
    } catch (error) {
      log(`could not append to the repair log in ${deskStateDir}: ${error.message}`)
    }
    return line
  }

  // Every search engine this session closed; dispose waits for them, so a closed session has released the engine's files and watcher.
  let searchClosed = Promise.resolve()
  function forgetSearch() {
    const engine = context.search
    context.search = null
    if (engine) searchClosed = Promise.all([searchClosed, Promise.resolve().then(() => engine.close()).catch(() => {})])
  }

  function forgetAuthority() {
    invalidateStatus()
    siblingLogs.clear()
    forgetSearch()
    context.authority = null
    context.person = null
    context.member = null
    context.authorityAdmitted = false
  }

  function forgetDesk() {
    forgetAuthority()
    closeHeadWatch()
    context.root = null
    context.crewMemberRequired = false
    context.stateBranch = null
    context.policyKey = null
    context.activation = null
    context.stateBranchName = null
  }

  // What the idle proxy is asked to keep this server for: each call turned away and not sent again yet, as [key, until], and a start somebody was told about. A server that replaces a stuck one takes over what that one owed.
  let owedCalls = deps.replaceStalled?.owed?.calls ?? []
  let startOwedUntil = deps.replaceStalled?.owed?.start ?? 0
  let told = null
  let askedForNew = false
  // Until when the full desk_status detail somebody asked for is waited for, while it is being worked out. An idle stop would lose it, and the next server would start on it from nothing. It ends with the work, not with the next call, which may never come: the proxy waits one more idle time after that. Not handed to a new server, which has no such work.
  let detailOwedUntil = 0

  // One call, whichever chat sends it. Hashed, because it is handed to the next server. The order an agent gives the fields in doesn't matter.
  function callKey(name, input) {
    return createHash("sha256").update(JSON.stringify([name, Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1))])).digest("hex").slice(0, 16)
  }

  function owed() {
    const now = Date.now()
    owedCalls = owedCalls.filter(([, until]) => until > now).slice(-MAX_OWED)
    return { start: startOwedUntil > now ? startOwedUntil : 0, calls: owedCalls }
  }

  // Tells the proxy when what is owed has changed. Once a new server is asked for, only the end of the stuck step (`stepEnded`) takes that back.
  function updateHold(stepEnded = false) {
    if (!deps.replaceStalled || disposed || (askedForNew && !stepEnded)) return
    const now = owed()
    const until = Math.max(now.start, detailOwedUntil, ...now.calls.map(([, time]) => time))
    const news = until === 0 ? null : JSON.stringify([now, detailOwedUntil])
    if (news === told && !askedForNew) return
    told = news
    askedForNew = false
    deps.replaceStalled.keep(until, now)
  }
  updateHold()

  // A call that is here again is no longer owed. Another one like it, from another chat, still is.
  function settle(name, input) {
    const at = owedCalls.length === 0 ? -1 : owedCalls.findIndex(([key]) => key === callKey(name, input))
    if (at !== -1) owedCalls.splice(at, 1)
  }

  function detailEnded() {
    if (detailOwedUntil === 0) return
    detailOwedUntil = 0
    updateHold()
  }

  // Whether the runtime can work out the full desk_status detail. A start that failed leaves nothing that could.
  function canGiveDetail() {
    return Boolean(context.runtimeServer && context.root) && !context.resolutionFailed && launcher?.mode !== "refuse"
  }

  // A step past this server's own limit counts as stuck.
  function stepOverdue() {
    return context.phase !== null && Date.now() - Date.parse(context.phase.since) >= deps.replaceStalled.afterMs
  }

  // Every reply that leaves something to send again comes through here, so the start or the server it waits for is still there: this server is kept, or replaced once this reply is sent when its step is stuck. Returns whether it is being replaced, or undefined when no proxy could do either. Without a name it is desk_status, which waits for the start.
  function turnAway(name, input) {
    if (!deps.replaceStalled || disposed) return undefined
    const restarting = stepOverdue()
    if (name !== undefined) owedCalls.push([callKey(name, input), Date.now() + KEEP_MS])
    if (name === undefined || restarting) startOwedUntil = Date.now() + KEEP_MS
    if (restarting) {
      askedForNew = true
      deps.replaceStalled.ask(owed())
    } else updateHold()
    return restarting
  }

  // The automatic state-branch switch belongs to the session's first admission attempt only, whatever that attempt ends in (ready, any degraded state, or a throw). After it, only desk_doctor's switch_state_branch repair switches.
  async function admitOnce(revalidateOnly = false) {
    onlyChecking = revalidateOnly
    let outcome
    try {
      outcome = await admitAttempt(revalidateOnly)
    } catch (error) {
      await operationTail
      forgetDesk()
      context.resolutionFailed = true
      outcome = exceptionOutcome(error)
    } finally {
      context.startupDone = true
      context.phase = null
      onlyChecking = false
      startOwedUntil = 0
      if (!canGiveDetail()) detailOwedUntil = 0
      updateHold(true)
    }
    // A new root can finish in the same state as the previous root, without a
    // state transition. Its own start record must still receive the outcome.
    if (outcome !== null) {
      const ready = outcome.state === "ready"
      recordLastStart({
        ...admission.snapshot(),
        state: ready ? "ready" : `degraded:${outcome.code}`,
        code: ready ? null : outcome.code,
        fix: ready ? null : outcome.fix ?? null,
        repair: outcome.repair ?? admission.snapshot().repair,
      })
    }
    return outcome
  }

  // Where the running admission attempt is, for desk_status: a stuck start names its step instead of only "admitting".
  function setPhase(name) {
    context.phase = { name, since: new Date().toISOString() }
    // The step that looked stuck has ended, so this server needn't be replaced.
    if (askedForNew) updateHold(true)
  }

  async function admitAttempt(revalidateOnly) {
    const repairs = context.pendingRepairs.splice(0)
    const headTriggered = context.headTriggered === true
    context.headTriggered = false
    if (launcher?.mode === "refuse") return launcherRefusedOutcome(launcher)

    setPhase("resolving_inputs")
    const inputs = await deps.resolveInputs()
    const ownershipKey = (value) => JSON.stringify({
      root: value.root.root,
      activation: value.activation,
      person: args.person ?? null,
      member: value.member ?? null,
    })
    const key = inputs.rootError ? null : ownershipKey(inputs)
    const same = () => key !== null && !context.resolutionFailed && resolvedOwnershipKey === key
    // Calls that are running keep their destination: only a different one waits for them all. A check that finds the same one waits for none, or one long search would use up the wait of every call behind it.
    if (!(revalidateOnly && same())) {
      if (same()) await aloneTail
      if (!same()) {
        onlyChecking = false
        await operationTail
      }
    }
    if (disposed) return null
    if (inputs.rootError) {
      forgetDesk()
      context.resolutionFailed = true
      return rootOutcome(inputs.rootError, deps)
    }
    // Losing proof of intent is not permission to reselect a launch folder.
    // Keep the previous resolved intent through refusals, until renewed or
    // replaced by an association of at least its strength.
    if (resolvedInputs && (resolvedInputs.root.root !== inputs.root.root || resolvedInputs.root.worktree?.gitDir !== inputs.root.worktree?.gitDir)) {
      const previousPriority = rootRank(resolvedInputs.root)
      const incomingPriority = rootRank(inputs.root)
      // A home guess never replaces an established root, a weaker source never replaces a stronger one, and one folder never replaces another of its kind.
      if (resolvedInputs.root.worktree || incomingPriority <= 1 || incomingPriority < previousPriority ||
          inputs.root.source === "host-project" && incomingPriority === previousPriority) {
        forgetDesk()
        context.resolutionFailed = true
        return rootOutcome({
          code: "DESK_ROOT_UNAVAILABLE",
          path: resolvedInputs.root.root,
          message: "Start the session from the workspace folder you mean: The established workspace intent is no longer proven; Desk will not select a different destination from weaker context.",
        }, deps)
      }
    }
    const unchanged = same()
    if (!inputs.activationError) deps.rememberBinding?.(inputs.launchBinding)
    if (revalidateOnly && unchanged) {
      context.root = inputs.root
      resolvedInputs = inputs
      return null
    }
    if (!unchanged) invalidateStatus()
    context.resolutionFailed = false
    const newRoot = context.root?.root !== inputs.root.root
    if (newRoot && resolvedInputs !== null && resolvedInputs.root.root !== inputs.root.root) focus.set(null)
    if (newRoot) forgetDesk()
    context.root = inputs.root
    if (newRoot && inputs.root.cwd_mismatch) log(`warning: ${inputs.root.cwd_mismatch.warning}`)
    // The root's own start record begins with the state it is in now (admitting, on the first attempt), not only with the next change.
    if (newRoot) recordLastStart({ ...admission.snapshot(), state: "admitting", code: null, fix: null })
    const deskRoot = inputs.root.root
    if (inputs.activationError) {
      forgetAuthority()
      context.activation = null
      context.resolutionFailed = true
      return activationOutcome(inputs.activationError)
    }
    const activation = inputs.activation
    const policyKey = JSON.stringify(activation.readinessPolicy)
    const personInput = JSON.stringify({ person: args.person ?? null, member: inputs.member ?? null })
    if (context.policyKey !== policyKey || context.personInput !== personInput) forgetAuthority()
    context.policyKey = policyKey
    context.personInput = personInput
    context.activation = activation.activationStatus
    context.stateBranchName = activation.stateBranch
    const branchRepair = context.branchRepair
    const pendingBranchRepair = branchRepair?.root === deskRoot && branchRepair.branch === activation.stateBranch
    resolvedInputs = inputs
    resolvedOwnershipKey = key
    const policy = activation.readinessPolicy
    context.crewMemberRequired = policy.authority_provider === null && inputs.member?.crew === true

    if (!context.runtimeServer) {
      setPhase("loading_runtime")
      const loaded = await deps.loadRuntime(activation, { onPhase: setPhase })
      if (disposed) return null
      if (loaded.outcome) return loaded.outcome
      context.runtimeServer = loaded.runtimeServer
      context.runtime = loaded.runtimeStatus
      rememberLoadedVersion(context.runtime)
    }

    // The automatic switch runs only during the first admission attempt, and never for a HEAD change the watch saw.
    const startup = !context.startupDone && !headTriggered
    let branchProblem = null
    setPhase("inspecting_state_branch")
    // Discover only the authoritative location before the first observation.
    // The branch inspection below must be enclosed by two certain samples,
    // including the first admission, not blessed by a later first baseline.
    if (headBinding === null && isStateBranchName(activation.stateBranch)) {
      const located = await git({ cwd: deskRoot, args: ["rev-parse", "--show-toplevel", "--absolute-git-dir"] })
      if (disposed) return null
      if (located.ok) {
        const [, gitDir] = located.stdout.split(/\r?\n/u)
        if (typeof gitDir === "string") bindHead(gitDir)
      }
    }
    let observedHead = headBinding === null ? null : await sampleHead(headBinding)
    let inspection = await inspectStateBranch({ root: deskRoot, branch: activation.stateBranch, git })
    if (disposed) return null
    if (!inspection.ok && inspection.automatic && startup && !inputs.root.worktree) {
      const repaired = await repairStateBranch({ inspection, git, filesInWay })
      if (repaired.repaired) {
        repairs.push(recordRepair(repaired.line))
        // The owned startup switch intentionally changed HEAD. Enclose the
        // final post-repair Git inspection in its own fresh interval.
        observedHead = headBinding === null ? null : await sampleHead(headBinding)
        inspection = await inspectStateBranch({ root: deskRoot, branch: activation.stateBranch, git })
      } else {
        branchProblem = stateBranchProblem(inspection, { failedRepair: repaired, automatic: startup })
      }
    }
    let checkedHead = await watchHead(inspection.gitDir, observedHead?.certain === true && !pendingBranchRepair)
    const headUnverified = () => checkedHead === null
      ? pendingBranchRepair
      : !checkedHead.certain || !observedHead?.certain || observedHead.identity !== checkedHead.identity ||
        (pendingBranchRepair && inspection.ok && !inspection.head?.sha)
    if (pendingBranchRepair && repairs.length > 0 && headUnverified() && !disposed && context.root?.root === deskRoot) {
      // The switch already happened. Retry only its verification, within the
      // same admission attempt, without trusting a sample that raced the check.
      observedHead = await sampleHead(headBinding ?? bindHead(branchRepair.gitDir), true)
      if (disposed) return null
      inspection = await inspectStateBranch({ root: deskRoot, branch: activation.stateBranch, git })
      checkedHead = await watchHead(inspection.gitDir, false, true)
    }
    if (disposed || context.root?.root !== deskRoot) return null
    if (!inspection.ok && branchProblem === null) branchProblem = stateBranchProblem(inspection, { automatic: startup })
    if (headUnverified()) {
      inspection = { ...inspection, ok: false, kind: "head_unverified" }
      branchProblem = headUncertainOutcome()
      if (checkedHead?.certain && observedHead?.identity !== checkedHead.identity && headBinding !== null) {
        signalHead(headBinding, { certain: false, reason: "head_changed_during_inspection" })
      }
    }
    context.stateBranch = inspection

    setPhase("admitting_authority")
    if (!context.authorityAdmitted) {
      const refused = await admitAuthority(policy, inputs.member ?? null)
      if (disposed) return null
      if (refused) {
        // A Crew workspace session with no member still reads, so its search starts.
        if (refused.code === MEMBER_UNKNOWN && !context.search) startSearch(deskRoot, policy)
        return { ...refused, repair: repairs.at(-1) }
      }
      if (declaredPending !== null) {
        const pending = declaredPending
        declaredPending = null
        if (pending.root === context.root.root && pending.policyKey === context.policyKey &&
            pending.personInput === context.personInput && pending.person === (context.person ?? null)) {
          declaredScope = focusScope()
        }
      }
    }
    const searchProblem = context.search ? null : startSearch(deskRoot, policy)

    const repair = repairs.at(-1)
    if (launcher?.blocksWrites) return { ...launcherReadOnlyOutcome(launcher), repair }
    if (branchProblem !== null) return { state: "degraded", ...branchProblem, repair }
    if (searchProblem !== null) return { ...searchProblem, repair }
    // A signal can revoke this inspection while authority work is
    // awaited. Only the queued, fresh Git attempt may restore readiness.
    if (context.stateBranch.ok === false) return { state: "degraded", ...headUncertainOutcome(), repair }
    if (pendingBranchRepair) {
      // Only the ready outcome about to settle can vouch for the repair.
      branchRepair.readyAttempt = admission.snapshot().attempts + 1
      if (branchRepair.replied) context.branchRepair = null
    }
    return { state: "ready", repair }
  }

  // Write authority. Resolves with a degraded outcome when it is refused, else null. Tests replace the check through the runtime's `verifyAuthority`.
  async function admitAuthority(policy, member) {
    setPhase("verifying_authority")
    // In a Crew workspace with no authority provider, the person is the session's member (crew-member.js), under either policy.
    // The last settled member stays reported while a recheck settles again.
    if (context.crewMemberRequired) {
      context.member ??= member
      return admitMember(policy, member)
    }
    // Only a person that came from the member resolution is reported as such (desk_status's write_scope.source).
    context.member = null
    const verify = context.runtimeServer.verifyAuthority ?? verifyAdmissionAuthority
    const authorityProvider = policy.authority_provider === null ? null : authorityProviders[policy.authority_provider]
    try {
      const authority = await verify({ deskRoot: context.root.root, person: args.person ?? null, policy, authorityProvider })
      if (disposed) return null
      context.person = validateAdmissionAuthority({ authority, person: args.person ?? null, policy })
      context.authority = authority
      context.authorityAdmitted = true
      return null
    } catch (error) {
      return admissionOutcome(error)
    }
  }

  // The member's own desk becomes the write prefix; no member leaves the session read-only with one plain message.
  async function admitMember(policy, local) {
    let member
    let message
    try {
      // The admitted mirror owns any lazy GitHub imports. Older runtimes use the resolver already loaded with the admission worker.
      const settle = context.runtimeServer.settleMember ?? settleMember
      member = await settle(local, { deskRoot: context.root.root, env })
      message = memberMessage(member)
    } catch (error) {
      return exceptionOutcome(error)
    }
    if (disposed) return null
    context.member = member
    if (member.person === null) return memberUnknownOutcome(member, message)
    const authority = Object.freeze({ mode: "person", person: member.person })
    try {
      context.person = validateAdmissionAuthority({ authority, policy: { ...policy, write_authority: "person" } })
    } catch (error) {
      return admissionOutcome(error)
    }
    context.authority = authority
    context.authorityAdmitted = true
    return null
  }

  // The session's search engine, in this process. A failure never takes reads or writes away: searches read the files directly, and the next attempt starts it again.
  function startSearch(deskRoot, policy) {
    setPhase("starting_search")
    let engine
    try {
      engine = context.runtimeServer.createSearchEngine({
        deskRoot, semantic: isHosted(env) ? "unsupported" : policy.semantic, person: context.person, env, primary: context.root.worktree?.primary,
        // A registered Crew can temporarily lose its roster. Never warm a workspace-wide index in that gap.
        filesOnly: Boolean(context.person) || startupChangesNothing(env) ||
          readMachineDesks({ root: context.root.worktree?.primary ?? deskRoot, homeDir: env.HOME, env, machineOnly: true })
            .some(desk => desk.current && desk.kind === "crew"),
        linkedWorktree: Boolean(context.root.worktree),
        // On Linux, Node's recursive watcher lists the whole folder again at every write in it, so hosted Desk's index, built afresh on each wake, is kept out of the desk it watches.
        ...(context.root.worktree || isHosted(env) ? { stateDir: path.join(deskStateDir, "search", lastStartRootKey(deskRoot)) } : {}),
      })
    } catch (error) {
      return searchUnavailableOutcome(error)
    }
    context.search = engine
    const generation = contextGeneration
    // Its first read of the desk starts on a later turn of the event loop, so that read's first synchronous stretch never joins the transition to ready in one block.
    setImmediate(() => {
      if (disposed || generation !== contextGeneration || context.search !== engine) return
      try {
        engine.warm()
      } catch (error) {
        log(`search warm-up failed: ${describe(error)}`)
      }
    })
    return null
  }

  const headUncertainOutcome = () => exceptionOutcome(Object.assign(new Error("Run the Git inspection again: HEAD freshness is unverified; authoritative Git inspection must settle a current observation"), { code: "desk_session_run_the_git_inspection_again" }))
  const currentHead = binding => !disposed && headBinding === binding && binding.generation === headGeneration
  // Stats are read as BigInts (EXACT): a Windows file id can exceed 2^53, where Numbers cannot tell a file from its replacement.
  const statIdentity = stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(":")
  async function readHead(binding) {
    let descriptor = null
    try {
      const rootBefore = await headIO.lstat(binding.root, EXACT)
      const dirBefore = await headIO.lstat(binding.gitDir, EXACT)
      if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink() || !dirBefore.isDirectory() || dirBefore.isSymbolicLink())
        throw new Error("head_destination")
      const destination = [rootBefore.dev, rootBefore.ino, dirBefore.dev, dirBefore.ino].join(":")
      if (binding.destination !== null && binding.destination !== destination) throw new Error("head_destination_changed")
      const file = path.join(binding.gitDir, "HEAD")
      const before = await headIO.lstat(file, EXACT)
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 4096n) throw new Error("head_file")
      if (!currentHead(binding)) throw new Error("head_cancelled")
      const handle = await headIO.open(file, headConstants.O_RDONLY | headConstants.O_NOFOLLOW)
      descriptor = { handle }; headDescriptors.add(descriptor)
      if (!currentHead(binding)) throw new Error("head_cancelled")
      if (statIdentity(await handle.stat(EXACT)) !== statIdentity(before)) throw new Error("head_replaced")
      const bytes = Buffer.alloc(4097)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      if (length > 4096 || BigInt(length) !== before.size) throw new Error("head_size")
      if (statIdentity(await handle.stat(EXACT)) !== statIdentity(before) ||
          statIdentity(await headIO.lstat(file, EXACT)) !== statIdentity(before)) throw new Error("head_replaced")
      const rootAfter = await headIO.lstat(binding.root, EXACT), dirAfter = await headIO.lstat(binding.gitDir, EXACT)
      if ([rootAfter.dev, rootAfter.ino, dirAfter.dev, dirAfter.ino].join(":") !== destination ||
          !rootAfter.isDirectory() || rootAfter.isSymbolicLink() || !dirAfter.isDirectory() || dirAfter.isSymbolicLink())
        throw new Error("head_destination_changed")
      if (!currentHead(binding)) throw new Error("head_cancelled")
      binding.destination = destination
      return { certain: true, identity: `${destination}:${statIdentity(before)}:${createHash("sha256").update(bytes.subarray(0, length)).digest("hex")}` }
    } catch (error) {
      return { certain: false, reason: error.code ?? error.message }
    } finally {
      if (descriptor !== null) {
        // Forget the descriptor even when close fails, so one failed close
        // degrades this sample only and never leaves later samples pending.
        headDescriptors.delete(descriptor)
        try {
          await descriptor.handle.close()
        } catch {
          return { certain: false, reason: "head_close_failed" }
        }
      }
    }
  }
  async function withinHeadBudget(pending, waitMs = 500) {
    let budget
    const timeout = new Promise(resolve => {
      budget = setTimeout(() => resolve({ certain: false, reason: "head_sample_budget" }), waitMs)
      budget.unref?.()
    })
    try { return await Promise.race([pending, timeout]) }
    finally { clearTimeout(budget) }
  }
  async function sampleHead(binding, waitForPending = false) {
    // At repair verification, a watcher may own the sampler. Let it finish,
    // but do not use its observation in place of a fresh sample.
    if (waitForPending) {
      const deadline = performance.now() + 500
      let remaining
      while (headSample !== null && currentHead(binding) && (remaining = deadline - performance.now()) > 0) {
        const observed = await withinHeadBudget(headSample, remaining)
        if (observed.reason === "head_sample_budget") return observed
      }
    }
    if (!currentHead(binding)) return { certain: false, reason: "head_cancelled" }
    // A timeout is a freshness result, not cancellation of kernel work. One
    // retained operation globally prevents overlap even across root rebinding.
    if (headSample !== null || headDescriptors.size !== 0) return { certain: false, reason: "head_sample_pending" }
    const pending = readHead(binding)
    headSample = pending
    // No new sample may replace this owner before its finalizer settles.
    pending.finally(() => { headSample = null }).catch(() => {})
    return withinHeadBudget(pending)
  }
  function signalHead(binding, observation) {
    // Callers fence awaited observations and native callbacks; closeHeadWatch
    // cancels both session-owned timers before replacing this binding.
    const key = observation.certain ? observation.identity : `uncertain:${observation.reason}`
    if (binding.signal === key) return
    binding.signal = key
    binding.dirty = true
    onlyChecking = false
    context.headTriggered = true
    invalidateStatus()
    if (context.stateBranch) context.stateBranch = { ...context.stateBranch, ok: false }
    if (admission.snapshot().state === "ready") admission.fail(headUncertainOutcome())
    requestHead(binding)
  }
  function requestHead(binding) {
    if (!currentHead(binding) || binding.request !== null) return
    binding.request = Promise.resolve().then(async () => {
      while (currentHead(binding) && binding.dirty) {
        binding.dirty = false
        context.headTriggered = true
        await admission.refresh({ force: true, waitMs: 1000 })
        while (currentHead(binding) && admission.running) await admission.idle({ waitMs: 1000 })
      }
    }).catch(error => { if (currentHead(binding)) admission.fail(exceptionOutcome(error)) })
      .finally(() => { binding.request = null })
  }
  function reconcileHead(binding) {
    binding.resample = true
    if (binding.observing) return binding.observing
    binding.observing = Promise.resolve().then(async () => {
      while (currentHead(binding) && binding.resample) {
        binding.resample = false
        // Native delivery is a hint, not a failed read. Wait for the one
        // existing owner rather than manufacturing uncertainty or overlap.
        if (headSample !== null) await headSample
        if (!currentHead(binding)) break
        const observed = await sampleHead(binding)
        if (!currentHead(binding)) break
        if (!observed.certain || observed.identity !== binding.verified) signalHead(binding, observed)
      }
    }).catch(error => { if (currentHead(binding)) admission.fail(exceptionOutcome(error)) })
      .finally(() => { binding.observing = null })
    return binding.observing
  }
  function armHead(binding) {
    if (!currentHead(binding) || binding.timer !== null) return
    if (headSample !== null) {
      if (!binding.awaitingSample) {
        binding.awaitingSample = true
        headSample.finally(() => {
          binding.awaitingSample = false
          armHead(binding)
        }).catch(() => {})
      }
      return
    }
    binding.timer = setTimeout(async () => {
      binding.timer = null
      await reconcileHead(binding)
      armHead(binding)
    }, 1000)
    binding.timer.unref?.()
  }
  function bindHead(gitDir) {
    if (headBinding === null || headBinding.gitDir !== gitDir || headBinding.root !== context.root.root) {
      closeHeadWatch()
      headBinding = { generation: ++headGeneration, root: context.root.root, gitDir, destination: null,
        verified: null, signal: null, dirty: false, request: null, timer: null }
    }
    return headBinding
  }
  async function watchHead(gitDir, previousCertain, waitForPending = false) {
    if (disposed) return null
    if (typeof gitDir !== "string") {
      if (previousCertain) {
        closeHeadWatch()
        return null
      }
      if (headBinding !== null) {
        // A failed Git location is not "not a checkout" permission after
        // an observed destination/HEAD uncertainty.
        return { certain: false, reason: "head_location_unknown" }
      }
      return null
    }
    let binding = bindHead(gitDir)
    let observation = await sampleHead(binding, waitForPending)
    if (observation.reason === "head_destination_changed" && currentHead(binding)) {
      // This is reached only after the current authoritative Git inspection.
      // Same spelling is not same destination; discard old callbacks/timers.
      closeHeadWatch()
      headBinding = { generation: ++headGeneration, root: context.root.root, gitDir, destination: null,
        verified: null, signal: null, dirty: false, request: null, timer: null }
      binding = headBinding
      observation = await sampleHead(binding, waitForPending)
    }
    if (!currentHead(binding)) return null
    if (observation.certain) {
      binding.verified = observation.identity
      binding.signal = observation.identity
    } else signalHead(binding, observation)
    armHead(binding)
    if (headWatch?.gitDir === gitDir) return observation
    try {
      const watcher = watch(gitDir, { persistent: false }, () => {
        if (!currentHead(binding)) return
        if (headTimer !== null) clearTimeout(headTimer)
        headTimer = setTimeout(() => {
          headTimer = null
          reconcileHead(binding)
        }, HEAD_DEBOUNCE_MS)
        headTimer.unref?.()
      })
      headWatch = { gitDir, watcher }
    } catch (error) {
      log(`could not watch ${gitDir} for HEAD changes: ${error.message}`)
    }
    return observation
  }

  function closeHeadWatch() {
    headGeneration += 1
    if (headBinding?.timer !== null) clearTimeout(headBinding?.timer)
    headBinding = null
    if (headTimer !== null) { clearTimeout(headTimer); headTimer = null }
    headWatch?.watcher.close()
    headWatch = null
  }

  // Who owns a focus: the desk and the person, authority and policy that decide what this session may read and write. Nothing about the runtime that serves it (version, build, cache, status), so a new release keeps the same scope. Null while any of that is unsettled.
  function focusScope() {
    const policy = resolvedInputs?.activation?.readinessPolicy
    if (disposed || context.resolutionFailed || !context.root || context.authorityAdmitted !== true || !policy) return null
    return createHash("sha256").update(JSON.stringify({
      v: 1,
      root: context.root.root,
      argsPerson: args.person ?? null,
      person: context.person ?? null,
      authorityMode: context.authority?.mode,
      authorityPerson: context.authority?.person ?? null,
      writeAuthority: policy.write_authority,
      authorityProvider: policy.authority_provider ?? null,
      member: context.member?.person ?? null,
    })).digest("hex")
  }

  // What an idle stop keeps for the next server, in the proxy's memory only: the declared focus with the scope it was declared in, or that Desk no longer knows it.
  function focusSnapshot() {
    if (focus.declared()) {
      const scope = focusScope()
      // A declared task keeps the scope it was declared in; a clear holds nothing to misattribute and follows the current one.
      const owner = focus.get() === null ? scope : declaredScope
      return scope === null || owner === null || owner !== scope ? { declared: false, unknownPrior: true } : { declared: true, task: focus.get(), scope }
    }
    return focus.note() === null ? { declared: false } : { declared: false, unknownPrior: true }
  }

  const activeRestores = new Set()
  const validTask = (task) => task === null || (task !== null && typeof task === "object" && typeof task.track === "string" && typeof task.slug === "string")

  // Puts back the focus a previous server held, or notes honestly that it cannot. It only reads (the card's existence); it never declares, creates, writes or reports status. Every path is bounded by `budgetMs` (at most RESTORE_WAIT_MS), and an abort or that deadline releases the operation queue and keeps late work from committing.
  async function restoreFocus(request, { budgetMs = FOCUS_WAIT_MS, signal } = {}) {
    if (signal?.aborted || disposed) return { outcome: "unknown" }
    const result = (outcome, note) => {
      if (note !== undefined) focus.setNote(note)
      return { outcome }
    }
    const snapshot = request?.snapshot
    if (snapshot === undefined) return request?.unknown === undefined ? result("undeclared") : result("unknown", { kind: "unknown" })
    if (snapshot === null || typeof snapshot !== "object" || snapshot.declared !== true || !validTask(snapshot.task) || typeof snapshot.scope !== "string") return result("unknown", { kind: "unknown" })
    const wait = Math.min(RESTORE_WAIT_MS, Math.max(0, Number.isFinite(budgetMs) ? budgetMs : 0))
    let aborted = false
    let timer
    let abort
    const abortPromise = new Promise((resolve) => {
      abort = () => { aborted = true; resolve({ outcome: "unknown" }) }
      timer = setTimeout(abort, wait)
    })
    signal?.addEventListener("abort", abort, { once: true })
    activeRestores.add(abort)
    const run = async () => {
      if (aborted || disposed) return { outcome: "unknown" }
      if (!requirementMet("focus", context)) return result("unknown", { kind: "unknown" })
      const scope = focusScope()
      if (scope === null) return result("unknown", { kind: "unknown" })
      if (scope !== snapshot.scope) return result("scope_changed", { kind: "scope_changed" })
      if (focus.declared()) return { outcome: "already_declared" }
      if (snapshot.task === null) {
        focus.restore(null)
        return { outcome: "restored" }
      }
      if (typeof context.runtimeServer.checkFocusCard !== "function") return result("unknown", { kind: "unknown" })
      const deskRoot = context.root.root
      const task = { track: snapshot.task.track, slug: snapshot.task.slug }
      let found
      try {
        found = (await Promise.race([context.runtimeServer.checkFocusCard({ deskRoot, person: context.person ?? null, ...task }), abortPromise.then(() => null)]))?.found
      } catch {
        return aborted ? { outcome: "unknown" } : result("unknown", { kind: "unknown" })
      }
      // Whatever happened while the lookup ran (an abort, a new root, a changed authority, a declaration) wins over this answer.
      if (aborted || disposed || context.root?.root !== deskRoot || focusScope() !== scope) return { outcome: "unknown" }
      // Declarations run through the same operation queue as this restore, so none can have happened during the lookup.
      if (found === true) {
        focus.restore(task)
        return { outcome: "restored" }
      }
      return result("card_missing", { kind: "card_missing", task })
    }
    try {
      const gated = admitted({ waitMs: wait, revalidateOnly: requirementMet("focus", context), pending: () => result("unknown", aborted ? undefined : { kind: "unknown" }), work: run })
      return await Promise.race([gated, abortPromise])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      activeRestores.delete(abort)
    }
  }

  // `search` null leaves the search engine out: a write then changes only its files, which the engine's watcher or next read picks up.
  function statusContext(search) {
    return {
      root: context.root,
      activation: context.activation,
      runtime: context.runtime,
      member: context.member ?? null,
      siblingLogs,
      focus,
      search,
    }
  }

  // Verification can outlive the reply. The Git reader belongs to the runtime that started it, even after a swap.
  async function checkLogs(options, budgetMs = LOG_CHECK_BUDGET_MS) {
    const runtimeServer = context.runtimeServer
    if (!runtimeServer?.logConflictFields || disposed) return {}
    const generation = contextGeneration
    const controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
    const reader = { controller, signal, runtimeServer }
    logReaders.add(reader)
    try {
      const check = Promise.resolve().then(() => runtimeServer.logConflictFields({ ...options, signal }))
      const result = await raceWithTimer(check.catch(() => null), budgetMs)
      if (disposed || generation !== contextGeneration) return {}
      if (result.value) return result.value
      controller.abort()
      const problem = result.timedOut ? "Desk ran out of time checking waiting logs." : "Desk could not check waiting logs because its log reader stopped with an error."
      return { desk_log_conflicts: [{ status: "unknown", reason: `${problem} Call desk_ready to check again. Don't repeat a completed write.` }] }
    } finally {
      if (signal.aborted) retainStatusReader(reader)
      logReaders.delete(reader)
    }
  }

  const deskSaveDone = ({ status, commit }) => !String(status).startsWith("commit_") && commit?.status === undefined

  // The same task_update sent again is the same save (save-receipt.js). A release that says what it writes finishes an earlier one itself (tools/task-late-save.js); an older one is run once, and its answer is kept for the call that asks again.
  async function saveCall(name, input, saveReceipt, run) {
    const prior = await saveReceipt.find({ deskRoot: context.root.root, person: context.person })
    const reports = (context.runtimeServer.SAVE_RECEIPT ?? 0) >= (name === "desk_save" ? 2 : 1)
    // A release that kept no list of its writes leaves one part, "unknown".
    const again = lateAnswer.repeatable(input, name)
    const mayRunAgain = prior !== null && (again || saveReceipt.informed)
    const known = prior === null || prior.steps.every(({ part }) => part !== "unknown")
    if (reports && (known || again || (!prior.complete && mayRunAgain))) {
      if (name === "task_update") return run()
      let complete = false
      try {
        const answer = await run()
        complete = answer.isError !== true && deskSaveDone(JSON.parse(answer.content[0].text))
        return answer
      } finally {
        // The same desk_save runs again, and looks at what this one wrote. Text that isn't committed yet keeps its record, so that nobody's newer text is taken for it.
        saveReceipt.ended({ complete })
      }
    }
    if (prior !== null && (prior.complete ? !again : !mayRunAgain)) {
      // Kept until the save's answer is known: the same call must not run again on a guess.
      if (!prior.complete) return jsonResult(lateAnswer.cannotTell(false, name, again), true)
      saveReceipt.settle()
      return prior.answer ? { ...prior.answer, content: [...prior.answer.content, { type: "text", text: "This is the answer to the same call sent earlier. Desk did not run it twice." }] }
        : jsonResult({ ...prior.result, status: "already_saved" })
    }
    saveReceipt.begin({ part: "unknown" })
    let end = { complete: false }
    try {
      const answer = await run()
      end = { complete: true, answer }
      return answer
    } finally {
      saveReceipt.ended(end)
    }
  }

  function runtimeCall(name, input, signal, search = context.search, requestId, release, arrived = Date.now(), saveReceipt) {
    const status = statusContext(search)
    status.waitedMs = Date.now() - arrived
    if (context.runtimeServer.logConflictFields) status.checkLogs = options => {
      // The tool has finished. Let the next operation start before waiting for optional local Git reads.
      release?.()
      return checkLogs(options)
    }
    return context.runtimeServer.callTool({
      deskRoot: context.root.root,
      name,
      input,
      env,
      person: context.person ?? null,
      statusContext: status,
      signal,
      ...(saveReceipt ? { saveReceipt } : {}),
      ...(Number.isSafeInteger(requestId) && requestId >= 0 ? { traceRequestId: requestId } : {}),
    })
  }

  // Runs `work` once admission is settled, inside the operation queue.
  async function admitted({ waitMs, revalidateOnly, pending, work, signal, read = false, saveReceipt, place }) {
    // A background attempt (a .git/HEAD change, a retry on the backoff) can start after this call's own
    // attempt settled and before its turn to dispatch. Never dispatch across it: join it and gate again, a
    // bounded number of times and only while the call's wait budget lasts, instead of refusing a call that
    // arrived while the session was admitted. The budget bounds the waits on admission; waiting for earlier
    // operations to finish (operation()) is not counted against it.
    const deadline = Date.now() + waitMs
    let budget = waitMs
    for (let gate = 0; ; gate += 1) {
      saveReceipt?.step("Desk's startup check")
      await admission.refresh({
        waitMs: budget,
        // A running status/HEAD attempt may have sampled context before this
        // operation arrived. Join its completion, then resolve inputs anew.
        // A rejoin only joins: the first gate's request stays queued, so a check that started after this call arrived always completes before dispatch. Asking for another
        // fresh sample there made calls that arrive together rejoin in turn, each reading the other's
        // revalidation as a background attempt, until one ran out of rejoins and was refused.
        fresh: gate === 0,
        revalidateOnly,
        signal,
      })
      // A wait that ended together with the admission it waited for, as on a busy computer, is not refused.
      if (signal?.aborted || (Date.now() >= deadline && admission.running)) return pending()
      saveReceipt?.step("an earlier Desk write to finish")
      const turn = (release) => {
        if (disposed || signal?.aborted) return pending()
        if (admission.running && !onlyChecking) return gate < GATE_REJOINS ? GATE_RETRY : pending()
        saveReceipt?.step("reading the card and checking Git")
        return work(release)
      }
      const result = await (place ? inPlace(place, turn) : operation(turn, read))
      if (result !== GATE_RETRY) return result
      budget = deadline - Date.now()
      // No budget left: refuse now rather than queue another revalidation.
      if (budget <= 0) return pending()
    }
  }

  // task_updates whose answer the idle proxy has not passed on yet.
  const unread = new Map()

  // task_update and desk_save always answer: past its budget it says what it has saved, and the call carries on behind the answer.
  async function callTool(call) {
    if (!lateAnswer.savesLate(call.name)) return runTool(call)
    const key = updates?.keyFor(call.callId)
    const saveReceipt = createSaveReceipt({
      tool: call.name,
      stateDir: path.join(deskStateDir, "late-saves"),
      input: call.input,
      signal: call.signal,
      ...(key === undefined ? {} : { key, shared: true, report: (progress) => updates.report(key, progress) }),
    })
    if (key !== undefined) unread.set(key, saveReceipt)
    // The caller of a cancelled call reads no answer.
    call.signal?.addEventListener("abort", () => {
      saveReceipt.heard(false)
      unread.delete(key)
    }, { once: true })
    const late = new AbortController()
    const signal = call.signal ? AbortSignal.any([call.signal, late.signal]) : late.signal
    const place = { key: lateAnswer.contentKey(call.input, call.name) }
    const work = runTool({ ...call, signal, saveReceipt, place })
    const first = await raceWithTimer(work, answerBudgetMs)
    if (!first.timedOut) {
      if (key === undefined) saveReceipt.heard(call.signal?.aborted !== true)
      return first.value
    }
    const answer = saveReceipt.expire(answerBudgetMs)
    // Work that has written nothing leaves the queue; work that has begun is left to finish.
    if (!saveReceipt.begun) {
      late.abort()
      leavePlace(place, jsonResult(answer, true))
    }
    log(`${call.name} answered ${answer.status} while waiting on ${answer.waiting_on}`)
    work.then((result) => log(`a late ${call.name} ended${result.isError ? " with an error" : ""}`))
    return jsonResult(answer, answer.status === "not_saved")
  }

  // The idle proxy says whether it passed a task_update's answer on.
  function updateAnswered(key, heard) {
    unread.get(key)?.heard(heard)
    unread.delete(key)
  }

  // A save turned away by a stuck start must hear so from `pendingRefusal`, which has the stuck server replaced (#4199), so that answer comes before the save's own at ANSWER_BUDGET_MS.
  const START_FIRST_MS = 3000
  async function runTool({ name, input = {}, signal, requestId, heldMs = 0, saveReceipt, place }) {
    if (!TOOL_NAMES.includes(name)) {
      return { content: [{ type: "text", text: unknownToolMessage(name, TOOL_NAMES, "Desk's") }], structuredContent: { code: "unknown_door" }, isError: true }
    }
    // A hosted Desk refuses before anything runs, so a refused repair or tool never reaches an implementation.
    const hostedRefused = hostedRefusal(name, input, env)
    if (hostedRefused !== null) return { content: [{ type: "text", text: JSON.stringify(hostedRefused) }], isError: true }
    settle(name, input)
    const arrived = Date.now() - heldMs
    try {
      // Before anything is awaited, so a save sent together with it is covered.
      if (name === "desk_doctor" && typeof input?.hold_pushes === "boolean") return await holdPushes(input.hold_pushes)
      pokeRefresher(name)
      saveReceipt?.step("an earlier Desk write to finish")
      await swapPendingRuntime(name)
      if (disposed) return pendingRefusal(name, input)
      if (name === "desk_status") return await deskStatus(input, signal)
      if (name === "desk_skill") return deskSkill(input, { env })
      if (name === "desk_doctor" && !context.root) return await deskDoctor(input, signal)
      const requirement = toolRequirement(name)
      let waitMs = name === "task_focus" ? deps.focusWaitMs ?? FOCUS_WAIT_MS : Math.max(GATE_WAIT_MS - heldMs - (saveReceipt ? START_FIRST_MS : 0), 1000)
      let startupDestination
      // Without a focus handoff the write can be the first message to start admission.
      // Start or join it before choosing the fresh check, so we don't queue a second full admission.
      if (requirement === "write" && !context.startupDone) {
        const deadline = Date.now() + waitMs
        saveReceipt?.step("Desk's startup check")
        await admission.refresh({ waitMs, signal })
        // A busy server can notice the end of the start and the end of the wait together: the start counts, and the check before the write still needs a moment.
        waitMs = Math.max(deadline - Date.now(), 1000)
        if (signal?.aborted) return cancelled(name, input)
        if (disposed || !context.startupDone) return pendingRefusal(name, input)
        if (!requirementMet(requirement, context)) return refusal(name, requirement, input)
        startupDestination = resolvedOwnershipKey
      }
      return await admitted({
        waitMs, signal, read: requirement === "read", saveReceipt, place,
        revalidateOnly: name === "desk_doctor" || requirementMet(requirement, context),
        pending: () => signal?.aborted ? cancelled(name, input) : pendingRefusal(name, input),
        work: (release) => dispatch(name, input, signal, release, requestId, startupDestination, arrived, saveReceipt),
      })
    } catch (error) {
      return toolException(name, error, input)
    } finally {
      updateHold()
    }
  }

  function cancelled(name, input) {
    // The host may have given up only because Desk wasn't ready, even before the start began.
    const restarting = turnAway(name, input)
    return jsonResult({
      status: "degraded", state: admission.snapshot().state, tool: name, code: "cancelled", restarting,
      summary: `${name} was cancelled before dispatch.`,
      fix: `Send the call again only if you still want it. No operation was dispatched.${serverNote(restarting)}`,
    }, true)
  }

  function phaseFields() {
    return { phase: context.phase?.name ?? null, phase_since: context.phase?.since ?? null }
  }

  function pendingRefusal(name, input) {
    const { state } = admission.snapshot()
    const phase = phaseFields()
    const restarting = turnAway(name, input)
    if (state === "ready") {
      return jsonResult({
        status: "degraded", state, tool: name, code: "admitting", restarting,
        summary: `Desk is open but busy: ${name} did not get its turn in time and was not run.`,
        fix: `Send the same ${name} call again. Nothing was done, and there is nothing to repair.${serverNote(restarting)}`,
      }, true)
    }
    if (!disposed && state === "admitting") {
      const startup = startingStatus({ ...phase, restarting })
      return jsonResult({
        status: "degraded", state, tool: name, code: "admitting",
        ...phase, restarting,
        summary: `${startup.summary} ${name} needs ${REQUIREMENT_TEXT[toolRequirement(name)] ?? "a verified desk destination"} and was not run.`,
        fix: `${startup.fix} ${name} was not dispatched or saved.`,
      }, true)
    }
    return degradedResult(name, {
      state,
      code: "admitting",
      fix: `Desk is still admitting or verifying this session's destination in the background. Call desk_status, then retry; no operation was dispatched.${serverNote(restarting)}`,
    }, REQUIREMENT_TEXT[toolRequirement(name)] ?? "a verified desk destination")
  }

  async function dispatch(name, input, signal, release, requestId, startupDestination, arrived, saveReceipt) {
    const requirement = toolRequirement(name)
    if (requirement === "doctor") return deskDoctor(input, signal, release)
    // Looking up a member's card without the person would silently search the workspace instead.
    if (requirement === "focus") {
      const gate = input?.clear === true ? "read" : requirement
      return requirementMet(gate, context) ? runtimeCall(name, input, signal, null, requestId, release) : refusal(name, requirement, input)
    }
    if (!requirementMet(requirement, context)) return refusal(name, requirement, input)
    if (startupDestination !== undefined && startupDestination !== resolvedOwnershipKey) {
      return jsonResult({
        status: "degraded", state: admission.snapshot().state, tool: name, code: "destination_changed",
        summary: `The desk or its write scope changed while ${name} waited for startup.`,
        fix: `Call desk_status and check the desk and write scope before retrying. No operation was dispatched.${serverNote(turnAway(name, input))}`,
      }, true)
    }
    if (requirement === "write") return write(name, input, signal, requestId, release, input, saveReceipt)
    return runtimeCall(name, input, signal, undefined, requestId, release, arrived)
  }

  // Right before a write, HEAD must still be on the state branch; it can move under a ready session. `sent` is what the agent sent, where `input` is only part of it.
  async function write(name, input, signal, requestId, release, sent, saveReceipt) {
    const inspection = await inspectStateBranch({ root: context.root.root, branch: context.stateBranchName, git })
    if (!inspection.ok) {
      context.stateBranch = inspection
      context.headTriggered = true
      admission.refresh({ force: true, waitMs: 0 })
      return refusal(name, "write", sent)
    }
    // With no state branch configured, the checkout still has to be on a branch Desk may write on: refuse before any tool touches a file.
    const branch = await inspectWriteBranch({ root: context.root.root, branch: context.stateBranchName, git })
    if (!branch.ok) {
      return turnedAwayResult(name, sent, { ...admission.snapshot().diagnostic, state: admission.snapshot().state, ...writeBranchProblem(branch) }, REQUIREMENT_TEXT.write)
    }
    if (signal?.aborted || disposed) return cancelled(name, sent)
    // The HEAD watcher can revoke the branch while Git is still returning its earlier answer.
    if (!requirementMet("write", context)) {
      return jsonResult({
        status: "degraded", state: admission.snapshot().state, tool: name, code: "state_branch_unverified",
        summary: `Desk lost confirmation of the branch while checking ${name}.`,
        fix: `Call desk_status to verify the branch before retrying. No operation was dispatched.${serverNote(turnAway(name, sent))}`,
      }, true)
    }
    const run = () => runtimeCall(name, input, signal, undefined, requestId, release, undefined, saveReceipt)
    return saveReceipt ? saveCall(name, input, saveReceipt, run) : run()
  }

  function refusal(name, requirement, input) {
    const snapshot = admission.snapshot()
    let { code, fix, blockers } = snapshot
    if (launcher?.mode !== "refuse" && requirement === "write" && context.stateBranch?.ok === false &&
        context.stateBranch.kind !== "head_unverified") {
      ({ code, fix, blockers } = stateBranchProblem(context.stateBranch, { automatic: !context.startupDone }))
    } else if (launcher?.blocksWrites && requirement === "write" && requirementMet("authority", context)) {
      ({ code, fix } = launcherReadOnlyOutcome(launcher))
    }
    const needs = requirement === "focus" && context.crewMemberRequired ? "a verified Crew member" : REQUIREMENT_TEXT[requirement]
    // Desk retries every other problem by itself, and a slow retry must still be here when the call comes back. What a launcher blocks stays blocked in this session.
    if (launcher?.mode === "refuse" || (launcher?.blocksWrites && requirement === "write")) return degradedResult(name, { ...snapshot.diagnostic, state: snapshot.state, code, fix, blockers }, needs)
    return turnedAwayResult(name, input, { ...snapshot.diagnostic, state: snapshot.state, code, fix, blockers }, needs)
  }

  function turnedAwayResult(name, input, fields, needs) {
    const restarting = turnAway(name, input)
    return degradedResult(name, { ...fields, restarting, fix: `${fields.fix ?? ""}${serverNote(restarting)}`.trim() || null }, needs)
  }

  function toolException(name, error, input) {
    const message = error instanceof Error ? error.message : String(error)
    log(`${name} failed: ${message}`)
    return degradedResult(name, {
      state: admission.snapshot().state,
      code: "tool_exception",
      fix: `${name} failed unexpectedly (${message}). Desk is still serving; retry the call, and if it fails the same way call desk_doctor and report the message.${serverNote(turnAway(name, input))}`,
      observed: { name: error instanceof Error ? error.name : "unknown", message },
    }, null)
  }

  async function deskStatus(input, signal) {
    // desk_status must answer at once whatever admission is doing: it starts or joins an attempt but waits only briefly for it, and the whole answer shares one time budget.
    const hosted = isHosted(env)
    const deadline = Date.now() + (hosted ? HOSTED_STATUS_BUDGET_MS : STATUS_BUDGET_MS)
    // An attempt that was already running (a slow restore, the import of the runtime) is joined, not waited on.
    await admission.refresh({ waitMs: STATUS_WAIT_MS, joinMs: 0 })
    const snapshot = statusSnapshot()
    let payload = baseDiagnostic(snapshot)
    // The admission state the payload is stamped with. A detail computed by this very call is read after `snapshot` was taken, so it can describe a session that was still admitting when admission reaches ready a moment later; stamping it with the later state would report ready next to detail from before it. It is stamped with the state it was computed under instead, and the next call reports the newer one.
    let stamped = null
    let detailFrom = null
    const arrived = statusSeq
    // A runtime swap clears authority before rechecking the roster. Never cache a workspace scope from that gap.
    const checkingMember = context.crewMemberRequired && !context.authorityAdmitted && !context.member?.problem
    const generation = contextGeneration
    let logCheck
    if (checkingMember && context.root && !context.resolutionFailed) {
      payload = { ...payload, detail_pending: true, root: { path: context.root.root, source: context.root.source } }
    } else if (canGiveDetail()) {
      // The slow search/index detail may never arrive within budget. Start a fresh, independent log check for this reply.
      logCheck = checkLogs({ root: context.root.root, env, person: context.person ?? null, siblingLogs, signal }, Math.max(0, deadline - Date.now()))
      // A computation that is still running and not yet stuck is joined; otherwise this call starts a new one. Either way the call waits only for what is left of its own budget.
      let run, joined, outcome
      do {
        const overdue = statusRun !== null && Date.now() - statusRun.started >= statusLimit
        if (overdue) statusLimit = Math.min(STATUS_RUN_LIMIT_MAX_MS, 2 * statusLimit)
        run = statusRun !== null && !overdue ? statusRun : startStatusRun(input, signal)
        joined = run.seq <= arrived
        outcome = await raceWithTimer(run.promise, Math.max(0, deadline - Date.now()))
      } while (hosted && joined && !outcome.timedOut && run.generation === contextGeneration)
      logCheck = await logCheck
      if (run.generation !== contextGeneration) {
        payload = { ...baseDiagnostic(statusSnapshot()), detail_pending: true,
          status_detail: "unavailable: the desk destination changed while this call ran, so its runtime status detail no longer applies; call desk_status again shortly" }
      } else if (!outcome.timedOut && outcome.value.error !== undefined) {
        const error = outcome.value.error
        payload = { ...payload, status_error: error instanceof Error ? error.message : String(error) }
      } else if (!outcome.timedOut && joined) {
        // The joined computation answered in time, but it started before this call, so its detail is marked with when it started.
        payload = { ...outcome.value.payload, status_detail: `cached: this detail comes from a runtime status computation (search, index and cards) that was already running when this call arrived; it started at ${run.at}.`, status_detail_from: run.at }
        detailFrom = run.at
      } else if (!outcome.timedOut) {
        payload = outcome.value.payload
        detailFrom = run.at
        stamped = snapshot
      } else {
        const why = joined
          ? `a runtime status computation (search, index and cards) that started at ${run.at} is still running`
          : "the runtime status (search, index and cards) did not answer within this call's budget"
        // The session admitted this root before the runtime's status was asked for it, so the answer names the desk even though the rest of the detail is not loaded yet.
        payload = lastStatusDetail === null
          ? { ...payload, detail_pending: true, root: { path: context.root.root, source: context.root.source, ...(context.root.cwd_mismatch ? { cwd_mismatch: context.root.cwd_mismatch } : {}) }, status_detail: `unavailable: ${why}; call desk_status again shortly` }
          : { ...lastStatusDetail.payload, status_detail: `cached: ${why}; this detail is from ${lastStatusDetail.at} (${ageSeconds(lastStatusDetail.at)} s old). Call desk_status again shortly for a fresh one.`, status_detail_from: lastStatusDetail.at }
        detailFrom = lastStatusDetail?.at ?? null
      }
    }
    if (admission.running && snapshot.state === "ready" && context.phase?.name === "resolving_inputs" &&
        !context.resolutionFailed) {
      // No root is named either: the destination is the very thing being verified.
      payload = detailFrom === null
        ? { ...payload, detail_pending: true, root: undefined,
          status_detail: "unavailable: no completed same-context runtime detail; destination verification is pending. Call desk_status again shortly." }
        : { ...payload, status_detail_from: detailFrom,
          status_detail: `${payload.status_detail ?? "cached: this detail belongs to the currently admitted context."} Destination verification is pending; this detail is not permission to dispatch an operation.` }
    }
    // A joined or cached detail may predate an edit or a resolution. Never replay its recovery commands.
    if (payload.status_detail_from) delete payload.desk_log_conflicts
    if (logCheck && generation === contextGeneration && !context.resolutionFailed && context.phase?.name !== "resolving_inputs") {
      payload = { ...payload, ...logCheck }
    }
    // Only a detail this call computed itself knows the saves waiting now. An earlier one misses a save cut off since and repeats one that has landed (#3731).
    // While the destination is verified again, an answer still gives the admitted desk's detail if it has one, so its saves are read again too.
    if (logCheck && stamped === null && generation === contextGeneration && !context.resolutionFailed && context.runtimeServer.savesStillWaiting &&
        (context.phase?.name !== "resolving_inputs" || detailFrom !== null)) {
      const { waiting_saves: _earlier, ...rest } = payload
      const saves = context.root.worktree ? [] : context.runtimeServer.savesStillWaiting({ root: context.root.root, env, budgetMs: WAITING_SAVES_BUDGET_MS })
      payload = { ...rest, ...(saves.length > 0 ? { waiting_saves: saves } : {}) }
    }
    // Search status comes straight from the session's search engine, which answers at once. The runtime status run
    // also carries it, but on a large desk that run rarely finishes within this call's budget.
    if (context.search) payload = { ...payload, search: context.search.searchStatus() }
    const admitted = withAdmission(payload, stamped ?? statusSnapshot())
    // Who is serving comes from this process, never from the slow runtime status, so every answer carries it; only the fields that status fills can be pending, and the answer names them.
    const pluginUpdate = pluginUpdateFn({ env, pluginRoot: deskPluginRoot(env), homeDir: os.homedir(), skip: [] }) ?? null
    const full = {
      ...admitted,
      runtime: { ...admitted.runtime, ...servingIdentity() },
      ...(pluginUpdate === null ? {} : { plugin_update: pluginUpdate }),
      ...(payload.detail_pending === true ? { pending: PENDING_STATUS_FIELDS.filter((field) => payload[field] === undefined) } : {}),
    }
    if (input?.detail === true && deps.replaceStalled) {
      const working = !disposed && !stepOverdue() && payload.detail_pending === true && statusRun !== null
      detailOwedUntil = working ? Date.now() + KEEP_MS : 0
      updateHold()
    }
    // Compact unless asked: the full payload is tens of KB, and an agent only wants "ready or not, and what do I do".
    const answer = input?.detail === true ? full : compactStatus(full)
    if (pushesHeld(env)) answer.pushes = `${heldBy(env)} Desk's pushes${context.root?.worktree ? ", and Desk refuses writes in this linked worktree meanwhile" : ", so saves stay on this machine"}. ${LIFT_HOLD}`
    Object.assign(answer, machineDeskAnswer({ root: full.root?.path ?? context.root?.root ?? null, env, wanted: input?.desk }))
    return jsonResult(withStaleCardLead(answer, context.root ? staleCard.lead() : null))
  }

  function statusSnapshot() {
    const snapshot = admission.snapshot()
    if (admission.running && snapshot.code === "no_desk_root") {
      // A retry may have new host evidence while the last settled outcome is
      // still no-root. Report the pending attempt, not obsolete setup advice.
      const summary = "Desk is admitting this session's destination; operations wait for verification."
      return {
        ...snapshot, state: "admitting", code: null, summary,
        fix: "Call desk_status again after admission completes.",
        diagnostic: {
          mode: "admitting", summary,
          ...(context.root && !context.resolutionFailed
            ? { root: { path: context.root.root, source: context.root.source } } : {}),
        },
      }
    }
    return admission.running && snapshot.state === "ready" &&
      (context.phase?.name !== "resolving_inputs" || context.resolutionFailed || !context.authorityAdmitted)
      ? { ...snapshot, state: "admitting", code: null, diagnostic: null,
        summary: "Desk is verifying this session's destination; operations wait for resolution.",
        fix: "Call desk_status, then retry once destination verification completes." }
      : snapshot
  }

  // Starts a runtime status computation. Its detail is kept even when it arrives after the call that started it has answered, so the next call serves it, marked cached with when it was computed. An abandoned computation that finishes late never replaces a detail from a newer one.
  function startStatusRun(input, signal) {
    retireStatusRun(Object.assign(new Error("Call desk_status again: runtime status run exceeded its lifetime"), { code: "desk_session_call_desk_status_again_runtime" }))
    const run = { at: new Date().toISOString(), started: Date.now(), seq: (statusSeq += 1), generation: contextGeneration,
      controller: new AbortController(), runtimeServer: context.runtimeServer }
    run.signal = signal ? AbortSignal.any([signal, run.controller.signal]) : run.controller.signal
    // Capture before the asynchronous status call yields to a new admission.
    const request = {
      deskRoot: context.root.root, name: "desk_status", input, person: context.person ?? null, env,
      statusContext: { ...statusContext(context.search), separateLogCheck: true },
      signal: run.signal,
    }
    const runtimeServer = context.runtimeServer
    run.promise = Promise.resolve()
      .then(statusReaderOutcome)
      .then((retirementError) => {
        if (retirementError) throw retirementError
        run.signal.throwIfAborted()
        return runtimeServer.callTool(request)
      })
      .then((value) => {
        const payload = JSON.parse(value.content[0].text)
        // A runtime status that failed is an error, not a detail: served as a detail it reads as a ready answer with no root.
        if (value.isError) throw new Error(payload.message ?? value.content[0].text)
        // Room for the next one to be as slow, and the first limit again once they are quick.
        if (statusRun === run) statusLimit = Math.min(STATUS_RUN_LIMIT_MAX_MS, Math.max(statusRunLimitMs, 2 * (Date.now() - run.started)))
        if (!disposed && run.generation === contextGeneration &&
            (lastStatusDetail === null || lastStatusDetail.seq < run.seq)) lastStatusDetail = { payload, at: run.at, seq: run.seq }
        return { payload }
      })
      .catch((error) => ({ error }))
      .finally(() => {
        retainStatusReader(run)
        // An abandoned run ends nothing: the one that replaced it still owes the detail.
        if (statusRun === run) {
          statusRun = null
          detailEnded()
        }
      })
    statusRun = run
    return run
  }

  function ageSeconds(at) {
    return Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))
  }

  // `promise` never rejects: a status run settles with its payload or its error.
  function raceWithTimer(promise, ms) {
    let timer
    return Promise.race([
      promise.then((value) => ({ value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
  }

  async function holdPushes(hold) {
    const refused = (code, fix) => jsonResult({ status: "refused", code, fix }, true)
    if (isHosted(env)) return refused("hosted_pushes", "Save only what may be pushed: a hosted Desk keeps nothing except what it pushes.")
    if (launchedDeferred(env)) {
      if (!hold) return refused("launcher_deferred", "Start Desk without `--publication deferred` to push: whoever started this session turned pushing off.")
      // The session's hooks and problem filer can't see the launcher's choice, so the hold is kept as well.
      const kept = canHoldPushes(env)
      if (kept) setPushHold(env, true)
      return jsonResult({ status: "ok", pushes: "held", note: `Desk was started without pushing, so this session's saves already stay on this machine. ${kept ? "Desk files no problem reports either." : "Desk can still file a problem report on GitHub, because this host doesn't tell it which session this is."}` })
    }
    if (!canHoldPushes(env)) return refused("no_session_to_hold", "Make no Desk writes that must not be pushed: this host doesn't tell Desk which session it is, so it can't hold pushes. Starting Desk with `--publication deferred` can.")
    const was = pushesHeld(env)
    setPushHold(env, hold)
    if (hold) {
      const saves = context.root?.worktree ? "Desk refuses writes in this linked worktree meanwhile, because it could only publish them"
        : "saves are committed on this machine and Desk doesn't push them, a save from a moment ago included"
      return jsonResult({ status: "ok", pushes: "held", note: `${heldBy(env)} Desk's pushes: ${saves}. Desk files no problem reports either. A push already under way can still finish, and another session on this desk can push these commits with its own. ${LIFT_HOLD}` })
    }
    if (!was) return jsonResult({ status: "ok", pushes: "on", note: "Nothing was held. Desk pushes its saves as usual." })
    const root = context.root?.root
    const push = root === undefined ? "not_ready" : await (deps.schedulePush ?? (await import("./sync-worker.js")).schedulePush)({ root, env })
    return jsonResult({ status: "ok", pushes: "on", note: push === "pending"
      ? "The hold is over. Desk started pushing the waiting saves in the background; desk_status shows any problem."
      : push === "skipped" ? "The hold is over. This checkout is a linked worktree or on a feature branch, and Desk won't push commits made there during the hold: run `git log HEAD --not --remotes` in the desk, and take any Desk saves it lists to the default branch yourself."
      : "The hold is over, but Desk started no push, so what waited is still only on this machine. Run `git log HEAD --not --remotes` in the desk to see it." })
  }

  async function deskDoctor(input, signal, release) {
    let format
    try {
      format = diagnosticFormat(input)
    } catch (error) {
      // Only the validator's own input error is an input error; anything else is a real failure for the caller to report.
      if (!(error instanceof TypeError)) throw error
      return { content: [{ type: "text", text: error.message }], isError: true }
    }
    if (input.repair !== undefined && !DOCTOR_REPAIRS.includes(input.repair)) {
      return { content: [{ type: "text", text: `unsupported repair; use one of: ${DOCTOR_REPAIRS.join(", ")}` }], isError: true }
    }
    if (input.reindex === true) {
      if (!requirementMet("search", context)) return refusal("desk_doctor", "search", input)
      return runtimeCall("desk_doctor", { reindex: true }, signal)
    }
    if (input.factory_consent !== undefined) {
      // The answer touches no desk file, so the next call need not wait for it; asking GitHub for the account can take a while.
      release?.()
      const result = await answerFactoryConsent({ env, deskRoot: context.root?.root ?? null, answer: input.factory_consent })
      return jsonResult(result, result.status === "refused")
    }
    if (format === "preview") {
      return jsonResult(previewRuntimeSnapshot(admission.snapshot().state === "ready" ? "ready" : "diagnostic", { deskVersion: servingIdentity().plugin.version }))
    }
    if (input.repair === STATE_BRANCH_REPAIR) return switchStateBranch(release)
    if (input.repair === CARD_FRONTMATTER_REPAIR) {
      if (!requirementMet("write", context)) return refusal("desk_doctor", "write", input)
      return write("desk_doctor", { repair: CARD_FRONTMATTER_REPAIR }, signal, undefined, undefined, input)
    }
    const snapshot = statusSnapshot()
    let payload = baseDiagnostic(snapshot)
    if (context.runtimeServer && context.root && !context.resolutionFailed && launcher?.mode !== "refuse") {
      payload = JSON.parse((await runtimeCall("desk_doctor", { format }, signal)).content[0].text)
    }
    const admitted = withAdmission(payload, snapshot)
    const identity = servingIdentity()
    const summary = identity.plugin_manifest === "missing" && snapshot.state === "ready"
      ? `${admitted.summary}\n\nPlugin manifest\n  The serving Desk ${identity.plugin.version} stays ready in memory, though plugin.json is gone from disk; runtime refresh replaces it with a complete release copy on the next check.`
      : admitted.summary
    return jsonResult({
      ...admitted,
      summary,
      runtime: { ...admitted.runtime, ...identity },
      repairs_available: DOCTOR_REPAIRS,
    })
  }

  async function switchStateBranch(release) {
    const branch = context.stateBranchName
    if (!context.root || typeof branch !== "string") {
      return jsonResult({
        status: "refused",
        repair: STATE_BRANCH_REPAIR,
        reason: "no_state_branch",
        fix: "This session has no state branch: the host passes --state-branch <name> (or desk.state_branch in the activation config) when a checkout must stay on one branch.",
      }, true)
    }
    const inspection = await inspectStateBranch({ root: context.root.root, branch, git })
    if (inspection.ok) {
      return jsonResult({ status: "ok", repair: null, summary: `Already on the state branch ${branch}.`, state: admission.snapshot().state })
    }
    const repaired = await repairStateBranch({ inspection, git, filesInWay })
    if (!repaired.repaired) {
      const problem = stateBranchProblem(inspection, { failedRepair: repaired })
      return jsonResult({ status: "refused", repair: STATE_BRANCH_REPAIR, code: problem.code, blockers: problem.blockers, fix: problem.fix }, true)
    }
    context.pendingRepairs.push(recordRepair(repaired.line))
    const verification = { root: context.root.root, branch, gitDir: inspection.gitDir, readyAttempt: null, replied: false }
    context.branchRepair = verification
    // A gate timeout returns the current snapshot, not an outcome from the
    // running attempt. It must not return readiness from before the switch.
    context.stateBranch = { ...context.stateBranch, ok: false, kind: "head_unverified" }
    invalidateStatus()
    if (admission.snapshot().state === "ready") admission.fail({ ...headUncertainOutcome(), repair: repaired.line })
    release()
    let snapshot = await admission.refresh({ force: true, waitMs: BRANCH_CHECK_WAIT_MS })
    verification.replied = true
    if (context.branchRepair === verification && verification.readyAttempt !== null) context.branchRepair = null
    if (snapshot.state === "ready" && verification.readyAttempt !== snapshot.attempts) {
      // Admission can be ready for different inputs without verifying this repair.
      const unverified = headUncertainOutcome()
      snapshot = { ...unverified, state: `degraded:${unverified.code}` }
    }
    // When admission after the switch is not ready, say why. The answer is often pasted into a public report, so it
    // carries only the error's name, message and code, with credentials and machine paths redacted; desk_status
    // {detail:true} keeps the full diagnostic.
    const why = snapshot.state === "ready" ? {} : switchFailureReason(snapshot)
    return jsonResult({ status: "ok", repair: repaired.line, state: snapshot.state, code: snapshot.code, fix: snapshot.fix, ...why })
  }

  // After the handshake, an exception nothing else caught (index.js's process handlers report it here): record it, keep serving, and re-admit on the backoff.
  function recordException(kind, error) {
    const message = error instanceof Error ? error.message : String(error)
    context.exceptions = [...context.exceptions, { at: new Date().toISOString(), kind, message }].slice(-5)
    if (disposed) {
      log(`caught ${kind} during shutdown: ${message}`)
      return
    }
    log(`caught ${kind} after the handshake: ${message}; Desk keeps serving and re-admits`)
    // The search engine runs in this process and may be what failed: re-admission starts a new one.
    forgetSearch()
    return admission.fail({
      code: "runtime_exception",
      summary: `Desk caught an unexpected ${kind.replace("_", " ")} after the handshake: ${message}`,
      fix: `Desk kept serving and re-admits in the background (call desk_status to retry now); no restart is needed. If it repeats, call desk_doctor and report the message: ${message}`,
      diagnostic: { mode: "degraded", observed: { kind, message } },
    })
  }

  function withAdmission(payload, snapshot) {
    const ready = snapshot.state === "ready"
    const starting = !disposed && snapshot.state === "admitting" && admission.snapshot().state === "admitting"
    // After the first start, an answer that says to wait for the running attempt keeps or replaces this server too.
    const waiting = starting || (admission.running && (snapshot.state === "admitting" || (deps.replaceStalled && context.phase !== null && (!ready || stepOverdue()))))
    const phase = { ...phaseFields(), ...(waiting ? { restarting: turnAway() } : {}) }
    const startup = starting ? startingStatus(phase) : null
    return {
      ...payload,
      status: ready ? payload.status ?? "ok" : STATUS_BY_STATE[snapshot.code] ?? (snapshot.state === "admitting" ? "admitting" : "degraded"),
      state: snapshot.state,
      code: snapshot.code,
      fix: startup?.fix ?? (`${snapshot.fix ?? ""}${serverNote(phase.restarting)}`.trim() || null),
      ...(startup === null ? {} : { summary: startup.summary }),
      repair: snapshot.repair,
      admission: {
        state: snapshot.state,
        code: snapshot.code,
        // The session's first admission is still running (no attempt has settled yet): every tool call waits for it, so the compact answer says Desk is still starting. A re-check of an admitted desk is not a start.
        starting,
        summary: startup?.summary ?? snapshot.summary,
        blockers: snapshot.blockers,
        attempts: snapshot.attempts,
        failures: snapshot.failures,
        since: snapshot.since,
        next_retry_at: snapshot.next_retry_at,
        ...phase,
        state_branch: branchSummary(context.stateBranch),
        search: context.search ? "started" : "not_started",
        writes: !disposed && !admission.running && requirementMet("write", context) ? "available" : "refused",
        exceptions: context.exceptions,
        launcher: launcher === null ? null : { code: launcher.code, reason: launcher.reason, mode: launcher.mode },
        last_start: lastStartPath({ stateDir: deskStateDir, root: context.root?.root ?? null }),
        // Milliseconds from this process's start to its first tools/list answer, or null before it: the host's wait for Desk's tools.
        handshake_ms: deps.handshakeMs?.() ?? null,
      },
    }
  }

  recordLastStart(admission.snapshot())

  // Older Desk versions ran a readiness controller that kept a folder per desk under readinessStateHome. Desk no longer creates them; older versions still running may.
  function scheduleLeftoverRemoval() {
    if (typeof readinessStateHome !== "string" || leftoversTimer !== null) return
    leftoversTimer = setTimeout(() => {
      void Promise.resolve().then(() => removeLeftovers({ stateHome: readinessStateHome }))
        .then((result) => { if (result.removed > 0) log(`removed ${result.removed} folder(s) older Desk versions' readiness controllers left in ${readinessStateHome}`) })
        .catch((error) => log(`could not remove old readiness folders in ${readinessStateHome}: ${describe(error)}`))
        .then(async () => {
          const mirrorPath = runtimeIdentity({ env, runtime: context.runtime }).source_mirror_path
          const { removed } = mirrorPath === null ? { removed: 0 } : await removeRuntimes({ mirrorPath })
          if (removed > 0) log(`removed ${removed} unpacked Desk release(s) nothing uses`)
        })
        .catch((error) => log(`could not remove old unpacked Desk releases: ${describe(error)}`))
    }, deps.leftoversDelayMs ?? LEFTOVERS_DELAY_MS)
    leftoversTimer.unref?.()
  }

  return {
    admission,
    context,
    callTool,
    updateAnswered,
    focusSnapshot,
    restoreFocus,
    recordException,
    /** The plugin folder the serving runtime loaded from (the newest release's copy after a swap), for what the runtime itself produces, such as the boot. */
    servingPluginRoot: () => runtimeIdentity({ env, runtime: context.runtime }).plugin_root,
    start: () => {
      scheduleLeftoverRemoval()
      return admission.start()
    },
    /** Resolves once every start record so far is written. For tests that read a record right after a state change; dispose waits on the writer itself. */
    lastStartWritten: () => lastStart.written(),
    dispose() {
      disposed = true
      for (const abort of [...activeRestores]) abort()
      invalidateStatus()
      const attempt = admission.dispose()
      clearTimeout(leftoversTimer)
      closeHeadWatch()
      let attemptTimer
      const attemptStopped = Promise.race([
        attempt,
        new Promise((resolve) => { attemptTimer = setTimeout(resolve, deps.disposeAdmissionWaitMs ?? DISPOSE_ADMISSION_WAIT_MS) }),
      ]).finally(() => clearTimeout(attemptTimer))
      // The search engine closes as soon as operations, the pending HEAD sample and status readers are done, alongside the
      // attempt wait, so the front door's shutdown limit is never spent waiting for admission first. The retained HEAD
      // sample closes and forgets its own descriptor in its finally, so after it settles nothing can throw before the
      // engine is released.
      const retired = Promise.all([operationTail, headSample, statusReaderOutcome()]).then(([, , retirementError]) => {
        forgetSearch()
        return retirementError
      })
      return Promise.all([retired, attemptStopped, lastStart.written()]).then(async ([retirementError]) => {
        // An attempt that finished during the attempt wait may have started an engine after disposal began.
        forgetSearch()
        await searchClosed
        if (retirementError) throw retirementError
      })
    },
  }
}

const STATUS_BY_STATE = { no_desk_root: "setup_required" }
const REQUIREMENT_TEXT = {
  read: "the desk root and the Desk runtime",
  focus: "the desk root and the Desk runtime",
  search: "the session's search engine",
  write: "admitted write authority and the checkout on its state branch",
}
const SEARCH_FIX = "Desk serves reads and writes without its search engine (exact-word search and the newest-first listing read the files directly) and starts it again in the background after 1, 2, 5, 10 and 30 s, then every 60 s. Call desk_status to retry now; only desk_doctor with `reindex: true` waits for the search engine, and recall answers with exact-word matches until it starts."
function degradedResult(name, fields, needs) {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ...fields,
        status: "degraded",
        tool: name,
        summary: needs === null
          ? `${name} failed unexpectedly; Desk is still serving.`
          : `${name} needs ${needs}, which Desk has not admitted yet (${fields.code}).`,
      }, null, 2),
    }],
    isError: true,
  }
}

// The desk_status fields only the runtime's status computation fills.
const PENDING_STATUS_FIELDS = ["activation", "write_scope", "sync", "active_tasks", "factory"]

function baseDiagnostic(snapshot) {
  return snapshot.diagnostic ?? {
    mode: snapshot.state === "admitting" ? "admitting" : "degraded",
    summary: snapshot.summary,
  }
}

function branchSummary(inspection) {
  if (!inspection) return null
  return {
    branch: inspection.branch,
    checked: inspection.checked,
    ok: inspection.ok,
    kind: inspection.kind,
    head: inspection.head ?? null,
  }
}

function jsonResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

function describe(error) {
  return typeof error?.message === "string" ? error.message : String(error)
}

// Errors arrive as Error objects, or as plain objects from the admission worker: keep their name, code and fields either way.
function observed(error) {
  return {
    name: error instanceof Error || typeof error?.name === "string" ? error.name : "unknown",
    message: describe(error),
    ...(typeof error?.code === "string" ? { failure_code: error.code } : {}),
    ...(error?.diagnostic ? { diagnostic: error.diagnostic } : {}),
    // An activation failure carries its own terminal envelope: keep it whole.
    ...(error?.status === "terminal"
      ? { failure: { phase: error.phase, code: error.code, retryable: error.retryable, expected: error.expected, observed: error.observed, automatic_actions: error.automatic_actions } }
      : {}),
  }
}

function rootOutcome(error, deps) {
  if (error?.code === "DESK_ROOT_NOT_FOUND") {
    const diagnostic = deps.setupDiagnostic(error)
    return {
      state: "degraded",
      code: "no_desk_root",
      summary: diagnostic.summary,
      fix: diagnostic.remediation[0].message,
      diagnostic,
    }
  }
  if (error?.code === "ACTIVATION_CONFIG_INVALID") return activationOutcome(error)
  const diagnostic = { mode: "degraded", observed: observed(error), root: boundRoot(error) }
  if (error?.source === "env:DESK" && error.problem === "does not exist") {
    const { paths_tried, binding_path } = deps.setupDiagnostic(error)
    Object.assign(diagnostic, { paths_tried, binding_path })
  }
  return {
    state: "degraded",
    code: "root_unavailable",
    summary: error?.code === "project_unopenable" ? describe(error) : `The bound desk root is unavailable, and Desk does not fall back to another desk: ${describe(error)}`,
    fix: rootUnavailableFix(error),
    diagnostic,
  }
}

// The explicit binding that named the missing root, so desk_status names the configured path and where it came from.
function boundRoot(error) {
  return {
    path: typeof error?.path === "string" ? error.path : null,
    source: typeof error?.source === "string" ? error.source : null,
    problem: typeof error?.problem === "string" ? error.problem : null,
    activation_config: typeof error?.activation_config === "string" ? error.activation_config : null,
  }
}

function rootUnavailableFix(error) {
  const missing = typeof error?.path === "string" ? error.path : "the desk root"
  const recheck = "then call desk_status: Desk rechecks the root in place, with no restart."
  if (error?.code === "desk_worktree_unavailable" || error?.code === "root_unavailable") return describe(error)
  if (error?.code === "project_unopenable") return `Allow access to the ${error.blocked}, ${recheck} To name a desk instead, start Desk with --root <path> and reconnect the Desk MCP server.`
  if (error?.source === "activation-config") {
    return `The saved desk binding ${error.activation_config} names ${missing}, which could not be validated. Restore access to that existing desk or correct the saved association through its authorized configuration; ${recheck}`
  }
  if (error?.source === "env:DESK") {
    const create = error.problem === "does not exist" ? " To start a new desk there, follow desk:first-run-bootstrap, Entrance A. Check for an existing desk and ask before creating one." : ""
    return `The DESK environment variable names ${missing}.${create} Restore access to an existing desk or correct the explicit destination in the environment that launches Desk and reconnect the Desk MCP server; ${recheck}`
  }
  return `Restore access to the intended desk at ${missing} or correct the explicit destination the host passes; ${recheck}`
}

function activationOutcome(error) {
  const code = error?.code === "activation_policy_invalid" ? "activation_policy_invalid" : "activation_config_invalid"
  const what = code === "activation_policy_invalid" ? "the desk_runtime policy in the activation config" : "the activation config"
  return {
    state: "degraded",
    code,
    summary: `Desk cannot use ${what}: ${describe(error)}`,
    fix: `Fix ${what} (${describe(error)}), then call desk_status: Desk rereads it in place.`,
    diagnostic: { mode: "degraded", observed: observed(error) },
  }
}

function admissionOutcome(error) {
  const message = describe(error)
  if (error?.code === "authority_invalid") {
    return {
      state: "degraded",
      code: "authority_invalid",
      summary: `Desk write authority was not admitted: ${message} Reads are available; writes are refused.`,
      fix: "Make the write authority match the readiness policy. If the fix is in the activation config or the authority provider's data, fix it and call desk_status: Desk rechecks it in place. If the fix is the --person launch argument (a person-scoped policy needs --person <alias>; a workspace policy must not pass a different --person), correct it in the host's MCP configuration and reconnect the Desk MCP server, because launch arguments are read once at start.",
      diagnostic: { mode: "degraded", observed: observed(error) },
    }
  }
  return exceptionOutcome(error)
}

const MEMBER_UNKNOWN = "crew_member_unknown"

// A Crew workspace session whose person is not known: reads work, writes are refused, and `fix` is the one plain message.
function memberUnknownOutcome(member, message) {
  return {
    state: "degraded",
    code: MEMBER_UNKNOWN,
    summary: `${message} Reads are available; writes are refused.`,
    fix: message,
    diagnostic: { mode: "degraded", member: { problem: member.problem, logins: member.logins } },
  }
}

function searchUnavailableOutcome(error) {
  return {
    state: "degraded",
    code: "search_unavailable",
    summary: `Desk's search engine could not start (${describe(error)}).`,
    fix: SEARCH_FIX,
    diagnostic: { mode: "degraded", observed: observed(error) },
  }
}

function launcherRefusedOutcome(launcher) {
  return {
    state: "degraded",
    code: launcher.code,
    summary: `Desk's launcher started it in refuse mode: ${launcher.reason}. Every data tool is refused; desk_status and desk_doctor answer.`,
    fix: `The launcher could not trust the running code or its authority data (${launcher.code}: ${launcher.reason}). Fix what that names (for example, refresh the plugin cache), then reconnect the Desk MCP server so the launcher checks again.`,
    diagnostic: { mode: "refused", launcher: { code: launcher.code, reason: launcher.reason } },
  }
}

function launcherReadOnlyOutcome(launcher) {
  return {
    state: "degraded",
    code: launcher.code,
    summary: `Desk's launcher allows reads only: ${launcher.reason}.`,
    fix: `The launcher could not prove this session's write identity or checkout state (${launcher.code}: ${launcher.reason}). Reads keep working. Fix what that names, then reconnect the Desk MCP server so the launcher checks again.`,
    diagnostic: { mode: "read_only", launcher: { code: launcher.code, reason: launcher.reason } },
  }
}

// The desks registered on this machine, read from the registry file (never the desk root, so it answers while admitting too); `desk` resolves one by name, repo or owner.
function machineDeskAnswer({ root, env, wanted }) {
  const machine = readMachineDesks({ homeDir: env.HOME || os.homedir(), root, env })
  const answer = { machine_desks: machine.map(({ name, path, owner, remote, kind, present, current }) => ({ name, path, owner, remote, kind, present, current })) }
  if (typeof wanted === "string" && wanted.trim() !== "") {
    const found = resolveMachineDesk(wanted, machine)
    answer.machine_desk = found.desk === undefined ? { problem: found.problem } : { name: found.desk.name, path: found.desk.path, owner: found.desk.owner, remote: found.desk.remote }
  }
  return answer
}
