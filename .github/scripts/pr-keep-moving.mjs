// Keeps open pull requests moving. For each open PR from this repository, it comments once per head commit (a plain
// comment, no @mention: lanes push as one person, so a mention only lands in his inbox):
//   - conflicts with main: names the conflicting files;
//   - a required check is red on a non-draft: names the failing checks, and when the branch is behind main says so, because a rerun
//     reuses the old tree and only a new head can pick up a fix that already landed.
// It does not update branches itself: a push made with the workflow's own token starts no pull_request run, so the
// required checks would sit stale and hold the merge. A PR that is merely behind with nothing red is left alone.
// Usage: node pr-keep-moving.mjs [--dry-run] from a full checkout with GH_TOKEN and GITHUB_REPOSITORY set, and SWEEP set
// to "conflicts" or "checks". Each sweep sends only its own kind of notice, so the two can run at once.

import { execFileSync, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

export const MARKER = "<!-- pr-keep-moving"

/**
 * The checks of each workflow's newest run. Marking a draft ready cancels its run and starts another on the same commit, and the cancelled
 * run's "CI gate" stays red until the new run reaches its own.
 */
export function currentChecks(rows) {
  const run = (row) => Number(/\/actions\/runs\/(\d+)/u.exec(row.detailsUrl ?? "")?.[1] ?? 0)
  const newest = new Map()
  for (const row of rows) newest.set(row.workflowName, Math.max(run(row), newest.get(row.workflowName) ?? 0))
  return rows.filter((row) => !run(row) || run(row) === newest.get(row.workflowName))
}

/** What to do for one PR: "conflict", "red" or "none". `required` names the required checks; `checks` are { name, conclusion } rows. */
export function decide({ isDraft, mergeable, behind, checks, required }) {
  if (mergeable === "CONFLICTING") return { action: "conflict" }
  if (isDraft) return { action: "none" }
  const red = checks.filter((c) => required.includes(c.name) && ["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"].includes(c.conclusion)).map((c) => c.name)
  if (red.length === 0) return { action: "none" }
  return { action: "red", red, behind }
}

/** The comment for `kind` on the commit `sha`; the marker lets a later run see it was already sent. */
export function message({ kind, sha, files = [], red = [], behind = false }) {
  const mark = `${MARKER} ${kind} ${sha} -->`
  if (kind === "conflict") {
    return `${mark}\nThis branch conflicts with main in ${files.length > 0 ? files.map((f) => `\`${f}\``).join(", ") : "files git did not name"}. Merge main in and resolve it; auto-merge cannot proceed until you do.`
  }
  return `${mark}\nRequired check${red.length > 1 ? "s" : ""} ${red.map((n) => `\`${n}\``).join(", ")} failed on ${sha.slice(0, 9)}. Read the failing job, fix the cause (not a rerun) and push; a random failure gets its own issue first.${behind ? " This branch is behind main, so merge main in: a rerun would reuse the old tree and miss any fix that has landed." : ""}`
}

export const alreadySent = (comments, kind, sha) => comments.some((c) => (c.body ?? "").includes(`${MARKER} ${kind} ${sha} -->`))

const realGh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

// Whether each open PR has a red check, not which. Asking for every check on every open PR at once made GitHub time out
// or answer with nothing.
const RED_PRS = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number isDraft baseRefName headRefOid mergeable isCrossRepository statusCheckRollup { state } }
    }
  }
}`

function redPullRequests(gh, repo) {
  const [owner, name] = repo.split("/")
  const pages = JSON.parse(gh("api", "graphql", "--paginate", "--slurp", "-f", `query=${RED_PRS}`, "-f", `owner=${owner}`, "-f", `name=${name}`))
  return pages.flatMap((page) => page.data.repository.pullRequests.nodes)
    .filter((pr) => !pr.isDraft && ["FAILURE", "ERROR"].includes(pr.statusCheckRollup?.state))
}

const pauseFiveSeconds = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)

/** Tries a read three times when GitHub itself fails: a sweep that fails puts a red cross on main's newest commit. A comment is never retried, because it may have been posted. */
function retryingReads(gh, pause) {
  return (...args) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return gh(...args)
      } catch (error) {
        if (attempt === 3 || args[1] === "comment" || !/HTTP 5\d\d|unexpected end of JSON input/u.test(`${error.message}\n${error.stderr ?? ""}`)) throw error
        pause()
      }
    }
  }
}

// The full checkout already has same-repository heads. Read the exact commit the marker will name, never check it out.
function conflictingFiles(base, sha, cwd) {
  const result = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, sha], { cwd, encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status === 0) return null
  // Exit 1 also means an object is missing. Only a completed merge writes a tree id and NUL-separated paths.
  if (result.status !== 1 || !result.stdout) throw new Error(`Cannot check ${sha} against main: ${result.stderr.trim()}`)
  return result.stdout.split("\0").slice(1).filter(Boolean)
}

export function main(argv, { gh: runGh = realGh, env = process.env, cwd, pause = pauseFiveSeconds } = {}) {
  const gh = retryingReads(runGh, pause)
  const dry = argv.includes("--dry-run")
  const repo = env.GITHUB_REPOSITORY
  const fields = "number,isDraft,baseRefName,headRefOid,mergeable,isCrossRepository"
  if (!["conflicts", "checks"].includes(env.SWEEP)) throw new Error(`Set SWEEP to "conflicts" or "checks"; it is ${JSON.stringify(env.SWEEP)}.`)
  const conflictsOnly = env.SWEEP === "conflicts"
  const view = (number) => JSON.parse(gh("pr", "view", String(number), "-R", repo, "--json", `${fields},state${conflictsOnly ? "" : ",mergeStateStatus,statusCheckRollup"}`))
  const required = conflictsOnly ? [] : JSON.parse(gh("api", `repos/${repo}/rules/branches/main`, "-q", "[.[]|select(.type==\"required_status_checks\")|.parameters.required_status_checks[].context]"))
  // gh reads page after page up to the limit, so this is every open PR, not the newest page.
  const prs = conflictsOnly ? JSON.parse(gh("pr", "list", "-R", repo, "--state", "open", "--json", fields, "-L", "1000")) : redPullRequests(gh, repo)
  const failures = []
  let mainSha
  for (const pr of prs) {
    if (pr.isCrossRepository || ((pr.isDraft || pr.mergeable !== "MERGEABLE") && pr.baseRefName !== "main")) continue
    const sha = pr.headRefOid
    let mergeable = pr.mergeable
    let files
    // GitHub can still be computing mergeability after either side moves. Git can answer now.
    const checkWithGit = mergeable === "UNKNOWN" || mergeable === "CONFLICTING"
    if (checkWithGit) {
      try {
        mainSha ??= execFileSync("git", ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { cwd, encoding: "utf8" }).trim()
        files = conflictingFiles(mainSha, sha, cwd)
      } catch (error) {
        failures.push(`#${pr.number}: ${error.message}`)
        continue
      }
      mergeable = files ? "CONFLICTING" : "MERGEABLE"
    }
    if ((mergeable === "CONFLICTING") !== conflictsOnly) continue
    const kind = conflictsOnly ? "conflict" : "red"
    const comments = JSON.parse(gh("api", `repos/${repo}/issues/${pr.number}/comments`, "--paginate", "--slurp")).flat()
    if (alreadySent(comments, kind, sha)) continue
    // The workflow's queue serializes sweeps of one kind, not pushes. Recheck after the merge and comment reads.
    const current = view(pr.number)
    if (current.state !== "OPEN" || current.isCrossRepository || current.headRefOid !== sha || current.baseRefName !== pr.baseRefName) continue
    // Leave the marker for the next conflict sweep if this checkout tested an older base.
    // Ask for main itself: a PR's own baseRefOid stays at an older commit after main moves.
    if (checkWithGit && gh("api", `repos/${repo}/git/ref/heads/main`, "-q", ".object.sha").trim() !== mainSha) continue
    if (kind === "conflict" && current.mergeable === "MERGEABLE") continue
    if (kind === "red" && current.mergeable === "CONFLICTING") continue
    const checks = currentChecks(current.statusCheckRollup ?? []).map((c) => ({ name: c.name ?? c.context, conclusion: c.conclusion ?? c.state }))
    const decision = decide({ isDraft: current.isDraft, mergeable, behind: current.mergeStateStatus === "BEHIND", checks, required })
    if (decision.action !== kind) continue
    const body = message({ kind, sha, files, red: decision.red, behind: decision.behind })
    console.log(`#${pr.number}: ${decision.action}`)
    if (dry) continue
    gh("pr", "comment", String(pr.number), "-R", repo, "--body", body)
  }
  if (failures.length) throw new Error(failures.join("\n"))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2))
