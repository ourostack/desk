// An open issue is a cause until GitHub confirms its closure. Delivery is not evidence of closure.
import { createHash, randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { readTextSync, updateFileSync } from "../util/update-file.js"
import { readStates } from "./poll-state.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const issueNumber = n => Number.isSafeInteger(n) && n > 0
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const iso = now => new Date(now).toISOString()
const empty = () => ({ cycle: "unknown", evaluatedAt: null, lastCompleteAt: null, lastCheckedAt: null, deferred: [], causes: [], provisional: [], retired: [] })
const checkedChanges = entry => ["full", "delta", "unchanged"].includes(entry.cycle) && !entry.gap && !entry.deferred.length && entry.lastCompleteAt !== null
const owner = drain => JSON.stringify([drain.account, drain.session])
const readKey = state => createHash("sha256").update(JSON.stringify([state.lastPollAt, state.lastOkAt, state.cursor, state.syncedAt, state.login, state.openCount])).digest("hex")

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
const causeOf = (number, updatedAt, firstObservedAt) => ({ number, updatedAt, firstObservedAt, firstOfferDeadline: null })

function evaluate(previous, generation, observation, offered, now, seconds, moved) {
  const { cycle, revisions, deferred = [] } = observation
  const gap = previous.gap || generation.step !== (previous.generation?.step ?? 0) + 1
  const next = { ...previous, generation, gap, cycle: moved ? "unknown" : cycle, evaluatedAt: iso(now) }
  const known = byNumber([...previous.causes, ...previous.provisional])
  const retired = byNumber(previous.retired)
  const unresolved = new Set(previous.deferred)
  if (revisions) {
    for (const [number, { updatedAt, closed }] of revisions) {
      const before = known.get(number) ?? retired.get(number)
      const difference = Date.parse(updatedAt) - Date.parse(before?.updatedAt)
      if (difference < 0 || (difference === 0 && closed !== retired.has(number))) {
        next.cycle = "unknown"
        continue
      }
      unresolved.delete(number)
      if (closed) {
        known.delete(number)
        retired.set(number, { number, updatedAt })
      } else {
        retired.delete(number)
        const prior = known.get(number)
        known.set(number, prior ? { ...prior, updatedAt } : causeOf(number, updatedAt, next.evaluatedAt))
      }
    }
    if (next.cycle === "full" && !deferred.length) {
      next.lastCompleteAt = next.evaluatedAt
      next.gap = false
      for (const [number, { updatedAt }] of known) if (!revisions.has(number)) {
        known.delete(number)
        retired.set(number, { number, updatedAt })
      }
      unresolved.clear()
    }
  }
  for (const number of deferred) unresolved.add(number)
  next.deferred = [...unresolved].sort((a, b) => a - b)
  if (next.cycle === "unknown") next.gap = true
  if (checkedChanges(next)) next.lastCheckedAt = next.evaluatedAt
  // An intervening held poll may be the first writer to see the offer. An offer alone never seeds an inventory.
  for (const { number, updatedAt, seenAt } of offered) {
    if (!issueNumber(number) || !timestamp(updatedAt) || !timestamp(seenAt) || retired.has(number)) continue
    const observed = Math.max(Date.parse(generation.startedAt), Math.min(now, Date.parse(seenAt)))
    const cause = known.get(number) ?? causeOf(number, updatedAt, iso(observed))
    if (cause.updatedAt === updatedAt && observed < Date.parse(cause.firstObservedAt)) cause.firstObservedAt = iso(observed)
    cause.firstOfferDeadline ??= iso(now + seconds * 1000)
    known.set(number, cause)
  }
  next.causes = next.lastCompleteAt ? [...known.values()] : []
  next.provisional = next.lastCompleteAt ? [] : [...known.values()]
  next.retired = [...retired.values()]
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
}

// A newer writer's schema or an unreadable file must survive a rollback. Don't treat either as an empty inventory.
function parse(text) {
  if (text === null) return { version: 2, drains: {} }
  const data = JSON.parse(text)
  if (data.version !== 2 || !data.drains || typeof data.drains !== "object" || Array.isArray(data.drains) || !Object.values(data.drains).every(validEntry)) return null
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
      if (moved.has(repo) && JSON.stringify(generation) !== JSON.stringify(stored[repo]?.pollGeneration)) continue
      const previous = data.drains[repo]?.generation.epoch === generation.epoch ? data.drains[repo] : empty()
      const offered = offers.get(repo) ?? []
      // A late writer may shorten the deadline for that exact revision, never revive or replace it.
      if (live[repo].pollGeneration.step > generation.step) {
        const events = byNumber(offered)
        for (const cause of [...previous.causes, ...previous.provisional]) {
          const deadline = now + causeOfferSeconds * 1000
          if (events.get(cause.number)?.updatedAt === cause.updatedAt && Date.parse(cause.firstObservedAt) <= now && deadline < Date.parse(cause.firstOfferDeadline)) {
            cause.firstOfferDeadline = iso(deadline)
            changed = true
          }
        }
        continue
      }
      if (Date.parse(previous.evaluatedAt) > now) continue
      data.drains[repo] = evaluate(previous, generation, observations.get(repo) ?? { cycle: "held" }, offered, now, causeOfferSeconds, moved.has(repo))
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
  const checked = current && lastCheckedAt === evaluatedAt && checkedChanges(entry)
  const full = checked && cycle === "full" && lastCompleteAt === evaluatedAt
  const source = (at, complete) => ({ coverage: complete ? "complete" : "unknown", ageSeconds: at && Date.parse(at) <= now ? Math.floor((now - Date.parse(at)) / 1000) : null })
  let freshness = "unknown"
  if (full) freshness = "fresh"
  else if (checked) freshness = "partial"
  else if (lastCompleteAt || deferred.length) freshness = "stale"
  const causes = entry.causes.map(cause => ({ ...cause, overdue: Date.parse(cause.firstOfferDeadline) <= now }))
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
