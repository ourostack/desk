// An open issue is a cause until GitHub confirms its closure. Delivery is not evidence of closure.
import { createHash, randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { readTextSync, updateFileSync } from "../util/update-file.js"
import { readStates } from "./poll-state.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const issueNumber = n => Number.isSafeInteger(n) && n > 0
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const iso = now => new Date(now).toISOString()
const empty = () => ({ cycle: "unknown", evaluatedAt: null, lastCompleteAt: null, completeStep: 0, lastCheckedAt: null, deferred: [], causes: [], provisional: [], retired: [] })
const checkedChanges = entry => ["full", "delta", "unchanged"].includes(entry.cycle) && !entry.gap && !entry.deferred.length && entry.lastCompleteAt !== null
const owner = drain => JSON.stringify([drain.account, drain.session])
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const readKey = state => digest([state.lastPollAt, state.lastOkAt, state.cursor, state.syncedAt, state.login, state.openCount])
const membership = entry => digest([entry.completeStep, entry.causes, entry.provisional, entry.retired, entry.deferred])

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
  return { cycle: full ? "full" : "delta", revisions, deferred: left }
}

const byNumber = list => new Map(list.map(item => [item.number, item]))
const earlier = (a, b) => Date.parse(a) <= Date.parse(b) ? a : b

// Only the winning read may replace the inventory. Every writer can contribute earlier facts about a continuing
// lifecycle. A retirement fences both old poll steps and old GitHub revisions, including events still awaiting an ack.
function evaluate(previous, generation, observation, offered, now, seconds) {
  const { cycle, revisions, deferred = [] } = observation ?? { cycle: "unknown" }
  const { step } = generation
  const priorStep = previous.generation?.step ?? 0
  const late = step < priorStep || (!observation && step === priorStep)
  const gap = previous.gap || step !== priorStep + 1
  const next = late ? { ...previous } : { ...previous, generation, gap, cycle, evaluatedAt: iso(now) }
  const known = byNumber([...previous.causes, ...previous.provisional])
  const retired = byNumber(previous.retired)
  const unresolved = new Set(previous.deferred)
  const retire = (number, updatedAt) => {
    known.delete(number)
    retired.set(number, { number, updatedAt, step })
  }
  const observe = (number, updatedAt, observedAt) => {
    const existing = known.get(number)
    const boundary = retired.get(number) ?? existing?.after
    if (boundary && (step <= boundary.step || Date.parse(updatedAt) <= Date.parse(boundary.updatedAt))) return
    if (step <= (existing?.bornAfter ?? previous.completeStep)) return
    const cause = existing ?? { number, updatedAt, firstOfferDeadline: null, judgedStep: 0, bornAfter: previous.completeStep, after: boundary }
    cause.firstObservedAt = earlier(cause.firstObservedAt, observedAt)
    known.set(number, cause)
    retired.delete(number)
    return cause
  }
  if (revisions) {
    for (const [number, { updatedAt, closed }] of revisions) {
      const before = known.get(number) ?? retired.get(number)
      const difference = Date.parse(updatedAt) - Date.parse(before?.updatedAt)
      if (late) {
        if (!closed) observe(number, updatedAt, iso(now))
        continue
      }
      if (difference < 0 || (difference === 0 && closed !== retired.has(number))) {
        next.cycle = "unknown"
        continue
      }
      unresolved.delete(number)
      if (closed) retire(number, updatedAt)
      else {
        const cause = observe(number, updatedAt, next.evaluatedAt)
        if (cause) {
          cause.updatedAt = updatedAt
          cause.judgedStep = step
        } else next.cycle = "unknown"
      }
    }
    if (!late && next.cycle === "full" && !deferred.length) {
      next.lastCompleteAt = next.evaluatedAt
      next.completeStep = step
      next.gap = false
      // Each complete absence advances the fence even if the issue was already retired.
      for (const [number, { updatedAt }] of [...retired, ...known]) if (!revisions.has(number)) {
        retire(number, iso(Math.max(now, Date.parse(updatedAt))))
      }
      unresolved.clear()
    }
  }
  for (const number of deferred) {
    if (late && (step <= next.completeStep || step < known.get(number)?.judgedStep || retired.has(number))) continue
    unresolved.add(number)
  }
  next.deferred = [...unresolved].sort((a, b) => a - b)
  if (next.cycle === "unknown") next.gap = true
  if (checkedChanges(next)) next.lastCheckedAt = next.evaluatedAt
  for (const { number, updatedAt, seenAt } of offered) {
    if (!issueNumber(number) || !timestamp(updatedAt) || !timestamp(seenAt) || retired.has(number)) continue
    const observed = Math.max(Date.parse(generation.startedAt), Math.min(now, Date.parse(seenAt), Date.parse(next.evaluatedAt)))
    const cause = observe(number, updatedAt, iso(observed))
    if (cause && (!cause.firstOfferDeadline || step < cause.offerStep)) {
      cause.offerStep = step
      cause.firstOfferDeadline = iso(now + seconds * 1000)
    }
  }
  next.causes = next.lastCompleteAt ? [...known.values()] : []
  next.provisional = next.lastCompleteAt ? [] : [...known.values()]
  next.retired = [...retired.values()]
  next.membership = membership(next)
  return next
}

function validEntry(entry) {
  const { generation, evaluatedAt, lastCompleteAt, lastCheckedAt, deferred, causes, provisional, retired } = entry
  const ordered = (a, b) => timestamp(a) && timestamp(b) && Date.parse(a) <= Date.parse(b)
  if (!generation || typeof generation.owner !== "string" || typeof generation.epoch !== "string" || typeof generation.read !== "string" || !issueNumber(generation.step) || !ordered(generation.startedAt, evaluatedAt)) return false
  if (!["full", "delta", "unchanged", "held", "failed", "unknown"].includes(entry.cycle) || typeof entry.gap !== "boolean") return false
  if (![deferred, causes, provisional, retired].every(Array.isArray) || !deferred.every(issueNumber) || new Set(deferred).size !== deferred.length) return false
  if (lastCompleteAt === null ? causes.length || lastCheckedAt !== null : provisional.length || !ordered(generation.startedAt, lastCompleteAt) || !ordered(lastCompleteAt, lastCheckedAt) || !ordered(lastCheckedAt, evaluatedAt)) return false
  if (entry.cycle === "full" && !deferred.length && (entry.gap || lastCompleteAt !== evaluatedAt)) return false
  if (checkedChanges(entry) && lastCheckedAt !== evaluatedAt) return false
  const open = [...causes, ...provisional]
  const all = [...open, ...retired]
  if (byNumber(all).size !== all.length || !all.every(item => issueNumber(item.number) && timestamp(item.updatedAt))) return false
  return open.every(c => ordered(generation.startedAt, c.firstObservedAt) && ordered(c.firstObservedAt, evaluatedAt)
    && (c.firstOfferDeadline === null || (timestamp(c.firstOfferDeadline) && Date.parse(c.firstOfferDeadline) > Date.parse(c.firstObservedAt))))
    && entry.membership === membership(entry)
}

// A newer writer's schema or an unreadable file must survive a rollback. Don't treat either as an empty inventory.
function parse(text) {
  if (text === null) return { version: 3, drains: {} }
  const data = JSON.parse(text)
  if (data.version !== 3 || !data.drains || typeof data.drains !== "object" || Array.isArray(data.drains) || !Object.values(data.drains).every(validEntry)) return null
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
      const generation = states[repo].pollGeneration
      if (!generation || live[repo]?.pollGeneration?.epoch !== generation.epoch || live[repo].pollGeneration.step < generation.step) continue
      let observation = observations.get(repo) ?? { cycle: "held" }
      if (moved.has(repo)) {
        // An ack left the read intact. Another poll won the read, but this caller still offers the saved batch.
        const ackOnly = JSON.stringify(generation) === JSON.stringify(stored[repo]?.pollGeneration)
        observation = ackOnly ? { ...observation, cycle: "unknown" } : null
      }
      const previous = data.drains[repo]?.generation.epoch === generation.epoch ? data.drains[repo] : empty()
      const offered = offers.get(repo) ?? []
      if (Date.parse(previous.evaluatedAt) > now && generation.step >= previous.generation.step) continue
      data.drains[repo] = evaluate(previous, generation, observation, offered, now, causeOfferSeconds)
      changed = true
    }
    return changed ? `${JSON.stringify(data)}\n` : null
  }, { newestWins: true })
}

function report(entry, state, now, maxAge, problem) {
  const { cycle, lastCompleteAt, lastCheckedAt, evaluatedAt, deferred } = entry
  const lastOkAt = state?.lastOkAt ?? null
  const current = !problem && evaluatedAt === lastOkAt && evaluatedAt === state?.lastPollAt && entry.generation?.step === state.pollGeneration?.step
    && entry.generation.read === readKey(state) && Date.parse(evaluatedAt) <= now && now - Date.parse(lastCompleteAt) < maxAge
  const checked = current && lastCheckedAt === evaluatedAt && checkedChanges(entry) && (cycle !== "full" || entry.causes.length === state.openCount)
  const full = checked && cycle === "full" && lastCompleteAt === evaluatedAt
  const source = (at, complete) => ({ coverage: complete ? "complete" : "unknown", ageSeconds: at && Date.parse(at) <= now ? Math.floor((now - Date.parse(at)) / 1000) : null })
  let freshness = "unknown"
  if (full) freshness = "fresh"
  else if (checked) freshness = "partial"
  else if (lastCompleteAt || deferred.length) freshness = "stale"
  const causes = entry.causes.map(({ number, updatedAt, firstObservedAt, firstOfferDeadline }) => ({ number, updatedAt, firstObservedAt, firstOfferDeadline, overdue: Date.parse(firstOfferDeadline) <= now }))
  return { cycle, evaluatedAt, lastOkAt, lastCompleteAt, freshness, sources: { inventory: source(lastCompleteAt, full), changes: source(lastCheckedAt, checked) }, deferred, causes, ...(problem && { problem }) }
}

/** Poll and read-only status both measure age at the caller's clock, never at the last save. */
export function causeReport(stateFile, drains, states, now, maxAge, poll) {
  const file = `${stateFile}.causes.json`
  let data
  let problem
  try {
    if (poll) save(file, stateFile, drains, states, now, poll)
  } catch {
    problem = `Check the drain config and write access to ${file}, then run drains poll again. Desk could not save the latest cause check.`
  }
  try {
    data = parse(readTextSync(file))
  } catch {
    // Tracking cannot prevent delivery of an ordinary wake.
  }
  if (!data) problem = `Check the format, version and permissions of ${file}, then run drains poll again. Desk could not verify cause tracking.`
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
  const full = state.lastCompleteAt ? `last complete read ${state.lastCompleteAt}, ${state.causes.filter(c => c.overdue).length} overdue` : "no complete read yet"
  return `, causes: ${state.freshness}, ${full}${deferred}${state.problem ? `. ${state.problem}` : ""}`
}
