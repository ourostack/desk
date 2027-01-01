// The compact `desk_status` answer. The full payload runs to tens of KB (index, snapshots, vector packs, admission
// internals) and agents only ever asked "ready or not?" of it, then read `readiness.state: degraded` and
// `startup_fallback.degraded: true` beside an admitted Desk as an outage (boot acceptance round 6).
//
// One health word, the one the session-start boot script's `status` uses: `ready`, `degraded`, `setup_required`, plus
// `admitting` (boot never admits). It says whether Desk works. The search index is a separate word, `search`, that never
// moves `state`: a degraded index only means search reads the files directly. Boot does not check the index at all
// (slow, network-bound), so "boot ready, desk_status ready, search degraded" is one consistent picture, not a contradiction.

import { shellQuote } from "../util/shell-quote.js"
import { healthWord, syncDegradation } from "./health.js"
import { blockedPathsOf, failedWhen, formatBlockingSummary } from "./admission-isolation.js"
import { alsoHeldBackWords, heldBackFiles, oldCopyWords } from "./checkout-words.js"
import { GATE_WAIT_MS } from "./gate-wait.js"
import { PUBLICATION_SLO_MS } from "./pr-publication.js"
import { overdueWords } from "./overdue-words.js"

const DETAIL_POINTER =
  "Call desk_status with { detail: true } for the full payload (index, snapshots, vector packs, admission internals), or desk_doctor for diagnostics and repairs."

function stateWord(payload) {
  if (payload.status === "ok") return "ready"
  if (payload.status === "setup_required") return "setup_required"
  if (payload.status === "admitting" || payload.state === "admitting") return "admitting"
  return "degraded"
}

// The wait a tool call allows a running admission before it refuses with `admitting`.
const STARTING_WAIT = `${GATE_WAIT_MS / 1000} s`
const STARTING_FIX = `desk_status and desk_skill answer at once. Every other Desk tool waits up to ${STARTING_WAIT} for startup: task reads and updates and exact-word search (desk_search) need only the desk's files, so they run as soon as startup finishes, and meaning-based search (desk_recall) can take longer to catch up. If startup is still running after ${STARTING_WAIT}, the call is refused with code admitting; retry it then.`
// The admission steps (setPhase / onPhase names) in words an agent can pass on.
const LOADING = "loading Desk"
const STEP_WORDS = {
  resolving_inputs: "finding this session's desk",
  loading_runtime: LOADING,
  inspecting_runtime_pack: LOADING,
  restoring_runtime_dependencies: LOADING,
  building: LOADING,
  mirroring_source: LOADING,
  importing_runtime: LOADING,
  inspecting_state_branch: "checking the desk's Git branch",
  admitting_authority: "checking write access",
  verifying_authority: "checking write access",
  starting_search: "starting search",
}

// A minute in one startup step warrants a recovery option, not a claim that the work failed.
const STARTUP_RECOVERY_AFTER_MS = 60000

// How long one startup step may take before the idle proxy replaces this server. A replacement starts from nothing, so a step that is only slow must fit: #4474 asks for one of 5 minutes to finish. An agent chose twice that on 31 December 2026, as a judgement and not a measurement; a start that is really stuck costs its session that long.
const REPLACE_AFTER_MS = 10 * 60_000

// Twice as long after each replacement, and never over 30 minutes, which is as long as the proxy keeps a server for a call.
export const replaceAfterMs = (stalls) => Math.min(REPLACE_AFTER_MS * 2 ** stalls, 30 * 60_000)

// What happens to this server while a call waits to be sent again. `restarting` is undefined without the idle proxy, which is what keeps or replaces a server.
export function serverNote(restarting) {
  if (restarting === undefined) return ""
  return restarting
    ? " One startup step has taken too long, so Desk is replacing this server now and the call goes to a fresh one."
    : " Desk keeps this server running for that call for up to 30 minutes, so nothing it has done so far is lost."
}

export function startingStatus(admission) {
  const words = Object.hasOwn(STEP_WORDS, admission.phase ?? "") ? STEP_WORDS[admission.phase] : null
  const since = Date.parse(admission.phase_since ?? "")
  const elapsedMs = Number.isFinite(since) ? Math.max(0, Date.now() - since) : null
  const elapsed = elapsedMs === null ? "" : `, ${Math.round(elapsedMs / 1000)} s so far`
  const progress = words === null ? elapsed.slice(2) : `${words}${elapsed}`
  const summary = `Desk is still starting${progress === "" ? "" : ` (${progress})`}.`
  const kept = "A refused call saved nothing, so sending it again cannot save it twice. Do not write the card's files by hand instead: that skips Desk's checks, and the entry can end up there twice."
  // Under the idle proxy the session has settled whether this server is being replaced. Without it the server runs until the host ends it.
  if (admission.restarting === true) {
    return {
      summary: `${summary} That is too long for one step, so Desk is restarting itself now.`,
      fix: `Send any refused call again now: it goes to a fresh Desk server, which starts by itself. Your host stays connected and there is nothing for you to restart. If the fresh server is slow too, carry on with your work and send the call later. ${kept}`,
    }
  }
  if (admission.restarting === undefined && elapsedMs !== null && elapsedMs >= STARTUP_RECOVERY_AFTER_MS) {
    return {
      summary: `${summary} That is too long for one step: stop waiting and restart it, as the fix says.`,
      fix: `Reconnect this session's Desk MCP server to start a fresh attempt, then send the refused call again. If your host cannot reconnect it, restart that session's Desk server through the host. ${kept}`,
    }
  }
  return { summary: `${summary} Call desk_status again in about 10 s.`, fix: `${STARTING_FIX}${serverNote(admission.restarting)}` }
}

function line(value) {
  if (typeof value === "string") return value
  if (value !== null && typeof value === "object") return typeof value.message === "string" ? value.message : JSON.stringify(value)
  return String(value)
}

function whyNotReady(payload, syncProblem, ready) {
  const reasons = []
  const add = (value) => {
    if (value === undefined || value === null || value === "") return
    const text = line(value)
    if (!reasons.includes(text)) reasons.push(text)
  }
  add(syncProblem)
  if (ready) return reasons
  add(payload.admission?.summary)
  add(payload.summary)
  for (const blocker of Array.isArray(payload.admission?.blockers) ? payload.admission.blockers : []) add(blocker)
  add(payload.status_error)
  if (payload.root?.valid === false) add(`desk root ${payload.root.path ?? "(none)"}: ${payload.root.diagnostic ?? "not usable"}`)
  if (reasons.length === 0) add(payload.code ?? "Desk is not ready")
  return reasons
}

function syncBlockingOf(sync) {
  return sync?.blocked === true ? blockedPathsOf(sync) : []
}

function syncLine(sync) {
  if (typeof sync === "string") return sync
  if (sync === null || typeof sync !== "object") return null
  if (sync.blocked === true) {
    const label = sync.partial_delivery === true ? "push partially delivered, blocked" : "push blocked"
    const blocking = syncBlockingOf(sync)
    const blockingClause = blocking.length > 0 ? `; blocking: ${formatBlockingSummary(blocking)}` : ""
    const failed = sync.failed_at ? `; the last push failed${failedWhen(sync.failed_at)}` : ""
    return `${label}${sync.reason ? ` (${sync.reason})` : ""}${sync.unpushed > 0 ? `: ${sync.unpushed} local commit(s) not on the remote` : ""}${failed}${blockingClause}`
  }
  const files = sync.checkout_warning ? "" : heldBackFiles(sync.checkout)
  const heldBack = files && `; uncommitted changes to ${files} kept this checkout from updating`
  if (syncDegradation(sync.last_pull) !== null) return `last pull failed${sync.last_pull.cause ? ` (${sync.last_pull.cause})` : ""}: not known to be in sync${heldBack}`
  if (sync.behind > 0) return `${sync.behind} commit(s) behind origin${heldBack}`
  if (sync.ahead > 0) return `${sync.ahead} commit(s) ahead of origin, not pushed yet`
  return "in sync"
}

const NAMED_SAVES = 5

function waitingSavesNote(saves) {
  const names = saves.slice(0, NAMED_SAVES).map(({ path, since }) => `${path} (since ${since})`).join(", ")
  const more = saves.length > NAMED_SAVES ? ` and ${saves.length - NAMED_SAVES} more` : ""
  return `Desk wrote these files but has not been able to commit them yet: ${names}${more}. Until they are committed, this checkout stops updating as soon as somebody else's change touches one of them. Do not repeat the write. Check desk_status again in a few minutes.`
}

function notesFor(payload) {
  const notes = []
  if (typeof payload.search?.old_index_removed === "string") notes.push(payload.search.old_index_removed)
  const sync = typeof payload.sync === "object" && payload.sync !== null ? payload.sync : null
  if (sync?.blocked === true) {
    const blocking = syncBlockingOf(sync)
    const label = sync.partial_delivery === true ? "Pushing the desk is partially delivered and blocked" : "Pushing the desk is blocked"
    const blockingClause = blocking.length > 0 ? ` Blocking: ${formatBlockingSummary(blocking, { includeReason: true })}.` : ""
    const failed = sync.failed_at ? ` The last push failed${failedWhen(sync.failed_at)}.` : ""
    notes.push(`${label}${sync.reason ? ` (${sync.reason})` : ""}${sync.unpushed > 0 ? `: ${sync.unpushed} local commit(s) are only on this machine, so do not call them pushed` : ""}.${failed}${blockingClause}`)
    if (sync.reason === "deadline" && sync.deadline_count > 1) notes.push(`Git timed out ${sync.deadline_count} times in a row. Check desk_status again before reporting a push.`)
    if (sync.reason === "hook_refused") notes.push(`This checkout's own pre-push hook refused it. To recover, ${sync.fix}.`)
    if (sync.reason === "replay_failed" || sync.retry_state) {
      const attempt = sync.retry_state === "trying" ? "A recorded retry is still running."
        : sync.retry_state === "stopped" ? "The last recorded attempt stopped; other attempts may not be recorded."
          : "Whether another attempt is running is unknown."
      notes.push(`${sync.error ? `${sync.error.replace(/[.]+$/u, "")}. ` : ""}${attempt} Desk retries on the next write or session sync; call desk_status to check again.`)
    }
    const alsoHeldBack = alsoHeldBackWords(sync.checkout)
    if (alsoHeldBack && !sync.checkout_warning) notes.push(alsoHeldBack)
  }
  if (sync?.old_copies) notes.push(oldCopyWords(sync.old_copies))
  // An answer that isn't computed by this call: without this, a card just changed still reads the old way and nothing near the list says why.
  if (typeof payload.status_detail_from === "string") notes.push(`The cards waiting for a hold were read at ${payload.status_detail_from}, so a change made since then, your own task_update included, may not show here. Call desk_status again shortly.`)
  // A log whose own notice says what holds it back can't be freed by a save.
  const explained = new Set((payload.desk_log_conflicts ?? []).filter(({ status }) => status === "waiting").map(({ path }) => path))
  const saves = (payload.waiting_saves ?? []).filter(({ path }) => !explained.has(path))
  if (saves.length > 0) notes.push(waitingSavesNote(saves))
  if (sync?.oldest_unpublished) notes.push(overdueWords(sync.oldest_unpublished))
  if (sync?.publication?.slo_exceeded === true && typeof sync.publication.duration_ms === "number") {
    const seconds = Math.round(sync.publication.duration_ms / 1000)
    const sloSeconds = Math.round((sync.publication.slo_ms ?? PUBLICATION_SLO_MS) / 1000)
    const checks = Array.isArray(sync.publication.slow_checks) && sync.publication.slow_checks.length > 0 ? `; waited on ${sync.publication.slow_checks.join(", ")}` : ""
    const count = sync.publication_slo_breaches > 1 ? `; ${sync.publication_slo_breaches} slow publications recorded` : ""
    notes.push(`Last workspace publication took ${seconds}s (over the ${sloSeconds}s SLO${checks}${count}).`)
  }
  if (typeof sync?.publication?.date_unread === "string") {
    notes.push(`${sync.publication.url} may repeat another pull request for the same saves: Git could not read the dates of the commits it was built from (${sync.publication.date_unread}). If both are open, close one.`)
  }
  // The latest thing Desk repaired by itself in this session (at its start, the checkout switched back to the state branch, for example), in the repair log's own words: the agent was not there to see it.
  if (typeof payload.repair === "string") notes.push(payload.repair)
  if (typeof payload.root?.cwd_mismatch?.warning === "string") notes.push(payload.root.cwd_mismatch.warning)
  return notes
}

// A diagnostic that is not ready carries what the agent must act on (the onboarding remediation, the binding path, the
// paths tried); those payloads are small, so the keys are passed through whole.
const DIAGNOSTIC_KEYS = ["mode", "reason", "reason_detail", "binding_path", "paths_tried", "remediation"]

const DETAIL_PENDING_SUMMARY = "Desk is ready, but its details (root, search, sync, cards waiting for a hold) are still loading, so the empty fields below are not a missing desk. Do not wait on it: task_focus the task you are on, or task_create one with focus: true (desk:start-task), so your work has a desk folder. Call desk_status again shortly."
// The usual first answer of a session: the desk the session admitted is already named, and only the runtime's own detail is still to come.
const DETAIL_PENDING_ROOTED_SUMMARY = "Desk is ready, but its details (search, sync, cards waiting for a hold) are still loading, so what is empty or missing below is not a fault. Do not wait on it: task_focus the task you are on, or task_create one with focus: true (desk:start-task), so your work has a desk folder. Call desk_status again shortly."

// The first line of a runtime status error, at most 200 characters, so a stack or a long message never fills the answer.
function errorLine(error) {
  const first = error.trim().split(/\r?\n/u)[0].trim()
  if (first === "") return "unknown error"
  return first.length > 200 ? `${first.slice(0, 199)}…` : first
}

const statusErrorSummary = (error) => `Desk is ready, but its runtime status failed (${error}), so the empty fields below (root, search, sync) are not a missing desk, and the cards waiting for a hold are not listed. Call desk_status again; if it fails the same way, call desk_doctor.`
const NO_DETAIL_SUMMARY = "Desk is ready, but this answer carries no runtime detail (the runtime is not loaded, or Desk is in refuse mode), so the empty root, search and sync fields below are not a missing desk, and the cards waiting for a hold are not listed. Call desk_doctor to see why."

// What the compact answer shows of the full answer's `runtime`: who is serving, not the runtime's own diagnostics.
const identityOf = ({ plugin, plugin_root, plugin_manifest, source_mirror_path, source_mirror_hash, loaded, newest_release, refresh, swapped_at, from }) => (
  { plugin, plugin_root, ...(plugin_manifest === undefined ? {} : { plugin_manifest }), source_mirror_path, source_mirror_hash, loaded, ...(newest_release === undefined ? {} : { newest_release }),
    ...(refresh === undefined ? {} : { refresh }), ...(swapped_at === undefined ? {} : { swapped_at, from }) })
// The fields of the compact answer that stay empty while the runtime's status is pending, by the full answer's names for them.
const COMPACT_PENDING = { activation: "activation", write_scope: "write_scope", sync: "sync", active_tasks: "waiting_for_hold" }

function compactBacklog(backlog) {
  if (backlog === null || typeof backlog !== "object") return undefined
  if (backlog.status === "unavailable") return { status: "unavailable" }
  if (typeof backlog.open_cards !== "number" || typeof backlog.clusters_ready !== "number" || typeof backlog.drain_due !== "boolean") return undefined
  return {
    open_cards: backlog.open_cards,
    clusters_ready: backlog.clusters_ready,
    drain_due: backlog.drain_due,
    ...(backlog.truncated === true ? { truncated: true, files_not_read: backlog.files_not_read, cards_not_read: backlog.cards_not_read } : {}),
  }
}

/** The compact answer for a full desk_status payload (already merged with the admission fields). */
export function compactStatus(payload) {
  const stale = payload.sync?.checkout_warning
  const index = payload.sync?.checkout?.reason === "index_unverified" ? payload.sync.checkout : null
  const syncProblem = stale ?? syncDegradation(payload.sync?.last_pull)
  const base = stateWord(payload)
  // A desk that is otherwise ready is degraded by a failed sync, exactly as the boot script reports it.
  const state = base === "ready" ? healthWord(syncProblem === null ? [] : [syncProblem]) : base
  // Search in plain words: ready, or how many sections are still being prepared.
  const search = payload.search?.message ?? "not_checked"
  // Only the session's first admission is a start; a desk that re-admits after a change keeps its own summary and fix.
  const starting = base === "admitting" && payload.admission?.starting === true
  const startup = starting ? startingStatus(payload.admission) : null
  // Desk is ready, but the runtime's status detail missed this call's short budget: the root, search and sync fields below are empty because they are not loaded yet, not because there is no desk.
  const detailPending = state === "ready" && payload.detail_pending === true
  // The other ways a ready desk answers without its root, each with its own cause, so the empty fields are never read as "no desk".
  const statusError = state === "ready" && typeof payload.status_error === "string" ? errorLine(payload.status_error) : null
  const noDetail = state === "ready" && !detailPending && statusError === null && !payload.root?.path
  const readySummary = detailPending ? (payload.root?.path ? DETAIL_PENDING_ROOTED_SUMMARY : DETAIL_PENDING_SUMMARY) : statusError !== null ? statusErrorSummary(statusError) : noDetail ? NO_DETAIL_SUMMARY : "Desk is ready."
  const syncSummary = index ? `${index.detail}.` : stale ? (payload.sync.checkout?.level_at ? "Git was too slow for Desk to check this checkout." : "This checkout is out of date.") : "Desk works, but the last sync failed."
  const git = `git -C ${shellQuote(payload.root?.path ?? "<desk>")}`
  const slowGit = payload.sync?.checkout?.reason === "git_timed_out"
  const syncFix = index?.fix ?? (stale && slowGit ? "Call desk_doctor, which says whether this desk's Git upkeep has stopped and how to restart it. A background worker keeps trying meanwhile." : stale || payload.sync?.last_pull?.cause === "local_changes" ? `Review local edits with ${git} status --ignored. Preserve them before retrying sync.` : `Retry the sync: ${git} fetch --no-tags origin. Work continues on local state until it succeeds.`)
  const sync = syncLine(payload.sync)
  const compact = {
    state,
    summary: state === "ready" ? readySummary : starting ? startup.summary : (base === "ready" ? syncSummary : (payload.admission?.summary ?? payload.summary ?? "Desk is not ready.")),
    degraded: state === "ready" ? [] : whyNotReady(payload, syncProblem, base === "ready"),
    ...(state === "ready" || !payload.code ? {} : { code: payload.code }),
    ...(state === "ready" ? {} : starting ? { fix: startup.fix } : base === "ready" ? { fix: syncFix } : (payload.fix ? { fix: payload.fix } : {})),
    ...(typeof payload.onboarding_skill === "string" ? { onboarding_skill: payload.onboarding_skill } : {}),
    ...(state === "ready" ? {} : Object.fromEntries(DIAGNOSTIC_KEYS.filter((key) => payload[key] !== undefined).map((key) => [key, payload[key]]))),
    ...(payload.activation?.selected_id ? { activation: { selected_id: payload.activation.selected_id, chain: payload.activation.chain ?? [] } } : {}),
    search,
    notes: notesFor(payload),
    ...(detailPending ? { detail_pending: true } : {}),
    ...(statusError === null ? {} : { status_error: statusError }),
    root: {
      path: payload.root?.path ?? null,
      source: payload.root?.source ?? null,
      ...(payload.root?.cwd_mismatch ? { cwd_mismatch: payload.root.cwd_mismatch } : {}),
    },
    // The person a migration or a person-scoped write needs (`--tools-person`); null for a single-person desk. `source` says where a person came from.
    write_scope: {
      mode: payload.write_scope?.mode ?? null,
      person: payload.write_scope?.person ?? null,
      ...(typeof payload.write_scope?.source === "string" ? { source: payload.write_scope.source } : {}),
    },
    sync: stale ? (sync === "in sync" ? stale : `${stale} ${sync}`) : sync,
    ...(payload.desk_log_conflicts ? { desk_log_conflicts: payload.desk_log_conflicts } : {}),
    ...(syncBlockingOf(payload.sync).length > 0 ? { sync_blocking: syncBlockingOf(payload.sync) } : {}),
    ...(compactBacklog(payload.friction_backlog) === undefined ? {} : { friction_backlog: compactBacklog(payload.friction_backlog) }),
    ...(payload.active_tasks?.waiting_for_hold === undefined ? {} : { waiting_for_hold: payload.active_tasks.waiting_for_hold }),
    plugin_version: payload.runtime?.plugin?.version ?? null,
    ...(typeof payload.plugin_update?.line === "string" ? { plugin_update: { line: payload.plugin_update.line, relay: payload.plugin_update.relay } } : {}),
    ...(payload.runtime?.plugin_root === undefined ? {} : { runtime: identityOf(payload.runtime) }),
    ...(detailPending && Array.isArray(payload.pending) ? { pending: payload.pending.flatMap((field) => COMPACT_PENDING[field] ?? []) } : {}),
    ...(payload.status_detail === undefined ? {} : { status_detail: payload.status_detail }),
    detail: DETAIL_POINTER,
  }
  return compact
}
