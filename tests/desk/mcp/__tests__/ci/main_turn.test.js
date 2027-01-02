// main-turn.yml starts main's full suites at most once per 30 minutes. These tests drive the turn script with a fake clock and a fake Actions API.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import path from "node:path"
import { pathToFileURL } from "node:url"

const scripts = path.resolve(import.meta.dirname, "..", "..", "..", "..", "..", ".github", "scripts")
const { PACE_MS, TIMING_MS, lastTested, takeTurn, timingDue, timingRuns } = await import(pathToFileURL(path.join(scripts, "main-turn.mjs")).href)

const MIN = 60_000
const shaOf = (number) => String(number).padStart(40, "0")

// Main is a line of merges numbered from 1, each with the Main tests run its push made. A first attempt ends skipped; a re-run is a start.
function world() {
  const runs = []
  const w = {
    time: Date.parse("2026-12-28T00:00:00Z"), runs, starts: [], api: (route) => {
      const compared = /compare\/(\d{40})\.\.\.(\d{40})$/u.exec(route)
      if (compared) return { status: Number(compared[2]) > Number(compared[1]) ? "ahead" : "behind" }
      assert.match(route, /workflows\/main-tests\.yml\/runs\?branch=main&event=push&/u)
      return { workflow_runs: runs.map((run) => ({ ...run })) }
    },
    merge: (extra = {}) => {
      const number = runs.length + 1
      runs.push({ id: number, run_number: number, head_sha: shaOf(number), status: "completed", conclusion: "skipped", run_attempt: 1, run_started_at: new Date(w.time).toISOString(), html_url: `run/${number}`, ...extra })
      return runs.at(-1)
    },
    rerun: (id) => {
      w.starts.push({ id, at: w.time })
      Object.assign(runs[id - 1], { status: "in_progress", conclusion: null, run_attempt: 2, run_started_at: new Date(w.time).toISOString() })
    },
    take: (run, extra = {}) => takeTurn({ repo: "o/r", sha: run.head_sha, api: w.api, rerun: w.rerun, now: () => w.time, sleep: async (ms) => { w.time += ms }, ...extra }),
    base: (run) => lastTested({ repo: "o/r", runId: run.id, sha: run.head_sha, api: w.api }),
  }
  return w
}

test("a merge starts at once after a quiet half hour; otherwise the turn waits out the rest and starts the newest merge, whose own turn then has nothing to do", async () => {
  const w = world()
  await w.take(w.merge())
  const start = w.time
  assert.deepEqual(w.starts, [{ id: 1, at: start }])
  w.time += 10 * MIN
  const waiting = w.merge()
  await w.take(waiting, { sleep: async (ms) => { w.time += ms; w.merge() } })
  assert.deepEqual(w.starts.at(-1), { id: 3, at: start + PACE_MS })
  assert.equal(w.base(w.runs[2]), shaOf(1), "the merge in between is covered too")
  assert.match(await w.take(w.runs[2]), /nothing to start/u)
  assert.equal(w.starts.length, 2)
  w.time += PACE_MS + MIN
  await w.take(w.merge())
  assert.deepEqual(w.starts.at(-1), { id: 4, at: w.time })
})

test("a merge every 5 minutes for a day starts at most 49 runs, never leaves an hour without one, and leaves no merge uncovered", async () => {
  const w = world()
  const day = w.time
  let due = w.time
  let waiting = null
  const covered = []
  // One turn is held and only the newest waits; merges keep landing while the holder sleeps.
  const land = () => { while (due <= w.time && due < day + 24 * 60 * MIN) { due += 5 * MIN; waiting = w.merge() } }
  const rerun = (id) => {
    const base = Number(w.base(w.runs[id - 1]) || 0)
    for (let number = base + 1; number <= id; number++) covered.push(number)
    w.rerun(id)
  }
  land()
  while (waiting) {
    const holder = waiting
    waiting = null
    await w.take(holder, { rerun, sleep: async (ms) => { w.time += ms; land() } })
    if (!waiting) { w.time = Math.max(w.time, due); land() }
  }
  const at = w.starts.map((start) => start.at)
  assert.equal(w.runs.length, 288)
  assert.ok(at.length <= 49 && at.length >= 46, `${at.length} starts`)
  assert.ok(at.slice(1).every((time, index) => time - at[index] >= PACE_MS && time - at[index] <= 2 * PACE_MS))
  assert.deepEqual(covered, w.runs.map((run) => run.run_number), "each merge is covered once, by the first start after it")
})

test("a commit whose newer neighbour is not on top of it still gets its own tests", async () => {
  const w = world()
  const mine = w.merge({ head_sha: shaOf(9) })
  w.merge({ head_sha: shaOf(8) })
  await w.take(mine)
  assert.deepEqual(w.starts.map((start) => start.id), [1])
  const reversed = world()
  reversed.merge({ head_sha: shaOf(9) })
  await reversed.take(reversed.merge({ head_sha: shaOf(8) }))
  assert.deepEqual(reversed.starts.map((start) => start.id), [1], "the older merge's turn starts the newer one, whose own turn it may have replaced")
})

test("running one failed job again doesn't hold back the next turn, and a turn asks GitHub only about nearby runs", async () => {
  const w = world()
  for (let number = 0; number < 90; number++) w.merge({ conclusion: "success", run_attempt: 2 })
  w.time += PACE_MS - MIN
  Object.assign(w.runs[89], { run_attempt: 3, run_started_at: new Date(w.time).toISOString() })
  const second = new Date(w.time - PACE_MS + MIN).toISOString()
  let calls = 0
  const before = w.time
  await w.take(w.merge(), { api: (route) => { calls += 1; return route.endsWith("runs/90/attempts/2") ? { run_started_at: second } : w.api(route) } })
  assert.deepEqual(w.starts, [{ id: 91, at: before + MIN }])
  assert.ok(calls < 30, `${calls} calls`)
})

test("a turn waits for its own push's run to appear and finish, and fails when it never does, so the workflow starts the tests itself", async () => {
  const w = world()
  const mine = w.merge({ status: "queued", conclusion: null })
  await w.take(mine, { sleep: async (ms) => { w.time += ms; Object.assign(mine, { status: "completed", conclusion: "skipped" }) } })
  assert.deepEqual(w.starts.map((start) => start.id), [1], "an unfinished first attempt is not a start")
  await assert.rejects(w.take({ head_sha: shaOf(7) }), /No finished first attempt/u)
  await assert.rejects(w.take(w.merge(), { api: () => { throw new Error("unavailable") } }), /unavailable/u)
})

test("a cancelled or skipped run is no start, and a list that never shows the new start doesn't fail the turn", async () => {
  const w = world()
  w.merge({ conclusion: "failure" })
  w.merge({ conclusion: "cancelled", run_attempt: 2 })
  w.merge()
  w.time += PACE_MS
  assert.equal(w.base(w.merge()), shaOf(1))
  const before = w.time
  assert.match(await w.take(w.runs[3], { rerun: () => {} }), /Started/u)
  assert.ok(w.time - before <= 3 * MIN)
})

test("one main run in six hours times each file on its own, a full rerun replaces every old shard, and an unreadable list is no answer", () => {
  const now = Date.parse("2027-01-02T12:00:00Z")
  const mark = (id, ago, branch = "main") => ({ created_at: new Date(now - ago).toISOString(), workflow_run: { id, head_branch: branch } })
  const api = (artifacts) => (route) => {
    assert.equal(route, "repos/o/r/actions/artifacts?name=main-timing-run&per_page=100")
    return { artifacts }
  }
  const due = (artifacts, attempt = 2, runId = 9) => timingDue({ repo: "o/r", runId, attempt, api: api(artifacts), now: () => now })
  assert.equal(due([]), true)
  assert.equal(due([mark(1, TIMING_MS - MIN)]), false)
  assert.equal(due([mark(1, TIMING_MS)]), true)
  assert.equal(due([mark(1, MIN, "someone/branch")]), true, "only main's runs count")
  assert.equal(due([mark(9, 2 * TIMING_MS)], 3), true)
  assert.equal(due([mark(1, 2 * TIMING_MS)], 3), true, "an unshared attempt with a lost mark must never become a smaller shared attempt")
  assert.throws(() => due(undefined), /Missing artifacts/u)
  assert.deepEqual(timingRuns({ repo: "o/r", api: api([mark(1, 5 * MIN), mark(2, MIN), mark(1, 9 * MIN)]) }).map((run) => run.id), [2, 1])
})
