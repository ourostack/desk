// Reruns the one job of a finished workflow run whose machine stopped answering (#4001), and the jobs that depend on it.
// Failed tests, a time limit and a cancellation all end the step they stop. A lost machine never reports its step's end, so
// GitHub closes the job with that step still in progress. Other failures in the run keep their result.
// Usage: node rerun-lost-machine.mjs with GH_TOKEN, GITHUB_REPOSITORY and RUN_ID set.

import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

/** The jobs GitHub closed while a step was still running. A job that passed counts as finished even if GitHub left a step's status behind. */
export function lostJobs(jobs) {
  return jobs.filter((job) => job.status === "completed" && job.conclusion !== "success" && (job.steps ?? []).some((step) => step.status === "in_progress"))
}

const realGh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

/** Returns what it did, in one sentence for the run's summary. */
export function main({ gh = realGh, env = process.env } = {}) {
  const base = `repos/${env.GITHUB_REPOSITORY}`
  const run = JSON.parse(gh("api", `${base}/actions/runs/${env.RUN_ID}`))
  // Main tests skips its first attempt, and main-turn.yml starts the second.
  const first = run.path === ".github/workflows/main-tests.yml" ? 2 : 1
  if (run.run_attempt !== first || run.status !== "completed") return "Nothing to do: the run was already started again."
  const pages = JSON.parse(gh("api", `${base}/actions/runs/${env.RUN_ID}/attempts/${first}/jobs?per_page=100`, "--paginate", "--slurp"))
  const jobs = pages.flatMap((page) => page.jobs)
  const lost = lostJobs(jobs)
  if (lost.length === 0) return "Nothing to do: every machine reported how its job ended."
  const names = lost.map((job) => `[${job.name}](${job.html_url}) on ${job.runner_name}`).join(", ")
  if (lost.length > 1) return `Left red: ${lost.length} machines stopped answering, so this isn't one bad machine. Look for a cause they share: ${names}.`
  // Cancelling a run stops its other unfinished jobs too. A lost machine leaves them to finish.
  if (run.conclusion === "cancelled" && jobs.some((job) => job.conclusion === "cancelled" && job !== lost[0])) return `Not rerun: other jobs were cancelled too, so someone may have cancelled the run. The machine that stopped answering was ${names}.`
  // A rerun of an older commit would cancel the newer commit's checks, because a pull request's runs share one concurrency group.
  if (run.event === "pull_request") {
    const head = encodeURIComponent(`${run.head_repository?.owner?.login}:${run.head_branch}`)
    const open = JSON.parse(gh("api", `${base}/pulls?state=open&head=${head}`))
    if (!open.some((pr) => pr.head.sha === run.head_sha)) return `Not rerun: the pull request has moved on or closed. The machine that stopped answering was ${names}.`
  }
  gh("api", "-X", "POST", `${base}/actions/jobs/${lost[0].id}/rerun`)
  return `Rerunning ${names}, whose machine stopped answering during "${lost[0].steps.find((step) => step.status === "in_progress").name}".`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const said = main()
  console.log(said)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${said}\n`)
}
