// Chooses the newest release input on main without waiting for a run.
// Pull requests run every check, so a merge whose pull request was tested against the main it landed on needs no second run. When
// main moved while the pull request's checks ran, two green pull requests could combine into a broken main, so the release holds
// until main passes the same suites. Its release check wakes the gate before macOS, and workflow_run wakes it again after the full run.
// While the judged commit's own CI is still running, an open "main is red" issue whose failures the commit carries does not fail the run: it exits 0 and releases nothing, and the release after CI decides.
// A "main is red" issue (report-main-health.sh) holds every release, unless the commit being judged carries every failure the issue records and
// main's own CI passed on it: the issue is then only waiting for the run that closes it, and the code is what the gate judges.
// Usage: node release-gate.mjs --repo <owner/name> --head <sha> --event <push|confirm|workflow_dispatch|schedule> [--tip <sha>] [--current <sha>]
// `--tip` is main's newest commit when release commits sit on top of `--head`: the newest of them with a finished run of its own is judged instead.
// Only `push` accepts the pull request's own checks as proof; desk-release.yml passes it for every automatic run.
// Prints the decision and selected commit for Actions, and a reason on stderr.
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// A pull request runs both suites in one run of this workflow, with the Windows verdict in a job of this name.
const PR_WORKFLOW = "desk-mcp-tests.yml"
const WINDOWS_CHECK = "Windows suite"
export const CI_WORKFLOWS = ["desk-mcp-tests.yml", "desk-windows-suite.yml"]
// Runs both suites for a push to main, in one run on one commit. The suites' own files have only pull request and dispatched runs.
export const MAIN_WORKFLOW = "main-tests.yml"

function newest(runs) {
  if (runs.some((run) => !Number.isFinite(Date.parse(run.created_at)))) throw new Error("Cannot order runs without creation times")
  const [first, second] = [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
  if (second && Date.parse(first.created_at) === Date.parse(second.created_at) && !(first.id > second.id)) throw new Error("Cannot order simultaneous runs without distinct IDs")
  return first
}

// A release recorded as a second parent is already shipped. Earlier first-parent commits do not carry it.
export function releaseCandidates(head, cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  const last = git("rev-parse", "--verify", "refs/remotes/origin/release")
  git("merge-base", "--is-ancestor", last, head)
  const stable = /^\d+\.\d+\.\d+$/u
  const version = (sha) => JSON.parse(git("show", `${sha}:plugins/desk/plugin.json`)).version
  if (!stable.test(version(head))) return []
  const prior = version(last)
  if (!stable.test(prior) || git("log", "-1", "--format=%an <%ae> %s", last) !== `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com> Release Desk ${prior}`) {
    throw new Error("Cannot identify the last stable Desk release")
  }
  return git("rev-list", "--first-parent", "--ancestry-path", `${last}..${head}`).split("\n").slice(1)
}

function fullRun(run, sha) {
  if (run.head_branch !== "main" || run.head_sha !== sha) return false
  if (run.event !== "workflow_dispatch") return run.event === "push"
  if (!run.display_title) throw new Error("Cannot tell whether a dispatch ran in full")
  return !run.display_title.startsWith("Partial:")
}

const shaPattern = /^[a-f0-9]{40}$/u
const passed = (job) => job?.status === "completed" && job.conclusion === "success"

/**
 * Whether GitHub failed to start this run, so it says nothing about the code (#4956). Every attempt is read: a run can keep its number when a
 * re-run doesn't start, and a failed start must not hide an earlier attempt that did run. Anything unreadable counts as a run that did.
 */
export function neverStarted(repo, run, api) {
  if (run?.status !== "completed" || run.conclusion !== "startup_failure") return false
  const { total_count: total, jobs } = api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100`)
  return Array.isArray(jobs) && jobs.length === total && jobs.every((job) => job.status === "completed" && job.conclusion === "skipped")
}

// The default jobs endpoint can mix attempts. A partial rerun without both verdicts waits for full main CI.
function attemptJobs(repo, run, api) {
  if (![run.id, run.run_attempt].every((id) => Number.isSafeInteger(id) && id > 0)) return []
  // A finishing job can add its dependants between pages. Only a changed count warrants a fresh read.
  for (let read = 0; read < 3; read++) {
    const jobs = readJobPages(repo, run, api)
    if (jobs !== null) return jobs
  }
  return []
}

function readJobPages(repo, run, api) {
  // A 100-job page repeatedly timed out on #4778's second attempt. Keep the same 500-job limit.
  const pageSize = 50
  const jobs = []
  const seen = new Set()
  let count
  for (let page = 1; page <= 500 / pageSize; page++) {
    const { total_count: total, jobs: batch } = api(`repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=${pageSize}&page=${page}`)
    if (!Number.isSafeInteger(total) || total < 1 || total > 500 ||
        !Array.isArray(batch) || batch.length !== Math.min(pageSize, Math.max(0, total - jobs.length))) return []
    for (const job of batch) {
      if (!Number.isSafeInteger(job?.id) || job.id < 1 || seen.has(job.id) || typeof job.name !== "string" || !job.name.trim() ||
          job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha) return []
      seen.add(job.id)
      jobs.push(job)
    }
    count ??= total
    if (count !== total) return blockingJob(jobs, run.event) ? [] : null
    if (jobs.length === count) return jobs
  }
  return []
}

function unique(jobs, name) {
  const matches = jobs.filter((job) => job.name === name)
  return matches.length === 1 ? matches[0] : undefined
}

// GitHub removes a merged PR from run.pull_requests. The CI gate records github.sha, the actual test merge,
// not the base at job start or the PR's mutable title. Compare both parents and the resulting tree.
function testedMerge(repo, head, api) {
  const pr = api(`repos/${repo}/commits/${head}/pulls`).find((item) => item.merged_at && item.merge_commit_sha === head)
  if (pr?.base?.ref !== "main" || pr.base.repo?.full_name !== repo || !Number.isSafeInteger(pr.number) || !shaPattern.test(pr.head?.sha)) return false
  const commit = api(`repos/${repo}/commits/${head}`)
  const parent = commit.parents?.[0]?.sha
  const tree = commit.commit?.tree?.sha
  if (commit.sha !== head || !shaPattern.test(parent) || !shaPattern.test(tree)) return false
  let run
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs } = api(`repos/${repo}/actions/workflows/${PR_WORKFLOW}/runs?event=pull_request&head_sha=${pr.head.sha}&branch=${encodeURIComponent(pr.head.ref)}&per_page=100&page=${page}`)
    run = newest(workflow_runs.filter((item) => item.head_branch === pr.head.ref &&
      item.head_repository?.full_name === pr.head.repo?.full_name &&
      !(item.pull_requests?.length && item.pull_requests.every((link) => link.number !== pr.number && link.base?.ref !== "main"))))
    if (run || workflow_runs.length < 100) break
  }
  if (!passed(run) || run.event !== "pull_request" || run.path !== `.github/workflows/${PR_WORKFLOW}` || run.head_sha !== pr.head.sha ||
      run.repository?.full_name !== repo || !pr.head.repo?.full_name || !pr.head.ref ||
      !Array.isArray(run.pull_requests) || run.pull_requests.some((item) => item.number !== pr.number || item.head?.sha !== pr.head.sha ||
        item.base?.ref !== "main" || item.base.sha !== parent)) return false
  const jobs = attemptJobs(repo, run, api)
  const gate = unique(jobs, "CI gate")
  const windows = unique(jobs, WINDOWS_CHECK)
  if (!passed(gate) || !passed(windows) || blockingJob(jobs, run.event)) return false
  // A docs-only PR passes the required check without testing the code pending release underneath it.
  if (!Array.isArray(windows.steps) || !passed(unique(windows.steps, "Fail unless every shard reported and every file passed"))) return false
  const prefix = `Tested pull request ${pr.number} on main at merge `
  const markers = gate.steps?.filter((step) => step.name.startsWith(prefix))
  if (markers?.length !== 1 || !passed(markers[0])) return false
  const sha = markers[0].name.slice(prefix.length)
  if (!shaPattern.test(sha)) return false
  const tested = api(`repos/${repo}/commits/${sha}`)
  if (tested.sha !== sha || tested.parents?.length !== 2 || tested.parents[0].sha !== parent ||
      tested.parents[1].sha !== pr.head.sha || tested.commit?.tree?.sha !== tree) return false
  return `Pull request #${pr.number} passed both suites on ${sha} (run ${run.id}, attempt ${run.run_attempt}), matching the parent and tree of ${head}`
}

const MAC = "Linux / macOS checks"
const waitingForMac = new Set([MAC, "Linux / CI gate", "Linux / Report main health", "Linux / Start Desk release"])
// The whole run can still say queued when only one runner is missing (Main tests 53123662488).
const active = (item) => ["requested", "waiting", "pending", "queued", "in_progress"].includes(item?.status) && item.conclusion === null
const placeholder = (run) => run.event === "push" && run.run_attempt === 1
function beforeMac(run, jobs) {
  if (run.event !== "push" || run.path !== `.github/workflows/${MAIN_WORKFLOW}` || run.run_attempt < 2 ||
      !active(run)) return false
  if (!passed(unique(jobs, "Linux / Release checks")) || !passed(unique(jobs, "Linux / Main Windows / Windows suite")) ||
      !unique(jobs, MAC)) return false
  for (const job of jobs) {
    if (passed(job)) continue
    if (job.name === "Linux / Windows" && job.status === "completed" && job.conclusion === "skipped") continue
    if (!waitingForMac.has(job.name) || !active(job)) return false
  }
  return true
}

function blockingJob(jobs, event) {
  return jobs.find((job) => {
    if (passed(job)) return false
    // A PR is proof only after it finished. Main and dispatched runs can still be in progress.
    if (active(job)) return event === "pull_request"
    if (job.status !== "completed" || job.conclusion !== "skipped") return true
    if (event === "push") return job.name !== "Linux / Windows"
    if (["Quick checks", "CI gate", WINDOWS_CHECK].includes(job.name) || job.name.startsWith("desk runtime pack (")) return true
    return event !== "pull_request" && [MAC, "macOS checks", "Windows suite scope"].includes(job.name)
  })
}

function checkDispatches(repo, api, jobsFor, lastGreen) {
  for (const workflow of CI_WORKFLOWS) {
    let latest
    const seen = new Set()
    let count
    for (let page = 1; page <= 10; page++) {
      const result = api(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=100&event=workflow_dispatch&page=${page}`)
      count ??= result.total_count
      if (!Number.isSafeInteger(count) || count !== result.total_count ||
          result.workflow_runs?.length !== Math.min(100, count - seen.size)) return "Incomplete dispatch history"
      for (const run of result.workflow_runs) {
        if (!Number.isSafeInteger(run.id) || seen.has(run.id)) return "Unverified dispatch history"
        seen.add(run.id)
      }
      latest = newest(result.workflow_runs.filter(run => run.event === "workflow_dispatch" && fullRun(run, run.head_sha)))
      if (latest || seen.size === count) break
      if (page === 10) return "Cannot verify dispatches within the API limit"
    }
    if (!latest || (lastGreen && newest([lastGreen, latest]) === lastGreen) || passed(latest)) continue
    const jobs = active(latest) && jobsFor(latest)
    if (!jobs?.length || blockingJob(jobs, latest.event)) return `Failed or unverifiable ${workflow} dispatch on ${latest.head_sha}`
  }
  return null
}

// A job failure is visible before the CI gate finishes and before its report opens red-main.
// Walk back to the last full green push. Check every page before relying on its order.
function checkHistory(repo, api, jobsFor, proof) {
  const seen = new Set()
  let found = !proof
  let count
  for (let page = 1; page <= 10; page++) {
    const result = api(`repos/${repo}/actions/workflows/${MAIN_WORKFLOW}/runs?branch=main&per_page=100&event=push&page=${page}`)
    const batch = result.workflow_runs
    count ??= result.total_count
    if (!Number.isSafeInteger(count) || count !== result.total_count || !Array.isArray(batch) ||
        batch.length !== Math.min(100, count - seen.size)) return "Incomplete main run history"
    for (const run of batch) {
      if (!Number.isSafeInteger(run.id) || seen.has(run.id) || run.event !== "push" || run.head_branch !== "main" ||
          !shaPattern.test(run.head_sha)) return "Unverified main run history"
      seen.add(run.id)
    }
    for (const run of batch) {
      const selected = proof && run.head_sha === proof.head_sha
      if (selected) {
        if (run.id !== proof.id || run.run_attempt !== proof.run_attempt) return "The tested main attempt changed"
        found = true
      }
      if (passed(run)) return found ? checkDispatches(repo, api, jobsFor, run) : "The tested main run is no longer current"
      if (placeholder(run) && active(run) && !selected) continue
      if (!selected && run.status === "completed" && ["skipped", "cancelled"].includes(run.conclusion)) continue
      if (!selected && neverStarted(repo, run, api)) continue
      const detail = `${run.head_sha} (Main tests ${run.id}, attempt ${run.run_attempt})`
      if (!active(run)) return `No passing verdict on ${detail}: ${run.conclusion || run.status}`
      const jobs = jobsFor(run)
      const failed = blockingJob(jobs, run.event)
      if (failed) return `${failed.name} failed or stopped on ${detail}`
      if (!jobs.length || (selected && !beforeMac(run, jobs))) return `Incomplete or superseded checks on ${detail}`
    }
    if (seen.size === count) return found ? checkDispatches(repo, api, jobsFor) : "Missing the tested main attempt"
  }
  return "Cannot verify main's recent runs within the API limit"
}

// For each suite, only the latest full run on this exact main commit counts: main's shared run or one dispatched by hand.
export function mainVerified(sha, runsFor, jobsFor, unstarted = () => false) {
  const missing = new Set()
  let pending = 0
  let failed = 0
  const shared = runsFor(MAIN_WORKFLOW, sha).filter((candidate) => fullRun(candidate, sha))
  const main = newest(shared)
  const selected = new Map()
  for (const suite of CI_WORKFLOWS) {
    const run = newest([...shared, ...runsFor(suite, sha).filter((candidate) => fullRun(candidate, sha))])
    selected.set(suite, run)
    const workflow = shared.includes(run) ? MAIN_WORKFLOW : suite
    if (!run) { pending += 1; missing.add(`${workflow} has no run on this commit`) }
    else if (run.status !== "completed") { pending += 1; missing.add(`${workflow} is still running`) }
    else if (["cancelled", "skipped"].includes(run.conclusion) || unstarted(run)) { pending += 1; missing.add(`${workflow} finished ${run.conclusion}`) }
    else if (run.conclusion !== "success") { failed += 1; missing.add(`${workflow} finished ${run.conclusion}`) }
  }
  if (jobsFor) {
    let mainJobs
    for (const run of new Set(selected.values())) {
      if (!active(run) || placeholder(run) || (run !== main && run.event !== "workflow_dispatch")) continue
      const jobs = jobsFor(run)
      if (!jobs.length || blockingJob(jobs, run.event)) return { ok: false, waiting: false, reason: `Failed or unverifiable checks on ${sha} (run ${run.id})` }
      if (run === main) mainJobs = jobs
    }
    if (mainJobs && [...selected.values()].every(run => run === main || passed(run)) && beforeMac(main, mainJobs)) {
      return { ok: false, waiting: true, early: main,
        reason: `Linux and Windows passed on ${sha} (Main tests ${main.id}, attempt ${main.run_attempt}); macOS checks: ${unique(mainJobs, MAC).status}` }
    }
  }
  return { ok: missing.size === 0, waiting: pending > 0 && failed === 0, reason: [...missing].join("; ") }
}

// desk-release.yml names a run for the rc or stable release someone asked for. Past its push job, such a run only marks and reports.
export function requestedRelease(repo, api) {
  return api(`repos/${repo}/actions/workflows/desk-release.yml/runs?event=workflow_dispatch&per_page=30`).workflow_runs.some((run) =>
    run.status !== "completed" && /^Desk release, (rc|stable) requested$/u.test(run.display_title) &&
    !api(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`).jobs.some((job) => job.name === "Push the Desk release to main" && job.status === "completed"))
}

function firstParentRange(head, current) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
  git("merge-base", "--is-ancestor", head, current)
  const commits = git("rev-list", "--first-parent", `${head}..${current}`).split("\n")
  if (git("rev-parse", `${current}~${commits.length}`) !== head) throw new Error("The release input is not on main's first-parent history")
  return commits
}

// `api(path)` returns the parsed JSON of a GitHub API read; `redMain()` lists the open "main is red" issues as `{ label, shas }`, the commits whose failure each records.
// `releases` are the release commits on top of `head`, newest first.
export function gate({ repo, head, releases = [], event, api, redMain, candidates = () => [], hasFragments = () => true, requested = () => false, current, sinceProof = firstParentRange, previous = [] }) {
  const watch = new Set(previous)
  for (const ref of previous) {
    if (!/^\d+:\d+:[a-f0-9]{40}:(ready|mac|main|linux|windows)$/u.test(ref)) throw new Error("Invalid main attempt")
    const [id, attempt, sha] = ref.split(":")
    const run = api(`repos/${repo}/actions/runs/${id}`)
    if (run.id !== Number(id) || run.run_attempt !== Number(attempt) || run.head_sha !== sha || (!active(run) && !passed(run))) {
      return { red: [], stale: [], release: false, reason: `Run ${id} changed or stopped during the build` }
    }
  }
  const jobsFor = (run) => {
    if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo || !shaPattern.test(run.head_sha)) return []
    const jobs = attemptJobs(repo, run, api)
    const kind = run.event === "workflow_dispatch" ? (run.path === `.github/workflows/${PR_WORKFLOW}` ? "linux" : "windows")
      : beforeMac(run, jobs) ? "ready" : unique(jobs, MAC) ? "mac" : "main"
    if (kind === "linux" && !unique(jobs, "macOS checks")) return []
    if (jobs.length) watch.add(`${run.id}:${run.run_attempt}:${run.head_sha}:${kind}`)
    return jobs
  }
  const automatic = event === "push" || event === "confirm"
  const runs = (workflow, query) => {
    const result = api(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=100${query}`)
    if (!Array.isArray(result.workflow_runs)) throw new Error(`Missing workflow_runs for ${workflow}`)
    const page = Number(query.match(/&page=(\d+)/u)?.[1] ?? 1)
    if (result.total_count !== undefined && result.workflow_runs.length !== Math.min(100, Math.max(0, result.total_count - 100 * (page - 1)))) {
      throw new Error(`Incomplete workflow_runs for ${workflow}`)
    }
    return result.workflow_runs
  }
  const runsFor = (workflow, sha) => {
    // The API returns newest first and caps a filtered query at 1,000 runs. Never guess past that limit.
    for (let page = 1; page <= 10; page++) {
      const batch = runs(workflow, `&head_sha=${sha}&page=${page}`)
      if (batch.length < 100 || batch.some((run) => fullRun(run, sha))) return batch
    }
    throw new Error(`Cannot find the latest full ${workflow} run on ${sha} within the API limit`)
  }
  const verifiedOn = (sha, read = runsFor) => mainVerified(sha, read, jobsFor, (run) => neverStarted(repo, run, api))
  // A release commit's push starts its own run, which can replace the waiting run of the merge under it. A finished one answers for both; until then the merge under it may already have proof.
  let verified = null
  for (const sha of releases) {
    const status = verifiedOn(sha)
    if (status.waiting && !(automatic && status.early)) continue
    head = sha
    verified = status
    break
  }
  verified ??= verifiedOn(head)
  if (current && current !== head) {
    // A pending tip does not clear a failure underneath it. A newer full pass does, without replacing the built input.
    for (const sha of sinceProof(head, current)) {
      const status = verifiedOn(sha)
      if (status.ok) break
      if (!status.waiting) return { red: [], stale: [], release: false, reason: `main failed on ${sha}: ${status.reason}` }
    }
  }
  const carries = (failed) => {
    try { return ["ahead", "identical"].includes(api(`repos/${repo}/compare/${failed}...${head}`).status) } catch { return false }
  }
  const open = redMain()
  const stale = verified.ok ? open.filter((issue) => issue.shas.length > 0 && issue.shas.every(carries)).map((issue) => issue.label) : []
  const red = open.map((issue) => issue.label).filter((label) => !stale.includes(label))
  // The head's CI is still running and the open issues only record failures the head carries: the run that finishes decides (workflow_run), so this one releases nothing and does not fail.
  if (red.length > 0 && verified.waiting && open.every((issue) => issue.shas.length > 0 && issue.shas.every(carries))) {
    return { red: [], stale, release: false, reason: `waiting for CI on ${head.slice(0, 12)} (${verified.reason}); the release after CI decides (open: ${red.join(", ")})` }
  }
  if (red.length > 0) return { red, stale, release: false, reason: `main is red: ${red.join(", ")}` }

  if (requested()) return { red, stale, release: false, reason: "a requested rc or stable release is still publishing, and this run would take its changes; that release's run starts a new one" }
  if (verified.ok) return { red, stale, release: true, sha: head, watch: [...watch], reason: "main's own runs passed on this commit" }
  if (!verified.waiting) return { red, stale, release: false, reason: verified.reason }
  const releaseEarly = (sha, reason, early) => {
    const failure = checkHistory(repo, api, jobsFor, early)
    if (failure) return { red, stale, release: false, reason: failure }
    return { red, stale, release: true, sha, reason, pr: !early, watch: [...watch] }
  }
  if (automatic && verified.early) return releaseEarly(head, verified.reason, verified.early)

  const proof = event === "push" && testedMerge(repo, head, api)
  if (proof) return releaseEarly(head, proof)

  // Batch a burst of merges into one page per workflow. A full page can hide older runs.
  const history = candidates()
  if (history.length) {
    const recent = new Map([MAIN_WORKFLOW, ...CI_WORKFLOWS].map((workflow) => [workflow, runs(workflow, "")]))
    const lists = (workflow, sha) => recent.get(workflow).some((run) => fullRun(run, sha))
    for (const sha of history) {
      const candidate = verifiedOn(sha, (workflow) => {
        const page = recent.get(workflow)
        // Pushes left the suites' own lists, so those stay full of old runs: look up one commit there only when the shared run is missing too. The exact check below reads all three.
        return page.length === 100 && !lists(workflow, sha) && !lists(MAIN_WORKFLOW, sha) ? runsFor(workflow, sha) : page
      })
      if (candidate.waiting && !(automatic && candidate.early)) continue
      if (!candidate.ok && !candidate.early) return { red, stale, release: false, reason: `${sha}: ${candidate.reason}` }
      if (!hasFragments(sha)) break
      const exact = verifiedOn(sha)
      if (automatic && exact.early) return releaseEarly(sha, `${exact.reason}; ${head} is still waiting for CI.`, exact.early)
      if (!exact.ok) return { red, stale, release: false, reason: exact.reason }
      return { red, stale, release: true, sha, watch: [...watch], reason: `Both main runs passed on ${sha}; ${head} is still waiting for CI.` }
    }
  }
  return { red, stale, release: false, reason: `${verified.reason}; main's Linux and Windows results start the next automatic release check` }
}

// Only release commits sit between `head` and `tip`, and they add no code to test: proof on any of them, or on `head`, builds from the tip.
export const buildFrom = (proof, { head, releases, tip }) => ([head, ...releases].includes(proof) ? tip : proof)

// GitHub's API answers 502 to 504 now and then; a release gate that fails on one reports a red main that is not there.
export function gh(args, run = (a) => spawnSync("gh", a, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }), wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)) {
  let result
  for (let attempt = 0; attempt < 5; attempt++) {
    result = run(args)
    if (result.status === 0) return result.stdout
    if (!/\b50[234]\b|timed? ?out/i.test(result.stderr)) break
    wait(2000 * (attempt + 1))
  }
  throw new Error(`gh ${args.join(" ")} failed: ${result.stderr.trim()}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const repo = option("--repo")
  const head = option("--head")
  const event = option("--event")
  const tip = option("--tip") ?? head
  if (!repo || !head || !event) {
    console.error("usage: release-gate.mjs --repo <owner/name> --head <sha> --event <event> [--tip <sha>] [--current <sha>]")
    process.exit(2)
  }
  const api = (path) => JSON.parse(gh(["api", path]))
  const releases = tip === head ? [] : execFileSync("git", ["rev-list", "--first-parent", `${head}..${tip}`], { encoding: "utf8" }).trim().split("\n")
  const decision = gate({
    repo,
    head,
    releases,
    event,
    current: option("--current"),
    previous: process.env.PREVIOUS_ATTEMPTS?.split(" ").filter(Boolean),
    candidates: () => process.env.RELEASE_STAGE === "auto" ? releaseCandidates(head) : [],
    hasFragments: (sha) => execFileSync("git", ["ls-tree", "--name-only", `${sha}:plugins/desk/changelog.d`], { encoding: "utf8" })
      .split("\n").some((file) => file.endsWith(".md") && file !== "README.md"),
    requested: () => process.env.RELEASE_STAGE === "auto" && requestedRelease(repo, api),
    api,
    redMain: () => JSON.parse(gh(["issue", "list", "--repo", repo, "--state", "open", "--label", "red-main", "--json", "number,title,body,comments"])).map((issue) => ({
      label: `#${issue.number} ${issue.title}`,
      shas: [...new Set([issue.body, ...issue.comments.map((comment) => comment.body)].flatMap((text) => [...String(text).matchAll(/red-main-sha: ([0-9a-f]{40})/gu)].map((found) => found[1])))],
    })),
  })
  for (const label of decision.stale) console.error(`Not holding for ${label}: main's own CI passed on a commit that carries every failure it records; the run that turned green closes it.`)
  console.error(decision.reason)
  if (decision.red.length > 0) {
    console.error("::error::main is red, so nothing is released until these issues close:")
    for (const line of decision.red) console.error(line)
    process.exit(1)
  }
  console.log(`release=${decision.release}`)
  if (decision.release) {
    console.log(`head=${buildFrom(decision.sha, { head, releases, tip })}`)
    console.log(`proof=${decision.sha}`)
    console.log(`full=${!decision.pr}`)
    console.log(`watch=${(decision.watch ?? []).join(" ")}`)
  }
}
