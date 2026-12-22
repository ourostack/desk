import { reconcileWork, sanitizeWorkAttempt, workHeld, WORK_RECONCILE_PROTOCOL, WORK_STALL_MS } from "../factory/work-reconcile.js"
import { createWorkJournal, runWorkCommand } from "../factory/work-journal.js"
import { redactCredentialLikeText } from "../util/redact.js"

const MODES = new Set(["off", "observe", "act"])
const nonempty = (value) => typeof value === "string" && value.trim() !== ""

/** The keeper's optional host binding. Missing means off, including on an older configured keeper. */
export function reconcileConfig(raw) {
  if (raw === undefined) return { mode: "off", launch: false, restart: false }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !MODES.has(raw.mode)) throw Object.assign(new Error("Set reconcile.mode to off, observe or act"), { code: "keeper_reconcile_mode_invalid" })
  for (const field of ["launch", "restart"]) if (raw[field] !== undefined && typeof raw[field] !== "boolean") throw Object.assign(new Error(`Set reconcile.${field} to true or false`), { code: "keeper_reconcile_switch_invalid" })
  if (raw.mode === "off") return { mode: "off", launch: false, restart: false }
  if (!Array.isArray(raw.routes) || raw.routes.length === 0 || raw.routes.some((route) => !Array.isArray(route) || route.length === 0 || !route.every(nonempty))) throw Object.assign(new Error("Set reconcile.routes to host commands as non-empty argv arrays"), { code: "keeper_reconcile_routes_invalid" })
  if (raw.stallMinutes !== undefined && (!Number.isSafeInteger(raw.stallMinutes) || raw.stallMinutes < 1)) throw Object.assign(new Error("Set reconcile.stallMinutes to a positive whole number"), { code: "keeper_reconcile_stall_invalid" })
  return { mode: raw.mode, launch: raw.launch === true, restart: raw.restart === true, routes: raw.routes, stallMs: (raw.stallMinutes ?? WORK_STALL_MS / 60_000) * 60_000 }
}

/** One command, one JSON request on stdin and one JSON reply. No shell, template expansion, or credentials in arguments. */
export async function callReconcileHost(command, request, { env = process.env, spawn = runWorkCommand } = {}) {
  const run = await spawn(command[0], command.slice(1), {
    input: `${JSON.stringify(request)}\n`, encoding: "utf8", env, timeout: 30_000,
    windowsHide: true, maxBuffer: 1024 * 1024,
  })
  if (run.status !== 0) return {
    state: "retry", command, error: redactCredentialLikeText(String(run.stderr || run.error?.message || `exit ${run.status}`).trim()),
  }
  let result
  try { result = JSON.parse(run.stdout) } catch { return { state: "retry", command, code: "keeper_host_json_invalid", error: "Fix the host command's JSON reply: it returned invalid JSON" } }
  if (result?.protocol !== WORK_RECONCILE_PROTOCOL || result.idempotent !== true || result.card !== request.card.id) {
    return { state: "retry", command, code: "keeper_host_protocol_invalid", error: "Fix the host command's reply: it did not confirm the reconcile protocol, card identity and ensure-by-key contract" }
  }
  return {
    state: result.state, key: result.key, gate: result.gate, effect: result.effect,
    ...(result.error ? { error: redactCredentialLikeText(String(result.error)) } : {}),
    ...(result.attempt ? { attempt: sanitizeWorkAttempt(result.attempt) } : {}),
    ...(result.state === "observed" ? { observation: result.observation } : {}),
  }
}

/** A clone-independent identity; local paths and arbitrary remote spellings cannot split one card into two. */
export async function reconcileScope(repo, { env = process.env, spawn = runWorkCommand } = {}) {
  const run = await spawn("git", ["-C", repo, "remote", "get-url", "origin"], { env, encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 })
  if (run.status !== 0) throw Object.assign(new Error(`Check the Desk origin before enabling reconciliation: ${String(run.stderr || run.error?.message || `exit ${run.status}`).trim()}`), { code: "keeper_reconcile_origin_unreadable", command: ["git", "-C", repo, "remote", "get-url", "origin"] })
  const remote = String(run.stdout).trim()
  const match = /^(?:(?:https:\/\/|ssh:\/\/git@)([A-Za-z0-9.-]+)\/|git@([A-Za-z0-9.-]+):)([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/([A-Za-z0-9_-][A-Za-z0-9_.-]*?)(?:\.git)?$/u.exec(remote)
  if (match === null) throw Object.assign(new Error("Set the Desk's shared origin before enabling reconciliation: its origin is not a shared HTTPS or SSH repository"), { code: "keeper_reconcile_origin_invalid" })
  const host = (match[1] ?? match[2]).toLowerCase()
  const repository = `${match[3]}/${match[4]}`
  return `${host}/${host === "github.com" ? repository.toLowerCase() : repository}`
}

/**
 * Runs within the existing keeper poll. A host binding is responsible for host-native ensure/admission and observation;
 * the controller never silently falls back to a non-idempotent app create. `keepers check` passes observe=true.
 */
export async function reconcileKeeperWork({ config, inputs, now, clock = Date.now, observe = false, inspectionOnly = false, env = process.env,
  invoke = (command, request) => callReconcileHost(command, request, { env }),
  scopeOf = (repo) => reconcileScope(repo, { env }), journalOf = (options) => createWorkJournal({ ...options, env }),
}) {
  const binding = reconcileConfig(config.reconcile)
  if (binding.mode === "off") return null
  const entries = []
  const managed = []
  const scopes = new Map()
  const candidates = []
  const active = !observe && binding.mode === "act"
  for (const item of inputs?.cards ?? []) {
    if (workHeld({ ...item, nudge: item.reconcile?.nudge })) {
      entries.push({ card: null, desk: item.desk, relative: item.card, result: "held" })
      if (active) managed.push({ root: item.root, card: item.card })
    } else if (item.work === "unknown") {
      entries.push({ card: null, desk: item.desk, relative: item.card, result: "card_unverified",
        code: "keeper_reconcile_card_unverified", error: redactCredentialLikeText(`Run drains keepers check after repairing ${item.card}: ${item.partial ?? "the card scanner returned unknown work without a reason"}`) })
      if (active) managed.push({ root: item.root, card: item.card })
    } else if (item.reconcile) candidates.push(item)
  }
  if (inputs === null || inputs?.inputs === "unconfigured") entries.push({ card: null, result: "inputs_unconfigured", code: "keeper_reconcile_inputs_unconfigured", error: "Set desks in keepers.json and run keepers check: no configured Desk was read" })
  let scopeUnverified = false
  for (const source of inputs?.sources ?? []) {
    if (source.state !== "ok") {
      entries.push({ card: null, result: "source_unavailable", error: source.reason ?? `Run drains keepers check after checking ${source.root}: the source scan returned ${source.state} without a reason` })
      if (source.state !== "partial") { scopeUnverified = true; continue }
    }
    if (candidates.length === 0) continue
    try { scopes.set(source.root, await scopeOf(source.root)) } catch (error) {
      scopeUnverified = true
      entries.push({ card: null, result: "source_unavailable", error: redactCredentialLikeText(error.message) })
    }
  }
  const duplicate = new Set([...scopes.values()].filter((scope, index, list) => list.indexOf(scope) !== index))
  for (const source of scopes.keys()) if (duplicate.has(scopes.get(source))) {
    entries.push({ card: null, result: "source_ambiguous", code: "keeper_reconcile_source_ambiguous", error: `Keep one clone per keeper: the shared Desk ${scopes.get(source)} is configured more than once` })
    scopes.delete(source)
  }
  for (const item of candidates) {
    const meta = item.reconcile
    if (!meta || item.work === "unknown") continue
    if (scopeUnverified || !scopes.has(meta.source)) {
      if (active) managed.push({ root: item.root, card: item.card })
      continue
    }
    const id = `${scopes.get(meta.source)}#${meta.relative.replace(/\/task\.md$/u, "")}`
    const card = { id, revision: meta.revision, status: item.status, nudge: meta.nudge, rest: item.rest, root: meta.source, file: meta.relative }
    const inspect = async ({ key }) => {
      const failures = []
      for (const command of binding.routes) {
        const reply = await invoke(command, { protocol: WORK_RECONCILE_PROTOCOL, method: "inspect", card, key })
        if (reply.state === "observed") return reply.observation
        failures.push(`${JSON.stringify(command)}: ${reply.error ?? "The host command returned no observation"}`)
      }
      throw new Error(failures.join("; "))
    }
    let head = null
    let result
    try {
      const journal = journalOf({ repo: meta.source, card: id })
      result = await reconcileWork({
        card, now, clock, ...binding, mode: observe || inspectionOnly ? "observe" : binding.mode, inspect,
        read: async () => { head = await journal.read(); return head },
        swap: async (before, after) => {
          const saved = await journal.swap(before, after)
          if (saved) head = after
          return saved
        },
        routes: binding.routes.map((command) => (operation) => invoke(command, {
          protocol: WORK_RECONCILE_PROTOCOL, method: "ensure", card, operation,
        })),
      })
    } catch (error) {
      result = { result: "reconcile_failed", recovery_fenced: true, error: redactCredentialLikeText(error.message) }
    }
    const creationPending = head && !head.verified_at && ["launch", "restart"].includes(head.operation?.action)
    if (!result.error && (creationPending || (inspectionOnly && result.result.startsWith("would_") &&
      head?.operation?.expected_revision === card.revision && ["retrying", "awaiting_evidence"].includes(head.result)))) {
      const failures = head.attempts.map((attempt) => attempt.error ?? attempt.attempt?.error).filter(nonempty).join("; ")
      if (failures) result = { ...result, code: "keeper_reconcile_previous_failure", error: `Run drains keepers check to inspect the previous recovery failure: ${redactCredentialLikeText(failures)}` }
    }
    if (active && (creationPending || result.recovery_fenced || ["held", "covered", "progress_observed", "awaiting_evidence", "effect_unknown", "human_gate", "finished", "record_invalid"].includes(result.result))) {
      managed.push({ root: item.root, card: item.card })
    }
    entries.push({ card: id, desk: item.desk, relative: item.card, ...result, ...(creationPending ? { creation_pending: true } : {}), ...(result.error ? { error: redactCredentialLikeText(result.error) } : {}) })
  }
  const counts = {}
  for (const entry of entries) counts[entry.result] = (counts[entry.result] ?? 0) + 1
  return { mode: observe ? "observe" : binding.mode, counts, entries, managed }
}
