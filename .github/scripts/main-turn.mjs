// Decides when a push to main starts the full suites (main-tests.yml). Starts are at least PACE_MS apart, so a day has at most 48 of them however
// many merges land. The caller holds the only turn while this waits, and the newest merge waits behind it.
// Writes `base=<sha>` to $GITHUB_OUTPUT: the last commit whose tests started before this one, so `base..this commit` is what this run covers. It is empty when that commit could not be found.
import { appendFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { gh } from "./release-gate.mjs"

export const PACE_MS = 30 * 60_000
export const TURN_JOB = "Wait for a turn"
const CANCEL_WAIT_MS = 2 * 60_000

// When this run's turn ended and its suites started, or null when it was replaced or is still waiting.
function startedAt(run, { repo, api }) {
  if (["cancelled", "skipped"].includes(run.conclusion)) return null
  for (let page = 1; page <= 5; page++) {
    const { jobs } = api(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`)
    const turn = jobs.find((job) => job.name === TURN_JOB)
    if (turn) return turn.status === "completed" && !["cancelled", "skipped"].includes(turn.conclusion) ? Date.parse(turn.completed_at) : null
    if (jobs.length < 100) return null
  }
  return null
}

/**
 * Waits for this run's turn and resolves `{ base, reason }` when the suites should run. When a newer merge takes the turn instead, it asks GitHub
 * to cancel this run and never resolves in practice. Any failed lookup starts the suites: an extra run costs machines, a missing one leaves main untested.
 */
export async function takeTurn({ repo, runId, runNumber, sha, before, attempt = 1, api, cancel, now = Date.now, sleep = delay, log = () => {} }) {
  const list = () => {
    const { workflow_runs: runs } = api(`repos/${repo}/actions/workflows/main-tests.yml/runs?branch=main&event=push&per_page=100`)
    if (!Array.isArray(runs)) throw new Error("Missing workflow_runs")
    return runs.sort((a, b) => b.run_number - a.run_number)
  }
  let base = ""
  try {
    const runs = list()
    // The first run ever has nothing before it but the push itself.
    if (runs.every((run) => run.id === runId)) base = before
    let last = null
    for (const run of runs) {
      if (run.id === runId) continue
      const started = startedAt(run, { repo, api })
      if (started === null) continue
      last ??= started
      // A re-run or an out-of-order turn can find a newer commit already started; that one is not underneath this commit.
      if (api(`repos/${repo}/compare/${run.head_sha}...${sha}`).status === "ahead") {
        base = run.head_sha
        break
      }
    }
    if (attempt > 1) return { base, reason: "A re-run starts at once." }
    const wait = last === null ? 0 : last + PACE_MS - now()
    // Yielding only after a wait bounds it to once per start: the run that takes over finds the wait already served, so a steady stream of merges cannot keep pushing the start back.
    if (!(wait > 0)) return { base, reason: "The last start was at least 30 minutes ago." }
    log(`The last start was at ${new Date(last).toISOString()}; waiting ${Math.ceil(wait / 60_000)} min.`)
    await sleep(wait)
    const newer = list().find((run) => run.run_number > runNumber && run.conclusion !== "cancelled")
    if (newer) {
      log(`${newer.head_sha.slice(0, 12)} is newer and carries this commit, so it takes the turn: ${newer.html_url}`)
      cancel()
      await sleep(CANCEL_WAIT_MS)
      return { base, reason: "GitHub did not stop this run, so it goes on." }
    }
    return { base, reason: "Waited, and nothing newer is waiting." }
  } catch (error) {
    return { base, reason: `::warning::Could not work out the turn, so the suites start now: ${error.message}` }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID, GITHUB_RUN_NUMBER, GITHUB_SHA: sha, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, BEFORE: before } = process.env
  const { base, reason } = await takeTurn({
    repo, sha, before, runId: Number(GITHUB_RUN_ID), runNumber: Number(GITHUB_RUN_NUMBER), attempt: Number(GITHUB_RUN_ATTEMPT),
    api: (path) => JSON.parse(gh(["api", path])),
    cancel: () => gh(["api", "--method", "POST", `repos/${repo}/actions/runs/${GITHUB_RUN_ID}/cancel`]),
    log: console.log,
  })
  console.log(reason)
  console.log(base ? `These tests cover ${base}..${sha}` : `Could not find the last commit tested before ${sha}, so these tests may cover earlier merges too.`)
  appendFileSync(GITHUB_OUTPUT, `base=${base}\n`)
}
