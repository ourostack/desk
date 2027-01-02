import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { runGhFor } from "./remote-identity.js"
import { ghLoopEnv } from "./gh-loop.js"
import { shellQuote } from "../util/shell-quote.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { pushLanded } from "./push-landed.js"
import { hasStructuredAdmissionRefusal, summarizePushFailure } from "./admission-isolation.js"

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

const POLICY = ".desk/publication.json"
const FIELDS = "number,url,state,isDraft,headRefOid,baseRefName,baseRefOid,mergeCommit,mergeable,mergeStateStatus"
// The default label a merge-when-green relay (runtime/relays.js) polls for.
const MERGE_LABEL = "merge-when-green"
const WAIT_MS = 300_000
export const PUBLICATION_SLO_MS = 60_000
const CHECK_POLL_DELAYS_MS = [5000, 5000, 10_000, 10_000, 10_000, 10_000, 10_000]
export const BAD_CHECK_STATES = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]
const PASSING_CHECK_STATES = ["SUCCESS", "NEUTRAL", "SKIPPED"]
const CLOCK = {
  now: Date.now,
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
}

// How often to look, a second apart, for what another worker is just finishing: its fetch, or its pull request in GitHub's list.
const LOOKS = 3
const LOOK_MS = 1000

/**
 * Fetches the upstream branch. Git refuses a fetch while another worker's is moving the same branch; once that one's lock file is gone,
 * what it fetched is here to read, so the fetch counts as done. A lock file that stays was left by a Git that crashed: the refusal stands.
 */
export function fetchUpstream({ git, upstream, timeout, clock = CLOCK, acceptRefRace = true }) {
  const fetched = git(["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], timeout)
  const said = String(fetched.stderr ?? "")
  if (!acceptRefRace || fetched.status === 0 || !said.includes("cannot lock ref")) return fetched
  const lockFile = /Unable to create '(.+?\.lock)'/u.exec(said)?.[1]
  for (let look = 1; lockFile !== undefined && existsSync(lockFile); look += 1) {
    if (look === LOOKS) return fetched
    clock.sleep(LOOK_MS)
  }
  return { ...fetched, status: 0 }
}

// Each pass re-reads the PR and its checks over REST, a quota every agent on the login shares:
// poll every 5 s then 10 s inside the 60 s shared-workspace push SLO so typical checks merge promptly,
// then back off to 30 s for long waits (16 passes over a full 300 s wait).
export function checkPollDelay(pass) {
  return CHECK_POLL_DELAYS_MS[pass] ?? 30_000
}

export function publicationPolicy(git, commit) {
  const listed = git(["ls-tree", "--full-tree", "--name-only", commit, "--", POLICY])
  if (listed.status !== 0) throw Object.assign(new Error(`Check the published publication policy, then try again: Could not read the published ${POLICY}`), { code: "pr_publication_check_the_published_publication_policy_2" })
  if (listed.stdout.trim() === "") return null
  const read = git(["show", `${commit}:${POLICY}`])
  if (read.status !== 0) throw Object.assign(new Error(`Check the published publication policy, then try again: Could not read the published ${POLICY}`), { code: "pr_publication_check_the_published_publication_policy" })
  let policy
  try { policy = JSON.parse(read.stdout) } catch { throw Object.assign(new Error(`Fix the published policy's JSON: Published ${POLICY} is not valid JSON`), { code: "pr_publication_fix_the_published_policy_s" }) }
  if (policy?.schema_version !== 1 || policy.mode !== "pull-request" ||
      !Array.isArray(policy.required_checks) || policy.required_checks.length === 0 ||
      policy.required_checks.some((name) => typeof name !== "string" || name.trim() === "")) {
    throw Object.assign(new Error(`Set schema_version 1, mode pull-request and nonempty required_checks in the published policy: Published ${POLICY} must specify schema_version 1, mode pull-request, and nonempty required_checks`), { code: "pr_publication_set_schema_version_1_mode" })
  }
  return policy
}

// A folder path or file address is named. Anything else could hold sign-in details, so it is left out.
function unusableRemote(remote) {
  const folder = /^(?:file:\/\/\/|[A-Za-z]:(?=[\\/]))?[\w./\\ ~+-]+$/u.test(remote)
  const address = folder ? JSON.stringify(redactCredentialLikeText(remote)) : "(left out because it could hold sign-in details; `git remote -v` shows it)"
  return Object.assign(new Error(`Set the publication remote to a GitHub HTTPS or SSH address: PR publication cannot use remote address ${address}`), { code: "pr_publication_give_the_repository_a_github" })
}

export function repository(remote) {
  const scp = /^git@([^:]+):(.+)$/u.exec(remote)
  let host, name
  if (scp !== null) [host, name] = scp.slice(1)
  else {
    const url = URL.canParse(remote) ? new URL(remote) : null
    if (!["https:", "ssh:"].includes(url?.protocol)) throw unusableRemote(remote)
    host = url.hostname
    name = url.pathname.replace(/^\//u, "")
  }
  name = name.replace(/\.git$/u, "")
  if (!/^[\w.-]+$/u.test(host) || !/^[\w.-]+\/[\w.-]+$/u.test(name)) throw Object.assign(new Error("Keep one GitHub owner/repository remote: PR publication needs an unambiguous GitHub owner/repository remote"), { code: "pr_publication_keep_one_github_owner_repository" })
  return { host, name, full: `${host}/${name}` }
}

// `required` is the published `.desk/publication.json` floor and must succeed; `ruled` comes from the base branch's
// GitHub rules and protection, which GitHub satisfies with any passing completion. Only checks in `required ∪ ruled`
// gate publication so unrelated optional checks (such as CodeQL `Analyze (...)`) never stall a save once required
// checks pass; when neither declares any check, every reported check is gated as a fail-closed fallback.
function checkState(checks, required, observed, ruled) {
  const gated = new Set([...required, ...ruled])
  const relevant = gated.size === 0 ? checks : checks.filter((check) => gated.has(check.name))
  for (const check of relevant) observed.set(check.id, check.name)
  const bad = relevant.find((check) => BAD_CHECK_STATES.includes(check.state))
  if (bad) throw Object.assign(new Error(`Fix the failing check, then try again: PR check ${bad.name} failed (${bad.state})`), { code: "pr_publication_fix_the_failing_check_then" })
  const waiting = [...required.filter((name) => !relevant.some((check) => check.name === name && check.state === "SUCCESS")),
    ...ruled.filter((name) => !relevant.some((check) => check.name === name))]
  const missing = [...observed].filter(([id]) => !relevant.some((check) => check.id === id)).map(([, name]) => name)
  return [...new Set([...waiting, ...missing, ...relevant.filter((check) => !PASSING_CHECK_STATES.includes(check.state)).map((check) => check.name)])]
}

export function commandArgument(value, platform = process.platform) {
  return platform === "win32" ? `'${value.replaceAll("'", "''")}'` : shellQuote(value)
}

export function publicationRecovery(root, platform = process.platform) {
  const script = fileURLToPath(new URL("../../scripts/sync-push.js", import.meta.url))
  return `node ${commandArgument(script, platform)} --root ${commandArgument(root, platform)}`
}

/** How to get past a pre-push hook that refused Desk's push. What the hook printed is never repeated: it can hold anything. */
export function hookRefusedFix(root) {
  return `read what the hook says with ${publicationRecovery(root)} --show-refusal, which runs it again on the refused saves and publishes nothing, repair that without skipping the hook, then run ${publicationRecovery(root)}`
}

const QUOTA_REFUSAL = /rate limit|quota|calls left|secondary rate|HTTP 429/iu
const AUTH_REFUSAL = /gh auth|auth login|not logged in|authenticat|bad credentials|HTTP 401/iu

// Names the cause gh reported: a quota refusal is shown (its first line, redacted) because waiting fixes it, auth only when gh says so,
// and any other failure leaves subprocess output out, which can contain credentials.
function ghFailure(args, result, host) {
  const what = `GitHub CLI ${args[0]} ${args[1]} failed (exit ${result.status ?? "timeout"})`
  const stderr = String(result.stderr ?? "")
  if (QUOTA_REFUSAL.test(stderr)) {
    const line = redactCredentialLikeText(stderr.split("\n").find((text) => text.trim() !== "").trim()).slice(0, 300)
    return Object.assign(new Error(`Wait for the GitHub API quota to recover, then try again: ${what} because the GitHub API quota is low; the account's auth is not the problem. gh said: ${line}`), { code: "pr_publication_wait_for_the_github_api_quota" })
  }
  if (AUTH_REFUSAL.test(stderr)) return Object.assign(new Error(`Check gh auth status, then try again: ${what}; check gh auth status --hostname ${host}`), { code: "pr_publication_check_gh_auth_status_then" })
  return Object.assign(new Error(`Run it again: ${what}; run the same gh command by hand to see why`), { code: "pr_publication_run_it_again_github_cli_failed" })
}

const FIRST_PUSH_MS = 60_000
const REPEAT_PUSH_MS = 330_000

// GitHub lists at most 250 commits for one pull request, and checks that read a PR's commits fail past that.
export const MAX_PR_COMMITS = 200

// Compare whole-tree differences as NUL-delimited names: no pathspec setting
// can reinterpret a name or make a comparison silently select nothing.
function names(git, command, ...args) {
  const read = git(["--no-replace-objects", command, "--name-only", "--no-renames", "--no-relative", "--ignore-submodules=none", "-z", ...args])
  if (read.status !== 0 || read.error || read.signal || read.stdout.includes("\uFFFD")) return null
  if (!read.stdout) return []
  return read.stdout.endsWith("\0") ? read.stdout.slice(0, -1).split("\0") : null
}

// Include both sides of a rename and paths restored to their starting bytes.
export function batchPaths(git, base, head) {
  return names(git, "log", "--format=", "--no-show-signature", "-m", `${base}..${head}`)
}

export function publicationDifferences(git, head, tip, touched) {
  const different = names(git, "diff-tree", "-r", "-t", head, tip)
  return different === null ? null : different.filter(file => touched.has(file))
}

export function publishedChangesMatch(git, base, head, ...tips) {
  const changes = batchPaths(git, base, head)
  if (!changes?.length || !names(git, "diff-tree", "-r", base, head)?.length) return false
  const touched = new Set(changes)
  return tips.every(tip => publicationDifferences(git, head, tip, touched)?.length === 0)
}

/** Publishes one immutable candidate. No upstream ref is pushed; only GitHub's exact-head merge endpoint can advance it.
 *  A candidate more than MAX_PR_COMMITS ahead of `onto` goes up in ancestry-ordered batches, each its own pull request. */
export function publishPullRequest(args) {
  const { git, head } = args
  let onto = args.onto
  for (;;) {
    let candidate = head
    // A bad id falls through to publishOne, which refuses it before anything is pushed.
    if (OBJECT_ID.test(String(head)) && OBJECT_ID.test(String(onto))) {
      const unreadable = (what) => Object.assign(new Error(`Check that git rev-list --count ${onto}..${head} works in this repository, then run it again: this batch was not pushed because git rev-list returned no usable ${what} for them, so the batch's size is unknown; earlier batches of this publication may already have merged`), { code: "pr_publication_run_it_again_the_size_unknown" })
      const counted = git(["rev-list", "--count", `${onto}..${head}`])
      const count = counted.status === 0 && /^\d+$/u.test(String(counted.stdout).trim()) ? Number(String(counted.stdout).trim()) : NaN
      if (Number.isNaN(count)) throw unreadable("count")
      if (count > MAX_PR_COMMITS) {
        const listed = git(["rev-list", "--topo-order", "--reverse", `${onto}..${head}`])
        const commits = listed.status === 0 ? String(listed.stdout).split("\n").filter((id) => id !== "") : []
        if (commits.length !== count || commits.some((id) => !OBJECT_ID.test(id))) throw unreadable("list")
        // Every commit's ancestors come before it in this order, so the Nth commit is at most N commits ahead of `onto`.
        candidate = commits[MAX_PR_COMMITS - 1]
      }
    }
    const published = publishOne({ ...args, head: candidate, onto, finalBatch: candidate === head })
    if (candidate === head) return published
    // publishOne only returns once the candidate is an ancestor of the upstream, so the next round starts strictly ahead of this one.
    onto = published.head
  }
}

/** True ONLY when publication failed deterministically before or during the push itself (never on push timeouts or post-push API/readback errors). */
export const confirmedUnpublishedError = (error) => error?.pushRefused === true || error?.beforePush === true

export function publicationClient({ repo, root, spawnGit }) {
  const [owner, repoName] = repo.name.split("/")
  const loopEnv = ghLoopEnv(process.env, "desk-publication")
  return (args, json = true) => {
    const run = (env) => spawnGit("gh", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000, env })
    /* istanbul ignore next -- only the real spawnSync asks gh which account can push; tests inject a fake. */
    const result = spawnGit === spawnSync ? runGhFor({ host: repo.host, owner, repo: repoName, env: loopEnv, spawn: spawnSync, run }) : run(loopEnv)
    if (result.status !== 0) throw ghFailure(args, result, repo.host)
    if (!json) return result.stdout
    try { return JSON.parse(result.stdout) } catch { throw Object.assign(new Error("Run it again: GitHub CLI returned invalid publication JSON"), { code: "pr_publication_run_it_again_github_cli" }) }
  }
}

function publishOne({ git, spawnGit, root, upstream, head, onto, policy, clock = CLOCK, track, finalBatch }) {
  // Both candidates must be object ids: a head or base that was never read would build a branch name, and a command, with nothing in them.
  if (!OBJECT_ID.test(String(head)) || !OBJECT_ID.test(String(onto))) {
    throw Object.assign(new Error("Run it again: Desk has no readable commit to publish, so nothing was pushed"), { code: "pr_publication_run_it_again_desk_has_no", beforePush: true })
  }
  const startedAt = clock.now()
  // `get-url` names a configured remote's address; `ls-remote --get-url` also takes an address as the remote and reads rewrite rules, still without the network.
  let remote = git(["remote", "get-url", upstream.remote])
  if (remote.status !== 0 || remote.stdout.trim() === "") remote = git(["ls-remote", "--get-url", upstream.remote])
  if (remote.status !== 0 || remote.stdout.trim() === "") throw Object.assign(new Error("Run it again: nothing was pushed because Git's read of the publication remote's address was cut off or the remote is not configured"), { code: "pr_publication_run_it_again_git_could_not", beforePush: true })
  let repo
  try { repo = repository(remote.stdout.trim()) } catch (error) { error.beforePush = true; throw error }
  const base = upstream.merge.replace(/^refs\/heads\//u, "")
  const branch = `desk/publish/${head}`
  const gh = publicationClient({ repo, root, spawnGit })
  const list = () => {
    const prs = gh(["pr", "list", "--repo", repo.full, "--head", branch, "--base", base, "--state", "all", "--json", FIELDS])
    if (!Array.isArray(prs) || prs.length > 1) throw Object.assign(new Error("Run it again: GitHub did not return one unambiguous publication PR"), { code: "pr_publication_run_it_again_github_did_5" })
    return prs[0]
  }
  const loadChecks = () => {
    const paged = (endpoint, field) => {
      const pages = gh(["api", "--hostname", repo.host, `repos/${repo.name}/commits/${head}/${endpoint}`, "--paginate", "--slurp"])
      if (!Array.isArray(pages) || pages.length === 0 || pages.some((page) => !Array.isArray(page?.[field]))) {
        throw Object.assign(new Error("Run it again: GitHub did not return complete PR check states"), { code: "pr_publication_run_it_again_github_did_4" })
      }
      return pages.flatMap((page) => page[field])
    }
    const statuses = paged("status?per_page=100", "statuses").map((status) => {
      if (typeof status?.context !== "string" || status.context.trim() === "" || typeof status.state !== "string") {
        throw Object.assign(new Error("Run it again: GitHub did not return valid status-context check states"), { code: "pr_publication_run_it_again_github_did_3" })
      }
      return { id: `context:${status.context}`, name: status.context, state: status.state.toUpperCase() }
    })
    const runs = paged("check-runs?filter=latest&per_page=100", "check_runs").map((run) => {
      if (!Number.isSafeInteger(run?.id) || run.id <= 0 || typeof run.name !== "string" || run.name.trim() === "" || typeof run.status !== "string") {
        throw Object.assign(new Error("Run it again: GitHub did not return stable check-run identities"), { code: "pr_publication_run_it_again_github_did_2" })
      }
      const state = run.status === "completed" ? run.conclusion : "pending"
      if (typeof state !== "string") throw Object.assign(new Error("Run it again: GitHub did not return complete check-run conclusions"), { code: "pr_publication_run_it_again_github_did" })
      return { id: `run:${run.id}`, name: run.name, state: state.toUpperCase() }
    })
    return [...statuses, ...runs]
  }
  // An admin token's API merge bypasses branch protection, so the base branch's required checks are read and enforced here.
  const loadRuledChecks = () => {
    const ref = encodeURIComponent(base)
    const unreadable = (detail) => Object.assign(new Error(`Check access to the repository's required checks, then try again: Could not read the checks ${repo.full} requires on ${base} (${detail}); the publication PR will not be merged without them`), { code: "pr_publication_check_access_to_the_repository" })
    let pages, branch
    try {
      pages = gh(["api", "--hostname", repo.host, `repos/${repo.name}/rules/branches/${ref}?per_page=100`, "--paginate", "--slurp"])
      branch = gh(["api", "--hostname", repo.host, `repos/${repo.name}/branches/${ref}`])
    } catch (error) { throw unreadable(error.message) }
    if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw unreadable("branch rules were not a list")
    const names = []
    for (const rule of pages.flat()) {
      if (typeof rule?.type !== "string") throw unreadable("a branch rule had no type")
      if (rule.type !== "required_status_checks") continue
      const listed = rule.parameters?.required_status_checks
      if (!Array.isArray(listed) || listed.some((check) => typeof check?.context !== "string" || check.context.trim() === "")) throw unreadable("a required-checks rule had no check names")
      names.push(...listed.map((check) => check.context))
    }
    if (typeof branch?.protected !== "boolean") throw unreadable("branch protection was not reported")
    const contexts = branch.protection?.required_status_checks?.contexts
    if (branch.protected) {
      if (!Array.isArray(contexts) || contexts.some((name) => typeof name !== "string" || name.trim() === "")) throw unreadable("protected-branch checks were not a list of names")
      names.push(...contexts)
    }
    return [...new Set(names)]
  }
  const pushArgs = ["push", "--quiet", upstream.remote, `${head}:refs/heads/${branch}`]
  let limit = FIRST_PUSH_MS
  let pushed = git(pushArgs, limit)
  // A push cut off or refused once may have met a slow hook or a remote mid-update; the same push is repeated once, it is idempotent for one commit and one branch.
  // The repeat outlasts a bounded pre-push hook's worst case (CIT's publication guard: up to about 280 s), so the hook is not cut off before its own limit.
  // A deterministic admission-guard refusal (non-zero exit with structured refusal annotations) does not change on an identical retry.
  const deterministicAdmissionRefusal = pushed.status !== 0 && pushed.status !== null && hasStructuredAdmissionRefusal(String(pushed.stderr ?? ""))
  // Neither does what this checkout's own hook refuses, and it did not get as far as the remote.
  const hookRefused = pushed.hookRefused === true && !deterministicAdmissionRefusal
  if (pushed.status !== 0 && !deterministicAdmissionRefusal && !hookRefused) { limit = REPEAT_PUSH_MS; pushed = git(pushArgs, limit) }
  // Cut off, the push may still have reached the remote.
  if (pushed.status === null && pushLanded((args) => git(args, FIRST_PUSH_MS), upstream.remote, `refs/heads/${branch}`, head) === "landed") pushed = { status: 0 }
  if (pushed.status !== 0) {
    const fullStderr = String(pushed.stderr ?? "")
    const pushTo = `refs/heads/${branch}`
    if (pushed.hookRefused && !hasStructuredAdmissionRefusal(fullStderr)) {
      throw Object.assign(new Error(`Run ${publicationRecovery(root)} --show-refusal to read what this checkout's own pre-push hook objects to: it refused the contribution branch push, and the upstream branch was not pushed.`), {
        code: "pr_publication_hook_refused", pushRefused: true, hookRefused: true, byHook: true, hookUnsure: pushed.hookUnsure, pushStderr: "", pushCandidate: head, pushOnto: onto, pushTo,
      })
    }
    const said = summarizePushFailure(fullStderr)
    throw Object.assign(new Error(`Push ${commandArgument(`${head}:refs/heads/${branch}`)} to ${commandArgument(upstream.remote)} yourself to read its admission diagnostic: the contribution branch push was ${pushed.status === null ? `cut off twice, the second time at its ${limit / 1000} s limit; a pre-push hook still running at the limit is the likely cause` : deterministicAdmissionRefusal ? "refused by its admission guard" : "refused by its hook or remote twice"}${said === "" ? "" : ` (${said})`}, and the upstream branch was not pushed.`), {
      code: "pr_publication_push_the_branch_with_the",
      pushRefused: pushed.status !== null,
      byHook: pushed.hookRefused,
      hookUnsure: pushed.hookUnsure,
      pushStderr: fullStderr,
      pushCandidate: head,
      pushOnto: onto,
      pushTo,
    })
  }
  let pr = list()
  if (pr === undefined) {
    let refused = null
    try {
      gh(["pr", "create", "--repo", repo.full, "--head", branch, "--base", base, "--title", "Publish workspace changes",
        "--body", `Workspace publication of ${head}. The published ${POLICY} defines the checks required before merging.`], false)
    } catch (error) {
      // GitHub refuses a second pull request for a branch: another worker publishing the same commit may have opened it first.
      refused = error
    }
    // GitHub's list can miss a pull request opened a moment ago.
    for (let look = 1; (pr = list()) === undefined && look < LOOKS; look += 1) clock.sleep(LOOK_MS)
    if (pr === undefined) throw refused ?? Object.assign(new Error("Run it again: The created publication PR could not be read back"), { code: "pr_publication_run_it_again_the_created" })
  }
  const receipt = { url: pr.url, head, branch, base }
  if (pr.state !== "MERGED") track?.record(receipt)
  const view = () => gh(["pr", "view", String(pr.number), "--repo", repo.full, "--json", FIELDS])
  const verify = (current) => {
    if (current.headRefOid !== head || current.baseRefName !== base || current.isDraft || !["OPEN", "MERGED"].includes(current.state)) {
      throw Object.assign(new Error("Review the pull request, then merge it yourself or run it again: The publication PR was changed, closed, or made draft; it will not be merged automatically"), { code: "pr_publication_review_the_pull_request_then" })
    }
  }
  let checkWaitStart = null
  let checkWaitEnd = null
  let lastWaiting = []
  const recordTiming = () => {
    const durationMs = Math.max(0, Math.round(clock.now() - startedAt))
    receipt.duration_ms = durationMs
    if (checkWaitStart !== null) receipt.check_wait_ms = Math.max(0, Math.round((checkWaitEnd ?? clock.now()) - checkWaitStart))
    if (durationMs > PUBLICATION_SLO_MS) {
      receipt.slo_ms = PUBLICATION_SLO_MS
      receipt.slo_exceeded = true
      if (lastWaiting.length > 0) receipt.slow_checks = lastWaiting
    }
  }
  try {
    verify(pr)
    const observed = new Map()
    const ruled = pr.state === "MERGED" ? [] : loadRuledChecks()
    const gated = new Set([...policy.required_checks, ...ruled])
    if (pr.state !== "MERGED") {
      for (const check of loadChecks()) {
        if (gated.size === 0 || gated.has(check.name)) observed.set(check.id, check.name)
      }
    }
    checkWaitStart = clock.now()
    const deadline = checkWaitStart + WAIT_MS
    for (let pass = 0; ; pass++) {
      pr = view()
      verify(pr)
      if (pr.state === "MERGED") {
        checkWaitEnd = clock.now()
        break
      }
      if (pr.baseRefOid !== onto || pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
        throw Object.assign(new Error(`Run it again: The publication conflicts with or is behind ${base}; retry to rebuild it on the newest ${base}`), {
          code: "pr_publication_run_it_again_the_publication", requalify: true,
        })
      }
      const reported = loadChecks()
      const waiting = checkState(reported, policy.required_checks, observed, ruled)
      if (waiting.length === 0) {
        checkWaitEnd = clock.now()
        // A relay label can trigger a merge too. Arm it only after policy qualification; gh --auto can merge immediately.
        const attempt = (args) => { try { gh(args, false); return true } catch { return false } }
        attempt(["label", "create", MERGE_LABEL, "--repo", repo.full, "--force", "--description", "Merge when the required checks are green"])
        try {
          // gh pr edit uses GraphQL, which an otherwise working repository token may not be allowed to use.
          const labels = gh(["api", "--hostname", repo.host, "--method", "POST", `repos/${repo.name}/issues/${pr.number}/labels`,
            "-f", `labels[]=${MERGE_LABEL}`])
          if (!Array.isArray(labels) || !labels.some((label) => label?.name === MERGE_LABEL)) {
            throw Object.assign(new Error("Check the PR's labels, then retry publication: the merge relay label was not confirmed by GitHub"), { code: "pr_publication_relay_label_unconfirmed" })
          }
          receipt.labelled = true
        } catch (error) {
          receipt.labelled = false
          receipt.label_error = error.message
        }
        try {
          const merged = gh(["api", "--hostname", repo.host, "--method", "PUT", `repos/${repo.name}/pulls/${pr.number}/merge`,
            "-f", `sha=${head}`, "-f", "merge_method=merge"])
          if (merged.merged !== true || typeof merged.sha !== "string") throw Object.assign(new Error("Check the pull request's merge requirements, then run it again: GitHub refused the exact-head merge"), { code: "pr_publication_check_the_pull_request_s" })
          receipt.merge = merged.sha
        } catch (error) {
          pr = view()
          verify(pr)
          if (pr.state !== "MERGED") {
            if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") error.requalify = true
            if (!receipt.labelled) error.message += `. The merge relay label was not confirmed: ${receipt.label_error}`
            throw error
          }
        }
        break
      }
      lastWaiting = waiting
      if (clock.now() >= deadline) {
        checkWaitEnd = clock.now()
        const unreported = policy.required_checks.filter((name) => !reported.some((check) => check.name === name))
        const stillRunning = reported.some((check) => !PASSING_CHECK_STATES.includes(check.state))
        const unreportedNote = unreported.length === 0
          ? ""
          : stillRunning
            ? `. Not yet reported on ${head}: ${unreported.join(", ")} (other checks are still running on this commit and may report them when they finish)`
            : `. Never reported on ${head}: ${unreported.join(", ")}. If no workflow posts this automatically, run it on branch ${branch}`
        receipt.pending_checks = true
        throw Object.assign(new Error(`Wait for the checks to finish, then run it again: PR checks still missing or pending: ${waiting.join(", ")}${unreportedNote}`), { code: "pr_publication_wait_for_the_checks_to" })
      }
      clock.sleep(Math.min(checkPollDelay(pass), deadline - clock.now()))
    }
    const fetched = fetchUpstream({ git, upstream, timeout: 60_000, clock })
    if (fetched.status !== 0) throw Object.assign(new Error("Run it again: The PR merge could not be fetched for verification"), { code: "pr_publication_run_it_again_the_pr" })
    const read = git(["rev-parse", upstream.tracking])
    const target = read.stdout.trim()
    const ancestor = (from, to, flags = []) => {
      const result = git([...flags, "merge-base", "--is-ancestor", from, to])
      return result.error || result.signal ? null : result.status
    }
    const reachable = read.status === 0 && !read.error && OBJECT_ID.test(target) ? ancestor(head, target) : null
    // A relay can squash the exact PR. Only the final batch may lack ancestry: the next batch
    // needs its predecessor in the graph or it would publish those same commits forever.
    const merge = pr.mergeCommit?.oid
    const squashed = reachable === 1 && finalBatch && pr.state === "MERGED" && OBJECT_ID.test(merge) &&
      [[onto, head], [onto, merge], [merge, target]].every(([from, to]) => ancestor(from, to, ["--no-replace-objects"]) === 0) &&
      publishedChangesMatch(git, onto, head, merge, target)
    if (reachable !== 0 && !squashed) throw Object.assign(new Error("Check the pull request and the fetched upstream branch before retrying: the saved commit is not reachable in the verified history and no matching squash merge was confirmed"), { code: "pr_publication_run_it_again_once_the" })
    receipt.merge ??= pr.mergeCommit?.oid ?? target
    // The merge is done with the branch; a failed delete only leaves it behind.
    try { gh(["api", "--hostname", repo.host, "--method", "DELETE", `repos/${repo.name}/git/refs/heads/${branch}`], false) } catch { /* best effort */ }
    recordTiming()
    track?.clear(receipt)
    return { head: target, receipt }
  } catch (error) {
    recordTiming()
    error.publication = receipt
    error.message += `. Fix: gh pr checks ${receipt.url}; after resolving it, run ${publicationRecovery(root)}`
    throw error
  }
}
