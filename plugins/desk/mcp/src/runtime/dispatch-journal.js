import { createHash, randomUUID } from "node:crypto"
import { recordReceipt, savePolled } from "./poll-state.js"

function publication(value) {
  if (!Number.isSafeInteger(value?.generation) || value.generation < 1 || typeof value.artifact !== "string" || !/^[\w.:-]{1,128}$/u.test(value.artifact)) return null
  return { generation: value.generation, artifact: value.artifact }
}

const same = (a, b) => a?.generation === b?.generation && a?.artifact === b?.artifact
const conflicts = (a, b) => a?.generation === b?.generation && a?.artifact !== b?.artifact
const label = p => p ? `${p.generation}:${p.artifact}` : "unknown"

export function deliveryStatus(delivery) {
  const { published, confirmed, pending, status } = delivery
  const hint = status === "unknown" ? "; delivery unconfirmed. Check the publisher and receiver before any manual action" : ""
  return `published ${label(published)}, last confirmed ${label(confirmed)}, ${status}${pending ? ` for ${label(pending)}` : ""}${hint}`
}

export function validDispatch(record, card) {
  const { published, confirmed, pending } = record
  return record.card === card && publication(published) && publication(confirmed) && Number.isSafeInteger(record.since)
    && !conflicts(confirmed, published)
    && (pending === null || (publication(pending) && typeof pending.claim === "string"
      && pending.generation > confirmed.generation && pending.generation <= published.generation && !conflicts(pending, published)
      && (["unknown", "accepted"].includes(pending.status) || (pending.status === "refused" && Number.isSafeInteger(pending.retryAt)))))
}

// A host that saw a newer selection or receipt must leave that fence for a peer with a stale view.
function advance(record, evidence, now) {
  const published = publication(evidence?.published)
  const confirmed = publication(evidence?.confirmed)
  const selection = record.published
  if (published && published.generation > (record.published?.generation ?? 0) && !conflicts(published, record.confirmed)) {
    record.published = published
    record.since = now
  }
  if (confirmed && confirmed.generation > (record.confirmed?.generation ?? 0) && !conflicts(confirmed, selection)
    && !conflicts(confirmed, record.published) && !conflicts(confirmed, record.pending)) {
    record.confirmed = confirmed
    if (record.pending && confirmed.generation >= record.pending.generation) record.pending = null
  }
}

export function dispatchCard({ watch, fire }) {
  const identity = [watch.repo.toLowerCase(), watch.workflow, watch.branch, fire.repo.toLowerCase(), fire.workflow, fire.event, fire.workflow ? fire.ref : undefined]
  return `dispatch:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`
}

// Establish the route before a probe or runs read can fail. A reused name does not inherit another route's receipts.
export function dispatchState(relay, state) {
  const deliveryCard = dispatchCard(relay)
  if (state.deliveryCard && state.deliveryCard !== deliveryCard) return { type: "dispatch", cache: {}, history: [], deliveryCard }
  return { ...state, deliveryCard }
}

// A checkpoint can land between a poll's first read and final save. Only a completed poll advances poll metadata.
export function mergeDispatchPoll(file, name, state, final) {
  recordReceipt(file, entries => {
    const current = entries[name]
    const newer = final && current?.type === "dispatch" && state.lastPollAt > (current.lastPollAt ?? "")
    if (current?.deliveryCard !== state.deliveryCard) {
      if (newer) entries[name] = state
      return { changed: newer }
    }
    const next = newer ? {
      ...state, delivery: current.delivery, deliveryClaim: current.deliveryClaim,
      dispatchAttempt: current.dispatchAttempt, waitingOn: current.waitingOn,
    } : { ...current }
    for (const key of ["quota", "readQuota"]) {
      const [reading] = [current[key], state[key]].filter(Boolean).sort((a, b) => b.at.localeCompare(a.at) || a.remaining - b.remaining)
      if (reading) next[key] = reading
    }
    const evidence = { ...current.delivery }
    advance(evidence, state.delivery)
    if (evidence.published !== current.delivery?.published || evidence.confirmed !== current.delivery?.confirmed) {
      next.delivery = { published: evidence.published, confirmed: evidence.confirmed, pending: evidence.pending ?? null, status: "unknown" }
      next.waitingOn = deliveryStatus(next.delivery)
    }
    entries[name] = next
    return { changed: JSON.stringify(next) !== JSON.stringify(current) }
  })
}

export function saveDispatchEvidence(file, stored, name, state) {
  const { moved } = savePolled(file, stored, { [name]: state }, undefined, { partial: true })
  if (moved.has(name)) mergeDispatchPoll(file, name, state, false)
  else stored[name] = structuredClone(state)
}

// The publisher selects a generation, including for an intentional rollback. A successful run only supplies the payload.
export async function reconcileDispatch({ relay, state, ctx, runs, prepare, refusedMs }) {
  const { watch } = relay
  const { deliveryCard: card, delivery: previous } = state
  const idle = state.idlePolls ?? 0
  const show = (record, status) => {
    if (record?.pending?.claim) state.deliveryClaim = record.pending.claim
    else if (!record?.pending) delete state.deliveryClaim
    if (record?.pending?.status === "accepted") state.dispatchAttempt = { card, ...record.pending }
    state.delivery = { published: publication(record?.published), confirmed: publication(record?.confirmed), pending: publication(record?.pending), status }
    state.waitingOn = deliveryStatus(state.delivery)
    state.idlePolls = status === "current" ? idle + 1 : 0
    return true
  }
  show(previous, "unknown")
  const journal = await ctx.api.dispatchJournalOf?.({ relay, card })
  if (journal === false && !previous) {
    delete state.delivery
    state.idlePolls = idle
    return false
  }
  if (!journal?.read || !journal.swap || !journal.observe) return true
  const missing = () => {
    if (state.delivery.pending) state.dispatchAttempt = { card, claim: state.deliveryClaim, ...state.delivery.pending }
    return true
  }
  const before = await journal.read()
  if (before !== null && (!before || !validDispatch(before, card))) return true
  if (!before && previous) return missing()
  // A backup may replace the journal without any reader seeing the missing interval.
  const lostAttempt = (record) => {
    const attempt = state.dispatchAttempt
    if (attempt?.card !== card) return false
    const restored = same(record?.pending, attempt) && record.pending.claim === attempt.claim
    const completed = record?.confirmed.generation >= attempt.generation && !conflicts(record.confirmed, attempt)
    if (completed || (restored && record.pending.status === "refused")) delete state.dispatchAttempt
    return !restored && !completed
  }
  if (lostAttempt(before)) return true
  const remember = (record, observation) => {
    const next = { ...record }
    advance(next, observation, ctx.now)
    if (next.published !== record.published || next.confirmed !== record.confirmed) {
      show(next, "unknown")
      ctx.saveDispatch()
    }
  }

  // A concurrent observer may retain our claim while advancing the record, even before swap's readback.
  // Rebase the evidence and our own outcome, never the send. Stop if a rejected write made no progress.
  let claim = null
  const finish = async ({ result = null, observed, status, start }) => {
    let latest = start ?? await journal.read()
    for (let tries = 0; tries < 3; tries++) {
      if (!latest || !validDispatch(latest, card)) return missing()
      if (lostAttempt(latest)) return true
      const after = { ...latest }
      advance(after, observed, ctx.now)
      show(after, "unknown")
      if (after.pending?.claim === claim) after.pending = result
      const version = JSON.stringify(latest)
      if (version === JSON.stringify(after) || await journal.swap(latest, after) === true) {
        // A peer may replace our recorded refusal before this runner polls again.
        if (result?.status === "refused" && after.pending === result) delete state.dispatchAttempt
        return show(after, status ?? after.pending?.status ?? (same(after.published, after.confirmed) ? "current" : "waiting"))
      }
      latest = await journal.read()
      if (version === JSON.stringify(latest)) return true
    }
    return true
  }
  // Keep a receipt observed during a failed write. Repair the shared copy before considering another send.
  if (before && (previous?.published?.generation > before.published.generation || previous?.confirmed?.generation > before.confirmed.generation)) {
    return finish({ observed: previous, status: "late", start: before })
  }
  show(before, "unknown")
  const evidence = await journal.observe()
  const published = publication(evidence?.published)
  const confirmed = publication(evidence?.confirmed)
  if (conflicts(published, confirmed) || conflicts(before?.published, published) || conflicts(before?.confirmed, published)
    || conflicts(before?.published, confirmed) || conflicts(before?.confirmed, confirmed) || conflicts(before?.pending, confirmed)) return true
  // A new observer cannot distinguish a deleted journal from a route's first poll.
  if (!before && (journal.initialize !== true || !published || !same(published, confirmed))) return show({ published, confirmed }, "unknown")
  if (before) remember(before, evidence)
  const late = before && (published?.generation < before.published.generation || confirmed?.generation < before.confirmed.generation)
  if (late || !published || !confirmed || confirmed.generation > published.generation) {
    return finish({ observed: evidence, status: late ? "late" : "unknown", start: before })
  }

  const since = same(before?.published, published) ? before.since : ctx.now
  let pending = before?.pending ?? null
  if (pending && (confirmed.generation >= pending.generation || (pending.status === "refused" && (!same(pending, published) || pending.retryAt <= ctx.now)))) pending = null
  const run = runs.find((r) => Number.isSafeInteger(r.id) && r.id > 0 && r.id === evidence.published.runId
    && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(r.head_sha) && r.head_sha === evidence.published.headSha && (!watch.branch || watch.branch === r.head_branch))
  const current = same(published, confirmed)
  const ready = ctx.now >= since + relay.settleSeconds * 1000
  show({ published, confirmed, pending }, "unknown")
  // Identical Git trees can produce the same commit on two hosts in the same second. Each contender needs a unique claim.
  if (!current && !pending && ready && run) {
    claim = randomUUID()
    pending = { ...published, claim, status: "unknown" }
  }
  const record = { card, published, confirmed, since, pending }
  let check, send
  try {
    if (JSON.stringify(before) !== JSON.stringify(record) && !await journal.swap(before, record)) return finish({ observed: evidence })
    if (!claim) return show(record, pending?.status ?? (current ? "current" : !run ? "unknown" : "settling"))

    show(record, "unknown")
    // Recheck after winning: the publisher or receiver may have moved while the journal write was in flight.
    send = await prepare(run)
    check = await journal.observe()
    remember(record, check)
    const owner = await journal.read()
    if (owner?.pending?.claim !== claim || !validDispatch(owner, card)
      || !same(publication(check?.published), published) || !same(publication(check?.confirmed), confirmed)
      || !same(owner.published, published) || !same(owner.confirmed, confirmed)
      || check.published.runId !== run.id || check.published.headSha !== run.head_sha) return finish({ observed: check })
    state.dispatchAttempt = { card, ...pending }
    ctx.saveDispatch()
    if (ctx.moved()) {
      delete state.dispatchAttempt
      return finish({ observed: check })
    }
  } catch (error) {
    // A lost reply can leave our claim on the remote even though we have not attempted the send.
    if (claim) {
      delete state.dispatchAttempt
      await finish({ observed: check ?? evidence })
    }
    throw error
  }
  try {
    await send()
  } catch (error) {
    if (error?.dispatchRefused) {
      await finish({ result: { ...pending, status: "refused", retryAt: ctx.now + refusedMs } })
      throw error
    }
    throw Object.assign(new Error(`Check the receiver and do not resend: delivery is unconfirmed for ${label(pending)} (${error.message})`), { code: "relays_dispatch_unconfirmed" })
  }
  return finish({ result: { ...pending, status: "accepted" } })
}
