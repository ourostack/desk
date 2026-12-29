// Chooses the newest release input on main without waiting for a run.
// Pull requests run every check, so a merge whose pull request was tested against the main it landed on needs no second run. When
// main moved while the pull request's checks ran, two green pull requests could combine into a broken main, so the release holds
// until main's own run on that commit has passed, and the passing run starts the release again (desk-release.yml, workflow_run).
// While the judged commit's own CI is still running, an open "main is red" issue whose failures the commit carries does not fail the run: it exits 0 and releases nothing, and the release after CI decides.
// A "main is red" issue (report-main-health.sh) holds every release, unless the commit being judged carries every failure the issue records and
// main's own CI passed on it: the issue is then only waiting for the run that closes it, and the code is what the gate judges.
// Usage: node release-gate.mjs --repo <owner/name> --head <sha> --event <push|workflow_dispatch|schedule> [--tip <sha>] [--current <sha>]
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

// A job can start long after GitHub prepared its merge. A timestamp window cannot identify the tested base.
function testedMerge(repo, head, api) {
  const pr = api(`repos/${repo}/commits/${head}/pulls`).find((item) => item.merged_at && item.merge_commit_sha === head)
  if (!pr || !/^[a-f0-9]{40}$/u.test(pr.head?.sha)) return false
  const commit = api(`repos/${repo}/commits/${head}`)
  const parent = commit.parents?.[0]?.sha
  if (commit.sha !== head || !/^[a-f0-9]{40}$/u.test(parent)) return false
  const run = newest(api(`repos/${repo}/actions/workflows/${PR_WORKFLOW}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=30`).workflow_runs)
  return run?.event === "pull_request" && run.head_sha === pr.head.sha && run.status === "completed" && run.conclusion === "success" &&
    run.pull_requests?.some((item) => item.number === pr.number && item.head?.sha === pr.head.sha && item.base?.ref === "main" && item.base.sha === parent) &&
    ranWindows(repo, run.id, api)
}

// A draft's run passes without the Windows suite, and so did every run before the suite joined this workflow (#4067).
function ranWindows(repo, id, api) {
  for (let page = 1; page <= 5; page += 1) {
    const { jobs } = api(`repos/${repo}/actions/runs/${id}/jobs?per_page=100&page=${page}`)
    const verdict = jobs.find((job) => job.name === WINDOWS_CHECK)
    if (verdict) return verdict.conclusion === "success"
    if (jobs.length < 100) return false
  }
  return false
}

// For each suite, only the latest full run on this exact main commit counts: main's shared run or one dispatched by hand.
export function mainVerified(sha, runsFor) {
  const missing = new Set()
  let pending = 0
  let failed = 0
  const shared = runsFor(MAIN_WORKFLOW, sha).filter((candidate) => fullRun(candidate, sha))
  for (const suite of CI_WORKFLOWS) {
    const run = newest([...shared, ...runsFor(suite, sha).filter((candidate) => fullRun(candidate, sha))])
    const workflow = shared.includes(run) ? MAIN_WORKFLOW : suite
    if (!run) { pending += 1; missing.add(`${workflow} has no run on this commit`) }
    else if (run.status !== "completed") { pending += 1; missing.add(`${workflow} is still running`) }
    else if (["cancelled", "skipped"].includes(run.conclusion)) { pending += 1; missing.add(`${workflow} finished ${run.conclusion}`) }
    else if (run.conclusion !== "success") { failed += 1; missing.add(`${workflow} finished ${run.conclusion}`) }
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
export function gate({ repo, head, releases = [], event, api, redMain, candidates = () => [], hasFragments = () => true, requested = () => false, current, sinceProof = firstParentRange }) {
  const runs = (workflow, query) => {
    const result = api(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=100${query}`)
    if (!Array.isArray(result.workflow_runs)) throw new Error(`Missing workflow_runs for ${workflow}`)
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
  // A release commit's push starts its own run, which can replace the waiting run of the merge under it. A finished one answers for both; until then the merge under it may already have proof.
  let verified = null
  for (const sha of releases) {
    const status = mainVerified(sha, runsFor)
    if (status.waiting) continue
    head = sha
    verified = status
    break
  }
  verified ??= mainVerified(head, runsFor)
  if (current && current !== head) {
    // A pending tip does not clear a failure underneath it. A newer full pass does, without replacing the built input.
    for (const sha of sinceProof(head, current)) {
      const status = mainVerified(sha, runsFor)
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
  if (verified.ok) return { red, stale, release: true, sha: head, reason: "main's own runs passed on this commit" }
  if (!verified.waiting) return { red, stale, release: false, reason: verified.reason }

  if (event === "push" && testedMerge(repo, head, api)) {
    return { red, stale, release: true, sha: head, pr: true, reason: "the pull request's run passed both suites against the parent of this merge" }
  }

  // Batch a burst of merges into one page per workflow. A full page can hide older runs.
  const history = candidates()
  if (history.length) {
    const recent = new Map([MAIN_WORKFLOW, ...CI_WORKFLOWS].map((workflow) => [workflow, runs(workflow, "")]))
    const lists = (workflow, sha) => recent.get(workflow).some((run) => fullRun(run, sha))
    for (const sha of history) {
      const candidate = mainVerified(sha, (workflow) => {
        const page = recent.get(workflow)
        // Pushes left the suites' own lists, so those stay full of old runs: look up one commit there only when the shared run is missing too. The exact check below reads all three.
        return page.length === 100 && !lists(workflow, sha) && !lists(MAIN_WORKFLOW, sha) ? runsFor(workflow, sha) : page
      })
      if (candidate.waiting) continue
      if (!candidate.ok) return { red, stale, release: false, reason: `${sha}: ${candidate.reason}` }
      if (!hasFragments(sha)) break
      const exact = mainVerified(sha, runsFor)
      if (!exact.ok) return { red, stale, release: false, reason: exact.reason }
      return { red, stale, release: true, sha, reason: `Both main runs passed on ${sha}; ${head} is still waiting for CI.` }
    }
  }
  return { red, stale, release: false, reason: `${verified.reason}; main's run starts the release when it passes` }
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
  }
}
