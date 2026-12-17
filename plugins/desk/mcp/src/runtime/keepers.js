// The keeper: a check that runs outside every agent session (launchd, Task Scheduler, cron: whatever the host has) and spends no model turn.
// It answers from outcomes, never from whether a session looks busy: a wait whose expiry passed, a wait renewed again and again, an
// ending the gate could not verify, a claim that lapsed or lost its owner, and a peer keeper that went quiet. Two hosts run it and each
// reads the other's heartbeat, so one host's keeper dying is itself a finding. See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { drainsHome } from "./drains.js"
import { canonicalKey, signHeartbeat, verifyHeartbeat } from "./keeper-identity.js"
import { progressOf } from "./outcomes.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const PEER_QUIET_MS = 30 * 60_000
const RENEWED_WAITS = 3
const MAX_FINDINGS_PER_WAKE = 20
export const KEEPER_WAKE_PREFIX = "Keeper findings:"
// Systems we own. A wait on one that ran past its expiry is a defect in that system, so the job is to fix it, not to wait again.
const OWNED_SYSTEM = /\b(ci|checks?|actions?|workflows?|merge[- ]?queue|auto[- ]?merge|release|releases|publish(?:ing)?|pipelines?|runners?|keepers?)\b/iu

const squash = (value) => String(value).trim().replace(/\s+/gu, " ")
const isOwnedWait = (ending) => ending.kind === "waiting" && OWNED_SYSTEM.test(String(ending.on))
const fixesOf = (ending) => (Array.isArray(ending.fixes) ? ending.fixes : typeof ending.fixes === "string" ? [ending.fixes] : []).map(squash).filter(Boolean)
const verifiedConditionOf = (ending) => {
  const c = ending?.condition
  return c && typeof c === "object" && c.verified === true && typeof c.id === "string" && c.id ? c : null
}

/** Independently checks GitHub for whether a verified waiting condition (`github_pr`, `github_run`, `github_issue`) recovered. */
function ghConditionRecovery(condition) {
  const runGh = (args) => {
    const r = spawnSync("gh", args, { encoding: "utf8", timeout: 20_000, windowsHide: true })
    if (r.status !== 0) return null
    try { return JSON.parse(r.stdout) } catch { return null }
  }
  if (condition.kind === "github_pr") {
    const data = runGh(["pr", "view", condition.url, "--json", "state,statusCheckRollup"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited pull request recovered" }
    if (data.state === "MERGED") return { recovered: true }
    const checks = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : []
    const green = checks.length > 0 && checks.every((c) => c.conclusion === "SUCCESS" || c.conclusion === "SKIPPED" || c.conclusion === "NEUTRAL" || c.state === "SUCCESS")
    return green ? { recovered: true } : { recovered: false, why: "the waited pull request is neither merged nor green on GitHub" }
  }
  if (condition.kind === "github_run") {
    const data = runGh(["run", "view", String(condition.run_id), "--repo", condition.repo, "--json", "status,conclusion,jobs"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited Actions run recovered" }
    if (condition.job_id) {
      const jobs = Array.isArray(data.jobs) ? data.jobs : []
      const job = jobs.find((j) => String(j.databaseId) === String(condition.job_id) || String(j.url).endsWith(`/job/${condition.job_id}`))
      return job?.status === "completed" && job.conclusion === "success" ? { recovered: true } : { recovered: false, why: "the waited Actions job has not succeeded on GitHub" }
    }
    return data.status === "completed" && data.conclusion === "success" ? { recovered: true } : { recovered: false, why: "the waited Actions run has not succeeded on GitHub" }
  }
  if (condition.kind === "github_issue") {
    const data = runGh(["issue", "view", condition.url, "--json", "state,stateReason"])
    if (!data) return { recovered: false, why: "GitHub could not confirm the waited issue recovered" }
    return data.state === "CLOSED" && data.stateReason !== "NOT_PLANNED" ? { recovered: true } : { recovered: false, why: "the waited issue is not closed as completed on GitHub" }
  }
  return { recovered: false, why: `unsupported condition kind ${String(condition.kind)}` }
}

/** Owned-system wait slots matching the obligations named in `fixes`: verified condition id/URL first, then exact label, then case-folded label. */
function matchingSlots(owned, targets) {
  const matched = []
  for (const target of targets) {
    const folded = target.toLowerCase()
    const byCondition = [...owned.entries()].filter(([, w]) => w.verifiedCondition && (w.verifiedCondition.id === target || w.verifiedCondition.url.toLowerCase() === folded))
    const exact = byCondition.length > 0 ? byCondition : [...owned.entries()].filter(([, w]) => w.label === target)
    const hits = exact.length > 0 ? exact : [...owned.entries()].filter(([, w]) => w.normOn === folded)
    for (const hit of hits) if (!matched.some(([k]) => k === hit[0])) matched.push(hit)
  }
  return matched
}

/** Last endings and outstanding owned-system waits, ordered by the ledger's times. */
function lastPerCard(endings, { now, lookup, conditionLookup = ghConditionRecovery }) {
  const cards = new Map()
  const checks = new Map()
  const conditionChecks = new Map()
  for (const e of [...endings].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (typeof e.card !== "string" || !e.ending) continue
    const before = cards.get(e.card)
    const chained = e.ending.kind === "waiting" && before?.ending.kind === "waiting" && before.ending.on === e.ending.on ? before.chained + 1 : e.ending.kind === "waiting" ? 1 : 0
    let owned = before?.owned ?? new Map()
    let doneProblem = null
    if (e.ending.kind === "done" && owned.size > 0) {
      const matched = matchingSlots(owned, fixesOf(e.ending))
      if (matched.length > 0) {
        const ref = String(e.ending.shipped ?? "")
        if (!checks.has(ref)) checks.set(ref, progressOf({ card: e.card, endings: [e], lookup }))
        const result = checks.get(ref)
        const mergedAt = Date.parse(result.shipped[0]?.at)
        if (!result.shipped.length) doneProblem = result.unverified[0].why
        else if (!Number.isFinite(mergedAt) || mergedAt > now) doneProblem = "the pull request has no valid, non-future merge time"
        else {
          owned = new Map(owned)
          let blocked = false
          let unrecoveredWhy = null
          for (const [key, wait] of matched) {
            const latestExpired = Date.parse(wait.expires) <= now ? wait.waitAt : wait.latestExpiredStart
            const requiredSince = Math.max(wait.startedAt, latestExpired ?? wait.startedAt)
            if (requiredSince > mergedAt) { blocked = true; continue }
            if (wait.verifiedCondition) {
              const cid = wait.verifiedCondition.id
              if (!conditionChecks.has(cid)) conditionChecks.set(cid, conditionLookup(wait.verifiedCondition))
              const recovery = conditionChecks.get(cid)
              if (!recovery?.recovered) {
                unrecoveredWhy ??= recovery?.why ?? "the waited condition has not independently recovered"
                continue
              }
            }
            owned.delete(key)
          }
          if (unrecoveredWhy) doneProblem = unrecoveredWhy
          else if (blocked) doneProblem = "the pull request merged before an outstanding wait began"
        }
      }
    } else if (isOwnedWait(e.ending)) {
      const label = squash(e.ending.on)
      const normOn = label.toLowerCase()
      const verifiedCondition = verifiedConditionOf(e.ending)
      const slotKey = verifiedCondition ? `condition:${verifiedCondition.id}` : `${label}\0${squash(e.ending.blocks ?? "").toLowerCase()}`
      const groupKey = verifiedCondition ? `condition:${verifiedCondition.id}` : normOn
      const previous = owned.get(slotKey)
      const atMs = Date.parse(e.at)
      const prevExpired = previous && Date.parse(previous.expires) <= atMs
      const missedExpiry = previous?.missedExpiry ?? (prevExpired ? previous.expires : null)
      const latestExpiredStart = prevExpired ? previous.waitAt : (previous?.latestExpiredStart ?? null)
      owned = new Map(owned).set(slotKey, {
        ...e.ending,
        label,
        normOn,
        groupKey,
        verifiedCondition,
        startedAt: previous?.startedAt ?? atMs,
        waitAt: atMs,
        chained: (previous?.chained ?? 0) + 1,
        missedExpiry,
        latestExpiredStart,
      })
    }
    cards.set(e.card, { ...e, chained, owned, doneProblem })
  }
  return cards
}

/** What needs a job, from the ledger and the leases alone. A session's "busy" flag is not an input, so it can't hide anything. */
export function findings({ endings = [], leases = [], inputs = null, now, lookup, conditionLookup = ghConditionRecovery }) {
  const out = []
  for (const [card, e] of lastPerCard(endings, { now, lookup, conditionLookup })) {
    const expiredGroups = new Set()
    const byGroup = new Map()
    for (const w of e.owned.values()) {
      const expired = w.missedExpiry ?? (Date.parse(w.expires) <= now ? w.expires : null)
      const fixRef = w.verifiedCondition ? w.verifiedCondition.id : w.on
      const conditionField = w.condition ? { condition: w.condition } : {}
      if (expired) {
        expiredGroups.add(w.groupKey)
        out.push({ kind: "fix_system", card, on: w.on, blocks: w.blocks, ...conditionField, why: `its wait on ${w.on} expired ${expired}; ${w.on} is ours, so the job is to fix it and end \`done\` with a merged pull request and \`fixes: ${fixRef}\`` })
      }
      const group = byGroup.get(w.groupKey)
      byGroup.set(w.groupKey, { count: (group?.count ?? 0) + w.chained, latest: w })
    }
    for (const [groupKey, { count, latest }] of byGroup) {
      if (!expiredGroups.has(groupKey) && count >= RENEWED_WAITS) {
        const fixRef = latest.verifiedCondition ? latest.verifiedCondition.id : latest.on
        const conditionField = latest.condition ? { condition: latest.condition } : {}
        out.push({ kind: "fix_system", card, on: latest.on, blocks: latest.blocks, ...conditionField, why: `it has waited on ${latest.on} ${count} times; ${latest.on} is ours, so the job is to fix it and end \`done\` with a merged pull request and \`fixes: ${fixRef}\`` })
      }
    }
    const { kind, on, blocks, expires, condition } = e.ending
    const conditionField = condition ? { condition } : {}
    if (kind === "waiting" && isOwnedWait(e.ending)) continue
    if (kind === "waiting" && Date.parse(expires) <= now) out.push({ kind: "wait_expired", card, on, blocks, ...conditionField, why: `its wait on ${on} expired ${expires}` })
    else if (kind === "waiting" && e.chained >= RENEWED_WAITS) out.push({ kind: "wait_renewed", card, on, blocks, ...conditionField, why: `it has waited on ${on} ${e.chained} times in a row; a wait that keeps moving is not a wait` })
    else if (kind === "unverified") out.push({ kind: "unverified_end", card, why: e.ending.why ?? "its last ending could not be verified" })
    else if (kind === "done" && e.doneProblem) out.push({ kind: "unverified_end", card, why: `its claimed fix was not verified: ${e.doneProblem}; check the card with drains progress` })
  }
  for (const l of leases) if (l.state !== "held") out.push({ kind: l.state === "ownerless" ? "no_owner" : l.state === "lapsed" ? "lease_lapsed" : "lease_unverified", card: l.card, why: `${l.state}: ${l.why}` })
  return inputs === null ? out : [...out, ...inputFindings({ endings, leases, inputs })]
}

const NO_CLAIM = "this is not proof nobody is working on it and not permission to take it over"

/** Which scanned card a record's `card` names: either spelling joins only when exactly one scanned card matches and every configured source was fully read, because an unread root or Crew alias could hold another desk or card of that name. */
function resolveCard(id, { cards, sources }) {
  const parts = String(id).split("/")
  if (parts.length !== 2 && parts.length !== 3) return { miss: true }
  const slug = parts.slice(-2).join("/")
  const hits = cards.filter((c) => c.card === slug && (parts.length === 2 || c.desk === parts[0]))
  if (hits.length > 1) return { ambiguous: hits }
  if (hits.length === 0) return { miss: true }
  return sources.some((s) => s.state !== "ok") ? { uncertain: hits[0] } : { hit: hits[0] }
}

/** What the current cards say needs a job, joined to the ledger and the leases without ever crediting a record to a card it may not belong to. */
function inputFindings({ endings, leases, inputs }) {
  if (inputs.inputs === "unconfigured") return [{ id: "inputs_unconfigured", kind: "inputs_unconfigured", card: null, why: "no Desk root is configured (desks in keepers.json), so no card was read; nothing is concluded about unfinished work, with or without a ready list" }]
  const out = []
  for (const s of inputs.sources) if (s.state !== "ok") out.push({ id: `input_${s.state}|${s.root}`, kind: `input_${s.state}`, card: null, why: `${s.root} ${s.state === "partial" ? "was only partly read" : "could not be read"}${s.reason ? ` (${s.reason})` : ""}, so nothing is concluded from it about unfinished work or an empty ready list` })
  // A card is identified by the root it was read from: two roots (or aliases) can share a desk name.
  const key = (c) => `${c.root}|${c.card}`
  const held = new Set()
  const note = new Map()
  const noReady = new Set()
  const resolve = (id) => resolveCard(id, inputs)
  const report = (id, source) => {
    const r = resolve(id)
    if (r.miss) return out.push({ id: `unknown_card||${id}|${source}`, kind: "unknown_card", card: String(id), why: `its ${source} names ${id}, which no desk root that was read has, so it is not credited to any card` })
    if (r.uncertain) return note.set(key(r.uncertain), `ownership unverified: a ${source} for ${id} is not credited because another configured desk root was not fully read, so ${id} is not proven unique`)
    if (!r.ambiguous) return
    const desks = r.ambiguous.map((c) => c.desk).sort().join(", ")
    out.push({ id: `ambiguous_scope||${id}|${source}`, kind: "ambiguous_scope", card: String(id), candidates: r.ambiguous.map((c) => c.desk).sort(), why: `its ${source} names ${id} and ${desks} all have a card by that name; it is credited to none, and ownership is unverified` })
    for (const c of r.ambiguous) note.set(key(c), `ownership unverified: a ${source} for ${id} could belong to any of ${desks}`)
  }
  // The newest ending of each card decides, after every spelling of its id has been joined to the one card it names.
  const latest = new Map()
  for (const e of [...endings].sort((x, y) => String(x.at).localeCompare(String(y.at)))) {
    if (typeof e.card !== "string" || !e.ending) continue
    const r = resolve(e.card)
    if (r.hit) latest.set(key(r.hit), e.ending.kind)
    else if (r.uncertain) latest.delete(key(r.uncertain))
  }
  for (const [k, kind] of latest) if (kind === "no_ready_work") noReady.add(k)
  for (const [id, e] of lastPerCard(endings, { now: 0 })) if (e.ending.kind !== "done") report(id, "ending")
  for (const l of leases) {
    const r = resolve(l.card)
    if (!r.hit) { report(l.card, "lease"); continue }
    if (l.state === "held") held.add(key(r.hit))
    else note.set(key(r.hit), l.state === "lapsed" || l.state === "ownerless" ? `its claim is ${l.state}` : `ownership unverified: its claim's state (${l.state}) cannot be established`)
  }
  for (const c of inputs.cards) {
    if (c.rest !== null || c.work === "none") continue
    const base = { desk: c.desk, card: c.card }
    if (c.work === "unknown") {
      out.push({ ...base, id: `card_unverified|${c.desk}|${key(c)}`, kind: "card_unverified", why: `it could not be judged: ${c.partial ?? "unreadable"}; it is not counted as empty or as safe` })
      continue
    }
    if (held.has(key(c))) continue
    const many = (ids) => (ids.length === 1 ? "" : "s")
    const detail = c.work === "ready_steps" ? `ready step${many(c.ready)} ${c.ready.join(", ")}` : c.work === "in_progress_steps" ? `in progress step${many(c.in_progress)} ${c.in_progress.join(", ")}, started and not finished` : "a Next step is recorded and there is no steps table"
    const claim = `no verified active claim covers it${note.has(key(c)) ? ` (${note.get(key(c))})` : ""}; ${NO_CLAIM}`
    out.push(noReady.has(key(c))
      ? { ...base, id: `ready_work_open|${c.desk}|${key(c)}`, kind: "ready_work_open", timing_unverified: true, why: `work is available now; whether it was available at the ending is unverified (${detail}); an earlier "no ready work" ending does not settle it, and ${claim}` }
      : { ...base, id: `unattended_work|${c.desk}|${key(c)}`, kind: "unattended_work", why: `unfinished work is available now (${detail}) and ${claim}` })
  }
  return out
}

const heartbeatBody = ({ identity, host, now, context }) => (identity ? signHeartbeat({ identity, host, now, context }) : `${JSON.stringify({ host, at: new Date(now).toISOString() })}\n`)

/** Writes this host's heartbeat where the peer reads it: signed when this keeper has an identity, otherwise a plain one no peer can verify. */
export function beat({ dir, host, now, identity, context }) {
  const file = path.join(dir, `${host}.json`)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, heartbeatBody({ identity, host, now, context }))
  renameSync(tmp, file)
  return file
}

const git = (repo, args, input) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", input, timeout: 30_000, windowsHide: true })

/** Publishes the heartbeat as a one-file commit on `refs/heartbeats/<host>` of a shared remote (hosts such as GitHub refuse a bare blob there), so a peer reads it with no inbound ssh. Returns whether it landed. */
export function publish({ repo, host, now, identity, context }) {
  if (!repo || !identity || !/^[\w.-]+$/u.test(host)) return false
  // Each step reads the one before: the heartbeat's blob, a tree holding it, a commit of that tree, then the push. Any step failing stops the publish.
  const steps = [
    () => [["hash-object", "-w", "--stdin"], heartbeatBody({ identity, host, now, context })],
    (blob) => [["mktree"], `100644 blob ${blob}\theartbeat.json\n`],
    (tree) => [["-c", "user.name=keeper", "-c", "user.email=keeper@localhost", "commit-tree", tree, "-m", `heartbeat ${host}`]],
    (commit) => [["push", "-q", "origin", `+${commit}:refs/heartbeats/${host}`]],
  ]
  let out = ""
  for (const step of steps) {
    const run = git(repo, ...step(out))
    if (run.status !== 0) return false
    out = run.stdout.trim()
  }
  return true
}

/** Reads a peer's published heartbeat; null when it cannot be fetched. */
function gitRead(repo, name) {
  if (!repo || !/^[\w.-]+$/u.test(name)) return null
  const ref = `refs/heartbeats/${name}`
  if (git(repo, ["fetch", "-q", "origin", `+${ref}:${ref}`]).status !== 0) return null
  return git(repo, ["cat-file", "-p", `${ref}:heartbeat.json`]).stdout
}

/** Reads a peer's heartbeat over ssh with no prompt; null when it cannot be read. */
function sshRead(peer, name) {
  if (!/^[\w.@-]+$/u.test(String(peer.ssh)) || !/^[\w.-]+$/u.test(name)) return null
  const run = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", peer.ssh, `cat "\${XDG_STATE_HOME:-$HOME/.local/state}/ouroboros-skills/desk/heartbeats/${name}.json"`], { encoding: "utf8", timeout: 20_000, windowsHide: true })
  return run.status === 0 ? run.stdout : null
}

/** Judges each peer from its signed heartbeat: verified (fresh), silent (signed by its pinned key but stale) or unverifiable (anything else, with the reason). A heartbeat nobody can verify is never health. */
function peerStatuses({ peers, now, read, context }) {
  return peers.map((peer) => {
    let raw = null
    try { raw = read(peer, peer.host) } catch { /* unreadable */ }
    if (raw === null || raw === undefined) return { host: peer.host, state: "unverifiable", reason: "no heartbeat was found in the shared location, so this peer has not started or the shared location is unreachable" }
    const v = verifyHeartbeat({ raw, host: peer.host, publicKey: peer.publicKey, context })
    if (!v.ok) return { host: peer.host, state: "unverifiable", reason: v.reason }
    if (v.at > now) return { host: peer.host, state: "unverifiable", reason: "its signed heartbeat is dated in the future" }
    if (now - v.at >= PEER_QUIET_MS) return { host: peer.host, state: "silent", reason: `its last signed heartbeat is ${new Date(v.at).toISOString()}` }
    return { host: peer.host, state: "verified", reason: null }
  })
}

/** A peer is silent when its last verified heartbeat is half an hour old, and unverifiable when no heartbeat can be proven to come from it. */
export function peerFindings({ peers = [], now, read, context }) {
  const out = []
  for (const p of peerStatuses({ peers, now, read, context })) {
    if (p.state === "silent") out.push({ kind: "peer_silent", card: null, peer: p.host, why: `the keeper on ${p.host} has not shown a verified heartbeat in ${Math.round(PEER_QUIET_MS / 60_000)} minutes (${p.reason})` })
    else if (p.state === "unverifiable") out.push({ kind: "peer_unverifiable", card: null, peer: p.host, why: `the keeper on ${p.host} cannot be verified: ${p.reason}; pin its public key as publicKey in keepers.json (drains keepers identity prints it on that host)` })
  }
  return out
}

/** One private key must never stand for two identities, so a config that names a host or a key twice, or a peer that is this host, is refused. */
function ambiguous(host, peers, ownKey = null) {
  const hosts = new Set(host === null ? [] : [host])
  const keys = new Set(ownKey === null ? [] : [canonicalKey(ownKey)])
  for (const p of peers) {
    if (hosts.has(p.host)) throw { keepersConfigInvalid: `the host ${p.host} appears more than once among this host and its peers` }
    hosts.add(p.host)
    const key = canonicalKey(p.publicKey)
    if (key && keys.has(key)) throw { keepersConfigInvalid: `the public key pinned for ${p.host} is also pinned for another peer or is this host's own key` }
    if (key) keys.add(key)
  }
}

export function keeperPaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, "keepers.json"), state: path.join(home, "keepers-state.json"), lock: path.join(home, "keepers.lock") }
}

/** `keepers.json`: `{ "host": "<this host's name>", "repo": "<clone whose origin both hosts push to>", "context": "<optional deployment name every keeper here shares>", "session": "<optional owner session id that receives wakes from keepers poll>", "peers": [{ "host": "<name>", "publicKey": "<that host's keepers identity>" }], "desks": ["<absolute path of a Desk root to read for unfinished work>"] }`; a peer with an `ssh` alias is read over ssh instead. */
export function readKeeperConfig(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const peers = Array.isArray(raw.peers) ? raw.peers.filter((p) => typeof p?.host === "string") : []
    const host = typeof raw.host === "string" && /^[\w.-]+$/u.test(raw.host) ? raw.host : null
    ambiguous(host, peers)
    if (raw.desks !== undefined && (!Array.isArray(raw.desks) || raw.desks.some((d) => typeof d !== "string" || !path.isAbsolute(d)))) throw { keepersConfigInvalid: "desks must be a list of absolute Desk root paths" }
    if (raw.session !== undefined && (typeof raw.session !== "string" || raw.session.trim() === "")) throw { keepersConfigInvalid: "session must be a non-empty session id" }
    if (raw.recoveryPublicKeys !== undefined && (!Array.isArray(raw.recoveryPublicKeys) || raw.recoveryPublicKeys.some((k) => typeof k !== "string" || k.trim() === ""))) throw { keepersConfigInvalid: "recoveryPublicKeys must be a list of non-empty public key paths or PEM strings" }
    return { host, repo: typeof raw.repo === "string" ? raw.repo : null, peers, ...(raw.desks === undefined ? {} : { desks: raw.desks }), ...(raw.session === undefined ? {} : { session: raw.session.trim() }), ...(raw.recoveryPublicKeys === undefined ? {} : { recoveryPublicKeys: raw.recoveryPublicKeys }), ...(typeof raw.context === "string" && raw.context ? { context: raw.context } : {}) }
  } catch (error) {
    if (error?.code === "ENOENT") return { host: null, repo: null, peers: [] }
    throw { keepersConfigInvalid: error.keepersConfigInvalid ?? error.message } // an unreadable config must not read as "no peers", which would switch off the peer check
  }
}

const findingLine = (f) => `${f.kind}${f.card ? ` ${f.desk ? `${f.desk}/` : ""}${f.card}` : ""}: ${f.why}`

/** One keeper run: show this host's heartbeat, then list what needs a job. Idempotent, so a rerun reports the same findings until someone acts. */
export async function keepersCheck({ config, heartbeatDir, endings, leases, inputs = null, now, read: readSsh, identity = null, lookup, conditionLookup }) {
  const host = config.host
  ambiguous(host, config.peers ?? [], identity?.publicKey ?? null)
  if (host !== null) beat({ dir: heartbeatDir, host, now, identity, context: config.context })
  const shared = host !== null && config.repo ? publish({ repo: config.repo, host, now, identity, context: config.context }) : null
  const read = readSsh ?? ((peer, name) => (peer.ssh ? sshRead(peer, name) : gitRead(config.repo, name)))
  const own = host !== null && (!identity || shared === false) ? [{ kind: "own_heartbeat_unpublished", card: null, peer: host, why: identity ? `this keeper's signed heartbeat did not reach the shared repo, so its peer cannot see ${host}` : `this host has no keeper identity, so its heartbeat is unsigned and its peer cannot verify ${host}; run drains keepers identity` }] : []
  const all = [...findings({ endings, leases, inputs, now, lookup, conditionLookup }), ...own, ...peerFindings({ peers: config.peers, now, read, context: config.context })]
  return { host, findings: all, status: [host === null ? "this host has no name in keepers.json, so its heartbeat is not shown and its peer cannot check it" : `${host}: heartbeat shown${shared === false ? " locally only; publishing to the shared repo failed" : ""}`, `${all.length} finding${all.length === 1 ? "" : "s"}`, ...all.map(findingLine)] }
}

function readKeeperState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeKeeperState(file, state) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, file)
}

const findingKey = (f) => f.id ?? [f.kind, f.desk ?? "", f.card ?? "", f.peer ?? "", f.on ?? "", f.condition?.id ?? ""].join("|")
const findingsFingerprint = (list) => createHash("sha1").update(JSON.stringify([...new Set(list.map(findingKey))].sort())).digest("hex").slice(0, 16)

function wakeMessage({ host, findings: list }) {
  const shown = list.slice(0, MAX_FINDINGS_PER_WAKE).map((f) => `- ${findingLine(f)}`)
  const extra = list.length - shown.length
  return [
    `${KEEPER_WAKE_PREFIX} ${list.length} finding${list.length === 1 ? "" : "s"}${host ? ` on ${host}` : ""} need attention.`,
    ...shown,
    ...(extra > 0 ? [`... and ${extra} more; run drains keepers check for the full list.`] : []),
    "Act on each finding or confirm its owner; unchanged findings will not wake again until they clear or change.",
  ].join("\n")
}

/**
 * One scheduled keeper poll: run `keepersCheck`, then emit at most one bounded wake for the configured owner `session`
 * when actionable findings are present and not yet acknowledged. Failed or unacknowledged wakes keep their wake id and
 * are retried on subsequent polls until `ackKeepers` records delivery.
 */
export async function pollKeepers({ paths, config, heartbeatDir, endings, leases, inputs = null, now, ackCommand, ackFlags = [], read, identity = null, lookup, conditionLookup }) {
  const checked = await keepersCheck({ config, heartbeatDir, endings, leases, inputs, now, read, identity, lookup, conditionLookup })
  const state = readKeeperState(paths.state)
  const wakes = []
  const status = [...checked.status]
  if (checked.findings.length === 0) {
    delete state.offered
    delete state.delivered
    delete state.lastError
  } else if (!config.session) {
    delete state.offered
    status.push('no owner session is set in keepers.json ("session"), so no wake was queued')
  } else {
    const fingerprint = findingsFingerprint(checked.findings)
    if (state.delivered?.fingerprint === fingerprint && state.delivered?.session === config.session) {
      status.push(`already delivered to ${config.session.slice(0, 8)} (${state.delivered.deliveredAt})`)
    } else {
      const id = state.offered?.fingerprint === fingerprint && state.offered?.session === config.session
        ? state.offered.id
        : createHash("sha1").update(JSON.stringify([config.session, fingerprint, now])).digest("hex").slice(0, 16)
      state.offered = { id, session: config.session, fingerprint, count: checked.findings.length, offeredAt: new Date(now).toISOString() }
      wakes.push({
        id,
        name: checked.host ? `keeper findings (${checked.host})` : "keeper findings",
        session: config.session,
        message: wakeMessage({ host: checked.host, findings: checked.findings }),
        replaces: KEEPER_WAKE_PREFIX,
        done: [...ackCommand, "keepers", "ack", "--wake", id, ...ackFlags],
      })
    }
  }
  writeKeeperState(paths.state, state)
  const errors = state.lastError ? [{ error: state.lastError }] : []
  return { at: new Date(now).toISOString(), host: checked.host, findings: checked.findings, wakes, errors, status }
}

/** Record how a keeper wake went. Delivery suppresses unchanged findings until they clear or change; failure keeps the wake offered for retry. */
export function ackKeepers({ paths, wake, error, now }) {
  const state = readKeeperState(paths.state)
  if (state.offered?.id !== wake) return { ok: true, changed: false, reason: "this wake is not the one waiting, so the next poll offers the current one" }
  if (error) {
    state.lastError = `the keeper wake was not delivered: ${error}`
  } else {
    state.delivered = { id: state.offered.id, session: state.offered.session, fingerprint: state.offered.fingerprint, count: state.offered.count, deliveredAt: new Date(now).toISOString() }
    delete state.offered
    delete state.lastError
  }
  writeKeeperState(paths.state, state)
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the wake stays offered" : "recorded the delivery; unchanged findings will not wake again" }
}
