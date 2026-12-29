// Delivery: the local outbox becomes one intake pull request per machine per
// store, and a finished job's facts are pushed on their way (finalize).
//
// `flush(env, { store, runner, deadlineMs })` is the only code that sends
// anything to a factory store. It never sends local facts: every file is
// turned into its published form by `toPublished` (no who, no when, public
// references only), checked by the public gate `validatePublishedBytes`, and
// only those bytes leave the machine. The steps:
//
//   1. Find the protected state folder. Two flushes may run at once: each
//      rebuilds the same branch from what the outbox and the store hold, and a
//      file stays pending until the default branch holds it, so whichever push
//      lands last, the next flush sends what it left out.
//   2. Read the store's consent and account. Release the quarantine an older
//      Desk wrote when the store refused its facts as
//      `private_plugins_missing` (`releaseRefusedPluginNames`): this Desk
//      always writes `refs.private.plugins`, so those files go again.
//      Transform every outbox file that is not quarantined, and every quarantined
//      file whose record names no blob or a different blob than the one this Desk
//      publishes now (released together, once, before sending). The visibility of each referenced repository, and
//      of the desk's own GitHub remote, comes from the seven-day cache or
//      `GET /repos/{owner}/{repo}` with the account's token (`private: false`
//      is public, `private: true` private, 403 or 404 unknown). A token that
//      cannot see a repository in its own scope (a fine-grained token, or an
//      organization's SSO enforcement) still answers 403 or 404 for a
//      repository that is genuinely public, so either is retried once with a
//      plain, unauthenticated HTTP request — never through `gh`, whose own
//      stored login answers for whichever account is signed in there instead
//      of for no one — before it is accepted as unknown; only the exact
//      answer that comes back — public, private or still unknown — is
//      cached. A network failure, a 5xx or a rate limit, on either try, is
//      never cached as unknown: it stops the flush outright (`offline`,
//      `unexpected` or `rate_limited`), so only a definitive answer ever
//      reaches the seven-day cache. A desk that is
//      not known to be private publishes machine-keyed job IDs without
//      timing, keyed by the protected 32-byte machine secret. A file the
//      transform refuses or the public gate rejects is quarantined with a
//      stable code and never sent. When nothing changed since the last
//      delivery, the flush ends here without any network call.
//   3. Read the store. With push permission the intake branch lives in the
//      store; otherwise in the account's default-branch-only fork, created on
//      first use and brought up to date with `merge-upstream` (a fork that is
//      not ready yet returns `fork_pending`).
//   4. Read closed intake PRs of this machine's branch, newest first and page
//      by page, down to the last PR already read (a number kept in status,
//      moved only once every page has been read). When the store's automation
//      (`github-actions[bot]`) commented a first line `factory-rejected:
//      <code>`, every file of that PR, all pages of up to 500, is quarantined
//      with that code: the comment names no file, so good files in a rejected
//      PR are quarantined too; with several codes, the first data code. When
//      every code is `merge_conflict` or `unexpected_merge`, the branch was
//      stale, not the facts bad: nothing is quarantined, the files go out
//      again on a branch rebuilt from the current default branch, and the
//      result is `intake_stale_retried` with the number of stale PRs read.
//   5. A file whose exact published blob already sits at `facts/<name>` on
//      the store's default branch is marked delivered.
//
//   Accepted waste labels (`pendingLabels`) go the same way: each becomes
//   `labels/<job>/<session id>.json` through `toPublishedLabels`, with the
//   job keyed exactly as its session's facts are, and passes
//   `validateLabelsBytes`, else it is quarantined under its local key. A
//   rejected PR quarantines its labels with its facts; a stale one sends them
//   again. Labels go only with their session's facts, on the default branch
//   or in the same batch, since the store refuses labels without facts and
//   that refusal would quarantine the whole PR. Labels whose session's facts
//   are quarantined, by this flush or an earlier one, can therefore never go:
//   they are quarantined too (`holdLabels`), as `facts_quarantined` naming
//   those facts, instead of waiting forever.
//   6. The rest (at most 500 files and 24 MiB per flush) becomes one tree on
//      top of the store's default branch and one commit titled `Factory
//      intake`, and the task-owned branch `intake/<intake_id>` is
//      force-updated to exactly that commit (left alone when it already holds
//      the same tree on the same base). The open PR for that head is reused,
//      or one is opened titled `Factory intake` whose body is the file
//      count, plus `Retracted: <n> files (route_changed)` when it deletes any.
//
//   Retraction. Every session the flush could act on is placed by where it
//   routes now (`session-route.js`, shared with the local status and
//   reconcile): here, away, stalled, unknown or stale. A positive route comes
//   from a marker under 30 days old or, once it is gone, from the desk root
//   the session's receipt recorded when that desk declares its store; an
//   invalid declaration there makes it unknown; else the session keeps its
//   last checked route (the receipt's `checked_route`, which only a positive
//   route this Desk saw writes), and with none it is frozen. A retraction still open with no
//   positive route is stalled; a finished retraction's tombstone keeps the
//   session away. Three invariants hold. I1: only a `here` session is
//   published, or released from quarantine, to the store; unknown, stale,
//   stalled and held (facts quarantined) sessions are frozen, never published
//   and never deleted, and never send a flush online. Placement follows the
//   route, except a proof-marked session with a published record, which is
//   `suppressed` and always withdrawn (I3). "Away" is durable
//   outside `status.json`: the local copies of every session that is not
//   here leave the outbox for `retracted-copies/` (the sweep does the same
//   for every store a session no longer routes to, or for every store when
//   it has no route at all), and a session is here again only on a
//   positive route or a checked route here; one whose recorded desk folder
//   no longer resolves is here only on a positive route, else frozen. I2: an online flush
//   rebuilds the intake branch from the change set the current state wants
//   (publishes plus the deletes still needed); when that set is empty it
//   closes this machine's open intake PR and resets the branch. Every online
//   flush also closes, by number, a recorded intake PR under an earlier head
//   (`intake_prs`). `intake_pushed` in status keeps a flush going online
//   until every pushed batch is settled, so this does not depend on any
//   retracting record. I3: retraction never deletes local files. An away
//   session's delivered files are deleted, at their recorded published paths,
//   only where the default branch holds exactly the delivered blob; once
//   pushed they are retracting (`retracting/<store-slug>.json`), and when the
//   default branch no longer holds them the record becomes a tombstone
//   (`done: true`). A delete always needs a positive current route or a
//   tombstone, except a suppressed session's, which needs only the exact-blob
//   check whatever its route. A truncated tree listing proves no file absent.
//   Online anyway, the flush also deletes an away session's file it has no
//   record of when the store holds exactly the blob this Desk would publish
//   for it. A proof-marked session's copy with no delivery record is checked
//   the same way, once: its store file is deleted only when it holds exactly
//   the blob this Desk would publish, and any other file there is refused. A delete
//   the store refuses returns the session to delivered and is not retried
//   while it stays away.

// The capture record (`capture-flush.js`, `capture-publish.js`) travels as one more file, `capture/<intake_id>.json`, appended after the batch is
// taken so it never displaces facts, labels or deletes, and only when the store's `capture.json` holds exactly `{"capture":1}`. A refusal that names it
// (a `capture_` code other than `capture_check_unavailable`, which is the store's own check failing and is stale like a conflict, or `path` for the pull request that carried it) never quarantines facts: those go again as a stale-class retry, and the
// record goes again only once its bytes or the store's rules differ. Its bookkeeping is `status.capture[store]` and nothing else.

// An earlier Desk also sent triage batches as `triage/<batch>.json`. A refusal code that names triage (`triage_`) on an intake pull request it sent
// never quarantines facts: the pull request reads as stale, and the facts go again.

// Every step's result is one stable `FlushCode`. The account token comes from
// `gh auth token --user <account>`, lives only in memory and reaches `gh` only
// through the runner's `token` option, which the real runner passes as
// `GH_TOKEN`; it is never an argument, a status value, a thrown message or a
// file. Runner output is parsed as data: store trees, PR lists and comments
// are matched against exact shapes and never executed. `deadlineMs` bounds the
// whole flush; it is checked before and after every runner call, and a call
// still running at the deadline is abandoned.
//
// `finalize(env, { job, runner })` re-derives the job's sessions (from the
// jobs index) plus every marker updated since the job's finalize request,
// letting a session that is still writing go quiet for five seconds, flushes
// every store holding the job's files, and removes the request only once all
// of those files are delivered or quarantined. Any failure keeps the request
// for the next end of turn or session start; a request older than 30 days is
// dropped.
//
// `flushConsented(env)` is what the session-start hook runs detached: one
// sweep, then a flush of every store with `contribute: true`, all within one
// deadline. It never throws.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files.

import { spawn as spawnProcess } from "node:child_process"
import { promises as fsp } from "node:fs"
import * as path from "node:path"

import { deskTimingKept, deskVisibilityOf, githubRepoOfRemote, visibilityMap } from "./desk-visibility.js"
import { readDeskRemote } from "./desk-repo.js"
import { copilotContextIdentity } from "./copilot-turn-index.js"
import { BINDING_VERSION, deriveFile, sweep as sweepMarkers } from "./derive-run.js"
import {
  clearFinalize,
  factoryStateRoot,
  dropRetracting,
  finishRetracting,
  gitBlobSha,
  holdLabels,
  listFinalizeRequests,
  listMarkers,
  listTaskContextJobs,
  markDelivered,
  markRetracting,
  keepRetractedCopies,
  keptSessions,
  pendingFiles,
  pendingLabels,
  proofSessionSet,
  listProofMarkers,
  proofHeldCopies,
  settledProofChecks,
  settleProofChecks,
  appendProofAudit,
  proofSessionHash,
  quarantine,
  readConsent,
  recordDeskUnprotected,
  recordRoutes,
  readDelivered,
  readJobsIndex,
  readMachineSecret,
  readMarker,
  readStatus,
  readVisibilityCache,
  releaseQuarantined,
  outdatedLabelRecords,
  releaseOutdatedLabelQuarantines,
  releaseRefusedPluginNames,
  removeQueuedProofCopies,
  returnToDelivered,
  undeliver,
  writeStatus,
  writeVisibilityCache,
  restoreRetractedCopies,
} from "./outbox.js"
import { refreshAndon } from "./andon-watch.js"
import { carriedAccountFault } from "./flush-health.js"
import { CHECK_UNAVAILABLE, captureOnBranch, judge, namesRecord, planCapture, prepareCaptureContext, refusalOutdated, refusalStands, saveCheckUnavailable, saveDropped, saveForgotten, saveInvalid, saveNotReady, saveRefused, saveSent, saveSettled, sentRecord, storeAcceptsCapture } from "./capture-flush.js"
import { isTriagePath } from "./triage-schema.js"
import { validateLabelsBytes } from "./label-schema.js"
import { labelBinding, releaseReboundLabels, withdrawLabels } from "./label-binding.js"
import { keyedJobId, serializePublished, toPublished, toPublishedLabels } from "./publish.js"
import { validatePublishedBytes } from "./published-schema.js"
import { isFactsPath, labelsPathParts } from "./pipeline/validate-pr.js"
import { PATTERNS, isPlainObject } from "./schema.js"
import { derivedStoreOf, deskRootOf, isFolder, sessionPlace, sessionRoute } from "./session-route.js"
import { deskVersion } from "../package-metadata.js"
import {
  contextOnBranch, contextPermission, contextPublisherUnavailable, planContextPublication, prepareContextPublication,
  recordContextError, saveContextRefused, saveContextSent,
} from "./context-outbox.js"
import { CONTEXT_PATH } from "./context-schema.js"

/** Every result `flush` can return. */
export const FLUSH_CODES = Object.freeze([
  "delivered_pr_open", "intake_stale_retried", "nothing_pending", "not_opted_in", "no_account", "gh_missing", "gh_too_old", "auth_failed",
  "store_missing", "account_cannot_deliver", "fork_pending", "rate_limited", "offline", "deadline", "unexpected",
])

export const INTAKE_TITLE = "Factory intake"
export const REJECTION_AUTHOR = "github-actions[bot]"
export const MIN_GH_VERSION = Object.freeze([2, 40, 0])
export const DEFAULT_DEADLINE_MS = 120000
export const FINALIZE_QUIET_MS = 5000

const MAX_FILES = 500
const MAX_CLOSED_PRS = 300
// Refusals that mean the intake branch was stale, not that its facts are bad: the files stay pending, and the next batch is rebuilt on the store's current default branch.
// Every `*_check_unavailable` (`capture_check_unavailable`, `intake_check_unavailable`, `corrections_check_unavailable`, ...) is one of the
// store's own checks failing to run: its failure, not the files' and not the record's, so the files wait and go again, never quarantined.
const STALE_INTAKE_CODES = { has: (code) => code === "merge_conflict" || code === "unexpected_merge" || code === CHECK_UNAVAILABLE || /^[a-z][a-z0-9_]*_check_unavailable$/u.test(code) }
const MAX_COMMENTS = 300
const MAX_BYTES = 24 * 1024 * 1024
const MAX_OUTPUT = 64 * 1024 * 1024
const FINALIZE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const INTAKE_ID = /^[0-9a-f]{16}$/u
const SHA = /^[0-9a-f]{40}$/u
const BRANCH = /^[A-Za-z0-9._-]{1,100}$/u
const REJECTED = /^factory-rejected: ([a-z][a-z0-9_]{0,63})$/u
// A PR is open for delivery after either result.
const DELIVERED_OPEN = new Set(["delivered_pr_open", "intake_stale_retried"])
const FACTS_NAME = /^(?:claude-code|copilot-cli|codex-cli)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/u
const HOSTS = Object.freeze(["claude-code", "copilot-cli", "codex-cli"])
const HTTP_STATUS = /\(HTTP (\d{3})\)/u
const RATE_LIMIT = /rate limit/iu
const OFFLINE = /error connecting to|could not resolve|no such host|dial tcp|connection refused|connection reset|network is unreachable|i\/o timeout|TLS handshake timeout|timed out/iu
const TIMEOUT = Symbol("timeout")
// Everything `pendingFiles` is asked about in the listing pass: bytes no
// delivered record can match, so every outbox file that is not quarantined
// is listed.
const LIST_ALL = Buffer.alloc(0)
export const RETRACT_REASON = "route_changed"

class Stop extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

const stop = (code) => {
  throw new Stop(code)
}

// Candidate-controlled answers are data: anything that is not the expected shape reads as empty or stops the flush.
const list = (value) => (Array.isArray(value) ? value : [])
const requireSha = (value) => (typeof value === "string" && SHA.test(value) ? value : stop("unexpected"))

// ---------------------------------------------------------------------------
// The real runner.
// ---------------------------------------------------------------------------

/**
 * `ghRunner({ spawn, env }) -> runner(args, { token, input, timeoutMs })`:
 * runs `gh <args>` and resolves `{ code, stdout, stderr }`, or `{ code: null,
 * stdout, stderr, spawnError }` when `gh` could not start, or `{ code: null,
 * stdout, stderr, timedOut: true }` after `timeoutMs`. Ambient tokens are
 * removed from the child's environment; `token`, when given, is set as
 * `GH_TOKEN` and nowhere else. Prompts and update checks are off.
 */
export function ghRunner({ spawn = spawnProcess, env = process.env, maxOutput = MAX_OUTPUT } = {}) {
  return (args, { token, input, timeoutMs = DEFAULT_DEADLINE_MS } = {}) => new Promise((resolve) => {
    const childEnv = { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GIT_TERMINAL_PROMPT: "0" }
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete childEnv[name]
    if (typeof token === "string" && token !== "") childEnv.GH_TOKEN = token
    const stdout = []
    const stderr = []
    let size = 0
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const text = (chunks) => Buffer.concat(chunks).toString("utf8")
    const child = spawn("gh", args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ code: null, stdout: text(stdout), stderr: text(stderr), timedOut: true })
    }, timeoutMs)
    const collect = (into) => (chunk) => {
      size += chunk.length
      if (size <= maxOutput) into.push(Buffer.from(chunk))
    }
    child.stdout.on("data", collect(stdout))
    child.stderr.on("data", collect(stderr))
    child.on("error", (error) => finish({ code: null, stdout: "", stderr: "", spawnError: error.code ?? "spawn_failed" }))
    child.on("close", (code) => finish({ code, stdout: text(stdout), stderr: text(stderr) }))
    child.stdin.on("error", () => {})
    child.stdin.end(input ?? "")
  })
}

/**
 * `anonymousGithub({ fetch }) -> (repo, { timeoutMs }) -> Promise<{ status, json, headers } | { networkError: true }>`:
 * asks `GET https://api.github.com/repos/{owner}/{repo}` with a `User-Agent` and an `Accept` header and
 * nothing else — no `Authorization` header, no cookie, no ambient credential of any kind. This never goes
 * through `gh`: on a machine signed in to `gh`, unsetting `GH_TOKEN` and its relatives still leaves `gh`
 * free to fall back to its own stored login (`gh auth login`), which answers for whichever account happens
 * to be signed in there — the same restricted account on a single-account machine, or an arbitrary one on
 * a multi-account machine — never for no one. A plain HTTP request has no such fallback. A network failure
 * or an abort at `timeoutMs` is reported as `{ networkError: true }`, never thrown.
 */
export function anonymousGithub({ fetch: fetchImpl = globalThis.fetch } = {}) {
  return async (repo, { timeoutMs = DEFAULT_DEADLINE_MS } = {}) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${repo}`, {
        method: "GET",
        headers: { "User-Agent": "desk-factory", Accept: "application/vnd.github+json" },
        signal: controller.signal,
      })
      let json = null
      try {
        json = await response.json()
      } catch {
        // An error body is informational only.
      }
      return { status: response.status, json, headers: response.headers }
    } catch {
      return { networkError: true }
    } finally {
      clearTimeout(timer)
    }
  }
}

// ---------------------------------------------------------------------------
// Talking to GitHub through the runner.
// ---------------------------------------------------------------------------

function parseJson(text) {
  if (text.trim() === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return stop("unexpected")
  }
}

function createClient({ runner, deadline, now, anonymousLookup = anonymousGithub() }) {
  const state = { token: null }

  async function call(args, { token, input } = {}) {
    const remaining = deadline - now()
    if (remaining <= 0) stop("deadline")
    let timer
    let result
    try {
      result = await Promise.race([
        Promise.resolve().then(() => runner(args, { token: token ?? undefined, input, timeoutMs: remaining })),
        new Promise((resolve) => { timer = setTimeout(resolve, remaining, TIMEOUT) }),
      ])
    } catch {
      stop("unexpected")
    } finally {
      clearTimeout(timer)
    }
    if (result === TIMEOUT || now() >= deadline) stop("deadline")
    if (!isPlainObject(result)) stop("unexpected")
    return result
  }

  async function session(account) {
    if (state.token !== null) return
    const version = await call(["--version"])
    if (version.spawnError === "ENOENT" || version.code === 127) stop("gh_missing")
    if (version.code !== 0) stop("unexpected")
    const match = /gh version (\d+)\.(\d+)\.(\d+)/u.exec(String(version.stdout))
    if (match === null || compareVersion(match.slice(1).map(Number), MIN_GH_VERSION) < 0) stop("gh_too_old")
    const auth = await call(["auth", "token", "--user", account])
    const token = auth.code === 0 && !auth.timedOut ? String(auth.stdout ?? "").trim() : ""
    if (token === "") stop("auth_failed")
    state.token = token
  }

  /** `{ status, json }` for a 2xx answer or an HTTP error the caller may expect; every other failure stops the flush. */
  async function api(method, route, body) {
    const args = ["api", "--method", method, "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2022-11-28", route]
    if (body !== undefined) args.push("--input", "-")
    const result = await call(args, { token: state.token, input: body === undefined ? undefined : JSON.stringify(body) })
    const stdout = String(result.stdout ?? "")
    const stderr = String(result.stderr ?? "")
    if (result.code === 0) return { status: 200, json: parseJson(stdout) }
    if (result.spawnError === "ENOENT") stop("gh_missing")
    const status = Number(HTTP_STATUS.exec(stderr)?.[1] ?? 0)
    if (status === 429 || RATE_LIMIT.test(stderr)) stop("rate_limited")
    if (status === 401) stop("auth_failed")
    if (status === 0) stop(result.timedOut === true || OFFLINE.test(stderr) ? "offline" : "unexpected")
    let json = null
    try {
      json = JSON.parse(stdout)
    } catch {
      // An error body is informational only.
    }
    return { status, json }
  }

  /**
   * `{ status, json }` for a 200, 403 or 404 answer to an unauthenticated
   * `GET /repos/{owner}/{repo}`, through `anonymousLookup` (`anonymousGithub`
   * in production; a fake in tests) rather than `gh`. A rate limit hit by
   * this try, a network failure, or any other status stops the flush
   * outright, exactly as an authenticated call would.
   */
  async function anonymousRepo(repo) {
    const remaining = deadline - now()
    if (remaining <= 0) stop("deadline")
    let timer
    let result
    try {
      result = await Promise.race([
        Promise.resolve().then(() => anonymousLookup(repo, { timeoutMs: remaining })),
        new Promise((resolve) => { timer = setTimeout(resolve, remaining, TIMEOUT) }),
      ])
    } catch {
      stop("unexpected")
    } finally {
      clearTimeout(timer)
    }
    if (result === TIMEOUT || now() >= deadline) stop("deadline")
    if (!isPlainObject(result)) stop("unexpected")
    if (result.networkError === true) stop("offline")
    const { status, json, headers } = result
    if (status === 429 || (status === 403 && isRateLimitedAnswer(json, headers))) stop("rate_limited")
    if (status === 200 || status === 403 || status === 404) return { status, json }
    stop("unexpected")
  }

  async function need(method, route, body) {
    const answer = await api(method, route, body)
    if (answer.status !== 200) stop("unexpected")
    return answer.json
  }

  return { call, session, api, anonymousRepo, need }
}

// GitHub answers a rate-limited anonymous request with 403 (never 429, which is reserved for a
// secondary/abuse limit) and either an empty `x-ratelimit-remaining` budget or a message naming the limit.
const isRateLimitedAnswer = (json, headers) => headers?.get?.("x-ratelimit-remaining") === "0" || RATE_LIMIT.test(String(json?.message ?? ""))

function compareVersion(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

const isRepo = (value) => typeof value === "string" && PATTERNS.prRepo.test(value) && !/(?:^|\/)\.\.?$/u.test(value)
const sameRepo = (left, right) => typeof left === "string" && left.toLowerCase() === right.toLowerCase()

// ---------------------------------------------------------------------------
// Transform: local facts to published bytes, with visibility.
// ---------------------------------------------------------------------------

// `readDeskRemote` answers a non-empty URL or `null`; only a GitHub remote has a visibility to ask about.

async function deskRepositories(markers, { deadline, now, receipts, readRemote }) {
  const byName = new Map()
  const remotes = new Map()
  // The GitHub repository a desk root's remote names, read once per root.
  const repositoryOf = (root) => {
    if (!remotes.has(root)) {
      let remote
      // A Git call that stalls past its own limit (seen on a loaded Windows runner) is asked once more while the flush's deadline still has room, so a hiccup does not end the whole flush as `deadline`.
      for (let attempt = 1; remote === undefined; attempt += 1) {
        try {
          remote = readRemote({ deskRoot: root, timeoutMs: 5000, deadline, clock: now })
        } catch {
          if (attempt >= 2) stop("deadline")
        }
      }
      remotes.set(root, githubRepoOfRemote(remote))
    }
    return remotes.get(root)
  }
  for (const marker of markers) {
    if (marker.desk_root === null) continue
    const name = `${marker.host}-${marker.session_id}.json`
    const current = repositoryOf(marker.desk_root)
    // The receipt's recorded repository is the session's own desk: when the root now names another repository, or none, the desk is uncertain
    // and the session is published in its protected form. A receipt that recorded none (an older one) keeps the root's answer.
    const recorded = receipts[name]?.desk_repo
    byName.set(name, typeof recorded === "string" && !(typeof current === "string" && current.toLowerCase() === recorded.toLowerCase()) ? null : current)
  }
  // A session with no marker (pruned, or rebuilt from its transcript) keeps its desk's protection only when the desk is certainly the one it ran
  // under: its receipt recorded the desk root and the desk's GitHub repository (`desk_repo`), the root still names that same repository, and
  // no earlier flush published the session under a desk that was not known private (`desk_unprotected`). Anything else (no root, no recorded
  // repository, another repository now at that path, a root that no longer resolves) leaves the desk unknown, so the session is withheld.
  for (const name of Object.keys(receipts)) {
    if (byName.has(name)) continue
    const root = deskRootOf(receipts, [name])
    const recorded = receipts[name]?.desk_repo
    if (root === undefined || typeof recorded !== "string" || receipts[name]?.desk_unprotected === true) continue
    const current = repositoryOf(root)
    if (typeof current === "string" && current.toLowerCase() === recorded.toLowerCase()) byName.set(name, current)
  }
  return byName
}

function referencedRepos(facts) {
  const repos = []
  // An outbox file of an older schema may lack `refs`; the transform then refuses it.
  for (const refs of [facts?.refs?.prs, facts?.refs?.commits]) {
    for (const ref of list(refs)) if (isRepo(ref?.repo)) repos.push(ref.repo)
  }
  // A plugin's install source decides whether a public store may name it.
  for (const plugin of list(facts?.plugins)) if (isRepo(plugin?.source)) repos.push(plugin.source)
  return repos
}

// `force` is the repositories (lower case) asked again whatever the cache holds.
async function resolveVisibility(env, client, account, repos, nowIso, force = new Set()) {
  const cache = await readVisibilityCache(env, { now: nowIso })
  const known = visibilityMap(cache)
  const patch = {}
  for (const repo of [...new Set(repos.map((name) => name.toLowerCase()))].sort()) {
    if (known.has(repo) && !force.has(repo)) continue
    await client.session(account)
    let answer = await client.api("GET", `repos/${repo}`)
    // The account's own token can 403 or 404 a repository that is genuinely public: a fine-grained token
    // scoped away from it, or an organization's SSO enforcement withholding it from this token alone. A
    // rate-limited 403 never reaches here — `api` already stops the flush for that. Since neither remaining
    // reason follows a plain, unauthenticated request, one more try with no token at all — never through
    // `gh`, whose own stored login would answer for an arbitrary signed-in account instead of for no one —
    // tells a repository truly private or gone (still 403 or 404) from one only this account cannot see (now 200).
    if (answer.status === 403 || answer.status === 404) answer = await client.anonymousRepo(repo)
    let visibility
    if (answer.status === 200 && answer.json?.private === false) visibility = "public"
    else if (answer.status === 200 && answer.json?.private === true) visibility = "private"
    else if (answer.status === 200 || answer.status === 403 || answer.status === 404) visibility = "unknown"
    else stop("unexpected")
    known.set(repo, visibility)
    patch[repo] = { visibility, checked_at: nowIso() }
  }
  if (Object.keys(patch).length > 0) await writeVisibilityCache(env, patch)
  return known
}

function publishOne(local, name, { transform, known, desk, store, secret, nowMs }) {
  if (`${local?.session?.host}-${local?.session?.id}.json` !== name) return { reason: "invalid" }
  let out
  try {
    out = transform(local, {
      visibility: (repo) => known.get(repo.toLowerCase()) ?? "unknown",
      // Every GitHub desk remote was resolved with the references; anything else is unknown.
      deskVisibility: deskVisibilityOf(desk, known),
      // The store was resolved with them too; an unknown store is treated as public.
      storeVisibility: known.get(store.toLowerCase()) ?? "unknown",
      machineSecret: secret,
      // A finish day after today (a card dated ahead) is withheld, because the store refuses it.
      now: nowMs,
    })
  } catch {
    return { reason: "invalid" }
  }
  if (out.published === null) return { reason: out.reason }
  const bytes = Buffer.from(serializePublished(out.published), "utf8")
  const checked = validatePublishedBytes(bytes)
  if (!checked.ok) return { reason: checked.errors[0].code }
  // The store knows the file by its published name: a keyed session ID (a Codex thread) differs from the local name.
  return { bytes, file: `${out.published.session.host}-${out.published.session.id}.json` }
}

// The facts file names a labels file's session can have, one per host.
// A local labels key; `pendingLabels` lists only keys of this shape.
const LABELS_KEY = /^labels\/([0-9a-f]{32})\/(.+)\.json$/u
const factsNamesOf = (session) => HOSTS.map((host) => `${host}-${session}.json`)
const FACTS_SESSION = /^(?:claude-code|copilot-cli|codex-cli)-(.+)\.json$/u

// A local labels file as the store receives it: the job keyed exactly as its
// facts are (the desk remote of the session's marker decides), then the
// labels gate.
function publishLabelsOne(local, key, { known, desks, secret }) {
  if (`labels/${local?.job}/${local?.session}.json` !== key) return { reason: "invalid" }
  const desk = factsNamesOf(local.session).map((name) => desks.get(name)).find((repo) => typeof repo === "string")
  let out
  try {
    out = toPublishedLabels(local, { deskVisibility: deskVisibilityOf(desk, known), machineSecret: secret })
  } catch {
    return { reason: "invalid" }
  }
  const bytes = Buffer.from(serializePublished(out.published), "utf8")
  const checked = validateLabelsBytes(bytes)
  if (!checked.ok) return { reason: checked.errors[0].code }
  return { path: out.path, bytes }
}

// ---------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------

// The session a facts name or a local labels key belongs to, or `undefined` for any other name.
const sessionOfName = (name) => LABELS_KEY.exec(name)?.[2] ?? FACTS_SESSION.exec(name)?.[1]
// The places whose delete the store is asked to make: an away session's, and a proof-suppressed session's, which is withdrawn whatever its route says.
const withdrawnPlace = (place) => place === "away" || place === "suppressed"

// The withdrawal of a proof-marked session's record, audited by the session's hash in `proof-audit.json` with reason `proof`: `pushed` once its delete
// is in a pull request, `withdrawn` once the store no longer holds it (its tombstone).
async function auditWithdrawal(env, session, stateBefore, outcome, reason) {
  await appendProofAudit(env, { session: await proofSessionHash(env, session), state_before: stateBefore, action: "withdraw", outcome, reason, at: new Date().toISOString() })
}

// ---------------------------------------------------------------------------
// Store side.
// ---------------------------------------------------------------------------

// A GitHub login with `_` belongs to an Enterprise Managed User: personal logins may hold only letters, digits and hyphens,
// and a managed login is the handle, `_` and the enterprise's short code. A managed account cannot fork or open pull
// requests on repositories outside its enterprise.
const MANAGED_LOGIN = /_/u

/**
 * How `account` can open an intake pull request on a store it read as `info` (`GET /repos/{store}` with its token):
 * `"direct"` with push permission, `"fork"` through its own fork, or why it cannot: `"forking_disabled"` or
 * `"managed_account"`.
 */
export function deliveryRoute(account, info) {
  if (info?.permissions?.push === true) return "direct"
  if (info?.allow_forking === false) return "forking_disabled"
  if (MANAGED_LOGIN.test(account)) return "managed_account"
  return "fork"
}

async function resolveTarget(client, { store, account, info }) {
  const branch = info.default_branch
  const route = deliveryRoute(account, info)
  if (route === "direct") return { repo: store, owner: store.split("/")[0], branch }
  if (route !== "fork") stop("account_cannot_deliver")
  const repoName = store.split("/")[1]
  let fork = null
  const existing = await client.api("GET", `repos/${account}/${repoName}`)
  if (existing.status === 200 && existing.json?.fork === true && sameRepo(existing.json?.parent?.full_name, store)) fork = existing.json.full_name
  else if (existing.status !== 200 && existing.status !== 404) stop("unexpected")
  if (fork === null) fork = (await client.need("POST", `repos/${store}/forks`, { default_branch_only: true }))?.full_name
  if (!isRepo(fork)) stop("unexpected")
  const ready = await client.api("GET", `repos/${fork}/git/ref/heads/${branch}`)
  if (ready.status === 404 || ready.status === 409) stop("fork_pending")
  if (ready.status !== 200) stop("unexpected")
  await client.need("POST", `repos/${fork}/merge-upstream`, { branch })
  return { repo: fork, owner: fork.split("/")[0], branch }
}

/**
 * Every item of a paged GitHub list, `perPage` at a time, until a short page or
 * `maxItems`. `stopAt(item)` ends the listing at the first item it accepts
 * (that item excluded). A page that fails stops the flush, so a caller that
 * records progress only after this returns never records a partial read.
 */
async function readPages(client, route, { perPage, maxItems, stopAt = () => false }) {
  const items = []
  for (let page = 1; items.length < maxItems; page += 1) {
    const answer = list(await client.need("GET", `${route}${route.includes("?") ? "&" : "?"}per_page=${perPage}&page=${page}`))
    for (const item of answer) {
      if (stopAt(item)) return items
      items.push(item)
    }
    if (answer.length < perPage) break
  }
  return items.slice(0, maxItems)
}

async function readRejections(env, client, { store, head, through, labelKeys, retractPaths, capturePath, recordedPr }) {
  const rejected = new Set()
  const refused = new Set()
  // The first refusal that names the capture record, never a reason to quarantine facts: its pull request is a stale one (the facts go again).
  let captureRefused = null
  const contextRefusals = []
  let checkUnavailable = false
  let stale = 0
  let unmatched = 0
  let highest = through
  // Newest first; PR numbers grow with creation, so the listing stops at the first PR already read.
  const closed = await readPages(client, `repos/${store}/pulls?state=closed&head=${encodeURIComponent(head.label)}&sort=created&direction=desc`, {
    perPage: 30, maxItems: MAX_CLOSED_PRS, stopAt: (pr) => Number.isSafeInteger(pr?.number) && pr.number <= through,
  })
  for (const pr of closed) {
    if (!isPlainObject(pr) || !Number.isSafeInteger(pr.number) || pr.head?.ref !== head.ref) continue
    highest = Math.max(highest, pr.number)
    if (pr.merged_at !== null && pr.merged_at !== undefined) continue
    const comments = await readPages(client, `repos/${store}/issues/${pr.number}/comments`, { perPage: 100, maxItems: MAX_COMMENTS })
    // The automation's comment starts with a `factory-rejected: <code>` line and may carry one such line per code.
    let codes = []
    for (const comment of comments) {
      if (comment?.user?.login !== REJECTION_AUTHOR || typeof comment.body !== "string") continue
      const lines = comment.body.split(/\r?\n/u)
      if (!REJECTED.test(lines[0])) continue
      for (const line of lines) {
        const match = REJECTED.exec(line)
        if (match === null) break
        codes.push(match[1])
      }
      break
    }
    const namedContext = codes.filter((candidate) => !STALE_INTAKE_CODES.has(candidate) && candidate.startsWith("context_"))
    if (namedContext.length > 0) contextRefusals.push({ pr: pr.number, code: namedContext[0] })
    codes = codes.filter((candidate) => !namedContext.includes(candidate))
    const named = codes.filter((candidate) => namesRecord(candidate, { onRecordedPr: pr.number === recordedPr, stale: STALE_INTAKE_CODES }))
    captureRefused ??= named[0] ?? null
    if (pr.number === recordedPr && codes.includes(CHECK_UNAVAILABLE)) checkUnavailable = true
    const namedTriage = codes.filter((candidate) => !named.includes(candidate) && candidate.startsWith("triage_"))
    codes = codes.filter((candidate) => !named.includes(candidate) && !namedTriage.includes(candidate))
    if (codes.length === 0 && named.length === 0 && namedTriage.length === 0 && namedContext.length === 0) continue
    // Stale only when every code says so; any data code rejects the files, and quarantine names the first one.
    const code = codes.find((candidate) => !STALE_INTAKE_CODES.has(candidate))
    if (code === undefined) {
      stale += 1
      continue
    }
    // A batch holds up to MAX_FILES files; GitHub pages them 100 at a time.
    for (const file of await readPages(client, `repos/${store}/pulls/${pr.number}/files`, { perPage: 100, maxItems: MAX_FILES })) {
      // A file is named back to its local key by its published path. One with no local key (a session already delivered or gone, or a keyed name no outbox file carries) has nothing to quarantine and is only counted.
      // A refused delete is counted and never quarantined: the delivered file stays publishable if its session routes back.
      if (String(file?.filename) === capturePath || isTriagePath(file?.filename) || CONTEXT_PATH.test(String(file?.filename))) continue
      const refusedName = retractPaths.get(String(file?.filename))
      if (refusedName !== undefined) {
        refused.add(refusedName)
        continue
      }
      const name = labelKeys.get(String(file?.filename))
      if (name === undefined) {
        unmatched += 1
        continue
      }
      await quarantine(env, store, name, code, { source: "store", ...(SHA.test(String(file.sha)) ? { blob: file.sha } : {}) })
      rejected.add(name)
    }
  }
  return { rejected, refused, stale, unmatched, through: highest, captureRefused, checkUnavailable, contextRefusals }
}

function treeEntries(json) {
  const entries = new Map()
  for (const entry of list(json?.tree)) {
    if (!isPlainObject(entry) || typeof entry.path !== "string" || typeof entry.type !== "string" || typeof entry.sha !== "string") continue
    entries.set(entry.path, { type: entry.type, sha: entry.sha })
  }
  return entries
}

// A path a listing does not show is absent only when no tree read for that listing was truncated; otherwise it is unknown.
const UNKNOWN = Symbol("unknown")
const newListing = () => ({ truncated: false })

// The entries of one tree. GitHub truncates a very large tree listing; `listing.truncated` then records that a missing path proves nothing.
async function readTree(client, repo, sha, listing) {
  const json = await client.need("GET", `repos/${repo}/git/trees/${sha}`)
  if (json?.truncated === true) listing.truncated = true
  return treeEntries(json)
}

async function factsOnBranch(client, repo, root, listing) {
  const facts = root.get("facts")
  if (facts?.type !== "tree") return new Map()
  const blobs = new Map()
  for (const [name, entry] of await readTree(client, repo, requireSha(facts.sha), listing)) {
    if (entry.type === "blob" && FACTS_NAME.test(name)) blobs.set(name, entry.sha)
  }
  return blobs
}

/** The blob SHA at each `labels/<job>/<session>.json` of `paths` in the tree, reading only the jobs asked about. */
async function labelsOnBranch(client, repo, root, paths, listing) {
  const blobs = new Map()
  if (paths.length === 0) return blobs
  const labels = root.get("labels")
  if (labels?.type !== "tree") return blobs
  const jobs = await readTree(client, repo, requireSha(labels.sha), listing)
  for (const job of [...new Set(paths.map((item) => item.split("/")[1]))].sort()) {
    const entry = jobs.get(job)
    if (entry?.type !== "tree") continue
    for (const [name, blob] of await readTree(client, repo, requireSha(entry.sha), listing)) blobs.set(`labels/${job}/${name}`, blob.sha)
  }
  return blobs
}

/** `(item) -> sha | undefined | UNKNOWN`: what a tree holds at an item's published path, read through `factsOnBranch`, `labelsOnBranch` and `captureOnBranch` with one listing; `.facts` is the facts listing itself, and `.rules` names what judges a file sent now: this Desk's version (the store runs Desk's newest validator) and the store's own `.github` tree. */
async function treeLookup(client, repo, treeSha, items) {
  const listing = newListing()
  const root = await readTree(client, repo, treeSha, listing)
  const facts = await factsOnBranch(client, repo, root, listing)
  const labels = await labelsOnBranch(client, repo, root, items.filter((item) => item.labels).map((item) => item.path), listing)
  const read = (sha) => sha === treeSha ? root : readTree(client, repo, requireSha(sha), listing)
  const captures = items.some((item) => item.capture) ? await captureOnBranch(read, treeSha) : new Map()
  const contexts = items.some((item) => item.context) ? await contextOnBranch(read, treeSha) : new Map()
  const at = (item) => (item.context ? contexts.get(item.path) : item.capture ? captures.get(item.path) : item.labels ? labels.get(item.path) : facts.get(item.path.slice("facts/".length))) ?? (listing.truncated ? UNKNOWN : undefined)
  at.facts = facts
  at.rules = `${deskVersion()} ${root.get(".github")?.sha ?? "none"}`
  return at
}

function takeBatch(remaining, { maxFiles, maxBytes }) {
  const batch = []
  let bytes = 0
  for (const item of remaining) {
    if (batch.length >= maxFiles || (batch.length > 0 && bytes + item.bytes.length > maxBytes)) break
    batch.push(item)
    bytes += item.bytes.length
  }
  return batch
}

async function pushBatch(client, { target, branch, base, batch }) {
  const created = await client.need("POST", `repos/${target.repo}/git/trees`, {
    base_tree: base.tree,
    tree: batch.map((item) => (item.retract ? { path: item.path, mode: "100644", type: "blob", sha: null } : { path: item.path, mode: "100644", type: "blob", content: item.bytes.toString("utf8") })),
  })
  const tree = requireSha(created?.sha)
  // The tree must hold exactly the bytes that were checked, and no longer hold what it deletes; a listing too large to show a path proves neither.
  const landed = await treeLookup(client, target.repo, tree, batch)
  for (const item of batch) if (landed(item) !== (item.retract ? undefined : item.sha)) stop("unexpected")
  const current = await client.api("GET", `repos/${target.repo}/git/ref/heads/${branch}`)
  if (current.status !== 200 && current.status !== 404) stop("unexpected")
  const headSha = current.status === 200 ? requireSha(current.json?.object?.sha) : null
  if (headSha !== null) {
    const head = await client.need("GET", `repos/${target.repo}/git/commits/${headSha}`)
    const parents = list(head?.parents).map((parent) => parent?.sha)
    if (head?.tree?.sha === tree && parents.length === 1 && parents[0] === base.sha) return headSha
  }
  const commit = requireSha((await client.need("POST", `repos/${target.repo}/git/commits`, { message: INTAKE_TITLE, tree, parents: [base.sha] }))?.sha)
  // A 422 says another flush made the branch since it was read, so it is moved like any other.
  const made = headSha === null ? await client.api("POST", `repos/${target.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit }) : { status: 422 }
  const moved = made.status === 422 ? await client.need("PATCH", `repos/${target.repo}/git/refs/heads/${branch}`, { sha: commit, force: true }) : made.json
  if (moved?.object?.sha !== commit) stop("unexpected")
  return commit
}

async function findOpenPr(client, store, head) {
  const open = await client.need("GET", `repos/${store}/pulls?state=open&head=${encodeURIComponent(head.label)}&per_page=10`)
  return list(open).find((pr) => isPlainObject(pr) && Number.isSafeInteger(pr.number) && pr.head?.ref === head.ref)
}

async function openPr(client, { store, head, base, count, retracted }) {
  const body = retracted > 0 ? `${count}\n\nRetracted: ${retracted} files (${RETRACT_REASON})` : String(count)
  const existing = await findOpenPr(client, store, head)
  let pr = existing
  if (pr === undefined) {
    const made = await client.api("POST", `repos/${store}/pulls`, { title: INTAKE_TITLE, head: head.label, base, body, maintainer_can_modify: false })
    // A 422 says another flush opened it since it was looked for: it is on this branch, so it is the one to report.
    pr = made.status === 422 ? await findOpenPr(client, store, head) : made.json
  } else if (pr.body !== body) {
    await client.need("PATCH", `repos/${store}/pulls/${pr.number}`, { body })
  }
  if (!Number.isSafeInteger(pr?.number) || typeof pr.html_url !== "string") stop("unexpected")
  return { number: pr.number, url: pr.html_url }
}

// ---------------------------------------------------------------------------
// The flush.
// ---------------------------------------------------------------------------

// Whether this machine ever delivered to, retracted from or was refused by the store (`readDelivered`).
const deliveredBefore = (delivered) => Object.keys(delivered.blobs).length > 0 || Object.keys(delivered.retracting).length > 0 || Object.keys(delivered.retracted).length > 0 || delivered.quarantined.size > 0

async function deliver(env, context) {
  const { store, client, now, deadline, transform, maxFiles, maxBytes, progress, planContexts, readRemote } = context
  const nowIso = () => new Date(now()).toISOString()
  const consent = (await readConsent(env)).stores
  const record = consent[store]
  if (record?.contribute !== true) return { result: "not_opted_in" }
  if (typeof record.account !== "string" || record.account === "") return { result: "no_account" }
  if (!INTAKE_ID.test(record.intake_id ?? "")) stop("unexpected")
  const { account } = record

  const status = await readStatus(env)
  const prior = status.last_flush?.[store] ?? {}
  const priorRefused = new Set(list(prior.refused_retractions).filter((name) => typeof name === "string"))
  // A batch pushed and not yet seen settled: the intake PR may be open, carrying changes the current state no longer wants. So may one when this
  // store has no last-flush entry (`status.json` lost or reset) on a machine that delivered here before: the flush goes online once to look.
  const mayBeOpen = prior.intake_pushed === true || (!isPlainObject(status.last_flush?.[store]) && deliveredBefore(await readDelivered(env, store)))
  // The intake PRs pushed and not yet seen settled, by number and head (`owner:branch`): a PR under an earlier head (the route moved between
  // the store and a fork, or the account changed) is invisible under the current one, so it is closed by its number.
  const priorPrs = list(prior.intake_prs).filter((pr) => isPlainObject(pr) && Number.isSafeInteger(pr.number) && typeof pr.head === "string")
  let delivered = await readDelivered(env, store)
  // A crash can cut a state change short. A refused delete whose return to delivered was interrupted finishes it; any other name in both states is retracting.
  const unfinished = Object.entries(delivered.retracting).filter(([name]) => priorRefused.has(name)).map(([name, item]) => ({ name, ...item }))
  const both = Object.keys(delivered.retracting).filter((name) => !priorRefused.has(name) && Object.hasOwn(delivered.blobs, name))
  if (unfinished.length > 0 || both.length > 0) {
    await returnToDelivered(env, store, unfinished)
    if (both.length > 0) await undeliver(env, store, both)
    delivered = await readDelivered(env, store)
  }
  progress.refused = []
  progress.heldElsewhere = 0
  progress.routeUnknown = 0
  progress.retractionStalled = 0
  // Quarantined files are candidates too: a store may have refused an older publication that this Desk now publishes differently.
  // A file a newer Desk wrote (unknown keys, a newer schema or binding version) is left where it is and counted: that Desk publishes it.
  const newer = new Set()
  const listed = (name) => newer.add(name)
  // A label withdrawn because its session stopped binding its job comes back when the session binds the job again.
  if ((await releaseReboundLabels(env, store)).length > 0) delivered = await readDelivered(env, store)
  // A proof-marked session's copies leave the outbox (`proof-held/`) before anything is listed; the listings below never read them.
  await removeQueuedProofCopies(env, store)
  const proofs = await proofSessionSet(env)
  // A proof-marked session's copy the store may hold without a delivery record is checked against the store once (`proof-checks.json`): until
  // that check settles, a flush goes online for it. Recorded copies are the retraction path's, not this check's.
  const settledChecks = await settledProofChecks(env, store)
  const unrecordedProof = (await proofHeldCopies(env, store)).filter(({ name }) => proofs.has(sessionOfName(name)) && !settledChecks.has(name) && !Object.hasOwn(delivered.blobs, name) && !Object.hasOwn(delivered.retracting, name) && !Object.hasOwn(delivered.retracted, name))
  let candidates = await pendingFiles(env, store, { publishedBytesFor: () => LIST_ALL, includeQuarantined: true, onNewerFormat: listed, proofs })
  let labelCandidates = await pendingLabels(env, store, { publishedBytesFor: () => LIST_ALL, onNewerFormat: listed, proofs })
  progress.newerFormat = newer.size
  // The kept copies of sessions that left this store, which a lost record may leave with no session to name them.
  const keptNow = await keptSessions(env, store)
  // Labels records an older Desk wrote that this Desk may judge again (local, no network): they keep the flush from ending early, and their sessions are placed below like any other.
  const outdated = await outdatedLabelRecords(env, store)
  // The capture record (`capture-flush.js`): due from local state alone, so a flush with nothing else to do still ends without a network call when it is not.
  const capture = planCapture({ status, consent, store, intakeId: record.intake_id, nowMs: now(), mayBeOpen })
  if (capture.invalid) await saveInvalid(env, store)
  const contextSafely = async (fallback, body) => {
    try { return await body() } catch (error) {
      if (error instanceof Stop) throw error
      progress.contextHeld = ["context_preparation_deferred", "boot_check_budget", "git_deadline"].includes(error.code)
        ? "context_preparation_deferred" : "context_error"
      try { await recordContextError(env, store, progress.contextHeld) } catch { progress.contextHeld = "context_status_error" }
      return fallback
    }
  }
  const contextJobs = await contextSafely([], () => listTaskContextJobs(env, store))
  if (!capture.work && contextJobs.length === 0 && candidates.length === 0 && labelCandidates.length === 0 && Object.keys(delivered.blobs).length === 0 && Object.keys(delivered.retracting).length === 0 && Object.keys(delivered.retracted).length === 0 && !mayBeOpen && newer.size === 0 && keptNow.length === 0 && outdated.length === 0 && unrecordedProof.length === 0) return { result: "nothing_pending" }

  // Every session this flush could act on is placed by where it routes now (`session-route.js`): `here` (this store), `away` (a positive
  // route to another store, or a finished retraction's tombstone), `stalled` (a retraction open with no positive route), `unknown` (an
  // invalid declaration, frozen until it is fixed) or `stale` (no positive route, and its last known route is another store). Only a `here`
  // session is ever published (or released from quarantine) to this store; `unknown`, `stale` and `stalled` ones are frozen.
  const markers = await listMarkers(env)
  const markerByName = new Map(markers.map((marker) => [`${marker.host}-${marker.session_id}.json`, marker]))
  const receipts = isPlainObject(status.derivations) ? status.derivations : {}
  const places = new Map()
  const localNames = [...candidates.map(({ name }) => name), ...labelCandidates.map(({ name }) => name), ...Object.keys(delivered.blobs), ...Object.keys(delivered.retracting), ...Object.keys(delivered.retracted), ...outdated.map(({ key }) => key)]
  // Each session's retracting records and tombstones for this store.
  const recordsOf = new Map()
  for (const [name, item] of [...Object.entries(delivered.retracting), ...Object.entries(delivered.retracted)]) recordsOf.set(sessionOfName(name), [...(recordsOf.get(sessionOfName(name)) ?? []), item])
  // Every session with a delivered, retracting or retracted record for this store: a proof-marked one of these is suppressed below.
  const publishedSessions = new Set([...Object.keys(delivered.blobs), ...Object.keys(delivered.retracting), ...Object.keys(delivered.retracted)].map(sessionOfName))
  // A positive route is kept in the session's receipts (`recordRoutes`) with its desk root, so the session keeps it once its marker is pruned.
  const routes = {}
  for (const session of new Set([...localNames.map(sessionOfName), ...keptNow].filter((session) => session !== undefined))) {
    const names = factsNamesOf(session)
    const marker = names.map((name) => markerByName.get(name)).find((found) => found !== undefined) ?? null
    const deskRoot = deskRootOf(receipts, names)
    const route = sessionRoute(marker, { siblings: () => markers, deskRoot })
    let place = sessionPlace(store, route, derivedStoreOf(receipts, names), recordsOf.get(session))
    // "Here" without a positive route needs a route this Desk checked (`checked_route`, `session-route.js`): a lost or stale `status.json`, a
    // pruned marker or tombstone, or an older Desk's receipt never reads as "no record, so here". Every positive route this Desk sees updates
    // it, so a session that left this store has another checked route, and its kept copy (every session that was not here had its copies
    // moved to `retracted-copies/`, below) stays away; one kept only while its desk folder was missing comes back once the folder resolves.
    // A recorded desk folder that no longer resolves (moved or renamed: where it routes now cannot be read) is never here without a positive route.
    const recorded = [marker?.desk_root, deskRoot].filter((root) => typeof root === "string")
    const deskGone = recorded.length > 0 && !recorded.some(isFolder)
    if (place === "here" && route.kind !== "store" && deskGone) place = "stale"
    // A proof-marked session with a published record is withdrawn whatever its route says: `suppressed` is never published again, and its delete goes
    // through the same exact-blob check and tombstone as an away session's.
    if (proofs.has(session) && publishedSessions.has(session)) place = "suppressed"
    places.set(session, place)
    if (route.kind !== "store") continue
    const root = marker?.desk_root ?? deskRoot
    for (const name of names.filter((name) => localNames.includes(name) && (receipts[name]?.checked_route !== route.store || receipts[name]?.route !== route.store || receipts[name]?.desk_root !== root))) routes[name] = { store: route.store, deskRoot: root }
  }
  if (Object.keys(routes).length > 0) await recordRoutes(env, routes)
  // "Away" is durable outside `status.json`: the local copies of every session that is not here (away, stale, stalled or unknown, held or not,
  // delivered or not) leave the outbox for `retracted-copies/`, out of reach of an older Desk's flush, and a kept copy is never here again without
  // a positive route (above). One that routes back has its copies moved home before it publishes.
  const retractedSessions = [...new Set([...recordsOf.keys(), ...keptNow])]
  await keepRetractedCopies(env, store, [...places].filter(([, place]) => place !== "here").map(([session]) => session))
  const restored = await restoreRetractedCopies(env, store, retractedSessions.filter((session) => places.get(session) === "here"))
  // A store refused an older Desk's facts for naming every plugin; this Desk publishes them with `refs.private.plugins`, so those of a session
  // that is here go again.
  const hereSessions = new Set([...places].filter(([, place]) => place === "here").map(([session]) => session))
  const refusedReleased = await releaseRefusedPluginNames(env, store, { sessions: hereSessions })
  // A labels file an older Desk quarantined as invalid only because it predates what the file says is judged again by this Desk, for sessions routed here only:
  // one that publishes now goes out with the listing below, one that still fails keeps its record.
  let checkSecret
  const outdatedReleased = await releaseOutdatedLabelQuarantines(env, store, { sessions: hereSessions, check: async (labels, key) => publishLabelsOne(labels, key, { known: new Map(), desks: new Map(), secret: (checkSecret ??= await readMachineSecret(env)) }).bytes !== undefined })
  if (restored.length > 0 || refusedReleased.facts.length + refusedReleased.labels.length + outdatedReleased.length > 0) {
    candidates = await pendingFiles(env, store, { publishedBytesFor: () => LIST_ALL, includeQuarantined: true, onNewerFormat: listed, proofs })
    labelCandidates = await pendingLabels(env, store, { publishedBytesFor: () => LIST_ALL, onNewerFormat: listed, proofs })
    delivered = await readDelivered(env, store)
  }
  // Kept copies still waiting (their session routes elsewhere) are what finds an away session's files in the store when its records are lost.
  const keptCandidates = [
    ...(await pendingFiles(env, store, { publishedBytesFor: () => LIST_ALL, includeQuarantined: true, kept: true })),
    ...(await pendingLabels(env, store, { publishedBytesFor: () => LIST_ALL, kept: true })),
  ]
  // A session whose receipt records a newer binding version was derived by a newer Desk, which publishes it.
  for (const name of Object.keys(receipts)) if (receipts[name]?.binding_version > BINDING_VERSION && candidates.some((item) => item.name === name)) newer.add(name)
  progress.newerFormat = newer.size
  const placeOf = (name) => places.get(sessionOfName(name))
  // A session whose facts are quarantined is held: frozen while it routes elsewhere, neither deleted nor published.
  const heldSessions = new Set([...delivered.quarantined].filter((name) => !LABELS_KEY.test(name)).map(sessionOfName))

  // Where a delivered file went, from its record: trusted when it has the right shape and, if the record carries the blob, that blob is the one delivered.
  const recordedPath = (name) => {
    const item = delivered.paths[name]
    const labels = LABELS_KEY.exec(name)
    const where = typeof item === "string" ? item : item?.path
    const valid = (labels === null ? isFactsPath(where) : labelsPathParts(where)?.session === labels[2]) && (typeof item === "string" || item?.blob === delivered.blobs[name])
    return valid ? where : undefined
  }
  // A delivered label of a session that is here is withdrawn like one of an away session when the session's facts, read from this store's outbox,
  // certainly no longer bind its job (`label-binding.js`); a doubt is never withdrawn. Every flush looks, so a label an older Desk left behind goes too.
  const unbound = new Set()
  for (const name of Object.keys(delivered.blobs)) {
    if (LABELS_KEY.test(name) && placeOf(name) === "here" && !heldSessions.has(sessionOfName(name)) && (await labelBinding(env, store, name)) === "unbound") unbound.add(name)
  }
  const withdrawn = (name) => withdrawnPlace(placeOf(name)) || unbound.has(name)
  // A delivered file of an away session whose record names no trusted path is found by publishing it again: an older Desk's record, trusted only when the blob matches.
  const needsPath = new Set(Object.keys(delivered.blobs).filter((name) => withdrawn(name) && !heldSessions.has(sessionOfName(name)) && recordedPath(name) === undefined))
  const here = (name) => placeOf(name) === "here" && !(receipts[name]?.binding_version > BINDING_VERSION)

  // `pendingFiles` already quarantined every file that does not parse, and `pendingLabels` lists only labels that parse.
  const parse = ({ localBytes }) => JSON.parse(localBytes.toString("utf8"))
  const parsed = candidates.filter(({ name }) => here(name)).map((item) => ({ name: item.name, held: item.quarantine, local: parse(item) }))
  const parsedLabels = labelCandidates.filter(({ name }) => here(name)).map((item) => ({ key: item.name, local: parse(item) }))
  const desks = await deskRepositories([...markers, ...(await listProofMarkers(env))], { deadline, now, receipts, readRemote })
  // What a file needs resolved: the repositories it references, its desk remote, and the store when it names a plugin.
  const reposOf = ({ name, local }) => [
    ...referencedRepos(local),
    ...(list(local?.plugins).length > 0 ? [store] : []),
    ...(desks.get(name) ? [desks.get(name)] : []),
  ]
  const labelsReposOf = ({ local }) => factsNamesOf(local?.session).map((name) => desks.get(name)).filter((repo) => typeof repo === "string")
  const ordinary = parsed.filter(({ held }) => held === null)
  const askedAfter = nowIso()
  const known = await resolveVisibility(env, client, account, [...ordinary.flatMap(reposOf), ...parsedLabels.flatMap(labelsReposOf)], nowIso)
  // A held file is a retry, never a reason to stop for a repository it cannot resolve: its repositories resolve one file at a time, and a file whose repositories cannot all be resolved keeps its record and waits for a later flush.
  // A file whose repositories are all known already needs no lookup, and no state-root check, so an unchanged held file costs nothing.
  // Only an `unexpected` answer is swallowed; a deadline, an offline network, a rate limit or a failed sign-in still ends the flush.
  const unresolved = new Set()
  for (const item of parsed) {
    if (item.held === null) continue
    const wanted = reposOf(item)
    if (wanted.every((repo) => known.has(repo.toLowerCase()))) continue
    try {
      for (const [repo, visibility] of await resolveVisibility(env, client, account, wanted, nowIso)) known.set(repo, visibility)
    } catch (error) {
      if (error.code !== "unexpected") throw error
      unresolved.add(item.name)
    }
  }
  // A session goes out in its plain form only on a private or internal answer asked in this flush: a desk's kept answer that was not asked since
  // this flush began is asked again, once per desk, whatever its age. A public or unknown answer already withholds and is never asked about. A desk
  // whose question fails publishes nothing this flush: its sessions stay pending (never published protected and marked), and the count is recorded.
  const deskRepos = [...new Set([...parsed.map(({ name }) => desks.get(name)), ...parsedLabels.flatMap(labelsReposOf)].filter((repo) => typeof repo === "string").map((repo) => repo.toLowerCase()))]
  const dated = await readVisibilityCache(env, { now: nowIso })
  // A desk whose fresh answer failed stays unknown for the rest of this flush, whatever the cache still holds.
  const distrusted = new Set()
  for (const repo of deskRepos.filter((repo) => deskTimingKept(known.get(repo)) && !(dated[repo]?.checked_at >= askedAfter))) {
    try {
      known.set(repo, (await resolveVisibility(env, client, account, [repo], nowIso, new Set([repo]))).get(repo))
    } catch (error) {
      // Out of time is not "could not ask": the flush ends here as `deadline`, and the last recorded count of sessions waiting for an answer stays as it was, so a flush that never got to ask cannot rewrite it.
      if (error instanceof Stop && error.code === "deadline") throw error
      // Whatever else stopped the question (offline, a refusal), this desk is not known private now; the flush's own deadline check ends it later.
      known.set(repo, "unknown")
      distrusted.add(repo)
    }
  }
  const desksOfSession = (names) => names.map((name) => desks.get(name)).filter((repo) => typeof repo === "string").map((repo) => repo.toLowerCase())
  const deferredName = (name) => desksOfSession([name]).some((repo) => distrusted.has(repo))
  const deferredLabels = (local) => desksOfSession(factsNamesOf(local?.session)).some((repo) => distrusted.has(repo))
  const deferred = new Set(parsed.filter(({ name }) => deferredName(name)).map(({ name }) => name))
  progress.visibilityUnasked = new Set([...deferred].map(sessionOfName)).size
  // Held back for a visibility answer is not delivered: finalize must see these names as still waiting (`flushDetailed`).
  progress.deferred = new Set(deferred)
  // A session published under a desk not known private is marked, so it is never published under a later, more open reading once its marker is gone.
  const unprotected = parsed.filter(({ name }) => !deferred.has(name) && receipts[name]?.desk_unprotected !== true && typeof desks.get(name) === "string" && !deskTimingKept(deskVisibilityOf(desks.get(name), known))).map(({ name }) => name)
  if (unprotected.length > 0) await recordDeskUnprotected(env, unprotected)
  const secret = await readMachineSecret(env)
  // One clock reading for every file, so the same file publishes the same bytes throughout this delivery.
  const nowMs = now()
  // Where this Desk would publish the outbox files `names` of away sessions now, as `{ path, sha }` by name: used only to find this machine's
  // files in the store, never sent and never quarantined.
  const republish = async (names) => {
    const facts = [...candidates, ...keptCandidates, ...unrecordedProof].filter(({ name, quarantine: held }) => names.has(name) && held === null && !name.startsWith("labels/")).map((item) => ({ name: item.name, local: parse(item) }))
    const labels = [...labelCandidates, ...keptCandidates, ...unrecordedProof].filter(({ name }) => names.has(name) && name.startsWith("labels/")).map((item) => ({ key: item.name, local: parse(item) }))
    for (const [repo, visibility] of await resolveVisibility(env, client, account, [...facts.flatMap(reposOf), ...labels.flatMap(labelsReposOf)], nowIso)) if (!distrusted.has(repo)) known.set(repo, visibility)
    const found = new Map()
    for (const { name, local } of facts) {
      const out = publishOne(local, name, { transform, known, desk: desks.get(name), store, secret, nowMs })
      if (out.bytes) found.set(name, { path: `facts/${out.file}`, sha: gitBlobSha(out.bytes) })
    }
    for (const { key, local } of labels) {
      const out = publishLabelsOne(local, key, { known, desks, secret })
      if (out.bytes) found.set(key, { path: out.path, sha: gitBlobSha(out.bytes) })
    }
    return found
  }
  const republished = await republish(needsPath)

  const bytesByName = new Map()
  const publishedFile = new Map()
  const released = []
  for (const { name, held, local } of parsed) {
    if (deferred.has(name)) continue
    const out = publishOne(local, name, { transform, known, desk: desks.get(name), store, secret, nowMs })
    if (out.file) publishedFile.set(name, out.file)
    if (held !== null) {
      if (unresolved.has(name)) continue
      // A quarantined file goes again only when what it publishes now differs from what the store refused; otherwise its record stays as it is.
      if (!out.bytes || gitBlobSha(out.bytes) === held.blob) continue
      released.push(name)
      bytesByName.set(name, out.bytes)
    } else if (out.bytes) bytesByName.set(name, out.bytes)
    else await quarantine(env, store, name, out.reason)
  }
  // One release for every file that goes again: the quarantine folders are listed once, not once per file.
  const releasedLabels = released.length > 0 && (await releaseQuarantined(env, store, released)).labels.length > 0
  const labelsByKey = new Map()
  const publishLabels = async (items) => {
    for (const { key, local } of items) {
      if (deferredLabels(local)) {
        progress.deferred.add(key)
        continue
      }
      const out = publishLabelsOne(local, key, { known, desks, secret })
      if (out.bytes) labelsByKey.set(key, out)
      else await quarantine(env, store, key, out.reason)
    }
  }
  await publishLabels(parsedLabels)
  // Labels held back behind facts released above are ordinary candidates now; their facts' repositories were resolved with the facts.
  if (releasedLabels) {
    const seen = new Set(labelsByKey.keys())
    const again = (await pendingLabels(env, store, { publishedBytesFor: () => LIST_ALL, proofs })).filter(({ name }) => !seen.has(name) && here(name))
    await publishLabels(again.map((item) => ({ key: item.name, local: parse(item) })))
  }
  const localByName = new Map(parsed.map((entry) => [entry.name, entry.local]))
  const contextPermissions = new Map()
  const contextEntries = [...bytesByName].flatMap(([name, bytes]) => {
    const local = localByName.get(name)
    const marker = markerByName.get(name)
    const deskRoot = marker?.desk_root ?? deskRootOf(receipts, [name])
    if (!local || typeof deskRoot !== "string") return []
    if (!contextPermissions.has(deskRoot)) contextPermissions.set(deskRoot, contextPermission(deskRoot, store))
    if (contextPermissions.get(deskRoot) !== "allowed") return []
    const keepIdentity = deskTimingKept(deskVisibilityOf(desks.get(name), known))
    return [{
      name, facts: JSON.parse(bytes.toString("utf8")), deskRoot,
      personPrefix: marker?.person_prefix ?? "", logPath: marker?.log_path ?? null, clockOrigin: local.session.started_at,
      nativeContext: copilotContextIdentity(local),
      localJobs: local.jobs.map((job) => ({ local: job.job, published: keepIdentity ? job.job : keyedJobId(job.job, secret) })),
    }]
  })
  // Leave one two-second preparation-sized window for priority numerical delivery.
  const contextPlan = await contextSafely({ work: false, ready: [], states: [], prs: new Set() }, () => planContexts(env, {
    store, entries: contextEntries, pluginVersion: deskVersion(), now: now(), deadline: deadline - 2000, clock: now,
  }))
  if (contextPlan.deferred) {
    progress.contextHeld = "context_preparation_deferred"
    await contextSafely(null, () => recordContextError(env, store, progress.contextHeld))
  }
  // Only files with published bytes are listed, and only those of `here` sessions have them. A file without bytes is one whose record is not a regular file (its file stays where it is), a held file that stays held, or a file of a session that is not `here`.
  const factsPending = (await pendingFiles(env, store, { publishedBytesFor: (facts) => bytesByName.get(`${facts?.session?.host}-${facts?.session?.id}.json`) ?? null, proofs }))
    .map(({ name, localBytes }) => ({ name, session: FACTS_SESSION.exec(name)[1], file: publishedFile.get(name), path: `facts/${publishedFile.get(name)}`, bytes: bytesByName.get(name), sha: gitBlobSha(bytesByName.get(name)), localSha: gitBlobSha(localBytes) }))
  const labelsPending = (await pendingLabels(env, store, { publishedBytesFor: (labels) => labelsByKey.get(`labels/${labels.job}/${labels.session}.json`)?.bytes ?? null, proofs }))
    .map(({ name }) => {
      const { path: published, bytes } = labelsByKey.get(name)
      const [, job, session] = LABELS_KEY.exec(name)
      return { name, path: published, bytes, sha: gitBlobSha(bytes), labels: true, job, session }
    })
  // Labels whose facts are quarantined never go; `holdLabels` quarantines them instead. Checked again after rejections, which may quarantine facts.
  const withoutHeld = async (items) => {
    const kept = []
    for (const item of items) if (!item.labels || (await holdLabels(env, store, { job: item.job, session: item.session })) === null) kept.push(item)
    return kept
  }
  let pending = await withoutHeld([...factsPending, ...labelsPending])

  // Retraction. Every delivered or retracting file of an away session is a delete candidate, at its recorded path (or the republished one when the blob matches).
  const away = []
  for (const name of Object.keys(delivered.blobs)) {
    if (!withdrawn(name)) continue
    const where = recordedPath(name) ?? (republished.get(name)?.sha === delivered.blobs[name] ? republished.get(name).path : undefined)
    if (where !== undefined) away.push({ name, path: where, blob: delivered.blobs[name], labels: LABELS_KEY.test(name), session: sessionOfName(name), from: "delivered", unbound: unbound.has(name) })
  }
  for (const [name, item] of Object.entries(delivered.retracting)) {
    if (withdrawnPlace(placeOf(name))) away.push({ name, path: item.path, blob: item.blob, labels: LABELS_KEY.test(name), session: sessionOfName(name), from: "retracting", proofUnrecorded: item.proof_unrecorded === true })
  }
  // A retracting or retracted session that positively routes back is retracting no more: its delete leaves the intake branch below, then its
  // record or tombstone goes, and its local files publish as any undelivered file does. A retracting record with no positive route is stalled:
  // kept as it is, counted, and its delete never goes.
  const back = [...Object.keys(delivered.retracting), ...Object.keys(delivered.retracted)].filter((name) => placeOf(name) === "here")
  progress.retractionStalled = new Set(Object.keys(delivered.retracting).filter((name) => placeOf(name) === "stalled").map(sessionOfName)).size
  // Sessions an unknown route freezes, until their declaration can be read again.
  progress.routeUnknown = [...places.values()].filter((place) => place === "unknown").length
  // A held session keeps its file in the store, counted; a delete the store refused stays refused only while its file is delivered and its session away.
  progress.heldElsewhere = away.filter((item) => heldSessions.has(item.session)).length
  progress.refused = away.filter((item) => item.from === "delivered" && priorRefused.has(item.name)).map((item) => item.name)
  let retract = away.filter((item) => !heldSessions.has(item.session) && !priorRefused.has(item.name))
  // Frozen and refused names never send the flush online; only work that changes the store, or a batch that may still be open, does.
  if (pending.length === 0 && retract.length === 0 && back.length === 0 && !mayBeOpen && !capture.work && !contextPlan.work && unrecordedProof.length === 0) return { result: "nothing_pending" }
  progress.pending = pending.map((item) => item.name)

  await client.session(account)
  const infoAnswer = await client.api("GET", `repos/${store}`)
  // The account signed in and answered: whatever this flush ends with, a standing account fault is gone (`flush-health.js`).
  progress.reachedAccount = true
  if (infoAnswer.status === 404) {
    // No intake PR can be open on a store that is not there: nothing is left to settle.
    progress.intakePushed = false
    progress.intakePrs = []
    return { result: "store_missing" }
  }
  if (infoAnswer.status !== 200 || !isPlainObject(infoAnswer.json) || !BRANCH.test(infoAnswer.json.default_branch ?? "")) stop("unexpected")
  if (contextPlan.states.length > 0 && infoAnswer.json.permissions?.push !== true) {
    await contextSafely(null, () => contextPublisherUnavailable(env, store, now()))
  }
  const target = await resolveTarget(client, { store, account, info: infoAnswer.json })
  const branch = `intake/${record.intake_id}`
  const head = { ref: branch, label: `${target.owner}:${branch}` }
  // An intake PR pushed under an earlier head is closed by its number, whatever this flush pushes: the current head never finds it. Its branch
  // is left as it is (it may sit in a fork of an account this machine no longer uses); a closed PR merges nothing. One that cannot be read or
  // closed now stays recorded, and keeps the flush going online until it is.
  const leftOpen = []
  for (const pr of priorPrs.filter((pr) => pr.head !== head.label)) {
    const answer = await client.api("GET", `repos/${store}/pulls/${pr.number}`)
    if (answer.status === 404) continue
    if (answer.status !== 200) {
      leftOpen.push(pr)
      continue
    }
    if (answer.json?.state !== "open" || answer.json?.head?.label !== pr.head) continue
    if ((await client.api("PATCH", `repos/${store}/pulls/${pr.number}`, { state: "closed" })).status !== 200) leftOpen.push(pr)
  }

  const through = (await readStatus(env)).last_flush?.[store]?.rejections_through
  // A rejected file is named back to its local key by its published path.
  const labelKeys = new Map([...labelsPending, ...factsPending].map((item) => [item.path, item.name]))
  const rejections = await readRejections(env, client, { store, head, through: Number.isSafeInteger(through) ? through : 0, labelKeys, retractPaths: new Map(retract.map((item) => [item.path, item.name])), capturePath: `capture/${record.intake_id}.json`, recordedPr: capture.cap.pr })
  progress.rejectionsThrough = rejections.through
  progress.rejectionsUnmatched = rejections.unmatched
  pending = await withoutHeld(pending.filter((item) => !rejections.rejected.has(item.name)))
  progress.refused.push(...rejections.refused)
  // A refused delete leaves the file in the store: the session is delivered again.
  await returnToDelivered(env, store, retract.filter((item) => item.from === "retracting" && rejections.refused.has(item.name)))
  retract = retract.filter((item) => !rejections.refused.has(item.name))

  // Online anyway: an away session's outbox file with no record (a retraction already ended, or a record lost) is deleted too if the store holds
  // exactly what this Desk would publish for it, which only this machine's file can be.
  const recorded = new Set([...Object.keys(delivered.blobs), ...Object.keys(delivered.retracting)])
  const orphans = new Set([...candidates, ...labelCandidates, ...keptCandidates].map(({ name }) => name).filter((name) => placeOf(name) === "away" && !recorded.has(name) && !heldSessions.has(sessionOfName(name))))
  for (const [name, found] of await republish(orphans)) retract.push({ name, path: found.path, blob: found.sha, labels: LABELS_KEY.test(name), session: sessionOfName(name), from: "orphan" })
  // A proof copy with no delivery record: the store's file at its expected path is withdrawn only when it is exactly this owner's bytes, which the
  // blob this Desk would publish for the session is. Checked below, against the default branch.
  const unrecordedNames = new Set(unrecordedProof.map(({ name }) => name))
  const unrecordedExpected = await republish(unrecordedNames)
  const unrecordedItems = [...unrecordedExpected].map(([name, found]) => ({ name, path: found.path, sha: found.sha, labels: LABELS_KEY.test(name), session: sessionOfName(name) }))

  const main = await client.need("GET", `repos/${store}/branches/${target.branch}`)
  const base = { sha: requireSha(main?.commit?.sha), tree: requireSha(main?.commit?.commit?.tree?.sha) }
  // The record goes when it is due, or its pull request is still open and must keep carrying it; a refusal naming it is bookkept.
  let captureItem = null
  let captureHandled = false
  if (rejections.checkUnavailable) await saveCheckUnavailable(env, store)
  if (rejections.captureRefused !== null) await saveRefused(env, store, rejections.captureRefused)
  else if (capture.work) captureItem = capture.record
  const onMain = await treeLookup(client, store, base.tree, [...pending, ...retract, ...unrecordedItems, ...(captureItem === null ? [] : [captureItem])])
  const captureDue = capture.due || refusalOutdated(capture.cap, onMain.rules)
  if (captureItem !== null) captureItem = await prepareCaptureContext(env, { client, store, ref: base.sha, record: captureItem, fresh: captureDue, nowMs: now() })
  // Each proof copy with no delivery record. Its store file is withdrawn (an orphan delete, which is deleted only where the default branch holds
  // exactly `sha`) when it is this owner's bytes; a file at that path that is not is refused and audited, never deleted. An absent file, or one
  // already checked, settles the copy: nothing to do, and no later flush goes online for it.
  const checkedNames = []
  for (const item of unrecordedItems) {
    const current = onMain(item)
    if (current === item.sha) {
      retract.push({ name: item.name, path: item.path, blob: item.sha, labels: item.labels, session: item.session, from: "orphan", proofUnrecorded: true })
      places.set(item.session, "suppressed")
    } else if (current !== UNKNOWN) {
      checkedNames.push(item.name)
      if (current !== undefined) await appendProofAudit(env, { session: await proofSessionHash(env, item.session), state_before: "unrecorded", action: "refuse", outcome: "refused", reason: "proof, unrecorded", at: nowIso() })
    }
  }
  await settleProofChecks(env, store, [...checkedNames, ...[...unrecordedNames].filter((name) => !unrecordedExpected.has(name))])
  if (captureItem !== null) {
    // The earlier record is "pending" only while its pull request is still open.
    const hasOpen = capture.carry && (await findOpenPr(client, store, head)) !== undefined
    let verdict = judge(captureItem, onMain(captureItem), { pending: hasOpen })
    let send = false
    captureHandled = verdict === "settled" || verdict === "forget"
    if (verdict === "settled") await saveSettled(env, store, captureItem)
    else if (verdict === "forget") await saveForgotten(env, store)
    else if ((!captureDue && !hasOpen) || refusalStands(capture.cap, captureItem, onMain.rules)) verdict = "waits"
    else if (await storeAcceptsCapture(client, store, target.branch)) send = true
    else await saveNotReady(env, store)
    if (!send) captureItem = null
  }
  // This push rebuilds the branch without the record, which the open pull request carried. If the default branch holds it, it was delivered (its pull
  // request merged first). If not, it was not delivered: it is recorded as dropped and due again, never left to look sent for 20 hours.
  if (captureItem === null && !captureHandled && rejections.captureRefused === null && Number.isSafeInteger(capture.cap.pr)) {
    const sentItem = sentRecord(capture.cap, `capture/${record.intake_id}.json`)
    const sentOnMain = sentItem === null ? false : (await treeLookup(client, store, base.tree, [{ ...sentItem, capture: true }]))({ ...sentItem, capture: true }) === sentItem.sha
    if (sentOnMain) await saveSettled(env, store, sentItem)
    else await saveDropped(env, store, now(), { confirmed: sentItem !== null })
  }
  const extras = captureItem === null ? [] : [captureItem]
  let contextAccountingFailed = false
  for (const refusal of rejections.contextRefusals) {
    const saved = await contextSafely(false, async () => {
      await saveContextRefused(env, store, { ...contextPlan, refusedPrs: new Set([refusal.pr]) }, refusal.code)
      return true
    })
    if (!saved) {
      contextAccountingFailed = true
      progress.rejectionsThrough = Number.isSafeInteger(through) ? through : 0
    }
  }
  const pendingContextPr = !contextAccountingFailed && (contextPlan.work || mayBeOpen) && (contextEntries.length > 0 || contextPlan.states.length > 0)
    ? await contextSafely(null, () => findOpenPr(client, store, head)) : null
  const contextItems = contextAccountingFailed ? [] : await contextSafely([], () => prepareContextPublication(env, {
    store, plan: contextPlan, client, ref: base.sha, direct: deliveryRoute(account, infoAnswer.json) === "direct", now: now(),
    pendingPr: pendingContextPr?.number ?? null, entries: contextEntries, facts: onMain.facts, permissions: infoAnswer.json.permissions, rules: onMain.rules,
    readMain: async () => {
      const listing = newListing()
      return { blobs: await contextOnBranch((sha) => readTree(client, store, requireSha(sha), listing), base.tree), unknown: listing.truncated }
    },
  }))
  const remaining = []
  for (const item of pending) {
    if (onMain(item) === item.sha) await markDelivered(env, store, { name: item.name, publishedBlobSha: item.sha, publishedPath: item.path, localSha: item.localSha })
    else remaining.push(item)
  }
  // A delete goes only where the store's default branch holds exactly the blob this machine delivered. Anything else there, or nothing (the delete
  // merged, or someone else removed it), ends the retraction: the record becomes a tombstone and the local files stay. A listing too large to show the path proves nothing either way.
  const deletes = []
  const ended = []
  for (const item of retract) {
    const current = onMain(item)
    if (current === item.blob) deletes.push({ ...item, retract: true, bytes: Buffer.alloc(0) })
    else if (current !== UNKNOWN && item.from !== "orphan") ended.push(item)
  }
  // A tombstone keeps the session away from this store once the delete is done, so losing `status.json` never publishes it again.
  await finishRetracting(env, store, ended.filter((item) => !item.unbound))
  for (const item of ended) if (proofs.has(item.session)) await auditWithdrawal(env, item.session, "retracting", "withdrawn", item.proofUnrecorded ? "proof, unrecorded" : "proof")
  await keepRetractedCopies(env, store, ended.filter((item) => !item.unbound).map((item) => item.session))
  // A withdrawn label's session is still here: only that label is held back, and its session's other files stay where they are.
  await withdrawLabels(env, store, ended.filter((item) => item.unbound).map((item) => item.name))
  progress.pending = remaining.map((item) => item.name)

  // The intake branch is always rebuilt from the change set this flush computed, so it never carries a delete or a file the current state does not want.
  // The retracting records of sessions that routed back go only once that is done, so a crash in between leaves the record, never a stale delete.
  const settle = async (result) => {
    await dropRetracting(env, store, back)
    return result
  }
  // Facts go first. Labels go only with their session's facts, on the default branch or in the same batch: the store's gate refuses labels without facts, and that refusal would quarantine every file of the PR.
  // The record is one more changed path, and the store's gate refuses more than 500: it takes its place inside the limit, and never displaces facts in a batch below it.
  const takenAll = takeBatch([...deletes, ...remaining], { maxFiles: maxFiles - extras.length, maxBytes: maxBytes - extras.reduce((sum, item) => sum + item.bytes.length, 0) })
  const takenDeletes = takenAll.filter((item) => item.retract)
  const taken = takenAll.filter((item) => !item.retract)
  const factsReady = new Set([...onMain.facts.keys(), ...pending.filter((item) => !item.labels && onMain.facts.has(item.file)).map((item) => item.name), ...taken.filter((item) => !item.labels).map((item) => item.name)])
  const publishing = taken.filter((item) => !item.labels || factsNamesOf(item.session).some((name) => factsReady.has(name)))
  const ordinaryBatch = [...takenDeletes, ...publishing, ...extras]
  const contextBytes = Math.max(0, maxBytes - ordinaryBatch.reduce((sum, item) => sum + item.bytes.length, 0))
  const contextBatch = takeBatch(contextItems.filter((item) => item.bytes.length <= contextBytes && (item.retract || item.source_files.every((source) =>
    onMain.facts.get(source.published) === source.sha || publishing.some((fact) => !fact.labels && fact.file === source.published && fact.sha === source.sha)))), {
    maxFiles: Math.max(0, maxFiles - ordinaryBatch.length),
    maxBytes: contextBytes,
  })
  const batch = [...ordinaryBatch, ...contextBatch]
  if (batch.length === 0) {
    // Nothing to change: an open intake PR of this machine is closed and its branch reset, whatever it carried.
    const open = await findOpenPr(client, store, head)
    if (open !== undefined) {
      await client.need("PATCH", `repos/${store}/pulls/${open.number}`, { state: "closed" })
      const ref = await client.api("GET", `repos/${target.repo}/git/ref/heads/${branch}`)
      if (ref.status === 200) await client.need("PATCH", `repos/${target.repo}/git/refs/heads/${branch}`, { sha: base.sha, force: true })
    }
    progress.intakePushed = leftOpen.length > 0
    progress.intakePrs = leftOpen
    return settle({ result: "nothing_pending" })
  }
  let pr
  try {
    await pushBatch(client, { target, branch, base, batch })
    progress.intakePushed = true
    pr = await openPr(client, { store, head, base: target.branch, count: publishing.length + extras.length + contextBatch.filter((item) => !item.retract).length, retracted: takenDeletes.length + contextBatch.filter((item) => item.retract).length })
  } catch (error) {
    // The push may have landed before the call failed, so the outcome is uncertain. Nothing is recorded as withdrawn; the next flush reads the
    // store's default branch before it decides anything again.
    for (const item of takenDeletes) if (item.proofUnrecorded === true) await auditWithdrawal(env, item.session, "unrecorded", "uncertain", "proof, unrecorded")
    throw error
  }
  progress.intakePrs = [...leftOpen, { number: pr.number, head: head.label }]
  if (captureItem !== null) await saveSent(env, store, { bytes: captureItem.bytes, rules: onMain.rules, fresh: captureDue }, pr.number, now())
  if (contextBatch.length > 0) await contextSafely(null, () => saveContextSent(env, store, contextBatch, pr.number))
  // The deletes are pushed: those sessions are retracting now, and no longer delivered.
  await markRetracting(env, store, takenDeletes.filter((item) => item.from !== "retracting" && !item.unbound))
  for (const item of takenDeletes) if (proofs.has(item.session) && item.from !== "retracting") await auditWithdrawal(env, item.session, item.proofUnrecorded ? "unrecorded" : "published", "pushed", item.proofUnrecorded ? "proof, unrecorded" : "proof")
  await keepRetractedCopies(env, store, takenDeletes.filter((item) => !item.unbound).map((item) => item.session))
  // A stale refusal is not a delivery failure, but it is not a plain delivery either: say so, with how many stale PRs this flush read.
  if (rejections.stale > 0) return settle({ result: "intake_stale_retried", pr, stale_retries: rejections.stale })
  return settle({ result: "delivered_pr_open", pr })
}

/** The flush with what finalize needs: the names still waiting for delivery after it. */
async function flushDetailed(env, { store, runner = ghRunner(), deadlineMs = DEFAULT_DEADLINE_MS, now = Date.now, transform = toPublished, maxFiles = MAX_FILES, maxBytes = MAX_BYTES, anonymousLookup = anonymousGithub(), planContexts = planContextPublication, readRemote = readDeskRemote }) {
  const deadline = now() + deadlineMs
  if (!isRepo(store)) return { result: "unexpected", pending: null }
  try {
    // A machine without factory state has decided nothing; flushing must not create the state that turns on finalize requests.
    if (await factoryStateRoot(env, { create: false }) === null) return { result: "not_opted_in", pending: null }
  } catch {
    // An unsafe state folder: nothing is sent.
    return { result: "unexpected", pending: null }
  }
  const progress = { pending: null, rejectionsThrough: null, rejectionsUnmatched: 0, refused: null, heldElsewhere: null, routeUnknown: null, retractionStalled: null, newerFormat: null, visibilityUnasked: null, intakePushed: null, intakePrs: null, deferred: null }
  let outcome
  try {
    const client = createClient({ runner, deadline, now, anonymousLookup })
    outcome = await deliver(env, { store, client, now, deadline, transform, maxFiles, maxBytes, progress, planContexts, readRemote })
  } catch (error) {
    outcome = { result: error instanceof Stop ? error.code : "unexpected" }
  }
  // Rejected files with no local key are counted, never quarantined.
  if (progress.rejectionsUnmatched > 0) outcome = { ...outcome, rejections_unmatched: progress.rejectionsUnmatched }
  if (progress.contextHeld) outcome = { ...outcome, context_held: progress.contextHeld }
  try {
    const before = (await readStatus(env)).last_flush?.[store]
    const previous = before?.rejections_through
    const heldElsewhere = progress.heldElsewhere ?? before?.held_elsewhere
    const routeUnknown = progress.routeUnknown ?? before?.route_unknown
    const retractionStalled = progress.retractionStalled ?? before?.retraction_stalled
    const newerFormat = progress.newerFormat ?? before?.newer_format
    // Sessions held back for want of a fresh visibility answer, and since when this has gone on without a flush that could ask.
    const unasked = progress.visibilityUnasked ?? before?.visibility_unasked
    const unaskedSince = progress.visibilityUnasked === null ? before?.visibility_unasked_since : progress.visibilityUnasked > 0 ? before?.visibility_unasked_since ?? new Date(now()).toISOString() : undefined
    const refused = progress.refused ?? list(before?.refused_retractions)
    // Only a flush that pushed sets it, and only one that found nothing to change, and no PR left open, clears it. A store with no entry
    // (`status.json` lost or reset) on a machine that delivered there before may have a PR open too: until a flush reaches the store and
    // settles it, the entry keeps it as pushed, so a flush that ends early (offline, a deadline, no consent) never forgets to look.
    const intakePushed = progress.intakePushed ?? (before?.intake_pushed === true || (!isPlainObject(before) && deliveredBefore(await readDelivered(env, store))))
    const intakePrs = progress.intakePrs ?? list(before?.intake_prs)
    const through = progress.rejectionsThrough ?? (Number.isSafeInteger(previous) ? previous : null)
    const accountFault = carriedAccountFault(outcome.result, before, { reachedAccount: progress.reachedAccount === true })
    await writeStatus(env, {
      last_flush: {
        [store]: {
          at: new Date(now()).toISOString(),
          result: outcome.result,
          ...(outcome.pr ? { pr: outcome.pr.number } : {}),
          ...(outcome.stale_retries ? { stale_retries: outcome.stale_retries } : {}),
          ...(outcome.rejections_unmatched ? { rejections_unmatched: outcome.rejections_unmatched } : {}),
          ...(outcome.context_held ? { context_held: outcome.context_held } : {}),
          ...(through !== null ? { rejections_through: through } : {}),
          ...(Number.isSafeInteger(heldElsewhere) && heldElsewhere > 0 ? { held_elsewhere: heldElsewhere } : {}),
          ...(Number.isSafeInteger(routeUnknown) && routeUnknown > 0 ? { route_unknown: routeUnknown } : {}),
          ...(Number.isSafeInteger(retractionStalled) && retractionStalled > 0 ? { retraction_stalled: retractionStalled } : {}),
          ...(Number.isSafeInteger(newerFormat) && newerFormat > 0 ? { newer_format: newerFormat } : {}),
          ...(Number.isSafeInteger(unasked) && unasked > 0 ? { visibility_unasked: unasked, ...(typeof unaskedSince === "string" ? { visibility_unasked_since: unaskedSince } : {}) } : {}),
          ...(refused.length > 0 ? { retractions_refused: refused.length, refused_retractions: refused } : {}),
          ...(intakePushed ? { intake_pushed: true } : {}),
          ...(intakePrs.length > 0 ? { intake_prs: intakePrs } : {}),
          ...(accountFault !== null ? { account_fault: accountFault } : {}),
        },
      },
    })
  } catch {
    // A status that cannot be written never changes the result.
  }
  const waiting = outcome.result === "nothing_pending" ? [] : DELIVERED_OPEN.has(outcome.result) ? progress.pending : null
  // A job held only for a visibility answer has nothing in `pending` (it has no published bytes), yet it is not delivered: it counts as waiting.
  const pending = waiting === null || progress.deferred === null ? waiting : [...new Set([...waiting, ...progress.deferred])]
  return { ...outcome, pending }
}

/**
 * `flush(env, { store, runner, deadlineMs = 120000 }) -> { result, pr?,
 * stale_retries? }`, `result` one of `FLUSH_CODES`, `pr` `{ number, url }`
 * with `delivered_pr_open` and `intake_stale_retried`, which also gives how
 * many stale-refused intake PRs this flush read before opening a new one. Any result may also carry `rejections_unmatched`, the number of rejected files with no local key, which are counted and never quarantined. Also takes `now` (a millisecond clock), `transform`
 * (the publishing transform), the batch caps `maxFiles`/`maxBytes`, and `anonymousLookup` (`anonymousGithub()`
 * by default; a fake in tests) for the unauthenticated repository retry.
 */
export async function flush(env, options = {}) {
  const { pending, ...result } = await flushDetailed(env, options)
  return result
}

// ---------------------------------------------------------------------------
// Start-time delivery.
// ---------------------------------------------------------------------------

/**
 * One sweep, then, for every store with `contribute: true`, a flush and a
 * refresh of its open andon issues (`andon-watch.js`), within one deadline.
 * Resolves `{ swept, stores, andon }` with each store's results. Never
 * throws.
 */
export async function flushConsented(env, { runner = ghRunner(), deadlineMs = DEFAULT_DEADLINE_MS, now = Date.now, sweep = sweepMarkers, flush: flushStore = flush, andon: watch = refreshAndon } = {}) {
  const deadline = now() + deadlineMs
  try {
    if (await factoryStateRoot(env, { create: false }) === null) return { stores: {} }
    const consent = await readConsent(env)
    const stores = Object.keys(consent.stores).filter((store) => consent.stores[store]?.contribute === true).sort()
    if (stores.length === 0) return { stores: {} }
    let swept = null
    try {
      swept = await sweep(env)
    } catch {
      // A failed sweep leaves markers for the next start; delivery still runs.
    }
    const results = {}
    const andon = {}
    for (const store of stores) {
      const remaining = deadline - now()
      if (remaining <= 0) {
        results[store] = { result: "deadline" }
        continue
      }
      try {
        results[store] = await flushStore(env, { store, runner, deadlineMs: remaining, now })
      } catch {
        results[store] = { result: "unexpected" }
      }
      if (deadline - now() <= 0) {
        andon[store] = { result: "deadline" }
        continue
      }
      try {
        andon[store] = await watch(env, { store, runner, now })
      } catch {
        andon[store] = { result: "unexpected" }
      }
    }
    return { swept, stores: results, andon }
  } catch {
    return { stores: {} }
  }
}

// ---------------------------------------------------------------------------
// Finalize.
// ---------------------------------------------------------------------------

async function outboxHas(root, store, name) {
  try {
    const stat = await fsp.lstat(path.join(root, "outbox", store.replace("/", "__"), name))
    return stat.isFile()
  } catch {
    return false
  }
}

const jobFiles = (index, job) => (Array.isArray(index[job]) ? index[job].filter((name) => typeof name === "string") : [])

async function logIsQuiet(marker, quietMs) {
  try {
    return Date.now() - (await fsp.stat(marker.log_path)).mtimeMs >= quietMs
  } catch {
    return true
  }
}

/**
 * `finalize(env, { job, runner }) -> { result: "cleared" | "retained" |
 * "expired" | "invalid", flushes? }`. See the header. Also takes
 * `deadlineMs`, `quietMs` (5000), `maxQuietWaitMs`, `now`, `derive`,
 * `anonymousLookup` (`anonymousGithub()` by default; a fake in tests, passed
 * through to each flush's unauthenticated repository retry) and `flush` for
 * tests.
 */
export async function finalize(env, {
  job, runner = ghRunner(), deadlineMs = DEFAULT_DEADLINE_MS, quietMs = FINALIZE_QUIET_MS, maxQuietWaitMs = 60000, now = Date.now, derive = deriveFile, anonymousLookup = anonymousGithub(), flush: flushStore = flushDetailed,
} = {}) {
  if (typeof job !== "string" || !PATTERNS.jobId.test(job)) return { result: "invalid" }
  const root = await factoryStateRoot(env, { create: false })
  if (root === null) return { result: "retained", reason: "no_state" }
  const deadline = now() + deadlineMs
  const request = (await listFinalizeRequests(env)).find((entry) => entry?.job === job) ?? null
  const requestedAt = typeof request?.requested_at === "string" && PATTERNS.timestamp.test(request.requested_at) ? request.requested_at : null
  if (requestedAt !== null && now() - Date.parse(requestedAt) > FINALIZE_TTL_MS) {
    await clearFinalize(env, job)
    return { result: "expired" }
  }

  // Re-derive the job's sessions and anything that ran since the request.
  const indexed = new Set(jobFiles(await readJobsIndex(env), job))
  let settled = true
  for (const marker of await listMarkers(env)) {
    const name = `${marker.host}-${marker.session_id}.json`
    if (!indexed.has(name) && !(requestedAt !== null && marker.updated_at >= requestedAt)) continue
    const { result } = await derive(env, path.join(root, "markers", name), { quietMs, maxWaitMs: Math.max(0, Math.min(maxQuietWaitMs, deadline - now())) })
    if (result === "source_unreadable" || (result === "skipped" && !(await logIsQuiet(marker, quietMs)))) settled = false
  }

  // Every store holding one of the job's files, from the derivation receipts.
  const names = jobFiles(await readJobsIndex(env), job)
  const receipts = (await readStatus(env)).derivations ?? {}
  const byStore = new Map()
  for (const name of names) {
    const store = receipts[name]?.store
    if (!isRepo(store) || !(await outboxHas(root, store, name))) continue
    byStore.set(store, [...(byStore.get(store) ?? []), name])
  }

  const flushes = {}
  let delivered = settled
  for (const store of [...byStore.keys()].sort()) {
    const files = byStore.get(store)
    const remaining = deadline - now()
    const outcome = remaining <= 0 ? { result: "deadline", pending: null } : await flushStore(env, { store, runner, deadlineMs: remaining, now, anonymousLookup })
    flushes[store] = outcome.result
    const done = (outcome.result === "nothing_pending" || DELIVERED_OPEN.has(outcome.result)) && Array.isArray(outcome.pending)
      && files.every((name) => !outcome.pending.includes(name))
    if (!done) delivered = false
  }

  if (!delivered) return { result: "retained", flushes }
  await clearFinalize(env, job)
  return { result: "cleared", flushes }
}

// ---------------------------------------------------------------------------
// Choosing the account.
// ---------------------------------------------------------------------------

/** Every result `chooseAccount` can return. */
export const ACCOUNT_RESULTS = Object.freeze(["account_found", "account_unverified", "no_account_found", "signed_out", "no_account_can_deliver", "gh_missing", "gh_too_old", "rate_limited", "access_denied", "offline", "deadline", "unexpected"])

// gh can print these even when it could not get a token to send.
const AUTH_UNCERTAIN = /HTTP 401\b|bad credentials|requires authentication|token[^.\n]{0,40}(?:invalid|expired|revoked)|no longer valid|failed to log in/iu
const STATUS_ACCOUNT = /(Logged in|Failed to log in) to github\.com account ([A-Za-z0-9][A-Za-z0-9_-]{0,38})(?=\s|$)/u

// gh repeats logins in both account headings and suggested commands. Neither is a diagnostic.
function statusDiagnostics(text) {
  return text.split(/\r?\n/u).filter((line) => !/^\s*(?:-\s*)?(?:To .+run:\s*gh auth |Active account:|Git operations protocol:|Token(?: scopes)?:)/iu.test(line))
    .map((line) => line.replace(STATUS_ACCOUNT, "$1")).join("\n")
}

export function ghReportedAuthFailure(status) {
  return AUTH_UNCERTAIN.test(statusDiagnostics(`${status.stdout ?? ""}\n${status.stderr ?? ""}`))
}

/** Only a completed, unambiguous status check can establish that gh is signed out. */
export function ghStatusProblem(status) {
  if (status.spawnError === "ENOENT" || status.code === 127) return "gh_missing"
  if (status.timedOut) return "deadline"
  if (status.spawnError || status.code === null) return "unexpected"
  const text = `${status.stdout ?? ""}\n${status.stderr ?? ""}`
  const diagnostics = statusDiagnostics(text)
  if (status.code !== 0) {
    if (/rate limit|\bHTTP 429\b|secondary rate|abuse detection/iu.test(diagnostics)) return "rate_limited"
    if (/\bHTTP 403\b/iu.test(diagnostics)) return "access_denied"
    if (/timed? ?out|timeout|dial tcp|no such host|connection (?:refused|reset)|ECONN|ENOTFOUND|EAI_AGAIN|\b(?:network|TLS|EOF)\b|temporary failure|unreachable|HTTP 5\d\d/iu.test(diagnostics)) return "offline"
  }
  if (AUTH_UNCERTAIN.test(diagnostics)) return "account_unverified"
  if (/^You are not logged into (?:any GitHub hosts|github\.com)\.?(?:\s+To log in, run:\s*gh auth login(?: (?:-h|--hostname) github\.com)?)?$/iu.test(text.trim())) return "signed_out"
  return status.code === 0 ? null : "account_unverified"
}

export function tokenRefusalEvidence(accounts = []) {
  const refused = accounts.filter(({ reason }) => reason === "token_refused").map(({ account }) => account)
  return refused.length ? `GitHub refused the token for ${refused.join(", ")} (HTTP 401). ` : ""
}

/** The github.com logins in `gh auth status` output, the active one first. */
export function signedInAccounts(text) {
  return statusAccounts(text).filter((entry) => !entry.failed).map((entry) => entry.login)
}

// A failed account is evidence of a gap in the check, never an identity to act as.
function statusAccounts(text) {
  const accounts = new Map()
  let current = null
  for (const line of String(text).split("\n")) {
    const login = STATUS_ACCOUNT.exec(line)
    if (login) {
      const key = login[2].toLowerCase()
      current = accounts.get(key) ?? { login: login[2], active: false, failed: false }
      if (login[1] === "Failed to log in") current.failed = true
      accounts.set(key, current)
      continue
    }
    if (/^\S/u.test(line)) current = null
    else if (current !== null && /Active account:\s*true/u.test(line)) current.active = true
  }
  return [...accounts.values()].sort((a, b) => Number(b.active) - Number(a.active))
}

/**
 * `chooseAccount({ store, runner, deadlineMs })`: the signed-in github.com account that can open intake pull requests
 * on `store`, never assumed from gh's active account. Each account signed in to gh is asked for `GET /repos/{store}`
 * with its own token; one with push permission is preferred, then one that can fork, the active account first among
 * equals. Returns `{ result: "account_found", account, route, accounts }`, or `{ result: "no_account_can_deliver",
 * accounts }` where each account carries its `route` or the reason it cannot deliver (`store_not_visible`,
 * `forking_disabled`, `managed_account`). If a sign-in or token check failed (`auth_unverified`, `auth_failed`
 * or `token_refused`) and no route was found, access is `account_unverified`. An empty list (`no_account_found`)
 * is distinct from an explicit logout (`signed_out`). An interrupted search keeps the completed checks.
 * Tokens stay in memory and reach gh only as `GH_TOKEN`.
 */
export async function chooseAccount({ store, runner, deadlineMs = 60000, now = Date.now }) {
  if (!isRepo(store)) throw Object.assign(new Error("chooseAccount: Pass store as <owner>/<repo>"), { code: "flush_chooseaccount_pass_store_as_owner" })
  const deadline = now() + deadlineMs
  const accounts = []
  try {
    const status = await createClient({ runner, deadline, now }).call(["auth", "status", "--hostname", "github.com"])
    const problem = ghStatusProblem(status)
    if (problem && problem !== "account_unverified") stop(problem)
    for (const { login: account, failed } of statusAccounts(`${status.stdout ?? ""}\n${status.stderr ?? ""}`)) {
      if (failed) {
        accounts.push({ account, reason: "auth_unverified" })
        continue
      }
      const client = createClient({ runner, deadline, now })
      let tokenRead = false
      try {
        await client.session(account)
        tokenRead = true
        const answer = await client.api("GET", `repos/${store}`)
        if (answer.status === 200 && isPlainObject(answer.json)) {
          const route = deliveryRoute(account, answer.json)
          accounts.push(route === "direct" || route === "fork" ? { account, route } : { account, reason: route })
        } else if (answer.status === 403 || answer.status === 404) {
          accounts.push({ account, reason: "store_not_visible" })
        } else {
          stop("unexpected")
        }
      } catch (error) {
        if (!(error instanceof Stop) || error.code !== "auth_failed") throw error
        accounts.push({ account, reason: tokenRead ? "token_refused" : "auth_failed" })
      }
    }
    const chosen = accounts.find((entry) => entry.route === "direct") ?? accounts.find((entry) => entry.route === "fork")
    if (chosen) return { result: "account_found", account: chosen.account, route: chosen.route, accounts }
    if (accounts.length === 0 && !problem) return { result: "no_account_found", accounts }
    const unchecked = problem || accounts.some(({ reason }) => reason === "auth_failed" || reason === "auth_unverified" || reason === "token_refused")
    return { result: unchecked ? "account_unverified" : "no_account_can_deliver", accounts }
  } catch (error) {
    return { result: error instanceof Stop ? error.code : "unexpected", ...(accounts.length > 0 ? { accounts } : {}) }
  }
}
