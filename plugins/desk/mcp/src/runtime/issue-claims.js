import { createHash } from "node:crypto"
import { withoutFences } from "../desk/card-text.js"

export const CARRY = "carry on"
export const handoffDue = marker => marker.claim?.handoff && !marker.notifiedHandoffs?.includes(marker.claim.handoff)
export const claimOwner = drain => drain?.claimAs && JSON.stringify([drain.account.toLowerCase(), drain.claimAs, drain.session])
const DAY_MS = 24 * 3_600_000
export const offeredDaily = claim => Boolean(claim?.accepted || claim?.waiting)
// A blocked or waiting claim is never news in itself.
export const offersNow = claim => Boolean(claim && !claim.waiting)
// Every wake carries the other claims. These rest for a day once delivered. An edit offers an accepted one
// again at once. One that says it is blocked or waiting rests for a day after an edit too.
export function claimAtRest({ claim, dailyOffer: last }, now) {
  if (!offeredDaily(claim)) return false
  const offered = last?.id === claim.id && last.at === claim.at ? Date.parse(last.offeredAt) : -Infinity
  return now - Math.max(offered, claim.waiting ? Date.parse(claim.at) : -Infinity) < DAY_MS
}

const held = /^drain:\s*needs /iu
const paused = /^(?:blocked(?: by)?|blocker|waiting (?:on|for))(?:[:. ]|$)/imu
const stopped = /^(?:(?:pull request|PR):? (?:#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)|claim released)(?:[:. ]|$)/imu
const accepted = /^review accepted\b/imu
const footer = /^<!-- ouro-claim: ([a-zA-Z0-9_.-]+) -->$/gmu
export const DRAIN_STATUS_MARKER = "<!-- ouro-drain-status -->"

// Only a live claim identifies the drain. Several drains can post with the same GitHub login.
export function readClaim(drain, issue, comments, waits) {
  const owned = reply => reply.user?.login?.toLowerCase() === drain.account.toLowerCase()
  const claims = []
  for (const comment of comments) {
    if (!comment.body?.includes("<!-- ouro-claim:")) continue
    const text = withoutFences(comment.body).trimEnd()
    for (const [tag, name] of text.matchAll(footer)) {
      if (text.endsWith(tag) || text.endsWith(`${tag}\n${DRAIN_STATUS_MARKER}`)) claims.push({ comment, text, name })
    }
  }
  if (!claims.some(item => owned(item.comment))) return {}
  // A held or competing claim isn't ours to advance, but isn't a new assignment either.
  const assigned = { claimed: true }
  const { comment, text, name } = claims[0]
  if (claims.length !== 1 || name !== drain.claimAs || waits.times || issue.labels?.some(label => held.test(label.name ?? label))) return assigned

  if (stopped.test(text)) return assigned
  // Only legacy claim-only footers need a separate progress report. A generic status cannot replace
  // the named drain's own marked report, even when both were posted with the same GitHub login.
  let latest = comment
  if (!text.endsWith(DRAIN_STATUS_MARKER)) {
    for (const reply of comments) {
      if (owned(reply) && reply.body?.trimEnd().endsWith(DRAIN_STATUS_MARKER) && Date.parse(reply.updated_at) > Date.parse(latest.updated_at)) latest = reply
    }
  }
  const body = withoutFences(latest.body)
  if (!Number.isSafeInteger(latest.id) || latest.id <= 0 || !(Date.parse(latest.updated_at) <= Date.parse(issue.updated_at)) || stopped.test(body)) return assigned

  // Without a time to look again, nothing else brings a blocked or waiting claim back.
  const waiting = paused.test(text) || paused.test(body)
  if (waits.problem && !waiting) return assigned
  // Keep a pointer to older work even when it cannot prove a handoff. Never copy comment prose or arbitrary URLs.
  const claim = { id: latest.id, at: latest.updated_at }
  if (waiting) claim.waiting = true
  else if (accepted.test(body)) claim.accepted = true
  const ready = !waiting && latest === comment && text.endsWith(DRAIN_STATUS_MARKER) && /^Ready for review: (.+)$/u.exec(text.split("\n").at(-3))?.[1]
  const link = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/([a-f0-9]{40})(?!\w)/u.exec(ready || body)
  if (link?.[1].toLowerCase() === drain.repo.toLowerCase()) claim.commit = link[2]
  if (ready && ((claim.commit && ready === link[0]) || /^coordinator verified transfer [a-f0-9]{64}$/u.test(ready))) {
    claim.handoff = createHash("sha256").update(JSON.stringify([drain.claimAs, claim.id, ready])).digest("hex")
  }
  return { ...assigned, claim }
}

export const claimKind = ({ waiting, accepted, handoff }) => waiting ? "waiting" : accepted ? "accepted" : handoff ? "ready" : "plain"
const steps = {
  waiting: "blocked or waiting, with no time to look again",
  accepted: "accepted, needs a pull request",
  ready: "review the handoff",
  plain: "check the handoff",
}

export function claimText(repo, event, span) {
  const { number, carryOn: { id, at, commit } } = event
  const source = `https://github.com/${repo}/${commit ? `commit/${commit}` : `issues/${number}#issuecomment-${id}`}`
  const age = span(Date.parse(event.seenAt) - Date.parse(at))
  const news = event.why === CARRY ? "" : `; ${event.why}`
  const step = steps[claimKind(event.carryOn)]
  return `#${number} (${step}; quiet ${age}${news}) ${source}`
}

// An unscoped error leaves the whole query uncertain. A field error invalidates just its alias.
export function aliasFailures(errors, pattern = /^i\d+$/u) {
  const failed = new Set()
  for (const error of errors) {
    const alias = Array.isArray(error?.path) && error.path[0] === "repository" && typeof error.path[1] === "string" && pattern.test(error.path[1]) ? error.path[1] : null
    if (!alias) return null
    failed.add(alias)
  }
  return failed
}

export async function checkClaims(graphql, repo, candidates, account, batchSize, affordable, deferred) {
  const [owner, name] = repo.split("/")
  const result = new Map()
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize)
    const fields = batch.map(({ number, claim }) => {
      const commit = claim.handoff && claim.commit ? `c${number}: object(oid: ${JSON.stringify(claim.commit)}) { ... on Commit { oid } }` : ""
      return `i${number}: issue(number: ${number}) { number state updatedAt closedByPullRequestsReferences(first: 1) { totalCount } } ${commit}`
    })
    let answer
    try {
      if (!affordable()) throw Object.assign(new Error("Wait for GitHub's quota to reset before checking the claims."), { code: "drains_rate_limited" })
      answer = await graphql(`query($owner: String!, $name: String!) { viewer { login } repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, { owner, name }, { allowPartial: true })
    } catch (error) {
      if (error.status === 401) throw error
      for (const { number } of candidates.slice(start)) deferred.push({ number, message: error.message, code: error.code })
      break
    }
    const { data, errors } = answer
    if (data?.viewer?.login?.toLowerCase() !== account.toLowerCase() || errors.some(error => error.path?.[0] === "viewer")) {
      throw Object.assign(new Error("Check the polling account before resuming its claims."), { code: "drains_claim_account" })
    }
    const failed = aliasFailures(errors, /^[ic]\d+$/u)
    for (const { number, updatedAt, claim } of batch) {
      const issue = data.repository?.[`i${number}`]
      const count = issue?.closedByPullRequestsReferences?.totalCount
      if (!failed || failed.has(`i${number}`) || failed.has(`c${number}`) ||
          issue?.number !== number || issue.state !== "OPEN" || Date.parse(issue.updatedAt) !== Date.parse(updatedAt) ||
          !Number.isSafeInteger(count) || count < 0 || (!count && claim.handoff && claim.commit && data.repository[`c${number}`]?.oid !== claim.commit)) {
        deferred.push({ number, code: "drains_claim_unverified", message: "Check the issue, linked PRs and saved commit before resuming this claim." })
      } else result.set(number, count > 0)
    }
  }
  return result
}

// Only a new, explicit checkpoint is news on its own. Every real wake also carries the outstanding
// claims, including ones from before checkpoint reporting, except those at rest. Keep them in the same delivery and ack.
export async function includeClaims(api, drain, state, previous, deferred, now, desk, affordable) {
  const left = new Set(deferred.map(item => item.number))
  const pending = new Map(state.pending.map(event => [event.number, event]))
  const claims = []
  for (const [key, marker] of Object.entries(state.seen)) {
    if (!marker.claim || marker.goneAt !== undefined) continue
    const { claim, updatedAt } = marker
    const number = Number(key)
    if (!pending.has(number) && claimAtRest(marker, now)) continue
    claims.push({ number, updatedAt, claim, due: handoffDue(marker) })
  }
  if (!state.pending.some(event => !event.waitForRead) && !claims.some(item => item.due)) return
  const checks = claims.filter(item => !left.has(item.number))
  let linked
  if (checks.length) {
    try {
      linked = await api.claimChecks(drain.repo, checks, drain.account, affordable, deferred)
    } catch (error) {
      for (const { number } of checks) deferred.push({ number, message: error.message, code: error.code })
      if (error.code === "drains_claim_account" || error.status === 401) {
        // Fence the entire delivery, but still save the first sighting of an existing claim below.
        for (const [number, event] of pending) pending.set(number, { ...event, waitForRead: true })
      }
    }
  }
  for (const { number } of claims) {
    if (!linked?.get(number)) continue
    if ([CARRY, "new issue"].includes(pending.get(number)?.why)) pending.delete(number)
    delete state.seen[number].claim
  }
  // A lost delivery does not turn accompanying context into independent work. Rebuild the batch
  // from live triggers before adding context, even when a PR has superseded the original trigger.
  const trigger = [...pending.values()].some(event => !event.waitForRead && !state.seen[event.number].claim) ||
    claims.some(({ number, due }) => (due || pending.has(number)) && linked?.get(number) === false)
  const offers = []
  for (const { number, updatedAt, claim, due } of claims) {
    const hasPull = linked?.get(number)
    if (hasPull) continue
    const old = previous.get(number)
    const event = pending.get(number)
    if (!event && !trigger && !due) continue
    // A status refresh is not a new operation. Preserve the exact original offer until delivery.
    const same = old?.carryOn.id === claim.id && old.carryOn.commit === claim.commit && old.carryOn.handoff === claim.handoff && old.carryOn.accepted === claim.accepted && old.carryOn.waiting === claim.waiting
    const carryOn = same ? old.carryOn : claim
    const current = event && event.why !== "new issue" ? event : same && old
    const offer = current ? { ...current }
      : { number, title: state.seen[number].title, updatedAt, seenAt: new Date(now).toISOString(), why: CARRY }
    if (!claim.handoff && [CARRY, "new issue"].includes(event?.why)) offer.firstClaim = true
    offer.carryOn = carryOn
    if (hasPull !== false) offer.waitForRead = true
    else {
      delete offer.waitForRead
      if ((!same || old.waitForRead) && !event) state.history.push(desk ? { ...offer, desk } : offer)
    }
    offers.push(offer)
    pending.delete(number)
  }
  offers.sort((a, b) => Number(Boolean(b.carryOn.handoff)) - Number(Boolean(a.carryOn.handoff)) || Date.parse(a.carryOn.at) - Date.parse(b.carryOn.at))
  state.pending = [...offers, ...pending.values()]
}
