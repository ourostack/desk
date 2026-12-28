// main-tests.yml starts the full suites at most once per 30 minutes. These tests drive the turn script with a fake clock and a fake Actions API.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import path from "node:path"
import { pathToFileURL } from "node:url"

const scripts = path.resolve(import.meta.dirname, "..", "..", "..", "..", "..", ".github", "scripts")
const { PACE_MS, TURN_JOB, takeTurn } = await import(pathToFileURL(path.join(scripts, "main-turn.mjs")).href)

const MIN = 60_000
const shaOf = (number) => String(number).padStart(40, "0")

// Main is a line of runs, one per merge, numbered from 1; `jobs` is each run's turn job. A cancelled run stops for good, as on GitHub.
function world() {
  const runs = []
  const w = {
    time: Date.parse("2026-12-28T00:00:00Z"), runs, api: (route) => {
      const compared = /compare\/(\d{40})\.\.\.(\d{40})$/u.exec(route)
      if (compared) return { status: Number(compared[2]) > Number(compared[1]) ? "ahead" : "behind" }
      const jobsOf = /runs\/(\d+)\/jobs/u.exec(route)
      if (jobsOf) return { jobs: [runs[jobsOf[1] - 1].turn].filter(Boolean) }
      assert.match(route, /workflows\/main-tests\.yml\/runs\?branch=main&event=push&/u)
      return { workflow_runs: [...runs].reverse() }
    },
    merge: () => {
      const number = runs.length + 1
      runs.push({ id: number, run_number: number, head_sha: shaOf(number), status: "in_progress", conclusion: null, html_url: `run/${number}`, turn: { name: TURN_JOB, status: "in_progress", conclusion: null } })
      return runs.at(-1)
    },
    cancel: (run) => Object.assign(run, { status: "completed", conclusion: "cancelled", turn: { ...run.turn, status: "completed", conclusion: "cancelled", completed_at: new Date(w.time).toISOString() } }),
    started: (run) => Object.assign(run, { turn: { ...run.turn, status: "completed", conclusion: "success", completed_at: new Date(w.time).toISOString() } }),
    take: (run, extra = {}) => takeTurn({
      repo: "o/r", runId: run.id, runNumber: run.run_number, sha: run.head_sha, before: shaOf(run.run_number - 1),
      api: w.api, cancel: () => w.cancel(run), now: () => w.time, sleep: async (ms) => { w.time += ms }, ...extra,
    }),
  }
  return w
}

test("a merge starts at once after a quiet half hour, and otherwise waits out the rest of it, covering every merge since the last start", async () => {
  const w = world()
  assert.equal((await w.take(w.merge())).base, shaOf(0), "with no earlier run the push itself says what is new")
  w.started(w.runs[0])
  const start = w.time
  w.time += 10 * MIN
  w.cancel(w.merge())
  w.merge()
  const { base } = await w.take(w.runs[2])
  assert.equal(w.time - start, PACE_MS)
  assert.equal(base, shaOf(1), "the replaced merge in between is covered too")
  w.started(w.runs[2])
  w.time += PACE_MS + MIN
  const before = w.time
  await w.take(w.merge())
  assert.equal(w.time, before)
})

test("a merge every 5 minutes for a day starts under half as many runs, never leaves an hour without one, and leaves no merge uncovered", async () => {
  const w = world()
  const day = w.time
  let due = w.time
  let waiting = null
  const starts = []
  const covered = []
  // One run holds the turn and only the newest waits; merges keep landing while the holder sleeps.
  const land = () => { while (due <= w.time && due < day + 24 * 60 * MIN) { due += 5 * MIN; if (waiting) w.cancel(waiting); waiting = w.merge() } }
  land()
  while (waiting) {
    const holder = waiting
    waiting = null
    const stopped = Symbol("stopped")
    const result = await w.take(holder, {
      cancel: () => { w.cancel(holder); throw stopped },
      sleep: async (ms) => { w.time += ms; land() },
    })
    if (holder.conclusion !== "cancelled") {
      w.started(holder)
      starts.push(w.time)
      for (let number = Number(result.base) + 1; number <= holder.run_number; number++) covered.push(number)
    }
    if (!waiting) { w.time = Math.max(w.time, due); land() }
  }
  assert.equal(w.runs.length, 288)
  assert.ok(starts.length <= 49, `${starts.length} starts`)
  assert.ok(starts.length >= 46, `${starts.length} starts: a steady stream must not push the start back`)
  assert.ok(starts.slice(1).every((at, index) => at - starts[index] >= PACE_MS && at - starts[index] <= 2 * PACE_MS))
  assert.deepEqual(covered, w.runs.map((run) => run.run_number), "each merge is covered once, by the first run after it")
})

test("a re-run starts at once and still looks underneath its own commit, and a lookup that fails or a cancel GitHub ignores never loses the test", async () => {
  const w = world()
  w.started(w.merge())
  w.cancel(w.merge())
  w.started(w.merge())
  const before = w.time
  assert.equal((await w.take(w.runs[1], { attempt: 2 })).base, shaOf(1))
  assert.equal(w.time, before)
  const failed = await w.take(w.merge(), { api: () => { throw new Error("unavailable") } })
  assert.equal(failed.base, "", "the push's own parent would hide the merges this run also covers")
  assert.match(failed.reason, /unavailable/u)
  const holder = w.runs[3]
  w.merge()
  let asked = 0
  assert.equal((await w.take(holder, { cancel: () => { asked += 1 } })).base, shaOf(3))
  assert.equal(asked, 1)
})
