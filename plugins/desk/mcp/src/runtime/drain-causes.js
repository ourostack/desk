// An open issue is a cause until GitHub confirms its closure. Delivery is not evidence of closure.
import { createHash, randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { readTextSync, updateFileSync } from "../util/update-file.js"
import { readStates } from "./poll-state.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const issueNumber = n => Number.isSafeInteger(n) && n > 0
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const iso = now => new Date(now).toISOString()
const WINDOW = 4
const empty = () => ({
  applied: 0, discarded: 0, waiting: [], cycle: "unknown", gap: false, evaluatedAt: null,
  lastCompleteAt: null, completeStep: 0, lastCheckedAt: null, deferred: [], causes: [], provisional: [], retired: [], retiredBefore: 0,
})
const checkedChanges = entry => ["full", "delta", "unchanged"].includes(entry.cycle) && !entry.gap && !entry.deferred.length && entry.lastCompleteAt !== null
const owner = drain => JSON.stringify([drain.account, drain.session])
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const readKey = state => digest([state.lastPollAt, state.lastOkAt, state.cursor, state.syncedAt, state.login, state.openCount])

// Acks leave this join key alone. A legacy poll can change the read without advancing the step.
export function stampPoll(drain, state, before, now) {
  const prior = state.pollGeneration
  if (!drain.causeOfferSeconds) delete state.pollGeneration
  else state.pollGeneration = prior?.owner === owner(drain) && prior.read === readKey(before)
    ? { ...prior, step: prior.step + 1, read: readKey(state) }
    : { owner: owner(drain), epoch: randomUUID(), step: 1, startedAt: iso(now), read: readKey(state) }
}

/** Project only the issue identities while the poll still knows what it actually read. */
export function causeObservation({ full, issues }, deferred) {
  const revisions = new Map()
  const left = deferred.map(item => item.number).filter(issueNumber)
  for (const issue of issues) {
    if (issue.pull_request) continue
    if (!issueNumber(issue.number) || revisions.has(issue.number) || !timestamp(issue.updated_at) || ![undefined, "open", "closed"].includes(issue.state)) return { cycle: "unknown", deferred: left }
    revisions.set(issue.number, { updatedAt: issue.updated_at, closed: issue.state === "closed" })
  }
  return { cycle: full ? "full" : "delta", revisions: [...revisions], deferred: left }
}

const byNumber = list => new Map(list.map(item => [item.number, item]))
const active = entry => entry.lastCompleteAt ? entry.causes : entry.provisional
const unique = numbers => [...new Set(numbers)].sort((a, b) => a - b)

function newCause(entry, number, updatedAt, step, closedStep = 0) {
  const uncertain = entry.discarded > entry.completeStep && closedStep <= entry.discarded
  // A competing runner can report a pre-seed offer after the inventory. A closure or a prior inventory limits which offers belong.
  const fromStart = !entry.completeStep && !closedStep && !entry.retiredBefore && !entry.discarded
  return { number, updatedAt, born: fromStart ? 1 : step, revision: fromStart ? null : updatedAt, firstObservedAt: entry.evaluatedAt, firstOfferDeadline: null, uncertain }
}

/** Fold only consecutive winning observations. A full read must see the preceding retirements before it can carry a deadline forward. */
function applyRead(entry, { step, at, read }) {
  const known = byNumber(active(entry))
  const retired = byNumber(entry.retired)
  const unresolved = new Set(entry.deferred)
  const deferred = new Set(read.deferred)
  entry.applied = step
  entry.evaluatedAt = iso(at)
  entry.cycle = read.cycle
  if (read.revisions) {
    const revisions = new Map(read.revisions)
    for (const [number, { updatedAt, closed }] of revisions) {
      const before = known.get(number) ?? retired.get(number)
      const difference = Date.parse(updatedAt) - (before ? Date.parse(before.updatedAt) : entry.retiredBefore)
      if (difference < 0 || (difference === 0 && (!before || closed !== retired.has(number)))) {
        entry.cycle = "unknown"
        continue
      }
      unresolved.delete(number)
      if (closed) {
        known.delete(number)
        retired.set(number, { number, step, updatedAt })
      } else {
        const cause = known.get(number) ?? newCause(entry, number, updatedAt, step, retired.get(number)?.step)
        retired.delete(number)
        if (!deferred.has(number)) cause.checkedAt = entry.evaluatedAt
        known.set(number, { ...cause, updatedAt, judged: step })
      }
    }
    if (entry.cycle === "full" && !read.deferred.length) {
      for (const [number, cause] of known) if (!revisions.has(number)) {
        known.delete(number)
        retired.set(number, { number, step, updatedAt: cause.updatedAt })
      }
      for (const closed of retired.values()) closed.updatedAt = iso(Math.max(at, Date.parse(closed.updatedAt)))
      if (entry.retiredBefore) entry.retiredBefore = Math.max(entry.retiredBefore, at)
      entry.lastCompleteAt = entry.evaluatedAt
      entry.completeStep = step
      entry.gap = false
      unresolved.clear()
    }
  }
  // Compact old tombstones to a conservative revision floor for issues outside the current inventory.
  for (const [number, closed] of retired) if (step - closed.step >= WINDOW) {
    entry.retiredBefore = Math.max(entry.retiredBefore, Date.parse(closed.updatedAt))
    retired.delete(number)
  }
  entry.retired = [...retired.values()]
  entry.causes = entry.lastCompleteAt ? [...known.values()] : []
  entry.provisional = entry.lastCompleteAt ? [] : [...known.values()]
  entry.deferred = unique([...unresolved, ...deferred])
  if (entry.cycle === "unknown") entry.gap = true
  if (checkedChanges(entry)) entry.lastCheckedAt = entry.evaluatedAt
}

/** An offer never supplies a read. Receipts can remove ordinary events while the first offer is still in flight. */
function applyOffers(entry, { step, offers, supplement }) {
  const known = byNumber(active(entry))
  const retired = byNumber(entry.retired)
  for (const { number, updatedAt, at, observedAt, deadline } of offers) {
    let cause = known.get(number)
    // A held poll or 304 can offer a batch that predates tracking. Only a later inventory can confirm its membership.
    if (!cause && !entry.lastCompleteAt && issueNumber(number) && Date.parse(updatedAt) > entry.retiredBefore && !retired.has(number)) {
      cause = newCause(entry, number, updatedAt, step)
      known.set(number, cause)
      entry.provisional.push(cause)
    }
    if (!cause || step < cause.born || (cause.revision && Date.parse(updatedAt) < Date.parse(cause.revision))) continue
    if (!cause.revision && Date.parse(observedAt) < Date.parse(cause.firstObservedAt)) cause.firstObservedAt = observedAt
    if (!cause.firstOfferDeadline || step < cause.offerStep || (step === cause.offerStep && at < cause.offeredAt)) {
      Object.assign(cause, { offerStep: step, offeredAt: at, firstOfferDeadline: deadline })
    }
  }
  // A read that yielded to an ack may add deferrals but cannot certify or replace the inventory.
  if (supplement && step >= entry.completeStep) {
    const left = supplement.filter(number => known.get(number)?.judged <= step)
    if (step === entry.applied || left.length) {
      entry.cycle = "unknown"
      entry.gap = true
      entry.deferred = unique([...entry.deferred, ...left])
    }
  }
}

function reconcile(entry, generation, read, offers, supplement, now) {
  const { step } = generation
  if (step <= entry.discarded) return
  if (step <= entry.applied) {
    applyOffers(entry, { step, offers, supplement })
    return
  }
  if (step > entry.generation.step) entry.generation = generation
  if (step - entry.applied > WINDOW) {
    entry.applied = entry.discarded = step - WINDOW
    entry.waiting = entry.waiting.filter(slot => slot.step > entry.discarded)
    // Only lifecycles spanning the missing read are ambiguous. A later confirmed closure gives the next one a clean start.
    for (const cause of active(entry)) cause.uncertain = true
  }
  let slot = entry.waiting.find(item => item.step === step)
  if (!slot) {
    slot = { step, offers: [] }
    entry.waiting.push(slot)
    entry.waiting.sort((a, b) => a.step - b.step)
  }
  if (read && !slot.read) Object.assign(slot, { read, at: now })
  if (supplement) slot.supplement = unique([...(slot.supplement ?? []), ...supplement])
  const earliest = byNumber(slot.offers)
  for (const offer of offers) {
    const prior = earliest.get(offer.number)
    if (!prior || offer.at < prior.at) earliest.set(offer.number, offer)
  }
  slot.offers = [...earliest.values()]
  while (entry.waiting[0]?.step === entry.applied + 1 && entry.waiting[0].read) {
    if (entry.waiting[0].at < Date.parse(entry.evaluatedAt)) break
    const ready = entry.waiting.shift()
    applyRead(entry, ready)
    applyOffers(entry, ready)
  }
}

function validEntry(entry) {
  const { checksum, ...record } = entry
  const { generation, evaluatedAt, lastCompleteAt, lastCheckedAt, deferred, causes, provisional, retired, waiting } = record
  const ordered = (a, b) => timestamp(a) && timestamp(b) && Date.parse(a) <= Date.parse(b)
  if (!generation || typeof generation.owner !== "string" || typeof generation.epoch !== "string" || typeof generation.read !== "string" || !issueNumber(generation.step) || (evaluatedAt !== null && !ordered(generation.startedAt, evaluatedAt))) return false
  if (!["full", "delta", "unchanged", "held", "failed", "unknown"].includes(entry.cycle) || typeof entry.gap !== "boolean") return false
  if (![waiting, deferred, causes, provisional, retired].every(Array.isArray) || waiting.length > WINDOW || !deferred.every(issueNumber) || new Set(deferred).size !== deferred.length) return false
  if (lastCompleteAt === null ? causes.length || lastCheckedAt !== null : provisional.length || !ordered(generation.startedAt, lastCompleteAt) || !ordered(lastCompleteAt, lastCheckedAt) || !ordered(lastCheckedAt, evaluatedAt)) return false
  if (entry.cycle === "full" && !deferred.length && (entry.gap || lastCompleteAt !== evaluatedAt)) return false
  if (checkedChanges(entry) && lastCheckedAt !== evaluatedAt) return false
  const open = [...causes, ...provisional]
  const all = [...open, ...retired]
  if (byNumber(all).size !== all.length || !all.every(item => issueNumber(item.number) && timestamp(item.updatedAt))) return false
  return open.every(c => ordered(generation.startedAt, c.firstObservedAt) && ordered(c.firstObservedAt, evaluatedAt)
    && (c.firstOfferDeadline === null || (timestamp(c.firstOfferDeadline) && Date.parse(c.firstOfferDeadline) > Date.parse(c.firstObservedAt))))
    && checksum === digest(record)
}

// A newer writer's schema or an unreadable file must survive a rollback. Don't treat either as an empty inventory.
function parse(text) {
  if (text === null) return { version: 4, drains: {} }
  const data = JSON.parse(text)
  if (data.version !== 4 || !data.drains || typeof data.drains !== "object" || Array.isArray(data.drains) || !Object.values(data.drains).every(validEntry)) return null
  return data
}

function save(file, stateFile, drains, states, now, { observations, moved, stored, wakes, configured }) {
  const current = configured()
  const eligible = drains.filter(drain => current.some(other => other.repo === drain.repo && other.causeOfferSeconds === drain.causeOfferSeconds && owner(other) === owner(drain)))
  const offers = new Map(wakes.map(wake => [wake.repo, wake.events]))
  assertNotRealStateUnderTest(dirname(file))
  updateFileSync(file, text => {
    const data = parse(text)
    if (!data) return null
    const live = readStates(stateFile)
    let changed = false
    for (const { repo, causeOfferSeconds } of eligible) {
      const generation = states[repo]?.pollGeneration
      if (!generation || live[repo]?.pollGeneration?.epoch !== generation.epoch || live[repo].pollGeneration.step < generation.step) continue
      const entry = data.drains[repo]?.generation.epoch === generation.epoch ? data.drains[repo] : { ...empty(), generation }
      if (generation.step > entry.applied && Date.parse(entry.evaluatedAt) > now) continue
      const observation = observations.get(repo) ?? { cycle: "held" }
      const ackOnly = moved.has(repo) && JSON.stringify(generation) === JSON.stringify(stored[repo]?.pollGeneration)
      const offered = (offers.get(repo) ?? []).map(({ number, updatedAt, seenAt }) => {
        const at = Math.max(now, Date.parse(seenAt))
        const observedAt = iso(Math.max(Date.parse(generation.startedAt), Date.parse(seenAt)))
        return { number, updatedAt, at, observedAt, deadline: iso(at + causeOfferSeconds * 1000) }
      })
      delete entry.checksum
      reconcile(entry, generation, moved.has(repo) ? null : observation, offered, ackOnly ? observation.deferred ?? [] : null, now)
      entry.checksum = digest(entry)
      data.drains[repo] = entry
      changed = true
    }
    return changed ? `${JSON.stringify(data)}\n` : null
  }, { newestWins: true })
}

function report(entry, state, now, maxAge, problem) {
  const { cycle, lastCompleteAt, lastCheckedAt, evaluatedAt, deferred } = entry
  const lastOkAt = state?.lastOkAt ?? null
  const linked = entry.applied === state?.pollGeneration?.step && entry.generation.read === readKey(state)
  const waiting = entry.waiting.length > 0 || (entry.applied > 0 && !linked)
  const interrupted = entry.discarded > entry.completeStep || entry.causes.some(cause => cause.uncertain)
  if (waiting) problem ??= "Wait for the missing poll result before relying on deadlines. Desk will check again on the next poll."
  else if (interrupted) problem ??= "Check the open issues directly. A missing poll left their earlier deadlines unknown until those issues close."
  const read = linked && evaluatedAt === lastOkAt && evaluatedAt === state.lastPollAt && Date.parse(evaluatedAt) <= now
  const current = !problem && read && now - Date.parse(lastCompleteAt) < maxAge
  const checked = current && lastCheckedAt === evaluatedAt && checkedChanges(entry) && (cycle !== "full" || entry.causes.length === state.openCount)
  const full = checked && cycle === "full" && lastCompleteAt === evaluatedAt
  const age = at => at && Date.parse(at) <= now ? Math.floor((now - Date.parse(at)) / 1000) : null
  const source = (at, complete) => ({ coverage: complete ? "complete" : "unknown", ageSeconds: age(at) })
  const sources = { inventory: source(lastCompleteAt, full), changes: source(lastCheckedAt, checked) }
  const unresolved = new Set(deferred)
  const verified = read && !waiting && lastCompleteAt && ["full", "delta"].includes(cycle) && now - Date.parse(evaluatedAt) < maxAge
  for (const cause of active(entry)) {
    const complete = verified && !cause.uncertain && !unresolved.has(cause.number) && cause.judged === entry.applied && cause.checkedAt === evaluatedAt
    sources[`issue:${cause.number}`] = { ...source(cause.checkedAt ?? cause.firstObservedAt, complete), observedAgeSeconds: age(cause.firstObservedAt) }
  }
  let freshness = "unknown"
  if (full) freshness = "fresh"
  else if (checked) freshness = "partial"
  else if (lastCompleteAt || deferred.length) freshness = "stale"
  const causes = entry.causes.map(({ number, updatedAt, firstObservedAt, firstOfferDeadline, uncertain }) => {
    const unknown = waiting || uncertain
    return { number, updatedAt, firstObservedAt, firstOfferDeadline: unknown ? null : firstOfferDeadline, overdue: unknown ? null : Date.parse(firstOfferDeadline) <= now }
  })
  return { cycle, evaluatedAt, lastOkAt, lastCompleteAt, freshness, sources, deferred, causes, ...(problem && { problem }) }
}

/** Poll and read-only status both measure age at the caller's clock, never at the last save. */
export function causeReport(stateFile, drains, states, now, maxAge, poll) {
  const file = `${stateFile}.causes.json`
  let data
  let problem
  try {
    if (poll) save(file, stateFile, drains, states, now, poll)
  } catch {
    problem = `Desk could not save the latest cause check: the config may be invalid or the file may be read-only. Check the drain config and write access to ${file}, then run drains poll again.`
  }
  try {
    data = parse(readTextSync(file))
  } catch {
    // Tracking cannot prevent delivery of an ordinary wake.
  }
  if (!data) problem = `Desk could not verify the saved causes: the file may be unreadable, damaged or in an unsupported format. Check the format, version and permissions of ${file}, then run drains poll again.`
  return Object.fromEntries(drains.map(drain => {
    const entry = data?.drains[drain.repo]
    const state = states[drain.repo]
    const matches = state && entry?.generation.owner === owner(drain) && (!state.pollGeneration || state.pollGeneration.epoch === entry.generation.epoch)
    return [drain.repo, report(matches ? entry : empty(), state, now, maxAge, problem)]
  }))
}

export function causeSummary(state) {
  if (!state) return ""
  const deferred = state.deferred.length ? `, deferred ${state.deferred.map(n => `#${n}`).join(", ")}` : ""
  const overdue = state.causes.filter(cause => cause.overdue).length
  const unknown = state.causes.some(cause => cause.overdue === null)
  const due = unknown ? (overdue ? `${overdue} overdue, other deadlines unknown` : "deadlines unknown") : `${overdue} overdue`
  const full = state.lastCompleteAt ? `last complete read ${state.lastCompleteAt}, ${due}` : "no complete read yet"
  return `, causes: ${state.freshness}, ${full}${deferred}${state.problem ? `. ${state.problem}` : ""}`
}
