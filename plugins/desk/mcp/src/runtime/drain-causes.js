// An open issue is a cause until GitHub confirms its closure. Delivery is not evidence of closure.
import { dirname } from "node:path"
import { readTextSync, updateFileSync } from "../util/update-file.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const issueNumber = n => Number.isSafeInteger(n) && n > 0
const timestamp = at => typeof at === "string" && Number.isFinite(Date.parse(at))
const optionalTime = at => at === null || timestamp(at)
const iso = now => new Date(now).toISOString()
const empty = () => ({ cycle: "unknown", evaluatedAt: null, lastCompleteAt: null, lastCheckedAt: null, deferred: [], causes: [] })
const checkedChanges = entry => ["full", "delta", "unchanged"].includes(entry.cycle) && !entry.deferred.length && entry.lastCompleteAt !== null

/** Project only the issue identities while the poll still knows what it actually read. */
export function causeObservation({ full, issues }, deferred) {
  const revisions = new Map()
  for (const issue of issues) {
    if (issue.pull_request) continue
    if (!issueNumber(issue.number) || revisions.has(issue.number) || !timestamp(issue.updated_at) || ![undefined, "open", "closed"].includes(issue.state)) return { cycle: "unknown" }
    revisions.set(issue.number, { updatedAt: issue.updated_at, closed: issue.state === "closed" })
  }
  return { cycle: full ? "full" : "delta", revisions, deferred: deferred.map(item => item.number) }
}

function evaluate(previous, observation, offered, now, seconds) {
  const { cycle, revisions, deferred } = observation
  const next = { ...previous, cycle, evaluatedAt: iso(now) }
  const known = new Map(previous.causes.map(cause => [cause.number, cause]))
  if (revisions) {
    const unresolved = new Set(previous.deferred)
    let complete = cycle === "full" && !deferred.length
    for (const [number, { updatedAt, closed }] of revisions) {
      const before = known.get(number)
      if (before && Date.parse(updatedAt) < Date.parse(before.updatedAt)) {
        next.cycle = "unknown"
        complete = false
        continue
      }
      unresolved.delete(number)
      if (closed) known.delete(number)
      else known.set(number, { number, updatedAt, firstObservedAt: before?.firstObservedAt ?? next.evaluatedAt, firstOfferDeadline: before?.firstOfferDeadline ?? null })
    }
    if (complete) {
      next.lastCompleteAt = next.evaluatedAt
      for (const number of known.keys()) if (!revisions.has(number)) known.delete(number)
      unresolved.clear()
    }
    for (const number of deferred) unresolved.add(number)
    next.deferred = [...unresolved].sort((a, b) => a - b)
    if (!next.lastCompleteAt) known.clear()
  }
  if (checkedChanges(next)) next.lastCheckedAt = next.evaluatedAt
  // An offer covers all the wake's events, even those beyond the title limit. Retries never extend the deadline.
  next.causes = [...known.values()].map(cause => offered.has(cause.number) && !cause.firstOfferDeadline
    ? { ...cause, firstOfferDeadline: iso(now + seconds * 1000) }
    : cause)
  return next
}

const validEntry = entry => entry && timestamp(entry.evaluatedAt) && optionalTime(entry.lastCompleteAt) && optionalTime(entry.lastCheckedAt)
  && Array.isArray(entry.deferred) && entry.deferred.every(issueNumber)
  && Array.isArray(entry.causes) && entry.causes.every(cause => issueNumber(cause.number) && timestamp(cause.updatedAt) && timestamp(cause.firstObservedAt) && optionalTime(cause.firstOfferDeadline))

// A newer writer's schema or an unreadable file must survive a rollback. Don't treat either as an empty inventory.
function parse(text) {
  if (text === null) return { version: 1, drains: {} }
  const data = JSON.parse(text)
  if (data.version !== 1 || !data.drains || typeof data.drains !== "object" || Array.isArray(data.drains) || !Object.values(data.drains).every(validEntry)) return null
  return data
}

function save(file, drains, now, { observations, moved, wakes, configured }) {
  const current = configured()
  const eligible = drains.filter(drain => current.some(other => other.repo === drain.repo && other.causeOfferSeconds === drain.causeOfferSeconds && other.account === drain.account))
  const offers = new Map(wakes.map(wake => [wake.repo, new Set(wake.events.map(event => event.number))]))
  assertNotRealStateUnderTest(dirname(file))
  updateFileSync(file, text => {
    const data = parse(text)
    if (!data) return null
    let changed = false
    for (const { repo, causeOfferSeconds } of eligible) {
      const previous = data.drains[repo] ?? empty()
      // An ack can win the ordinary save without observing a single issue. Only newer observations supersede ours.
      const prior = Date.parse(previous.evaluatedAt)
      if (prior > now || (prior === now && moved.has(repo))) continue
      data.drains[repo] = evaluate(previous, observations.get(repo) ?? { cycle: "held" }, offers.get(repo) ?? new Set(), now, causeOfferSeconds)
      changed = true
    }
    return changed ? `${JSON.stringify(data)}\n` : null
  }, { newestWins: true })
}

function report(entry, state, now, maxAge, problem) {
  const { cycle, lastCompleteAt, lastCheckedAt, evaluatedAt, deferred } = entry
  const lastOkAt = state?.lastOkAt ?? null
  const current = !problem && evaluatedAt === lastOkAt && evaluatedAt === state?.lastPollAt && Date.parse(evaluatedAt) <= now && now - Date.parse(lastCompleteAt) < maxAge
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
export function causeReport(file, drains, states, now, maxAge, poll) {
  let data
  let problem
  try {
    if (poll) save(file, drains, now, poll)
  } catch {
    problem = `Check the drain config and write access to ${file}, then run drains poll again. Desk could not save the latest cause check.`
  }
  try {
    data = parse(readTextSync(file))
  } catch {
    // Tracking cannot prevent delivery of an ordinary wake.
  }
  if (!data) problem = `Check the format, version and permissions of ${file}, then run drains poll again. Desk could not verify cause tracking.`
  return Object.fromEntries(drains.map(({ repo }) => [repo, report(data?.drains[repo] ?? empty(), states[repo], now, maxAge, problem)]))
}

export function causeSummary(state) {
  if (!state) return ""
  const deferred = state.deferred.length ? `, deferred ${state.deferred.map(n => `#${n}`).join(", ")}` : ""
  const full = state.lastCompleteAt ? `last complete read ${state.lastCompleteAt}, ${state.causes.filter(c => c.overdue).length} overdue` : "no complete read yet"
  return `, causes: ${state.freshness}, ${full}${deferred}${state.problem ? `. ${state.problem}` : ""}`
}
