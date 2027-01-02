// Paces main's full suites. Every push to main makes a main-tests.yml run whose first attempt skips itself; `start` (main-turn.yml) waits until
// PACE_MS after the last start and re-runs the newest of them, so a day has at most 48 starts however many merges land.
// `base` (main-tests.yml) writes `base=<sha>` to $GITHUB_OUTPUT: the last commit whose tests started before this one, so `base..this commit` is
// what this run covers. It is empty when that commit could not be found. It also writes `share=<true|false>`: whether this run's test groups share
// machines. One run in TIMING_MS has each on its own instead, and its file times plan the groups (refresh-suite-durations.mjs).
import { appendFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { gh, neverStarted } from "./release-gate.mjs"

export const PACE_MS = 30 * 60_000
export const TIMING_MS = 6 * 60 * 60_000
// The artifact a timing run leaves, so the refresh and the next run can find it.
export const TIMING_ARTIFACT = "main-timing-run"
const NEARBY = 5
const POLL_MS = 10_000
const APPEAR_MS = 5 * 60_000
const CONFIRM_POLL_MS = 30_000
// A start that failed on 2 January 2027 said so after 3 minutes 37 seconds, and its run kept attempt number 1 until then (#4956).
const CONFIRM_MS = 10 * 60_000

// Whether a run's suites ran or are running. The first attempt is briefly unfinished before it ends skipped, so that alone is no start.
const startedIn = (repo, api) => (run) => !["cancelled", "skipped"].includes(run.conclusion) && (run.status === "completed" || run.run_attempt > 1) && !neverStarted(repo, run, api)

function listRuns(repo, api) {
  const { workflow_runs: runs } = api(`repos/${repo}/actions/workflows/main-tests.yml/runs?branch=main&event=push&per_page=100`)
  if (!Array.isArray(runs)) throw new Error("Missing workflow_runs")
  return runs.sort((a, b) => b.run_number - a.run_number)
}

/**
 * Starts the newest untested push to main once PACE_MS has passed since the last start, or nothing when a started run already carries it.
 * When GitHub fails to start that run, it is started once more. After a second failure the run still counts as untested, so the next merge's turn covers it.
 * It throws when it can't tell, and the workflow then starts its own commit's tests at once.
 */
export async function takeTurn({ repo, sha, api, rerun, now = Date.now, sleep = delay, log = () => {} }) {
  const started = startedIn(repo, api)
  const contains = (newer, older) => newer === older || api(`repos/${repo}/compare/${older}...${newer}`).status === "ahead"
  // The push that started this turn makes its test run at the same moment, and GitHub's list can lag behind it.
  const read = async () => {
    for (const until = now() + APPEAR_MS; ;) {
      const runs = listRuns(repo, api)
      const mine = runs.find((run) => run.head_sha === sha)
      if (mine?.status === "completed" || (mine && started(mine))) return { runs, mine }
      if (now() >= until) throw new Error(`No finished first attempt of Main tests on ${sha}`)
      await sleep(POLL_MS)
    }
  }
  const choose = ({ runs, mine }) => {
    // Near-simultaneous merges can be numbered out of order, so the commits decide which is newest and the number only limits how many are compared.
    let target = mine
    for (const run of runs) {
      if (["skipped", "startup_failure"].includes(run.conclusion) && run.run_number > mine.run_number - NEARBY && run !== target && !started(run) && contains(run.head_sha, target.head_sha)) target = run
    }
    // A run that carries the newest untested merge is itself among the newest started ones.
    return runs.filter(started).slice(0, NEARBY).some((run) => contains(run.head_sha, target.head_sha)) ? null : target
  }
  // Attempt 2 is the start. A later attempt, such as one failed job run again, must not hold back the next turn.
  const startedAt = (run) => Date.parse((run.run_attempt > 2 ? api(`repos/${repo}/actions/runs/${run.id}/attempts/2`) : run).run_started_at)
  const covered = "The newest merge is already in a test run, so there is nothing to start."
  const first = await read()
  if (!choose(first)) return covered
  const starts = first.runs.filter((run) => started(run) && Date.parse(run.run_started_at) + PACE_MS > now()).map(startedAt)
  const wait = starts.length === 0 ? 0 : Math.max(...starts) + PACE_MS - now()
  if (wait > 0) {
    log(`The last start was at ${new Date(Math.max(...starts)).toISOString()}; waiting ${Math.ceil(wait / 60_000)} min.`)
    await sleep(wait)
  }
  const target = choose(wait > 0 ? await read() : first)
  if (!target) return covered
  rerun(target.id)
  // The next turn starts as soon as this one ends, so it must find this start in the list. A failed start wakes no workflow, so only this turn can see it.
  try {
    let before = target
    let retried = false
    for (let until = now() + CONFIRM_MS; now() < until; await sleep(CONFIRM_POLL_MS)) {
      const run = listRuns(repo, api).find(({ id }) => id === target.id)
      // The list can still show the run as it was before this start.
      if (run && run.run_started_at !== before.run_started_at && neverStarted(repo, run, api)) {
        if (retried) {
          log(`::error::GitHub failed twice to start the tests on ${run.head_sha}: ${run.html_url}. The next merge's turn covers it, or re-run that run.`)
          return `No tests started on ${run.head_sha}.`
        }
        log(`::warning::GitHub failed to start the tests on ${run.head_sha}, so they are started once more.`)
        rerun(run.id)
        retried = true
        before = run
        until = now() + CONFIRM_MS
      } else if (run?.run_attempt > target.run_attempt && run.conclusion !== "startup_failure") break
    }
  } catch (error) {
    log(`::warning::Could not confirm the start: ${error.message}`)
  }
  return `Started the tests on ${target.head_sha}: ${target.html_url}`
}

/** The newest commit underneath `sha` whose tests started, or "". */
export function lastTested({ repo, runId, sha, api }) {
  const started = startedIn(repo, api)
  return listRuns(repo, api).find((run) => run.id !== runId && started(run) && api(`repos/${repo}/compare/${run.head_sha}...${sha}`).status === "ahead")?.head_sha ?? ""
}

/** The main runs that timed each file on its own, newest first, as { id, at }. */
export function timingRuns({ repo, api }) {
  const { artifacts } = api(`repos/${repo}/actions/artifacts?name=${TIMING_ARTIFACT}&per_page=100`)
  if (!Array.isArray(artifacts)) throw new Error("Missing artifacts")
  // A rerun of the same run leaves a second one.
  return [...new Map(artifacts.filter((item) => item.workflow_run?.head_branch === "main").map((item) => [item.workflow_run.id, { id: item.workflow_run.id, at: Date.parse(item.created_at) }])).values()].sort((a, b) => b.at - a.at)
}

/** Whether this run times main's files on their own. A full rerun gives every group its own machine: a lost base job may have left no mark, and replacing all old shards is safe. */
export function timingDue({ repo, runId, attempt, api, now = Date.now }) {
  const runs = timingRuns({ repo, api })
  if (attempt > 2) return true
  return !runs.some((run) => run.at + TIMING_MS > now())
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID, GITHUB_SHA: sha, GITHUB_OUTPUT } = process.env
  const api = (path) => JSON.parse(gh(["api", path]))
  if (process.argv[2] === "start") {
    console.log(await takeTurn({ repo, sha, api, rerun: (id) => gh(["api", "--method", "POST", `repos/${repo}/actions/runs/${id}/rerun`]), log: console.log }))
  } else {
    const base = lastTested({ repo, runId: Number(GITHUB_RUN_ID), sha, api })
    console.log(base ? `These tests cover ${base}..${sha}` : `Could not find the last commit tested before ${sha}, so these tests may cover earlier merges too.`)
    appendFileSync(GITHUB_OUTPUT, `base=${base}\n`)
    const due = timingDue({ repo, runId: Number(GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT), api })
    console.log(due ? "This run times each file on its own, so every test group gets a machine." : "Up to four test groups share a machine.")
    appendFileSync(GITHUB_OUTPUT, `share=${!due}\n`)
  }
}
