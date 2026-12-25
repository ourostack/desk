// Chooses the newest release input on main without waiting for a run.
// Pull requests run every check, so a merge whose pull request was tested against the main it landed on needs no second run. When
// main moved while the pull request's checks ran, two green pull requests could combine into a broken main, so the release holds
// until main's own run on that commit has passed, and the passing run starts the release again (desk-release.yml, workflow_run).
// While the judged commit's own CI is still running, an open "main is red" issue whose failures the commit carries does not fail the run: it exits 0 and releases nothing, and the release after CI decides.
// A "main is red" issue (report-main-health.sh) holds every release, unless the commit being judged carries every failure the issue records and
// main's own CI passed on it: the issue is then only waiting for the run that closes it, and the code is what the gate judges.
// Usage: node release-gate.mjs --repo <owner/name> --head <sha> --tip <sha> --event <push|workflow_run|workflow_dispatch|schedule> [--trigger-conclusion <conclusion>]
// Prints the decision and selected commit for Actions, and a reason on stderr.
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

export const CI_WORKFLOWS = ["desk-mcp-tests.yml", "desk-windows-suite.yml"]

const isReleaseCommit = (commit) => commit.author?.login === "github-actions[bot]" && /^Release Desk \d+\.\d+\.\d+(-(alpha|rc)\.\d+)?$/u.test(commit.commit?.message?.split("\n")[0])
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

// True when nothing but release commits landed on main after the pull request's checks started, so the tree they tested is main's tree.
export function movedSince(sha, commitsSince) {
  return commitsSince.some((commit) => commit.sha !== sha && !isReleaseCommit(commit))
}

// Only the latest full run of each workflow on this exact main commit counts.
export function mainVerified(sha, runsFor) {
  const missing = []
  let pending = 0
  let failed = 0
  for (const workflow of CI_WORKFLOWS) {
    const full = runsFor(workflow, sha).filter((candidate) => {
      if (candidate.head_branch !== "main" || candidate.head_sha !== sha) return false
      if (candidate.event !== "workflow_dispatch") return candidate.event === "push"
      if (!candidate.display_title) throw new Error(`Cannot tell whether ${workflow} ran in full`)
      return !candidate.display_title.startsWith("Partial:")
    })
    const run = newest(full)
    if (!run) { pending += 1; missing.push(`${workflow} has no run on this commit`) }
    else if (run.status !== "completed") { pending += 1; missing.push(`${workflow} is still running`) }
    else if (["cancelled", "skipped"].includes(run.conclusion)) { pending += 1; missing.push(`${workflow} finished ${run.conclusion}`) }
    else if (run.conclusion !== "success") { failed += 1; missing.push(`${workflow} finished ${run.conclusion}`) }
  }
  return { ok: missing.length === 0, waiting: pending > 0 && failed === 0, reason: missing.join("; ") }
}

// `api(path)` returns the parsed JSON of a GitHub API read; `redMain()` lists the open "main is red" issues as `{ label, shas }`, the commits whose failure each records.
export function gate({ repo, head, event, trigger = {}, api, redMain, candidates = () => [], hasFragments = () => true }) {
  const runs = (workflow, query) => {
    const result = api(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=100${query}`)
    if (!Array.isArray(result.workflow_runs)) throw new Error(`Missing workflow_runs for ${workflow}`)
    return result.workflow_runs
  }
  const runsFor = (workflow, sha) => runs(workflow, `&head_sha=${sha}`)
  const verified = mainVerified(head, runsFor)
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

  if (event === "workflow_run" && trigger.conclusion !== "success") return { red, stale, release: false, reason: `the run that finished is ${trigger.conclusion}` }
  if (verified.ok) return { red, stale, release: true, sha: head, reason: "main's own runs passed on this commit" }
  if (!verified.waiting) return { red, stale, release: false, reason: verified.reason }

  let reason = verified.reason
  if (event === "push") {
    const prs = api(`repos/${repo}/commits/${head}/pulls`)
    const pr = prs.find((candidate) => candidate.merged_at && candidate.merge_commit_sha === head)
    if (pr) {
      const prRuns = api(`repos/${repo}/actions/workflows/desk-mcp-tests.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=30`).workflow_runs ?? []
      const run = newest(prRuns)
      if (run?.conclusion === "success") {
        const commits = api(`repos/${repo}/commits?sha=${head}&since=${run.run_started_at}&per_page=100`)
        if (!movedSince(head, commits)) return { red, stale, release: true, sha: head, reason: `#${pr.number} was tested against the main it landed on` }
        reason = `main moved while #${pr.number}'s checks ran (${verified.reason})`
      }
    }
  }

  // Batch a burst of merges into one page per workflow. A full page can hide older runs.
  const history = candidates()
  if (history.length) {
    const recent = new Map(CI_WORKFLOWS.map((workflow) => [workflow, runs(workflow, "")]))
    for (const sha of history) {
      const candidate = mainVerified(sha, (workflow) => {
        const page = recent.get(workflow)
        return page.length === 100 && !page.some((run) => run.head_sha === sha) ? runsFor(workflow, sha) : page
      })
      if (candidate.waiting) continue
      if (!candidate.ok) return { red, stale, release: false, reason: `${sha}: ${candidate.reason}` }
      if (!hasFragments(sha)) break
      const exact = mainVerified(sha, runsFor)
      if (!exact.ok) return { red, stale, release: false, reason: exact.reason }
      return { red, stale, release: true, sha, reason: `Both main runs passed on ${sha}; ${head} is still waiting for CI.` }
    }
  }
  return { red, stale, release: false, reason: `${reason}; main's run starts the release when it passes` }
}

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
  if (!repo || !head || !event) {
    console.error("usage: release-gate.mjs --repo <owner/name> --head <sha> --tip <sha> --event <event> [--trigger-conclusion <conclusion>]")
    process.exit(2)
  }
  const decision = gate({
    repo,
    head,
    event,
    trigger: { conclusion: option("--trigger-conclusion") },
    candidates: () => process.env.RELEASE_STAGE === "auto" ? releaseCandidates(head) : [],
    hasFragments: (sha) => execFileSync("git", ["ls-tree", "--name-only", `${sha}:plugins/desk/changelog.d`], { encoding: "utf8" })
      .split("\n").some((file) => file.endsWith(".md") && file !== "README.md"),
    api: (path) => JSON.parse(gh(["api", path])),
    redMain: () => JSON.parse(gh(["issue", "list", "--repo", repo, "--state", "open", "--label", "red-main", "--json", "number,title,body,comments"])).map((issue) => ({
      label: `#${issue.number} ${issue.title}`,
      shas: [...new Set([issue.body, ...issue.comments.map((comment) => comment.body)].flatMap((text) => [...String(text).matchAll(/red-main-sha: ([0-9a-f]{40})/gu)].map((found) => found[1])))],
    })),
  })
  for (const label of decision.stale) console.error(`Not holding for ${label}: main's own CI passed on ${head.slice(0, 12)}, which carries every failure it records; the run that turned green closes it.`)
  console.error(decision.reason)
  if (decision.red.length > 0) {
    console.error("::error::main is red, so nothing is released until these issues close:")
    for (const line of decision.red) console.error(line)
    process.exit(1)
  }
  console.log(`release=${decision.release}`)
  if (decision.release) console.log(`head=${decision.sha === head ? option("--tip") ?? head : decision.sha}`)
}
