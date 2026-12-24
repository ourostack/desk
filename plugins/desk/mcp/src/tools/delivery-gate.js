// What "delivered" means for a pull request, and the done-gate that enforces it.
//
// A merged pull request reaches users through whatever ships its repo. For some changes that is the merge itself; for others
// it is a release that comes minutes or hours later (ourostack/desk: a release run ships plugins/desk, and a failed release
// stops it for hours with nothing about the merge showing it). The repository declares which, in `.desk/delivery.json` at its
// root on the branch the pull request merged into (its base branch, because the rules say how that branch reaches its consumers; a base branch with no file falls back to the default branch's):
//
//   { "schema_version": 1, "rules": [
//       { "paths": ["plugins/desk/**"], "delivered_at": { "kind": "github_label", "name": "released" } },
//       { "paths": ["**"], "delivered_at": { "kind": "merge" } } ] }
//
// Each changed file takes the first rule whose `paths` globs match it (`**` crosses folders, `*` and `?` stay inside one; a file no rule
// matches is delivered at merge). A pull request is delivered when every rule its files matched is satisfied:
//   - `merge`: always;
//   - `github_label` (`name`): the pull request carries the label, which the repo's own CI sets when the release that carries it is published
//     (desk-release.yml puts `released` on every pull request a release carries);
// A pull request that is not merged is never delivered, whatever the rules. A repo with no policy file (and visible to the caller) defaults to `merge` and the answer says "no delivery rule declared". The policy is read from the repo, not from
// this plugin, so another repo declares its own without a Desk release.
//
// Two functions, one rule. `prDelivery` answers "is this pull request delivered" for any caller (the done-gate here, step delivery later) and
// never throws: `{ status: "delivered" | "undelivered" | "not_verified" | "not_found", ... }`. `checkDelivery` is the done-gate's use of it:
// it throws on `undelivered` and `not_found`. The rules are a poka-yoke against an honest mistake (closing a task on a merge nothing has
// shipped), not a security boundary: they read what GitHub says.
//
// Offline and unreadable: when GitHub cannot be reached, answers 403, 429 or 5xx, or the policy or its answer cannot be read, the answer is
// `not_verified` and the done-gate lets the move through and says so. A desk with no network must still be able to close a task, and a gate
// that failed closed would make that impossible for as long as GitHub is unreachable. The release workflow and the boot alert are what make an
// unreleased merge visible; this gate only closes the one door. A pull request GitHub says does not exist is refused: nothing can carry it.
// Credentials and routing: live GitHub reads go through the host's existing repository-scoped `gh api --hostname github.com <route>` route
// with the caller's environment untouched (placing `<home>/.local/bin` first on `PATH` only when an executable operator `gh` wrapper exists
// there), so a maintained repository route applies its own identity, spend ledger and controls without Desk enumerating accounts or retrying
// other credentials after a denial. When `gh` is absent (`ENOENT`), the check falls back once to direct `fetch` (with `GH_TOKEN` or
// `GITHUB_TOKEN` when set, else anonymous); when `gh` is not signed in and no env token is set, it falls back once to anonymous `fetch` for
// public repos. Any HTTP 401, 403, 404 on a hidden repo, 429, 5xx or CLI refusal stays `not_verified`. Callers that inject `fetchFn` without
// `ghApi` use `fetchFn` directly (with `GH_TOKEN`/`GITHUB_TOKEN` or an explicitly injected `ghRunner`) and never run `gh`.
// An unreadable HTTP 200 for the pull request or a page of files gets one more read of that same route. Two unreadable responses block
// closure on step evidence even when the step was previously delivered. A full third page is `not_verified`.

import { execFile } from "node:child_process"
import { accessSync, constants as fsConstants, statSync } from "node:fs"
import * as path from "node:path"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { activeLogin, ledgeredFetch, SpendHeld } from "../runtime/spend-ledger.js"
import { envValue } from "../util/env-value.js"

export const POLICY_PATH = ".desk/delivery.json"
const REQUEST_BUDGET_MS = 5000
const FILE_PAGES = 3
const PAGE_SIZE = 100
const GITHUB_PR = /^https:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/(\d+)(?:[/?#].*)?$/iu
const MERGE = Object.freeze({ kind: "merge" })
const PR_IN_TEXT = /https:\/\/(?:www\.)?github\.com\/([^/\s?#()]+)\/([^/\s?#()]+)\/pull\/(\d+)/giu

/** Every distinct GitHub pull request URL inside some text, as `{ repo, number, url }`, in order. */
export function findPullRequests(text) {
  const found = new Map()
  for (const match of text.matchAll(PR_IN_TEXT)) found.set(match[0].toLowerCase(), { repo: `${match[1]}/${match[2]}`, number: Number(match[3]), url: match[0] })
  return [...found.values()]
}

const GH_TOKEN_BUDGET_MS = 3000
const GH_API_MAX_BUFFER = 4 * 1024 * 1024
const GH_HTTP_STATUS = /\bHTTP\s+(\d{3})\b/u
const GH_NOT_LOGGED_IN = /not logged into any GitHub hosts|To get started with GitHub CLI|no oauth token/iu
const AUTH_REQUEST_URL = /https?:\/\/\S*authorization_request=\S*/giu
const ghTokens = new WeakMap()

// Asks `gh` (through `exec`, a test seam) and resolves with what it printed; rejects on any error, including the time limit.
export function makeRunGh(exec = execFile) {
  return (args) =>
    new Promise((resolve, reject) => {
      exec("gh", args, { timeout: GH_TOKEN_BUDGET_MS, maxBuffer: 65536, windowsHide: true }, (error, stdout) => (error === null ? resolve(String(stdout)) : reject(error)))
    })
}

function hasLocalGhWrapper(localBin, platform) {
  if (platform === "win32") {
    for (const name of ["gh.exe", "gh.com"]) {
      try {
        if (statSync(path.join(localBin, name)).isFile()) return true
      } catch {
        // Try next candidate.
      }
    }
    return false
  }
  const candidate = path.join(localBin, "gh")
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// Prepares the child env for repository-scoped `gh api`: leaves all host tokens and controls untouched, and puts `<home>/.local/bin` first
// on PATH/Path only when an executable operator `gh` wrapper lives there (reading `<home>` only from `env`, never real `os.homedir()`).
export function ghChildEnv(env, platform) {
  const value = (name) => {
    const found = envValue(env, name, platform)
    return typeof found === "string" && found.trim() !== "" ? found : ""
  }
  const home = value("HOME") || (platform === "win32" ? value("USERPROFILE") : "")
  if (home === "") return env
  const localBin = path.join(home, ".local", "bin")
  if (!hasLocalGhWrapper(localBin, platform)) return env
  const childEnv = { ...env }
  const pathKey = platform === "win32" ? (Object.keys(childEnv).find((key) => key.toLowerCase() === "path") ?? "Path") : "PATH"
  const delim = platform === "win32" ? ";" : ":"
  const existing = typeof childEnv[pathKey] === "string" ? childEnv[pathKey] : ""
  const norm = (entry) => {
    const trimmed = entry.replace(/[\\/]+$/u, "")
    return platform === "win32" ? trimmed.toLowerCase() : trimmed
  }
  const targetNorm = norm(localBin)
  const rest = existing.split(delim).filter((entry) => entry !== "" && norm(entry) !== targetNorm)
  childEnv[pathKey] = [localBin, ...rest].join(delim)
  return childEnv
}

const firstLine = (errText, error) =>
  (errText.split(/\r?\n/u)[0] || error.message || "gh api failed")
    .replace(AUTH_REQUEST_URL, "<redacted>")
    .trim()
    .slice(0, 160)

// Performs one read-only repository-scoped `gh api` call through the host's existing `gh` route without modifying credentials or retrying denials.
export function makeRunGhApi(exec = execFile) {
  return (route, accept, { env, budgetMs, platform }) =>
    new Promise((resolve) => {
      const args = ["api", "--hostname", "github.com", route, "-H", `Accept: ${accept}`]
      exec("gh", args, { timeout: budgetMs, maxBuffer: GH_API_MAX_BUFFER, windowsHide: true, env: ghChildEnv(env, platform) }, (error, stdout, stderr) => {
        if (error === null) return resolve({ ok: true, status: 200, body: String(stdout) })
        if (error.code === "ENOENT") return resolve({ fallback: "enoent" })
        const errText = String(stderr ?? "").trim()
        const http = GH_HTTP_STATUS.exec(errText)
        if (http !== null) return resolve({ ok: false, status: Number(http[1]), body: "" })
        if (GH_NOT_LOGGED_IN.test(errText)) return resolve({ fallback: "unauthenticated", detail: firstLine(errText, error) })
        resolve({ ok: false, status: 0, body: "", detail: firstLine(errText, error) })
      })
    })
}
const runGhApi = makeRunGhApi()

const GH_FAILURE_MEMORY_MS = 60000

// The token `gh` holds for github.com (used only when a caller injects `ghRunner` beside `fetchFn`), or undefined. Kept for the life of the
// process; a failure is remembered for a minute, and concurrent callers share the one lookup in flight. `now` is a test seam.
function ghToken(run, now) {
  const hit = ghTokens.get(run)
  if (hit !== undefined && (hit.token !== undefined || hit.pending || now() - hit.at < GH_FAILURE_MEMORY_MS)) return hit.promise
  const entry = { pending: true, token: undefined, at: now() }
  entry.promise = (async () => {
    try {
      entry.token = String(await run(["auth", "token", "--hostname", "github.com"])).trim() || undefined
    } catch {
      entry.token = undefined
    }
    entry.pending = false
    entry.at = now()
    return entry.token
  })()
  ghTokens.set(run, entry)
  return entry.promise
}

// A token `gh` handed out was refused: forget it, and treat that as a failed lookup for a minute.
function forgetGhToken(run, now) {
  ghTokens.set(run, { pending: false, token: undefined, at: now(), promise: Promise.resolve(undefined) })
}

async function send(ask, route, accept) {
  if (ask.ghApi !== undefined) {
    const answer = await ask.ghApi(route, accept, { env: ask.env, budgetMs: ask.budgetMs, platform: ask.platform })
    if (answer.fallback === "enoent") {
      ask.ghApi = undefined
    } else if (answer.fallback === "unauthenticated") {
      if (ask.token === undefined) ask.ghApi = undefined
      else return { status: 0, body: "", detail: answer.detail }
    } else {
      return answer
    }
  }
  const headers = { "User-Agent": "desk-delivery-gate", Accept: accept }
  if (ask.token !== undefined) headers.Authorization = `Bearer ${ask.token.trim()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ask.budgetMs)
  let response
  try {
    // A request with a token spends that account's quota, so it goes through the spend ledger; an anonymous one spends no account's.
    response = await (ask.token === undefined ? ask.fetchFn : ask.ledgered)(`https://api.github.com${route}`, { headers, signal: controller.signal })
    return { status: response.status, body: response.status === 200 ? await response.text() : "" }
  } catch (error) {
    if (error instanceof SpendHeld) throw error
    return { status: 0, body: "", bodyReadFailed: response?.status === 200 }
  } finally {
    clearTimeout(timer)
  }
}

// `ask.token` is the token in use; `ask.gh` is set only when it came from an injected `ghRunner`. A 401 on that token drops it and repeats
// the request once anonymously, so a revoked token cannot turn a public repo into not_verified. A token from the environment or a `gh api`
// denial is left alone.
async function github(ask, route, accept = "application/vnd.github+json") {
  const answer = await send(ask, route, accept)
  if (answer.status !== 401 || ask.gh === undefined) return answer
  forgetGhToken(ask.gh.run, ask.gh.now)
  ask.gh = undefined
  ask.token = undefined
  return send(ask, route, accept)
}

const parse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
const why = (answer) => (answer.status !== 0 ? `HTTP ${answer.status}` : answer.detail || "unreachable")
const notVerified = (reason) => ({ status: "not_verified", reason })
const hiddenReason = (repo, answer) => `${repo} is not visible to GitHub requests from here (${why(answer)}), so whether it declares delivery rules is unknown; set GH_TOKEN or sign in with gh (gh auth login) for a private repo`

async function readEvidence(ask, route, usable) {
  let answer
  for (let attempt = 0; attempt < 2; attempt += 1) {
    answer = await github(ask, route)
    if (answer.status !== 200 && !answer.bodyReadFailed) return { status: answer.status, reason: why(answer) }
    const value = parse(answer.body)
    if (usable(value)) return { value }
  }
  const bytes = Buffer.byteLength(answer.body ?? "")
  const size = answer.bodyReadFailed ? "size unknown" : `${bytes} byte${bytes === 1 ? "" : "s"}`
  return { unreadable: true, reason: `unreadable response body after one retry; last read: ${size}. Retry the delivery check later` }
}

function readFailure(subject, answer) {
  const result = notVerified(`${subject} could not be read from GitHub (${answer.reason})`)
  if (answer.unreadable) result.unreadable = true
  return result
}

function usablePull(pr) {
  if (!Array.isArray(pr?.labels)) return false
  if (pr.changed_files !== undefined && (!Number.isSafeInteger(pr.changed_files) || pr.changed_files < 0)) return false
  const time = pr.merged_at
  if (pr.merged !== undefined && pr.merged !== (time !== null)) return false
  if (time === null) return true
  if (typeof time !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(time)) return false
  // Date.parse normalizes some impossible dates, such as February 30.
  return Number.isFinite(Date.parse(time)) && new Date(time).toISOString().startsWith(time.slice(0, 19))
}

const usableFiles = (files, expected) => Array.isArray(files) && (expected === undefined || files.length === expected) && files.every((file) => typeof file?.filename === "string" && file.filename !== "")

// A glob over repo-relative paths: `**` matches across folders, `*` and `?` stay inside one folder.
function globToRegExp(glob) {
  let source = ""
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]
    if (char === "*" && glob[i + 1] === "*") {
      source += ".*"
      i += 1
    } else if (char === "*") source += "[^/]*"
    else if (char === "?") source += "[^/]"
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&")
  }
  return new RegExp(`^${source}$`, "u")
}

function usableRule(rule) {
  const at = rule?.delivered_at
  if (!Array.isArray(rule?.paths) || rule.paths.length === 0 || !rule.paths.every((entry) => typeof entry === "string" && entry !== "") || at === null || typeof at !== "object") return null
  if (at.kind === "merge") return { paths: rule.paths.map(globToRegExp), delivered_at: MERGE, label: "merge" }
  if (at.kind === "github_label" && typeof at.name === "string" && at.name !== "") return { paths: rule.paths.map(globToRegExp), delivered_at: { kind: at.kind, name: at.name }, label: `the \`${at.name}\` label` }
  return null
}

/**
 * Is pull request `repo`#`number` delivered? Never throws. `{ status: "delivered", basis }` (`basis` says why: "no delivery rule declared",
 * "merge", the label), `{ status: "undelivered", unmet: [{ paths, delivered_at, need }], merged, state? }` with a ready sentence in `need` (`state` is "open" or "closed" for a pull request that is not merged),
 * `{ status: "not_verified", reason, unreadable? }` when GitHub could not answer (`unreadable` marks two bad 200 bodies), `{ status: "not_found" }` for a pull request GitHub does not know.
 * `fetchFn`, `budgetMs` (per request), `ghApi` (repository-scoped `gh api`), `ghRunner` (asks `gh` for a token beside `fetchFn`), `now` and `platform`
 * are test seams; a caller that injects `fetchFn` without `ghApi` or `ghRunner` never runs `gh`.
 */
export async function prDelivery(input) {
  try {
    return await deliveryOf(input)
  } catch (error) {
    // A read held under the account's quota floor is not a verdict: the gate lets the move through and says why.
    if (error instanceof SpendHeld) return notVerified(`${input.repo}#${input.number}'s delivery could not be checked: ${error.message}`)
    throw error
  }
}

async function deliveryOf({ repo, number, env = process.env, fetchFn, budgetMs = REQUEST_BUDGET_MS, ghRunner, ghApi, now = Date.now, platform = process.platform }) {
  const envToken = [env.GH_TOKEN, env.GITHUB_TOKEN].find((value) => typeof value === "string" && value.trim() !== "")
  // istanbul ignore next -- outside a node:test run the real `gh api` route is chosen; every test injects its own seam.
  const api = ghApi ?? (fetchFn === undefined && ghRunner === undefined ? runGhApi : undefined)
  const fromGh = api !== undefined || envToken !== undefined || ghRunner === undefined ? undefined : await ghToken(ghRunner, now)
  // istanbul ignore next -- outside a node:test run the real fetch is used; every test hands its own.
  const ask = { fetchFn: fetchFn ?? globalThis.fetch, ledgered: undefined, budgetMs, token: envToken ?? fromGh, gh: undefined, ghApi: api, env, platform }
  ask.ledgered = ledgeredFetch(ask.fetchFn, { env, login: () => (ask.gh === undefined ? "" : activeLogin(env)), label: "desk-gate" })
  if (fromGh !== undefined) ask.gh = { run: ghRunner, now }
  // The pull request comes first: it must exist, and its base branch says which copy of the rules applies.
  const prAnswer = await readEvidence(ask, `/repos/${repo}/pulls/${number}`, usablePull)
  if (prAnswer.status === 404) {
    // A private or hidden repo also answers 404, so "no such pull request" is believed only when the repo itself is visible.
    const visible = await github(ask, `/repos/${repo}`)
    return visible.status === 200 ? { status: "not_found" } : notVerified(hiddenReason(repo, visible))
  }
  const pr = prAnswer.value
  if (pr === undefined) return readFailure(`pull request ${repo}#${number}`, prAnswer)

  // Not merged is never delivered, whatever the rules say.
  if (!pr.merged_at) return { status: "undelivered", unmet: [{ need: "be merged" }], merged: false, state: pr.state === "closed" ? "closed" : "open" }

  // The rules describe how the branch the pull request merged into reaches its consumers, so they are read from that branch. A base branch
  // with no rules file (a release branch, a stacked branch, a deleted base) falls back to the default branch's rules.
  const baseRef = typeof pr.base?.ref === "string" ? pr.base.ref : ""
  const rulesAt = (ref) => github(ask, `/repos/${repo}/contents/${POLICY_PATH}${ref === "" ? "" : `?ref=${encodeURIComponent(ref)}`}`, "application/vnd.github.raw+json")
  let policyAnswer = await rulesAt(baseRef)
  if (policyAnswer.status === 404) {
    // A private or hidden repo also answers 404, so "no rules" is believed only when the repo itself is visible.
    const visible = await github(ask, `/repos/${repo}`)
    if (visible.status !== 200) return notVerified(hiddenReason(repo, visible))
    if (baseRef !== "" && parse(visible.body)?.default_branch !== baseRef) policyAnswer = await rulesAt("")
  }
  let rules = null
  if (policyAnswer.status !== 404) {
    if (policyAnswer.status !== 200) return notVerified(`${repo}'s delivery rules could not be read from GitHub (${why(policyAnswer)})`)
    const policy = parse(policyAnswer.body)
    rules = Array.isArray(policy?.rules) ? policy.rules.map(usableRule) : []
    if (rules.length === 0 || rules.includes(null)) return notVerified(`${repo}'s ${POLICY_PATH} is not a usable delivery policy (every rule needs \`paths\` and a \`delivered_at\` of kind merge or github_label)`)
  }

  if (rules === null) return { status: "delivered", basis: `no delivery rule declared in ${repo} (${POLICY_PATH}); merge counts as delivery` }
  if (rules.every((rule) => rule.delivered_at.kind === "merge")) return { status: "delivered", basis: "every rule delivers at merge" }
  const labels = new Set(pr.labels.map((label) => label?.name))

  // Which rules does this pull request's change fall under? Files are read only when a rule that needs more than the merge exists.
  const changed = []
  for (let page = 1; page <= FILE_PAGES; page += 1) {
    const expected = pr.changed_files === undefined ? undefined : Math.min(PAGE_SIZE, pr.changed_files - changed.length)
    const filesAnswer = await readEvidence(ask, `/repos/${repo}/pulls/${number}/files?per_page=${PAGE_SIZE}&page=${page}`, (files) => usableFiles(files, expected))
    const files = filesAnswer.value
    if (files === undefined) return readFailure(`the files of ${repo}#${number}`, filesAnswer)
    changed.push(...files.map((file) => file.filename))
    if (files.length < PAGE_SIZE) break
    if (page === FILE_PAGES) return notVerified(`${repo}#${number} changes more than ${FILE_PAGES * PAGE_SIZE} files, so its rules cannot be matched`)
  }
  const matched = new Set()
  for (const file of changed) {
    const rule = rules.find((candidate) => candidate.paths.some((glob) => glob.test(file)))
    if (rule !== undefined) matched.add(rule)
  }
  const unmet = []
  const bases = []
  for (const rule of matched) {
    const at = rule.delivered_at
    if (at.kind === "merge") continue
    if (labels.has(at.name)) bases.push(`carries the \`${at.name}\` label`)
    else unmet.push({ delivered_at: at, need: `carry ${rule.label}` })
  }
  if (unmet.length === 0) return { status: "delivered", basis: bases.length === 0 ? "its changes deliver at merge" : bases.join(" and ") }
  return { status: "undelivered", unmet, merged: true }
}

/**
 * The done-gate's use of `prDelivery`: null when `evidence` is not a GitHub pull request URL (or a node:test run gave no fetch or ghApi), otherwise
 * the answer, thrown as a refusal naming the pull request when it is `undelivered` or `not_found`. The caller reports `not_verified`.
 */
export async function checkDelivery({ toolName, evidence, env = process.env, fetchFn, budgetMs, ghRunner, ghApi, now, platform }) {
  const match = evidence.kind === "pr" ? GITHUB_PR.exec(evidence.ref.trim()) : null
  if (match === null) return null
  if (fetchFn === undefined && ghApi === undefined && looksLikeNodeTestRunner(env)) return null
  const repo = `${match[1]}/${match[2]}`
  const number = Number(match[3])
  const answer = await prDelivery({ repo, number, env, fetchFn, budgetMs, ghRunner, ghApi, now, platform })
  if (answer.status === "not_found") throw Object.assign(new Error(`${toolName}: Supply the URL of the pull request that did the work: ${evidence.ref.trim()} does not exist on GitHub, so nothing can carry it. Supply the URL of the pull request that did the work.`), { code: "delivery_gate_supply_the_url_of_the" })
  if (answer.status === "undelivered") {
    const need = answer.unmet.map((entry) => entry.need).join(" and ")
    if (!answer.merged) throw Object.assign(new Error(`${toolName}: Merge the pull request, and wait for the release that carries it, before closing the task: ${repo}#${number} is not delivered: the pull request is not merged. Merge it, and wait for the release that carries it, before closing the task.`), { code: "delivery_gate_merge_the_pull_request_and" })
    throw Object.assign(new Error(
      `${toolName}: Leave the task at \`validating\` and check the release run, then repeat this call: ${repo}#${number} is not delivered yet: ${repo} ships these changes through more than the merge, so the pull request must ${need}, and it does not. ` +
        `The release has not carried it yet. ` +
        "Leave the task at `validating`, check the release run (the \"Desk release needs attention\" issue lists a failed one) and repeat this call once that is true."), { code: "delivery_gate_leave_the_task_at_validating" })
  }
  return answer
}
