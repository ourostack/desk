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
// Credentials: the requests use GH_TOKEN or GITHUB_TOKEN when set. When neither is, and the caller does not inject its own fetch, the GitHub
// CLI is asked for a token (3 seconds at most): every signed-in github.com account from gh's hosts.yml (remembered route or repo owner first,
// then active account, then the rest via `gh auth token --hostname github.com --user <login>`, or `gh auth token --hostname github.com` when
// hosts.yml names none), falling through when an account cannot see a private repository (404/403 on `/repos/<owner>/<repo>`). Each token goes
// only into request headers, stays in this process's memory (never logged, printed or written), and charges the spend ledger to its own login.
// No `gh`, not signed in, a timeout or an empty answer all leave the request anonymous, exactly as before.
// Limit: a pull request's first 300 changed files are read; more than that is `not_verified`.

import { execFile } from "node:child_process"
import { ghLogins } from "../desk/gh-logins.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ledgeredFetch, SpendHeld } from "../runtime/spend-ledger.js"
import { envValue } from "../util/env-value.js"

export const POLICY_PATH = ".desk/delivery.json"
const REQUEST_BUDGET_MS = 5000
const FILE_PAGES = 3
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
const ghState = new WeakMap()

function stateFor(run) {
  let state = ghState.get(run)
  if (state === undefined) {
    state = { tokens: new Map(), routes: new Map() }
    ghState.set(run, state)
  }
  return state
}

// Asks `gh` (through `exec`, a test seam) and resolves with what it printed; rejects on any error, including the time limit.
export function makeRunGh(exec = execFile) {
  return (args) =>
    new Promise((resolve, reject) => {
      exec("gh", args, { timeout: GH_TOKEN_BUDGET_MS, maxBuffer: 65536, windowsHide: true }, (error, stdout) => (error === null ? resolve(String(stdout)) : reject(error)))
    })
}
const runGh = makeRunGh()
// istanbul ignore next -- the real `gh` is chosen only when no fetch was injected; every test injects its own.
const defaultRunner = (fetchFn) => (fetchFn === undefined ? runGh : undefined)

const GH_FAILURE_MEMORY_MS = 60000

// The token `gh` holds for github.com (for `login`, or the active account when `login` is ""), or undefined. A token is kept for the life of
// the process; a failure is remembered for a minute (so one slow or signed-out `gh` is not asked again on every call, yet a later `gh auth login`
// is noticed), and concurrent callers for the same `(run, login)` share the one lookup in flight. `now` is a test seam.
function ghToken(run, login, now) {
  const tokens = stateFor(run).tokens
  const hit = tokens.get(login)
  if (hit !== undefined && (hit.token !== undefined || hit.pending || now() - hit.at < GH_FAILURE_MEMORY_MS)) return hit.promise
  const args = login === "" ? ["auth", "token", "--hostname", "github.com"] : ["auth", "token", "--hostname", "github.com", "--user", login]
  const entry = { pending: true, token: undefined, at: now() }
  entry.promise = (async () => {
    try {
      entry.token = String(await run(args)).trim() || undefined
    } catch {
      entry.token = undefined
    }
    entry.pending = false
    entry.at = now()
    return entry.token
  })()
  tokens.set(login, entry)
  return entry.promise
}

// A token `gh` handed out for `login` was refused (revoked, or another account is now signed in): forget only that login's token for a minute.
function forgetGhToken(run, login, now) {
  stateFor(run).tokens.set(login, { pending: false, token: undefined, at: now(), promise: Promise.resolve(undefined) })
}

// Signed-in github.com logins from gh's local hosts.yml (active account first), reading only locations named in `env` so an empty test `env` never touches the real home.
function signedInGithubLogins(env, platform) {
  const get = (name) => {
    const value = envValue(env, name, platform)
    return typeof value === "string" && value.trim() !== "" ? value : ""
  }
  if (get("GH_CONFIG_DIR") || get("XDG_CONFIG_HOME")) return ghLogins({ env, platform, host: "github.com" })
  const sources = []
  if (platform === "win32" && get("APPDATA")) sources.push({ env, platform })
  for (const name of ["HOME", "USERPROFILE"]) {
    const home = get(name)
    if (home) sources.push({ env: {}, platform: "linux", homeDir: home })
  }
  for (const source of sources) {
    const found = ghLogins({ ...source, host: "github.com" })
    if (found.length > 0) return found
  }
  return []
}

// Candidate gh logins for `repo`, best first: remembered repo route, remembered owner route, login matching the owner, then remaining hosts.yml logins (active first).
// Returns `[""]` when hosts.yml names no github.com account, so `gh auth token --hostname github.com` still runs as before.
function candidateLogins(repo, env, run, platform) {
  const logins = signedInGithubLogins(env, platform)
  if (logins.length === 0) return [""]
  const repoKey = repo.toLowerCase()
  const ownerKey = repoKey.split("/")[0]
  const byLower = new Map(logins.map((login) => [login.toLowerCase(), login]))
  const routes = stateFor(run).routes
  const preferred = [routes.get(`repo:${repoKey}`), routes.get(`owner:${ownerKey}`), byLower.get(ownerKey)]
    .map((name) => (name === undefined ? undefined : byLower.get(name.toLowerCase())))
    .filter((name) => name !== undefined)
  return [...new Set([...preferred, ...logins])]
}

function rememberRoute(run, repo, login) {
  if (login === "") return
  const repoKey = repo.toLowerCase()
  const routes = stateFor(run).routes
  routes.set(`repo:${repoKey}`, login)
  routes.set(`owner:${repoKey.split("/")[0]}`, login)
}

function makeAsk({ fetchImpl, env, budgetMs, token, gh }) {
  const ask = { fetchFn: fetchImpl, ledgered: undefined, budgetMs, token, gh }
  ask.ledgered = ledgeredFetch(ask.fetchFn, { env, login: () => (ask.gh === undefined ? "" : ask.gh.login), label: "desk-gate" })
  return ask
}

async function send({ fetchFn, ledgered, budgetMs, token }, route, accept) {
  const headers = { "User-Agent": "desk-delivery-gate", Accept: accept }
  if (token !== undefined) headers.Authorization = `Bearer ${token.trim()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  try {
    // A request with a token spends that account's quota, so it goes through the spend ledger; an anonymous one spends no account's.
    const response = await (token === undefined ? fetchFn : ledgered)(`https://api.github.com${route}`, { headers, signal: controller.signal })
    return { status: response.status, body: response.status === 200 ? await response.text() : "" }
  } catch (error) {
    if (error instanceof SpendHeld) throw error
    return { status: 0, body: "" }
  } finally {
    clearTimeout(timer)
  }
}

// `ask.token` is the token in use; `ask.gh` is set only when it came from `gh`. A 401 on a `gh` token drops it and repeats the request once
// anonymously, so a revoked token cannot turn a public repo into not_verified. A token from the environment is the caller's choice and stays.
async function github(ask, route, accept = "application/vnd.github+json") {
  const answer = await send(ask, route, accept)
  if (answer.status !== 401 || ask.gh === undefined) return answer
  forgetGhToken(ask.gh.run, ask.gh.login, ask.gh.now)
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
const why = (status) => (status === 0 ? "unreachable" : `HTTP ${status}`)
const notVerified = (reason) => ({ status: "not_verified", reason })
const hiddenReason = (repo, status) => `${repo} is not visible to GitHub requests from here (${why(status)}), so whether it declares delivery rules is unknown; set GH_TOKEN or sign in with gh (gh auth login) for a private repo`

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
 * `{ status: "not_verified", reason }` when GitHub could not answer, `{ status: "not_found" }` for a pull request GitHub does not know.
 * `fetchFn`, `budgetMs` (per request), `ghRunner` (asks `gh` for a token), `now` (the clock) and `platform` are test seams; a caller that injects `fetchFn` without `ghRunner` never runs `gh`.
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

async function readWithAsk(ask, repo, prRoute, repoRoute) {
  const prAnswer = await github(ask, prRoute)
  if (prAnswer.status === 404) {
    // A private or hidden repo also answers 404, so "no such pull request" is believed only when the repo itself is visible.
    const visible = await github(ask, repoRoute)
    return { done: visible.status === 200 ? { status: "not_found" } : notVerified(hiddenReason(repo, visible.status)) }
  }
  return { ask, prAnswer }
}

// Resolves the pull request (and the `ask` context that read it) across signed-in github.com accounts when no explicit env token was supplied.
// Only falls through to the next signed-in account when `/repos/<repo>` itself is hidden (404/403) or a token is revoked (401); an account
// that can see the repo (200) and gets 404 for the PR proves `{ status: "not_found" }`. A SpendHeld on the first tried account is never
// routed around onto another account's quota; once an earlier account confirmed the repo is hidden, a later account's SpendHeld stays explicit.
async function readPullRequest({ repo, number, env, fetchImpl, budgetMs, runner, envToken, now, platform }) {
  const prRoute = `/repos/${repo}/pulls/${number}`
  const repoRoute = `/repos/${repo}`
  if (envToken !== undefined || runner === undefined) {
    return readWithAsk(makeAsk({ fetchImpl, env, budgetMs, token: envToken, gh: undefined }), repo, prRoute, repoRoute)
  }

  let hiddenStatus = null
  let heldError = null
  const trySend = async (ask, route) => {
    try {
      return await send(ask, route, "application/vnd.github+json")
    } catch (error) {
      if (hiddenStatus === null) throw error
      heldError ??= error
      return null
    }
  }
  for (const login of candidateLogins(repo, env, runner, platform)) {
    const token = await ghToken(runner, login, now)
    if (token === undefined) continue
    const ask = makeAsk({ fetchImpl, env, budgetMs, token, gh: { run: runner, login, now } })
    const prAnswer = await trySend(ask, prRoute)
    if (prAnswer === null) continue
    if (prAnswer.status === 401) {
      forgetGhToken(runner, login, now)
      continue
    }
    if (prAnswer.status === 404 || prAnswer.status === 403) {
      const visible = await trySend(ask, repoRoute)
      if (visible === null) continue
      if (visible.status === 401) {
        forgetGhToken(runner, login, now)
        continue
      }
      if (visible.status === 200) {
        rememberRoute(runner, repo, login)
        return prAnswer.status === 404 ? { done: { status: "not_found" } } : { ask, prAnswer }
      }
      if (visible.status === 404 || visible.status === 403) {
        hiddenStatus = visible.status
        continue
      }
      return { done: notVerified(hiddenReason(repo, visible.status)) }
    }
    if (prAnswer.status === 200) rememberRoute(runner, repo, login)
    return { ask, prAnswer }
  }

  if (heldError !== null) throw heldError
  if (hiddenStatus !== null) return { done: notVerified(hiddenReason(repo, hiddenStatus)) }

  // No signed-in gh account gave a usable token (signed out, missing gh, or all tokens were 401): fall back once anonymously for public repos.
  return readWithAsk(makeAsk({ fetchImpl, env, budgetMs, token: undefined, gh: undefined }), repo, prRoute, repoRoute)
}

async function deliveryOf({ repo, number, env = process.env, fetchFn, budgetMs = REQUEST_BUDGET_MS, ghRunner, now = Date.now, platform = process.platform }) {
  const runner = ghRunner ?? defaultRunner(fetchFn)
  const envToken = [env.GH_TOKEN, env.GITHUB_TOKEN].find((value) => typeof value === "string" && value.trim() !== "")
  // istanbul ignore next -- outside a node:test run the real fetch is used; every test hands its own.
  const fetchImpl = fetchFn ?? globalThis.fetch
  // The pull request comes first: it must exist, and its base branch says which copy of the rules applies.
  const fetched = await readPullRequest({ repo, number, env, fetchImpl, budgetMs, runner, envToken, now, platform })
  if (fetched.done !== undefined) return fetched.done
  const { ask, prAnswer } = fetched
  const pr = prAnswer.status === 200 ? parse(prAnswer.body) : null
  if (pr === null || !Array.isArray(pr.labels)) return notVerified(`pull request ${repo}#${number} could not be read from GitHub (${why(prAnswer.status)})`)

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
    if (visible.status !== 200) return notVerified(hiddenReason(repo, visible.status))
    if (baseRef !== "" && parse(visible.body)?.default_branch !== baseRef) policyAnswer = await rulesAt("")
  }
  let rules = null
  if (policyAnswer.status !== 404) {
    if (policyAnswer.status !== 200) return notVerified(`${repo}'s delivery rules could not be read from GitHub (${why(policyAnswer.status)})`)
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
    const filesAnswer = await github(ask, `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`)
    const files = filesAnswer.status === 200 ? parse(filesAnswer.body) : null
    if (!Array.isArray(files)) return notVerified(`the files of ${repo}#${number} could not be read from GitHub (${why(filesAnswer.status)})`)
    changed.push(...files.map((file) => String(file?.filename ?? "")).filter((name) => name !== ""))
    if (files.length < 100) break
    if (page === FILE_PAGES) return notVerified(`${repo}#${number} changes more than ${FILE_PAGES * 100} files, so its rules cannot be matched`)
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
 * The done-gate's use of `prDelivery`: null when `evidence` is not a GitHub pull request URL (or a node:test run gave no fetch), otherwise
 * the answer, thrown as a refusal naming the pull request when it is `undelivered` or `not_found`. The caller reports `not_verified`.
 */
export async function checkDelivery({ toolName, evidence, env = process.env, fetchFn, budgetMs, ghRunner, now, platform }) {
  const match = evidence.kind === "pr" ? GITHUB_PR.exec(evidence.ref.trim()) : null
  if (match === null) return null
  if (fetchFn === undefined && looksLikeNodeTestRunner(env)) return null
  const repo = `${match[1]}/${match[2]}`
  const number = Number(match[3])
  const answer = await prDelivery({ repo, number, env, fetchFn, budgetMs, ghRunner, now, platform })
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
