// One helpable card operation. Every planning and admission pass uses the same authority, effect and writer fences.
import { createHash } from "node:crypto"
import { redactCredentialLikeText } from "../util/redact.js"

export const WORK_RECONCILE_PROTOCOL = "desk.factory.work-reconcile/1"
export const WORK_STALL_MS = 15 * 60_000
const HUMAN_GATES = new Set(["mfa", "passkey", "physical_presence", "consent", "authority"])
const MOVING = new Set(["processing", "ready", "blocked", "active", "validating"])
const HELD = new Set(["paused", "drafting", "collaborating", "cancelled"])
const STATUSES = new Set([...MOVING, ...HELD, "done"])
const REVISION_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const text = (value) => typeof value === "string" && value.trim() !== ""
const instant = (value) => typeof value === "string" && Number.isFinite(Date.parse(value))
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const only = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key))
const activity = (lane) => Math.max(...[lane.last_event_at, lane.last_tool_at].filter(instant).map(Date.parse), -Infinity)
// A stale reconciliation pass cannot authorize fallback from its pre-dispatch scan.
const answer = (result, extra = {}) => ({
  result,
  ...(["record_contended", "operation_superseded", "observation_changed", "card_changed"].includes(result) ? { recovery_fenced: true } : {}),
  ...extra,
})
const createsLane = (operation) => ["launch", "restart"].includes(operation?.action)
const writersStopped = (lanes) => lanes.every((lane) => lane.writer === "stopped" && !lane.open_work)
export const workHeld = (card) => card.nudge === false || card.paused === true || HELD.has(card.status) || (text(card.rest) && card.status !== "done")

function completion(value) {
  if (!value || !["pr", "commit", "acceptance"].includes(value.kind)) return null
  if (value.kind === "acceptance") {
    if (!text(value.check) || !text(value.version) || value.passed !== true ||
      redactCredentialLikeText(value.check) !== value.check ||
      (!REVISION_ID.test(value.version) && redactCredentialLikeText(value.version) !== value.version)) return null
    return { kind: value.kind, check: value.check, version: value.version, passed: true }
  }
  if (!text(value.ref)) return null
  if (value.kind === "commit") return REVISION_ID.test(value.ref) ? { kind: value.kind, ref: value.ref } : null
  try {
    const ref = new URL(value.ref)
    if (ref.protocol !== "https:" || ref.username || ref.password || ref.search || ref.hash || redactCredentialLikeText(value.ref) !== value.ref) return null
    return { kind: value.kind, ref: ref.href }
  } catch { return null }
}

export function sanitizeWorkAttempt(value) {
  if (!Array.isArray(value?.command) || value.command.length === 0 || !value.command.every(text) || !text(value.error) || !instant(value.at)) return null
  const command = value.command.join(" ")
  const redacted = redactCredentialLikeText(command)
  return { command: command === redacted ? [...value.command] : [redacted], error: redactCredentialLikeText(value.error), at: value.at }
}

function observation(value, card, now) {
  if (!value || !instant(value.observed_at) || Math.abs(Date.parse(value.observed_at) - now) > 60_000 ||
    value.card?.id !== card.id || !text(value.card.revision) || !STATUSES.has(value.card.status) ||
    typeof value.card.nudge !== "boolean" || (value.card.rest !== null && !text(value.card.rest))) return null
  if (value.card.revision === card.revision && (value.card.nudge !== card.nudge || value.card.status !== card.status)) return null
  const invalidLanes = !Array.isArray(value.lanes) || value.lanes.some((lane) => !text(lane?.id) || !text(lane.card_revision) || !["active", "stopped", "unknown"].includes(lane.writer) ||
    typeof lane.open_work !== "boolean" || !["working", "done", "blocked"].includes(lane.phase) ||
    [lane.last_event_at, lane.last_tool_at].some((at) => at != null && (!instant(at) || Date.parse(at) > now))) ||
    new Set(value.lanes.map((lane) => lane.id)).size !== value.lanes.length
  if (invalidLanes && !workHeld(value.card)) return null
  return { observed_at: value.observed_at, card: {
    id: value.card.id, revision: value.card.revision, status: value.card.status, nudge: value.card.nudge,
    paused: value.card.paused === true, rest: typeof value.card.rest === "string" ? value.card.rest : null,
    cleanup_verified: value.card.cleanup_verified === true,
  }, invalidLanes, lanes: (invalidLanes ? [] : value.lanes).map((lane) => ({
    id: lane.id, card_revision: lane.card_revision, phase: lane.phase, writer: lane.writer, open_work: lane.open_work,
    last_event_at: lane.last_event_at, last_tool_at: lane.last_tool_at, completion: completion(lane.completion),
  })), effect: value.effect }
}

const operationKey = (card, operation) => hash([card, operation.expected_revision, operation.action, operation.lane, operation.basis, operation.round])
function validRecord(record, card) {
  if (record === null) return true
  const op = record?.operation
  return only(record, ["schema", "card", "revision", "operation", "attempts", "result", "gate", "verified_at"]) &&
    record.schema === WORK_RECONCILE_PROTOCOL && record.card === card.id &&
    Number.isSafeInteger(record.revision) && record.revision > 0 && record.revision < Number.MAX_SAFE_INTEGER &&
    only(op, ["key", "action", "lane", "basis", "round", "expected_revision", "started_at", "applied_at", "completion"]) &&
    ["launch", "rebrief", "restart", "recover", "finish"].includes(op.action) &&
    text(op.expected_revision) && instant(op.started_at) && Number.isSafeInteger(op.round) && op.round >= 0 && op.round < record.revision &&
    (op.applied_at === undefined || instant(op.applied_at)) && (op.lane === null || text(op.lane)) &&
    (op.basis === null || text(op.basis)) && (op.completion === undefined || same(op.completion, completion(op.completion))) &&
    op.key === operationKey(card.id, op) && (record.verified_at === undefined || instant(record.verified_at)) &&
    (record.result === undefined || ["covered", "finished", "effect_absent", "awaiting_evidence", "effect_unknown", "human_gate", "retrying"].includes(record.result)) &&
    Array.isArray(record.attempts) && record.attempts.every((attempt) =>
      only(attempt, ["route", "code", "error", "gate", "attempt"]) && Number.isSafeInteger(attempt.route) && attempt.route >= 0 &&
      (attempt.error === undefined || (text(attempt.error) && redactCredentialLikeText(attempt.error) === attempt.error)) &&
      (attempt.code === undefined || ["work_reconcile_evidence_missing", "work_reconcile_receipt_missing"].includes(attempt.code)) &&
      (attempt.gate === undefined || HUMAN_GATES.has(attempt.gate)) &&
      (attempt.attempt === undefined || same(attempt.attempt, sanitizeWorkAttempt(attempt.attempt)))) &&
    (record.gate === undefined || (only(record.gate, ["kind", "attempt"]) && HUMAN_GATES.has(record.gate.kind) &&
      same(record.gate.attempt, sanitizeWorkAttempt(record.gate.attempt))))
}

function effectProof(snapshot, operation) {
  const proof = snapshot.effect
  if (proof?.key !== operation.key) return null
  if (proof.state === "absent") return proof
  return proof.state === "present" && snapshot.lanes.some((lane) => lane.id === proof.lane) ? proof : null
}

function plan(snapshot, record, now, stallMs) {
  const { card, lanes } = snapshot
  if (workHeld(card)) return answer("held")
  if (card.status === "done") {
    if (!writersStopped(lanes)) return answer("writer_unverified")
    if (card.cleanup_verified) return answer("finished")
    return record?.operation.action === "finish" && !record.verified_at ? { ...record.operation } : answer("cleanup_unverified")
  }
  const current = lanes.filter((lane) => lane.card_revision === card.revision)
  const done = current.filter((lane) => lane.phase === "done" && lane.completion !== null)
  if (done.length > 0 && done.length === lanes.length) {
    if (!writersStopped(lanes)) return answer("writer_unverified")
    const ordered = [...done].sort((a, b) => a.id.localeCompare(b.id))
    return { action: "finish", lane: ordered[0].id, basis: hash(ordered.map((lane) => [lane.id, lane.completion])), completion: ordered[0].completion }
  }
  if (current.some((lane) => lane.phase === "working" && now - activity(lane) < stallMs)) return answer("covered")
  if (lanes.length === 0) return {
    action: "launch", lane: null, basis: record?.operation.action === "launch" && !record.verified_at
      ? record.operation.basis : record ? hash([record.operation.key, record.verified_at ?? null]) : null,
  }
  const working = current.filter((lane) => lane.phase !== "done")
  const lane = [...(working.length ? working : lanes)].sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id))[0]
  const basis = hash([lane.id, lane.last_event_at ?? null, lane.last_tool_at ?? null, lane.phase])
  const action = lane.phase === "blocked" ? "recover" : "rebrief"
  const previous = record?.operation
  const replacementEvidence = lane.phase !== "done" && lane.card_revision === card.revision && Number.isFinite(activity(lane))
  if (previous?.action === action && previous.basis === basis && previous.expected_revision === card.revision) {
    if (!instant(previous.applied_at) || now - Date.parse(previous.applied_at) < stallMs) return { action, lane: lane.id, basis, round: previous.round }
    return replacementEvidence && writersStopped(lanes) ? { action: "restart", lane: lane.id, basis }
      : { action, lane: lane.id, basis, round: previous.round + 1 }
  }
  if (previous?.action === "restart" && previous.basis === basis && previous.expected_revision === card.revision && replacementEvidence) return { action: "restart", lane: lane.id, basis }
  return { action, lane: lane.id, basis }
}

function decision(snapshot, record, card, now, stallMs) {
  if (workHeld(card) || workHeld(snapshot.card)) return answer("held", snapshot.invalidLanes ? {
    code: "work_reconcile_held_activity_invalid",
    error: "Inspect the host's lane evidence before releasing this card: the primary card is held, but its lane evidence is invalid",
  } : {})
  const operation = record?.operation
  const pendingFinish = operation?.action === "finish" && !record.verified_at
  const finishProof = pendingFinish && snapshot.effect?.key === operation.key &&
    snapshot.effect.state === "present" && snapshot.effect.card_revision === snapshot.card.revision
  const changedFinish = pendingFinish && snapshot.card.revision !== operation.expected_revision && !finishProof
  const absentFinish = pendingFinish && snapshot.card.status !== "done" &&
    snapshot.effect?.key === operation.key && snapshot.effect.state === "absent"
  if (changedFinish && !absentFinish) return answer("completion_unverified", {
    code: "work_reconcile_completion_unverified",
    error: "Inspect the finish key and resulting card revision before retrying cleanup: this operation has no proof that it completed the current revision",
  })
  if (pendingFinish && !absentFinish && !writersStopped(snapshot.lanes)) return answer("writer_unverified")
  const unresolved = operation && createsLane(operation) && !record.verified_at && effectProof(snapshot, operation) === null
  const next = plan(snapshot, record, now, stallMs)
  if (pendingFinish && !absentFinish && next.result !== "finished" &&
    (next.action !== "finish" || next.lane !== operation.lane || next.basis !== operation.basis)) return answer("awaiting_evidence")
  if (next.action === "restart" && !writersStopped(snapshot.lanes)) return answer("writer_unverified")
  if (unresolved) {
    if (snapshot.card.revision !== operation.expected_revision || card.revision !== operation.expected_revision ||
      next.action !== operation.action || next.lane !== operation.lane) return answer("effect_unknown")
    // Help the original target, never a new key inferred from unrelated activity or an edited card.
    return { ...operation }
  }
  const continuingFinish = finishProof && snapshot.card.status === "done"
  if (snapshot.card.revision !== card.revision && !continuingFinish) return answer("card_changed")
  return next
}

/** Primary lookups and host ensures share one namespace. The host fences the current key and revision at admission/publication. */
export async function reconcileWork({ card, now, clock = () => now, mode = "off", launch = false, restart = false, stallMs = WORK_STALL_MS, read, swap, inspect, routes = [] }) {
  if (mode === "off") return answer("off")
  if (!["observe", "act"].includes(mode) || !Number.isFinite(now) || !Number.isFinite(stallMs) || stallMs <= 0 ||
    !text(card?.id) || !text(card.revision) || typeof card.nudge !== "boolean") throw Object.assign(new TypeError("Pass a card id, revision, nudge boolean, valid clock, stallMs and off, observe or act mode"), { code: "work_reconcile_input_invalid" })
  if (workHeld(card)) return answer("held")
  let observationError = "Inspect the host's card and lane evidence again: the primary observation is incomplete, stale or invalid"
  const unavailable = () => answer("observation_unavailable", { error: observationError })
  const see = async (record) => {
    try {
      const value = await inspect({ card, key: record?.operation?.key ?? null })
      now = clock()
      return observation(value, card, now)
    } catch (error) { observationError = redactCredentialLikeText(error.message); return null }
  }
  const disabled = (operation) => operation?.action === "launch" && !launch || operation?.action === "restart" && !restart
  let record
  let operation
  for (let tries = 0; tries < 16; tries += 1) {
    record = await read()
    if (!validRecord(record, card)) return answer("record_invalid", {
      code: "work_reconcile_record_invalid",
      error: "Inspect and repair the shared card record before continuing: its operation or evidence is invalid",
    })
    let snapshot = await see(record)
    if (snapshot === null) return unavailable()
    let next = decision(snapshot, record, card, now, stallMs)
    if (mode === "act" && record && !record.verified_at && disabled(record.operation) &&
      (next.action || ["covered", "finished"].includes(next.result)) && effectProof(snapshot, record.operation)?.state === "absent") {
      const confirmed = await see(record)
      if (confirmed === null) return unavailable()
      const confirmedNext = decision(confirmed, record, card, now, stallMs)
      if (!confirmedNext.action && !["covered", "finished"].includes(confirmedNext.result)) return confirmedNext
      if (effectProof(confirmed, record.operation)?.state !== "absent") return answer("effect_unknown")
      const after = { ...record, revision: record.revision + 1, result: "effect_absent", verified_at: new Date(now).toISOString() }
      if (!await swap(record, after)) continue
      record = after
      snapshot = confirmed
      next = decision(snapshot, record, card, now, stallMs)
    }
    if (!next.action) {
      if (mode === "act" && record && ["covered", "finished"].includes(next.result) && !record.verified_at) {
        if (!await swap(record, { ...record, revision: record.revision + 1, result: next.result, verified_at: new Date(now).toISOString() })) continue
      }
      return next
    }
    if (mode === "observe") return answer(`would_${next.action}`)
    if (disabled(next)) return answer(`${next.action}_disabled`)
    if (routes.length === 0) return answer("routes_unavailable")
    const proposed = {
      action: next.action, lane: next.lane, basis: next.basis, round: next.round ?? record?.operation.round ?? 0,
      expected_revision: next.expected_revision ?? snapshot.card.revision, started_at: next.started_at ?? new Date(now).toISOString(),
      ...(next.completion ? { completion: next.completion } : {}),
    }
    proposed.key = operationKey(card.id, proposed)
    if (record?.operation.key === proposed.key && !record.verified_at) { operation = record.operation; break }
    // The CAS revision gives every new generation a distinct key, even when lane evidence recurs.
    proposed.round = record?.revision ?? 0
    proposed.key = operationKey(card.id, proposed)
    const after = { schema: WORK_RECONCILE_PROTOCOL, card: card.id, revision: (record?.revision ?? 0) + 1, operation: proposed, attempts: [] }
    if (await swap(record, after)) { record = after; operation = proposed; break }
  }
  if (operation === undefined) return answer("record_contended")
  const save = async (change) => {
    for (let tries = 0; tries < 16; tries += 1) {
      const current = await read()
      if (!validRecord(current, card) || current?.operation.key !== operation.key || current.verified_at) return false
      const after = { ...current, ...change(current) }
      if (same(current, after)) return true
      if (await swap(current, { ...after, revision: current.revision + 1 })) return true
    }
    return false
  }
  const settled = async () => {
    const current = await read()
    if (!validRecord(current, card) || current?.operation.key !== operation.key) return answer("operation_superseded")
    const snapshot = await see(current)
    if (snapshot === null) return unavailable()
    const next = decision(snapshot, current, card, now, stallMs)
    if (current.verified_at) return next.action ? answer("operation_superseded") : next
    if (["covered", "finished"].includes(next.result)) {
      if (!await save((latest) => ({ result: next.result, verified_at: latest.verified_at ?? new Date(now).toISOString() }))) return answer("record_contended")
      return answer(next.result === "finished" ? "finished" : "progress_observed")
    }
    if (!next.action) return next
    if (operationKey(card.id, { ...next, expected_revision: next.expected_revision ?? snapshot.card.revision, round: next.round ?? current.operation.round }) !== operation.key) return answer("observation_changed")
    return null
  }
  const failures = []
  let applied = false
  for (const [route, execute] of routes.entries()) {
    const observed = await settled()
    if (observed !== null) return observed
    let result
    try {
      result = await execute({ protocol: WORK_RECONCILE_PROTOCOL, card: card.id, ...operation,
        allow: { launch: launch && operation.action === "launch", restart: restart && operation.action === "restart" } })
    } catch (error) { result = { state: "retry", error: error.message } }
    now = clock()
    const attempt = sanitizeWorkAttempt(result?.attempt)
    const gate = result?.state === "human_gate" && result.key === operation.key && HUMAN_GATES.has(result.gate) &&
      attempt && Date.parse(attempt.at) <= now && now - Date.parse(attempt.at) < 60_000
    if (gate) failures.push({ route, gate: result.gate, attempt })
    else if (result?.state === "applied" && result.key === operation.key) {
      applied = true
      if (!await save((current) => ({ operation: { ...current.operation, applied_at: current.operation.applied_at ?? new Date(now).toISOString() }, result: "awaiting_evidence" }))) return answer("record_contended")
      const verified = await settled()
      if (verified !== null) return verified
      if (createsLane(operation)) return answer("awaiting_evidence")
      failures.push({ route, code: "work_reconcile_evidence_missing", error: "Inspect primary lane activity again: the host acknowledged the operation without evidence of progress" })
    } else failures.push({ route, code: "work_reconcile_receipt_missing", error: text(result?.error) ? redactCredentialLikeText(result.error) : "Inspect the host operation key: the host returned no matching effect receipt" })
    if (createsLane(operation) && !(result?.effect === "absent" && result.key === operation.key)) {
      if (!await save(() => ({ result: "effect_unknown", attempts: failures }))) return answer("record_contended")
      const verified = await settled()
      return verified ?? answer("effect_unknown")
    }
  }
  const verified = await settled()
  if (verified !== null) return verified
  const gate = failures.length === routes.length && failures.every((failure) => failure.gate) ? failures[0] : null
  const result = gate ? "human_gate" : applied ? "awaiting_evidence" : "retrying"
  if (!await save(() => ({ result, attempts: failures, ...(gate ? { gate: { kind: gate.gate, attempt: gate.attempt } } : {}) }))) return answer("record_contended")
  const error = failures.map((failure) => failure.error ?? failure.attempt?.error).filter(text).join("; ")
  return answer(result, gate ? { gate: { kind: gate.gate, attempt: gate.attempt } } : text(error) ? { error } : {})
}
