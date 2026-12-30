import * as path from "node:path"
import { deskRelativePath, personPrefix } from "../util/paths.js"
import { memberMessage } from "../desk/crew-member.js"
import { deskVersion } from "../package-metadata.js"
import { activeTasks } from "../desk/active-tasks.js"
import { frictionBacklogSummary } from "../desk/friction-rollup.js"
import { factoryStatusAsync } from "./factory-context.js"
import { pullStillFailing } from "../runtime/health.js"
import { readUpstreamRefs } from "../runtime/fast-refs.js"
import { crewCountSource } from "../runtime/unmerged-saves.js"
import { aheadBehindCountsAsync, blockDeliveredAsync, hasRemoteConfiguredAsync, overdueSaveAsync, readFetchOkAt, readSyncStatus, replayRetryState, retrySaves, staleCheckoutWarning, stillHeldBackAsync, waitForStatusGitReads, warmStatusGitReads, WORKTREE_SYNC } from "../runtime/sync-worker.js"
import { replayDiagnostic, scrubPublicGitText } from "../runtime/argv-safe-reason.js"
import { blockingEntriesFor } from "../runtime/admission-isolation.js"
import { alsoHeldBackWords, recentOldCopies } from "../runtime/checkout-words.js"
import { hookRefusedFix } from "../runtime/pr-publication.js"
import { rootStatus } from "../runtime/status-root.js"
import { savesStillWaiting } from "../runtime/waiting-saves.js"


// desk_status's inputs are read elsewhere: `detail` where the answer is shaped for the caller (runtime/desk-session.js, which
// compacts the payload built here unless `detail: true`), and `has_instructions` by a hosted Desk's startup wrapper
// (runtime/hosted.js); this function always builds the full payload. Listed here so
// __tests__/tool_schema_parity.test.js checks the schema against it like every other tool.
export const DESK_STATUS_FIELDS = ["detail", "desk", "has_instructions"]

/**
 * `desk_status`'s own read of sync state (spec §2's "desk_status surfaces
 * sync state"; controller ruling 5) -- local-only, no network call: a plain
 * desk with no remote (or no git repo at all -- the same `git remote`
 * failure either way) reports the literal string `"no remote configured"`;
 * otherwise `{ ahead, behind }` come from one local `git rev-list` against
 * the already-known upstream (whatever the last `fetch` saw -- this never
 * fetches itself), `null` counts (no upstream yet) reported as `0`/`0`, and
 * `last_push_at`/a blocked reason come from the push worker's own status
 * file (`readSyncStatus`) -- never recomputed here, since only the worker
 * itself (`runtime/sync-worker.js`) and the SessionEnd safety net
 * (`finalUnpushedCheck`) ever decide what "blocked" means.
 */
async function syncStatus({ deskRoot, env, signal, worktree }) {
  if (worktree) {
    const last = readSyncStatus({ root: deskRoot, env })?.worktree_pr
    return last ? `${WORKTREE_SYNC}. Last verified pull request: ${last.url}` : WORKTREE_SYNC
  }
  if (!await hasRemoteConfiguredAsync(deskRoot, { signal })) return "no remote configured"
  const recorded = readSyncStatus({ root: deskRoot, env })
  // How the last pull ended, when it failed: ahead/behind alone read "in sync" after an unreachable remote.
  const lastPull = pullStillFailing({ lastPull: recorded?.last_pull, lastPushAt: recorded?.last_push_at ?? null, fetchedAt: readFetchOkAt({ root: deskRoot, env }) })
    ? { last_pull: recorded.last_pull }
    : {}
  const sloBreaches = recorded?.publication_slo_breaches > 0 ? { publication_slo_breaches: recorded.publication_slo_breaches } : {}
  const counts = await aheadBehindCountsAsync({ root: deskRoot, signal })
  // A file settled since the last sync is not in the way any more, so only the ones that still are get named.
  const stuckOn = recorded?.checkout?.reason === "local_changes" && recorded.checkout.paths?.length > 0
    ? await stillHeldBackAsync({ root: deskRoot, checkout: recorded.checkout, signal })
    : recorded?.checkout
  const checkoutWarning = staleCheckoutWarning({ root: deskRoot, env, recorded: { ...recorded, checkout: stuckOn }, counts })
  const stale = checkoutWarning ? { checkout: stuckOn, checkout_warning: checkoutWarning } : {}
  const oldCopies = recentOldCopies(recorded?.old_copies)
  const settled = oldCopies.length ? { old_copies: oldCopies } : {}
  const overdue = await overdueSaveAsync({ root: deskRoot, env, signal, blocked: recorded?.blocked ? recorded.reason : null })
  const oldest = overdue ? { oldest_unpublished: overdue } : {}
  const delivery = recorded?.crew_delivery
  const countMatches = source => {
    if (!source) return false
    const refs = readUpstreamRefs(deskRoot)
    return refs && source === crewCountSource(delivery, refs, recorded.unpushed)
  }
  // Once the remote has the commits a block counted, the block is out of date, whoever pushed them (#3846).
  if (recorded?.blocked && !await blockDeliveredAsync({ root: deskRoot, recorded, signal })) {
    const paths = Array.isArray(recorded.paths) ? [...new Set(recorded.paths)] : []
    const blocking = blockingEntriesFor(recorded)
    return {
      blocked: true,
      reason: recorded.reason ?? null,
      ...(typeof recorded.at === "string" ? { failed_at: recorded.at } : {}),
      paths,
      ...(blocking.length > 0 ? { blocking } : {}),
      ...(recorded.partial_delivery === true ? { partial_delivery: true } : {}),
      unpushed: !delivery || countMatches(recorded.blocked_count_source) ? recorded.unpushed ?? null : null,
      ahead: counts?.ahead ?? null,
      behind: counts?.behind ?? null,
      ...(recorded.reason === "replay_failed" ? {
        ...(recorded.replay_safe_error === recorded.error && typeof recorded.error === "string" && recorded.error.trim() !== ""
          ? { error: scrubPublicGitText(recorded.error) }
          : replayDiagnostic(recorded.error) ? { error: replayDiagnostic(recorded.error) } : {}),
        retry_state: replayRetryState({ root: deskRoot, env, failedAt: recorded.at }),
      } : {}),
      ...(recorded.reason === "publication_blocked" || recorded.reason === "admission_blocked"
        ? { error: recorded.error ?? null, ...(recorded.reason === "publication_blocked" ? { publication: recorded.publication ?? null } : {}) }
        : ["pending_unreadable", "publication_unverified"].includes(recorded.reason) && typeof recorded.error === "string" && recorded.error.trim() !== ""
          ? { error: recorded.error }
          : recorded.reason === "hook_refused" ? { fix: hookRefusedFix(deskRoot) }
          : {}),
      ...sloBreaches,
      ...settled,
      // Named from the first sync, not after the hour a stale checkout waits: settling only the block would leave it stuck.
      ...(alsoHeldBackWords(stuckOn) ? { checkout: stuckOn } : {}),
      ...stale,
      ...lastPull,
      ...oldest,
    }
  }
  // A merge receipt can arrive before the worker knows which saves it skipped.
  const verified = delivery && recorded.checkout?.state === "behind" && recorded.unpushed === 0 && countMatches(recorded.checkout.counted)
  const heldBack = !delivery && counts?.behind > 0 ? await stillHeldBackAsync({ root: deskRoot, checkout: recorded?.checkout, signal }) : null
  return {
    blocked: false,
    ...(verified ? { checkout: { state: "behind", reason: recorded.checkout.reason }, unpushed: recorded.unpushed }
      : delivery ? { unpushed: null }
      : heldBack ? { checkout: heldBack } : {}),
    ahead: counts?.ahead ?? 0,
    behind: counts?.behind ?? 0,
    last_push_at: recorded?.last_push_at ?? null,
    ...(recorded?.publication ? { publication: recorded.publication } : {}),
    ...sloBreaches,
    ...settled,
    ...(counts?.behind === 0 && recorded?.checkout?.reason !== "index_unverified" ? {} : stale),
    ...lastPull,
    ...oldest,
  }
}

// The desk_status calls still running, by the signal that owns them: their card reads hold files in the desk folder open.
const statusCalls = new WeakMap()

// How long a session waits for an aborted desk_status call to settle. Once aborted, the call's own waits end at once
// (its scan, its Git reads, the controller check); what remains is at most one batch of card reads and the
// active-task listing, which takes no signal. A read that never returns must not hold every later status run and
// the session's close forever, so the wait ends in an error instead and the run stays retained. It is shorter than
// the server's 3 s shutdown limit (`SHUTDOWN_TIMEOUT_MS` in index.js), so a close reports this error, not a timeout.
const STATUS_CALL_SETTLE_MS = 1500

function callsSettled(calls, ms) {
  if (calls === undefined || calls.size === 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(
      Object.assign(new Error(`Call desk_status again: desk_status call did not settle within ${ms} ms of its status run ending`), { code: "status_call_desk_status_again_desk" }),
      { code: "status_call_not_settled" },
    )), ms)
    Promise.allSettled(calls).then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Resolves when the status run that owns `signal` has nothing left: neither a Git read, nor the
 * call itself with its file reads. A session aborts the run and awaits this before it reports itself closed, so nothing
 * of the run still holds the desk folder. Rejects with `status_call_not_settled`
 * when the call has not settled within `callSettleMs`; a later wait for the same signal tries again.
 */
export async function waitForStatusInspection(signal, { callSettleMs = STATUS_CALL_SETTLE_MS } = {}) {
  await Promise.all([waitForStatusGitReads(signal), callsSettled(statusCalls.get(signal), callSettleMs)])
}

export function desk_status(request) {
  return trackStatusCall(request.signal, statusCall(request))
}

/** The same retirement barrier covers the independent log check's file reads. */
export function trackStatusCall(signal, call) {
  if (signal !== undefined) {
    const calls = statusCalls.get(signal) ?? new Set()
    statusCalls.set(signal, calls)
    calls.add(call)
    call.then(() => calls.delete(call), () => calls.delete(call))
  }
  return call
}

async function statusCall({ deskRoot, person, statusContext = {}, signal, env = process.env }) {
  // Internal fixture seam: no collector, timers or output on the ordinary status path.
  const stage = typeof statusContext.statusStages === "function" ? statusContext.statusStages : null
  const writeScope = writeScopeOf(deskRoot, person, statusContext.member ?? null)
  const root = await (stage ? stage("root_inspection", () => rootStatus(deskRoot, statusContext.root)) : rootStatus(deskRoot, statusContext.root))
  // The sync section comes last; its worker thread starts while the inspections run.
  if (root.valid) warmStatusGitReads()
  const runtime = runtimeStatus(statusContext.runtime ?? {}, env)
  const activation = activationStatus(statusContext.activation)
  const search = await (stage ? stage("search_status", () => searchStatus(statusContext.search)) : searchStatus(statusContext.search))
  const factoryOptions = { env, deskRoot: root.valid ? root.path : null, signal }
  const backlogPrefix = root.valid ? deskRelativePath(root.path, personPrefix(root.path, person)) : ""
  const waitingSaves = root.valid && !statusContext.root?.worktree ? savesStillWaiting({ root: root.path, env }) : []
  if (waitingSaves.length > 0) (statusContext.retrySaves ?? retrySaves)({ root: root.path, env })
  const readSync = () => syncStatus({ deskRoot: root.path, env, signal, worktree: statusContext.root?.worktree })

  return {
    status: root.valid ? "ok" : "error",
    root,
    activation,
    runtime,
    search,
    write_scope: writeScope,
    // The redacted active-task listing session start and status render (./desk/active-tasks.js).
    active_tasks: root.valid ? await (stage ? stage("active_tasks", () => activeTasks(root.path)) : activeTasks(root.path)) : null,
    friction_backlog: root.valid ? await (stage ? stage("friction_backlog", () => frictionBacklogSummary({ deskRoot: root.path, personPrefix: backlogPrefix, signal })) : frictionBacklogSummary({ deskRoot: root.path, personPrefix: backlogPrefix, signal })) : null,
    factory: await (stage ? stage("factory_status", () => factoryStatusAsync(factoryOptions)) : factoryStatusAsync(factoryOptions)),
    sync: root.valid ? await (stage ? stage("sync_status", readSync) : readSync()) : null,
    ...(waitingSaves.length > 0 ? { waiting_saves: waitingSaves } : {}),
    summary: summaryFor({ root, activation, search }),
  }
}

// Where this session writes, and who it writes as: `source` says where the person came from (crew-member.js), so a check
// of "am I set up?" reads the same person and source the boot line printed. A Crew workspace with no person is read-only.
function writeScopeOf(deskRoot, person, member) {
  const effectiveRoot = personPrefix(deskRoot, person)
  if (effectiveRoot === deskRoot) {
    if (member?.crew === true && member.person === null) {
      return { mode: "read_only", person: null, relative_path: null, source: null, problem: memberMessage(member) }
    }
    return { mode: "workspace", person: null, relative_path: "." }
  }
  const alias = path.basename(effectiveRoot)
  const scope = { mode: "person", person: alias, relative_path: path.posix.join("desks", alias) }
  return member?.person === alias ? { ...scope, source: member.source, identity: member.identity } : scope
}

const SEARCH_STARTING = Object.freeze({ state: "starting", message: "Desk search is starting." })

// Search in plain words, from the session's search engine (src/search/engine.js) once admission has started it.
function searchStatus(engine) {
  return typeof engine?.searchStatus === "function" ? engine.searchStatus() : SEARCH_STARTING
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  )
}


function runtimeStatus(runtime, env) {
  const sourceMirrorPath = runtime.source_mirror_path ?? runtime.sourceMirrorPath ?? null
  return {
    plugin: {
      name: "desk",
      version: deskVersion(env),
    },
    node: {
      platform: process.platform,
      arch: process.arch,
      abi: process.versions.modules,
    },
    target: runtime.target ?? defaultTarget(),
    runtime_cache_dir: runtime.runtime_cache_dir ?? runtime.runtimeCacheDir ?? null,
    source_mirror_path: sourceMirrorPath,
    loaded_from_source_mirror: typeof sourceMirrorPath === "string" && sourceMirrorPath.length > 0,
    ...(runtime.newest_release === undefined ? {} : { newest_release: runtime.newest_release }),
  }
}

function activationStatus(activation) {
  if (activation === null || typeof activation !== "object") {
    return {
      selected_id: null,
      chain: [],
      mode: null,
      source: "not_provided",
    }
  }
  const chain = normalizeActivationChain(activation.chain)
  const selectedId = textOrNull(
    activation.selected_id ??
    activation.selectedId ??
    activation.id ??
    activation.selectedActivationId,
  )
  return compactObject({
    selected_id: selectedId,
    chain,
    mode: textOrNull(activation.mode),
    source: textOrNull(activation.source) ?? "unknown",
  })
}

function normalizeActivationChain(chain) {
  if (!Array.isArray(chain)) return []
  return chain
    .map((entry) => {
      if (typeof entry === "string" && entry.trim().length > 0) return entry
      if (entry !== null && typeof entry === "object" && typeof entry.id === "string") {
        return entry.id
      }
      return null
    })
    .filter(Boolean)
}

function textOrNull(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}


function defaultTarget() {
  return `${process.platform}-${process.arch}-node-${process.versions.modules}`
}



function summaryFor({ root, activation, search }) {
  return [
    `Desk root ${root.path} resolved from ${root.source}.`,
    activation.selected_id ? `Active activation: ${activation.selected_id}.` : null,
    root.valid ? null : `Root diagnostic: ${root.diagnostic}.`,
    search.message,
    search.old_index_removed ?? null,
  ].filter(Boolean).join(" ")
}
