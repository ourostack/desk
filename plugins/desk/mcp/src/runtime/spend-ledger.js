// Desk's direct GitHub REST calls (the delivery gate, the drains and relays) use an account's token directly, so MS Desk's gh shim never
// sees them. Where the shim keeps a spend ledger on this machine, they join it: each send is a line in the shim's `calls.log` (same fields
// the shim writes), and a read is held under the same floor. This covers Desk's own direct calls only: a `gh` that does not resolve to the
// shim, or a token used elsewhere on the host, still spends the account's quota unseen. Nothing here makes a ledger: with no ledger folder
// (no shim on this host), MS_DESK_QUOTA=off, or a node:test run that did not name its own MS_DESK_QUOTA_DIR, every call passes through
// untouched. Credentials never reach the ledger: it holds the time, account kind, route without its query, session label, repository and
// how the call went.
//
// The ledger format and the floor rule are the shim's (scripts/gh-route-shim.sh and bin/gh-quota.mjs in MS Desk): calls.log is
// `time \t kind \t "api <route>" \t session \t owner/repo \t mode`; mode is `apiget` (a read GitHub answered), `etag` (a 304, free), `write`
// (any other method, GraphQL included), `refused` (held back here) or `unknown` (sent, but no answer came back: a timeout or a dropped
// connection, which may or may not have been charged; the shim's report counts it as sent, the upper bound). `<kind>.rate` is
// "remaining reset limit fetched" for the REST `core` pool (and `<kind>.t<16hex>.rate` for an ambient work `GH_TOKEN`, whose OAuth app may
// have a 15,000 ceiling while sharing the login's live `used` count with 5,000-limit tokens), refreshed from `GET /rate_limit` (free) at
// most once a minute; here it is also refreshed from the `x-ratelimit-*` headers of every answer, so the floor sees a burst before the
// minute is up. Each observation is appended to a log (one per window); Desk's reads are decided from those logs together with the stored
// per-token rate files (combining the shared live `used` across ceilings in the window), and are held when the logs cannot be read.
// `<kind>.hold` and `<kind>.core.hold` are "until \t why". Work REST reads also stop once the login's live `used` reaches 5,000 less
// MS_DESK_GH_PAT_RESERVE (default 750), keeping room for the work login's 5,000-limit PATs (release publishing, merges, auto-revert) that
// share this count. Reads below MS_DESK_GH_FLOOR (500) are refused for the session spending most, and for any read that is not on the merge
// path; merge-path reads run on to MS_DESK_GH_MERGE_FLOOR (half the floor). Writes and GraphQL (its own pool) always run, and GraphQL is
// not counted in the REST tally.

import { createHash } from "node:crypto"
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { looksLikeNodeTestRunner } from "./test-state-guard.js"
import { envValue } from "../util/env-value.js"

const API = "https://api.github.com"
const TAIL_BYTES = 2 * 1024 * 1024
const NOT_SPENT = new Set(["hit", "etag", "refused", "repeat", "token", "limited"])
const RATE_MAX_AGE = 60
const PAT_LIMIT = 5000
const DEFAULT_PAT_RESERVE = 750
// GitHub's x-ratelimit-reset can jitter by a second or two between calls in the same hourly window.
const WINDOW_JITTER = 5
const VALID_LOGIN = /^[\w-]+$/u
const MERGE_PATH = /^\/?repos\/[^/]+\/[^/?]+(?:\?.*)?$|^\/?repos\/[^/]+\/[^/]+\/(?:pulls|commits|compare|git\/refs?|branches|check-runs|check-suites|actions\/runs|actions\/workflows\/[^/]+\/runs)(?:[/?].*)?$/u

/** A read held back under the quota floor: `message` says when to try again. */
export class SpendHeld extends Error {
  constructor(message) {
    super(message)
    this.name = "SpendHeld"
    this.code = "spend_held"
  }
}

let unrecorded = 0
let warned = false
const warnedUnreadable = new Set()
// Observations this process could not append to a log (kept so its own reads still see them) and the folders already warned about.
const unlogged = new Map()
const warnedUnlogged = new Set()

/** How many sends this process could not write to the ledger (an unwritable folder), so an attribution report can say it is incomplete. */
export const unrecordedSends = () => unrecorded

let unattributed = 0

/** How many ledger rows this process wrote for a token whose account could not be told (kind `unresolved`): the shim's report groups only work and personal, so these never show in it. */
export const unattributedSends = () => unattributed

const count = (value, fallback) => (/^\d+$/u.test(String(value ?? "")) ? Number(value) : fallback)

/** The shim's ledger folder when this host has one and may use it, else null. */
export function ledgerDir(env, underTest = looksLikeNodeTestRunner(env), platform = process.platform) {
  const get = (name) => envValue(env, name, platform)
  if (get("MS_DESK_QUOTA") === "off" || get("MS_DESK_ROUTE") === "off") return null
  const explicit = get("MS_DESK_QUOTA_DIR")
  if (!explicit && underTest) return null
  const home = get("HOME") || get("USERPROFILE")
  const base = get("XDG_STATE_HOME") || (home ? path.join(home, ".local", "state") : "")
  const dir = explicit || (base ? path.join(base, "ms-desk", "gh-quota") : "")
  try {
    return dir && statSync(dir).isDirectory() ? dir : null
  } catch {
    return null
  }
}

/** The signed-in github.com login gh calls active, read from its hosts.yml the way the shim does; "" when unknown. */
export function activeLogin(env, platform = process.platform) {
  const get = (name) => envValue(env, name, platform)
  const explicit = get("GH_CONFIG_DIR") || (get("XDG_CONFIG_HOME") ? path.join(get("XDG_CONFIG_HOME"), "gh") : "")
  const appData = get("APPDATA") ? path.join(get("APPDATA"), "GitHub CLI") : ""
  const home = get("HOME") ? path.join(get("HOME"), ".config", "gh") : ""
  const profile = get("USERPROFILE") ? path.join(get("USERPROFILE"), ".config", "gh") : ""
  const dirs = explicit ? [explicit] : (platform === "win32" ? [appData, home, profile] : [home, appData, profile]).filter(Boolean)
  for (const dir of dirs) {
    try {
      return /^ {4}user:\s*(\S+)/mu.exec(readFileSync(path.join(dir, "hosts.yml"), "utf8"))?.[1] ?? ""
    } catch {
      // Try the next candidate config folder.
    }
  }
  return ""
}

/** The shim's account kind for a login: a `_microsoft` login is the work account. */
const kindOf = (login) => (/_microsoft$/iu.test(login) ? "work" : "personal")

/** What a call to https://api.github.com is: its route without the query, whether it is a REST read, whether it is GraphQL, and its repository. */
function describeCall(url, method = "GET") {
  if (!String(url).startsWith(`${API}/`)) return null
  const route = String(url).slice(API.length).split("?")[0].replace(/^\/+/u, "")
  const graphql = route === "graphql"
  return { route, graphql, repo: /^repos\/([^/]+\/[^/]+)/u.exec(route)?.[1] ?? "", read: String(method).toUpperCase() === "GET" && !graphql }
}

function tailRows(dir) {
  try {
    const fd = openSync(path.join(dir, "calls.log"), "r")
    try {
      const size = fstatSync(fd).size
      const length = Math.min(size, TAIL_BYTES)
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, size - length)
      const lines = buffer.toString("utf8").split("\n")
      if (length < size) lines.shift()
      return lines.filter(Boolean).map((line) => line.split("\t"))
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

const clock = (epoch) => new Date(epoch * 1000).toISOString().slice(11, 16)
const tokenId = (digest) => `t${digest.slice(0, 16)}`
const rateFile = (dir, pool, tid = "") => path.join(dir, `${pool}${tid ? `.${tid}` : ""}.rate`)
const isTokenRateFile = (pool, name) => name.startsWith(`${pool}.t`) && name.endsWith(".rate") && /^t[0-9a-f]{16}$/u.test(name.slice(pool.length + 1, -5))

function readRateFile(file) {
  try {
    const [remaining, reset, limit, fetched] = readFileSync(file, "utf8").trim().split(/\s+/u).map((value) => (/^\d+$/u.test(value) ? Number(value) : null))
    return { remaining, reset, limit, fetched: fetched ?? 0 }
  } catch {
    return { remaining: null, reset: null, limit: null, fetched: 0 }
  }
}

let tempCount = 0

const numbers = (line, separator) => line.split(separator).map((value) => (/^\d+$/u.test(value) ? Number(value) : null))
const OBS = ".rate.obs."

// GitHub keeps two core counts for one token, each with its own reset, and `/rate_limit` shows only one of them. Which one it enforces is
// not known, so the lower decides: every window that has not reset yet counts, not only the one with the latest reset.
const liveOf = (observations, now) => observations.filter((o) => o.reset > now)

// The tightest numbers among observations, by window (grouping resets within WINDOW_JITTER). Windows past their reset count only when no
// other is known.
// - `rate` keeps the lowest raw remaining and the ceiling of the observation that gave it (for the `<pool>.rate` cache).
// - `used` is the highest live `limit - remaining` across every token's ceiling in a window (all tokens of one login share one `used` counter), and `reset` is that window's.
// - `effective` tightens each observed ceiling by its window's shared `used`, so a high `used` reported by a 15,000-limit token still moves a 5,000-limit floor.
function tightestOf(observations, now) {
  const live = liveOf(observations, now)
  const windows = []
  for (const o of [...(live.length > 0 ? live : observations)].sort((a, b) => a.reset - b.reset)) {
    if (windows.length > 0 && o.reset - windows.at(-1)[0].reset <= WINDOW_JITTER) windows.at(-1).push(o)
    else windows.push([o])
  }
  const lowest = (all) => all.reduce((low, o) => (o.remaining < low.remaining ? o : low))
  const tight = windows.map((seen) => {
    const used = Math.max(0, ...seen.filter((o) => Number.isInteger(o.limit)).map((o) => o.limit - o.remaining)) // a short rate file has no ceiling
    const effective = lowest(seen.map((o) => ({ ...o, remaining: Number.isInteger(o.limit) ? Math.min(o.remaining, Math.max(0, o.limit - used)) : o.remaining })))
    return { effective, used, reset: seen.at(-1).reset }
  })
  const { used, reset } = tight.reduce((top, w) => (w.used > top.used ? w : top))
  return { rate: lowest(windows.flat()), effective: lowest(tight.map((w) => w.effective)), used, reset }
}

function rememberUnlogged(dir, pool, obs, now) {
  const key = `${dir}\0${pool}`
  const kept = new Map()
  for (const o of [obs, ...liveOf(unlogged.get(key) ?? [], now)]) {
    const id = `${o.limit} ${o.reset}`
    if (!kept.has(id) || o.remaining < kept.get(id).remaining) kept.set(id, o)
  }
  unlogged.set(key, [...kept.values()])
}

// The quota numbers every process has observed so far, not what the cache file happens to hold at this instant: the stored `<pool>.rate`,
// any per-token `<pool>.t<16hex>.rate` files written by the shim or Desk, and the whole observation log of each window not yet reset
// (`<pool>.rate.obs.<reset>`, whose size is one window's sends, about 20 bytes each). A log is read whole, so the lowest remaining of
// the window can never fall outside what is read; logs of windows past their reset are never needed again and are removed. `own` are observations
// the caller already holds. `unreadable` is true when the folder cannot be listed or a log of a window not yet reset cannot be read: what
// protects the floor is then unknown, and the stored numbers alone must not decide.
function currentRate(dir, pool, now, own = [], retry = true) {
  const seen = [...own, ...(unlogged.get(`${dir}\0${pool}`) ?? [])]
  let unreadable = false
  const had = readRateFile(rateFile(dir, pool))
  if (had.remaining !== null && had.reset !== null && had.limit !== null) seen.push({ remaining: had.remaining, reset: had.reset, limit: had.limit })
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    unreadable = true
  }
  for (const name of names) {
    if (!isTokenRateFile(pool, name)) continue
    const tokenRate = readRateFile(path.join(dir, name))
    if (tokenRate.remaining !== null && tokenRate.reset !== null && Number.isInteger(tokenRate.limit)) seen.push({ remaining: tokenRate.remaining, reset: tokenRate.reset, limit: tokenRate.limit })
  }
  const windows = names.filter((name) => name.startsWith(`${pool}${OBS}`)).map((name) => ({ name, reset: numbers(name.slice(pool.length + OBS.length), " ")[0] })).filter((w) => w.reset !== null)
  for (const { name, reset } of windows) {
    if (reset <= now) {
      try {
        unlinkSync(path.join(dir, name))
      } catch {
        // Already gone.
      }
    } else {
      try {
        // The last line of a log a writer is still appending can be read half-written ("35" of "3500 ..."): only whole lines are observations.
        const text = readFileSync(path.join(dir, name), "utf8")
        for (const line of (text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1)).split("\n")) {
          const [remaining, , limit] = numbers(line, " ")
          if (Number.isInteger(remaining) && Number.isInteger(limit)) seen.push({ remaining, reset, limit })
        }
      } catch (error) {
        // Another process may have removed this log at its reset since the listing: look again. A log still missing (or unreadable) before
        // its reset is missing evidence, not a rotation, and leaves the floor unprotected.
        if (error?.code === "ENOENT" && retry) return currentRate(dir, pool, now, own, false)
        unreadable = true
      }
    }
  }
  return { ...(seen.length > 0 ? tightestOf(seen, now) : { rate: null, effective: null, used: null, reset: null }), unreadable }
}

// Every observation is first appended to its window's log (a leading newline ends any line a killed writer left unfinished, so an observation is never glued onto one; one small O_APPEND write is atomic across processes; one that cannot be appended is kept in this process and warned about),
// then the shim's cache file is written once: `<pool>.t<16hex>.rate` for an ambient work `GH_TOKEN` (keeping its own ceiling separate from
// `<pool>.rate`), else `<pool>.rate` from the lowest remaining in the logs. That file is the shim's cache, not Desk's decision: two writers
// can leave it a moment (or until the next observation) higher than the logs say, and the shim, which reads it, can see that. Desk's own
// reads are decided from `currentRate`, so a raised file never lets one through. `fetched` moves only when `fresh` (a free `/rate_limit`
// answer), so header answers never put off the next refresh.
function mergeRate(dir, pool, tid, { remaining, reset, limit }, now, fresh) {
  const baseFile = rateFile(dir, pool)
  const file = rateFile(dir, pool, tid)
  try {
    try {
      appendFileSync(`${baseFile}.obs.${reset}`, `\n${remaining} ${reset} ${limit}\n`)
    } catch (error) {
      // The answer is still known to this process: keep it, and say so once, rather than lose a below-floor observation silently.
      rememberUnlogged(dir, pool, { remaining, reset, limit }, now)
      if (!warnedUnlogged.has(dir)) {
        warnedUnlogged.add(dir)
        process.emitWarning(`Make ${dir} and its ${pool}.rate.obs.* files writable: a quota observation could not be recorded (${error.code}), so only this process's reads see it`, { code: "DESK_SPEND_OBSERVATION_UNRECORDED" })
      }
    }
    const had = readRateFile(file)
    const obs = { remaining, reset, limit }
    const next = tid !== ""
      ? tightestOf(had.remaining !== null && had.reset !== null && Number.isInteger(had.limit) ? [had, obs] : [obs], now).rate
      : currentRate(dir, pool, now, [obs]).rate
    if (!fresh && had.remaining === next.remaining && had.reset === next.reset && had.limit === next.limit) return
    tempCount += 1
    const temp = `${file}.${process.pid}.${tempCount}`
    writeFileSync(temp, `${next.remaining} ${next.reset} ${next.limit} ${fresh ? now : had.fetched || now}\n`)
    renameSync(temp, file)
  } catch {
    // The observation log or folder is unwritable: the stored numbers stay as they were and the next observation carries them.
  }
}

// The REST pool's numbers from an answer's headers.
function noteRate(dir, pool, tid, response, now) {
  try {
    const header = (name) => response.headers?.get?.(name) ?? null
    const resource = header("x-ratelimit-resource")
    if (resource !== null && resource !== "core") return
    const [remaining, limit, reset] = ["x-ratelimit-remaining", "x-ratelimit-limit", "x-ratelimit-reset"].map((name) => (/^\d+$/u.test(String(header(name))) ? Number(header(name)) : null))
    if (remaining === null || limit === null || reset === null) return
    mergeRate(dir, pool, tid, { remaining, reset, limit }, now, false)
  } catch {
    // The headers are a refinement of the stored numbers; the next read refreshes them.
  }
}

const refreshing = new Map()

// The shim's own refresh: `GET /rate_limit` (free) when the stored numbers for this token are missing or a minute old.
async function refreshRate({ dir, pool, tid, fetchFn, init, now }) {
  const had = readRateFile(rateFile(dir, pool, tid))
  if (had.remaining !== null && now - had.fetched < RATE_MAX_AGE) return
  const key = `${dir}\0${pool}\0${tid}`
  if (!refreshing.has(key)) {
    refreshing.set(
      key,
      (async () => {
        try {
          const response = await fetchFn(`${API}/rate_limit`, { headers: init?.headers, signal: init?.signal })
          const core = response.status === 200 ? JSON.parse(await response.text())?.resources?.core : null
          if (core && [core.remaining, core.reset, core.limit].every((value) => Number.isInteger(value))) mergeRate(dir, pool, tid, core, now, true)
        } catch {
          // Without fresh numbers the stored ones (or none) decide.
        } finally {
          refreshing.delete(key)
        }
      })(),
    )
  }
  await refreshing.get(key)
}

const rowWeight = (row) => {
  if (row[5] === "pollcalls") return count(row[6], 0)
  if (row[5] !== "cost") return 1
  const [core, graphql = 0] = (row[6] ?? "").split(" ").map((value) => count(value, 0))
  return Math.max(0, core + graphql - 1)
}

/** Why a read must wait under the floor, PAT reserve, or an account/bucket hold, or null when it may run. The shim's rule (see the header). */
function heldReason({ dir, kind, pool, session, call, env, now }) {
  for (const [file, scope] of [[`${pool}.hold`, ""], [`${pool}.core.hold`, "'s REST quota"]]) {
    try {
      const [until, ...why] = readFileSync(path.join(dir, file), "utf8").trim().split("\t")
      if (count(until, 0) > now) return `Wait until ${clock(count(until, 0))}Z, then repeat: the ${kind} account${scope} is on hold (${why.join("\t") || "no reason given"}), so Desk's own GitHub reads are held back to keep its REST quota for a service that needs it`
    } catch {
      // No hold of this scope.
    }
  }
  const { effective, used, reset: windowReset, unreadable } = currentRate(dir, pool, now)
  if (unreadable) {
    if (!warnedUnreadable.has(dir)) {
      warnedUnreadable.add(dir)
      process.emitWarning(`Make ${dir} listable and every ${pool}.rate.obs.* file in it readable: Desk's quota observations cannot be read, so its reads are held`, { code: "DESK_SPEND_OBSERVATIONS_UNREADABLE" })
    }
    return `Make ${dir} listable and its ${pool}.rate.obs.* files readable, then repeat: the quota observations that protect the floor cannot be read, so Desk's own GitHub reads are held back rather than decided from a cached number that may be too high`
  }
  const patReserve = count(env.MS_DESK_GH_PAT_RESERVE, DEFAULT_PAT_RESERVE)
  if (kind === "work" && patReserve > 0 && used !== null && windowReset !== null && windowReset > now && used >= PAT_LIMIT - patReserve) {
    const wait = `Wait until ${clock(windowReset)}Z (${Math.floor((windowReset - now) / 60) + 1} min), then repeat`
    return `${wait}: the work account has used ${used} of the ${PAT_LIMIT} REST calls an hour its personal access tokens get, under the floor of ${patReserve} kept for them (MS_DESK_GH_PAT_RESERVE), so Desk's own GitHub reads are held back`
  }
  const { remaining, reset, limit } = effective ?? { remaining: null, reset: null, limit: null }
  const floor = count(env.MS_DESK_GH_FLOOR, 500)
  if (remaining === null || reset === null || reset <= now || remaining >= floor) return null
  const merge = Math.min(count(env.MS_DESK_GH_MERGE_FLOOR, Math.floor(floor / 2)), floor)
  const spent = new Map()
  for (const row of tailRows(dir)) {
    if (row[1] !== kind || !(Number(row[0]) >= now - 3600) || NOT_SPENT.has(row[5]) || row[2] === "api graphql") continue
    spent.set(row[3], (spent.get(row[3]) ?? 0) + rowWeight(row))
  }
  const mine = spent.get(session) ?? 0
  const top = mine > 0 && mine >= Math.max(0, ...spent.values())
  if (!top && MERGE_PATH.test(call.route) && remaining >= merge) return null
  const left = `the ${kind} account has ${remaining} of ${limit ?? "?"} REST calls left, under the floor of ${floor} kept for production`
  const wait = `Wait until ${clock(reset)}Z (${Math.floor((reset - now) / 60) + 1} min), then repeat`
  return top ? `${wait}: ${left}, and this session sent ${mine} calls in the last hour, the most of any session, so its reads are held back first` : `${wait}: ${left}, so Desk's own reads are held back (merge-path reads still run down to ${merge})`
}

const bearer = (init) => {
  const header = init?.headers?.Authorization ?? init?.headers?.authorization
  return typeof header === "string" && /^bearer\s+\S/iu.test(header) ? header.replace(/^bearer\s+/iu, "").trim() : ""
}

const identities = new Map()
const asking = new Map()

const loginFile = (dir, digest) => path.join(dir, "logins", tokenId(digest))

function cachedLogin(dir, digest) {
  try {
    const [login] = readFileSync(loginFile(dir, digest), "utf8").trim().split(/\s+/u)
    return login && login !== "-" && VALID_LOGIN.test(login) ? login : ""
  } catch {
    return ""
  }
}

function saveLogin(dir, digest, login, now) {
  if (!VALID_LOGIN.test(login)) return
  try {
    const file = loginFile(dir, digest)
    mkdirSync(path.dirname(file), { recursive: true })
    tempCount += 1
    const temp = `${file}.${process.pid}.${tempCount}`
    writeFileSync(temp, `${login} ${now}\n`)
    renameSync(temp, file)
  } catch {
    // Best-effort cross-process cache; the in-process map still keeps it.
  }
}

// Which account a token belongs to: the login the caller knows, else what the shim's `<dir>/logins/<id>` cache holds, else what GitHub
// says for `GET /user`, once per token per process even when several calls start together (one asks, the rest wait for it), kept by the
// token's digest, never the token. An answer that names no account (a 403 for an app's installation token, say) is kept as "". A lookup
// that got no answer (`transient`: a dropped connection, a 5xx, a 429 or a rate-limit 403) is not kept, so the next call asks again.
// `probe` is how the lookup went for the call that sent it ("apiget" when answered, "unknown" when it got no answer; null for a call that
// sent none).
async function loginOf({ digest, hint, fetchFn, init, dir, now }) {
  if (hint) return { login: hint, probe: null, transient: false, response: null }
  if (identities.has(digest)) return { login: identities.get(digest), probe: null, transient: false, response: null }
  const stored = cachedLogin(dir, digest)
  if (stored !== "") {
    identities.set(digest, stored)
    return { login: stored, probe: null, transient: false, response: null }
  }
  if (asking.has(digest)) return { ...(await asking.get(digest)), probe: null, response: null }
  const ask = (async () => {
    await null
    try {
      const response = await fetchFn(`${API}/user`, { headers: init?.headers, signal: init?.signal })
      const login = response.status === 200 ? JSON.parse(await response.text())?.login : ""
      const found = typeof login === "string" ? login : ""
      const limited = response.status === 429 || (response.status === 403 && (response.headers?.get?.("x-ratelimit-remaining") === "0" || response.headers?.get?.("retry-after") != null))
      if (response.status >= 500 || limited) return { login: "", probe: "unknown", transient: true, response: null }
      identities.set(digest, found)
      saveLogin(dir, digest, found, now)
      return { login: found, probe: "apiget", transient: false, response }
    } catch {
      return { login: "", probe: "unknown", transient: true, response: null }
    } finally {
      asking.delete(digest)
    }
  })()
  asking.set(digest, ask)
  return ask
}

/**
 * `fetch` that records each send to https://api.github.com in the shim's ledger and holds reads under its floor (throwing `SpendHeld`
 * before anything is sent). Only requests that carry a token are accounted: they spend an account's quota. `login()` is the account the
 * token belongs to when the caller knows it, else `<dir>/logins/<id>` or GitHub (`GET /user`, once per token); the repository's owner is
 * never a stand-in for it, and a token whose account GitHub names none for (an installation token) is recorded as kind `unresolved`, which
 * the shim's report does not group (`unattributedSends()` counts them), and floored on the numbers its own answers carry; one whose lookup
 * got no answer holds the read, as nothing says which floor applies. `label` names this process in the ledger when the host gives no
 * session id. A send that gets no answer is recorded as `unknown`. A ledger that cannot be written never stops the call: it raises a
 * process warning (DESK_SPEND_UNRECORDED) and counts in `unrecordedSends()`.
 */
export function ledgeredFetch(fetchFn, { env, login = () => "", verifyUser = false, label = "desk", now = () => Date.now(), pid = process.pid }) {
  const session = env.COPILOT_AGENT_SESSION_ID || env.AGENCY_SESSION_ID || `${label}-${pid}`
  return async (url, init) => {
    const call = describeCall(url, init?.method)
    const token = call === null ? "" : bearer(init)
    const dir = token === "" ? null : ledgerDir(env)
    if (dir === null) return fetchFn(url, init)
    const at = () => Math.floor(now() / 1000)
    const digest = createHash("sha256").update(token).digest("hex")
    const { login: account, probe, transient, response: userResponse } = await loginOf({ digest, hint: login(), fetchFn, init, dir, now: at() })
    // For an explicit identity check the expected account still sets a floor, but its pool
    // must not inherit /rate_limit or /user readings until the token proves it belongs there.
    const checking = verifyUser && call.route === "user"
    const isolated = `unresolved-${digest.slice(0, 12)}`
    const kind = account === "" ? "unresolved" : kindOf(account)
    const pool = account === "" ? isolated : kind
    const ambient = env.GH_TOKEN || env.GITHUB_TOKEN
    const rateTid = kind === "work" && ambient && token === ambient ? tokenId(digest) : ""
    const log = (mode, route = call.route, repo = call.repo, charged = kind) => {
      try {
        if (charged === "unresolved") unattributed += 1
        appendFileSync(path.join(dir, "calls.log"), `${at()}\t${charged}\tapi ${route.slice(0, 160)}\t${session}\t${repo}\t${mode}\n`)
      } catch (error) {
        unrecorded += 1
        if (!warned) {
          warned = true
          process.emitWarning(`Fix the permissions of the gh spend ledger folder ${dir} (${error.code}), then repeat: Desk's GitHub calls are being sent without being recorded, so the spend report is incomplete`, { code: "DESK_SPEND_UNRECORDED" })
        }
      }
    }
    if (probe !== null) log(probe, "user", "")
    if (probe === "apiget" && userResponse !== null) noteRate(dir, pool, rateTid, userResponse, at())
    if (call.read) {
      if (transient) {
        log("refused")
        throw new SpendHeld("Repeat once GitHub answers `GET /user`: Desk could not tell which account this token belongs to, so its read was held back rather than counted against a guessed quota floor")
      }
      const hold = name => heldReason({ dir, kind, pool: name, session, call, env, now: at() })
      const floor = () => hold(pool) ?? (checking ? hold(isolated) : null)
      let held = floor()
      if (held === null) {
        await refreshRate({ dir, pool: checking ? isolated : pool, tid: rateTid, fetchFn, init, now: at() })
        held = floor()
      }
      if (held !== null) {
        log("refused")
        throw new SpendHeld(held)
      }
    }
    let response
    try {
      response = await fetchFn(url, init)
    } catch (error) {
      log("unknown", call.route, call.repo, checking ? "unresolved" : kind)
      throw error
    }
    let matched = true
    if (checking) {
      const user = response.status === 200 && Number(response.headers.get("age")) === 0 ? await response.clone().json().catch(() => null) : null
      matched = typeof user?.login === "string" && user.login.toLowerCase() === account.toLowerCase()
    }
    if (!call.graphql) noteRate(dir, matched ? pool : isolated, rateTid, response, at())
    log(response.status === 304 ? "etag" : call.read ? "apiget" : "write", call.route, call.repo, matched ? kind : "unresolved")
    return response
  }
}
