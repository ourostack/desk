// The Desk release never waits for a run. It builds at once when its pull request was tested against the main it landed on, holds
// when main moved meanwhile until main's own runs passed on the commit, and holds while a "main is red" issue is open.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const scripts = path.resolve(import.meta.dirname, "..", "..", "..", "..", "..", ".github", "scripts")
const { buildFrom, gate, gh, mainVerified, requestedRelease } = await import(pathToFileURL(path.join(scripts, "release-gate.mjs")).href)

const REPO = "o/r"
const SHA = "a".repeat(40)
const parent = "c".repeat(40)
const prHead = "b".repeat(40)
const run = (conclusion, extra = {}) => ({ event: "push", head_branch: "main", head_sha: SHA, status: "completed", conclusion, created_at: "2026-11-14T02:00:00Z", ...extra })
const tested = "4".repeat(40)
const tree = "5".repeat(40)
const repository = { full_name: REPO }
const prRun = (base) => run("success", { id: 70, run_attempt: 1, path: ".github/workflows/desk-mcp-tests.yml", event: "pull_request", head_sha: prHead, head_branch: "topic", repository, head_repository: repository, run_started_at: "2026-11-14T01:00:05Z",
  pull_requests: [{ number: 7, base: { ref: "main", sha: base }, head: { sha: prHead } }] })

let sequence = 0
const job = (name, extra = {}) => ({ id: ++sequence, name, run_id: 70, run_attempt: 1, head_sha: prHead, status: "completed", conclusion: "success", ...extra })
const windowsVerdict = { name: "Fail unless every shard reported and every file passed", status: "completed", conclusion: "success" }
const windowsJob = (conclusion) => job("Windows suite", { conclusion, steps: [windowsVerdict] })
const marker = { name: `Tested pull request 7 on main at merge ${tested}`, conclusion: "success", status: "completed" }
const ci = job("CI gate", { steps: [marker] })
const merge = { sha: tested, parents: [{ sha: parent }, { sha: prHead }], commit: { tree: { sha: tree } } }

// Return a clean timestamp window even if a queued run names an older base.
function fakeApi({ prs, prRuns = [prRun(parent)], jobs = [windowsJob("success"), ci], mainRuns = {}, compare = {}, testedCommit = merge, count = jobs.length }) {
  return (route) => {
    if (route.includes("/compare/")) {
      const status = compare[route.split("/compare/")[1].split("...")[0]]
      if (!status) throw new Error("compare failed")
      return { status }
    }
    if (route.includes("/pulls")) return prs
    if (route.includes("event=pull_request")) return { workflow_runs: route.includes("/desk-mcp-tests.yml/") ? prRuns : [] }
    if (/\/actions\/runs\/70\/attempts\/\d+\/jobs\?/u.test(route)) {
      const query = new URLSearchParams(route.split("?")[1])
      const size = Number(query.get("per_page"))
      const offset = (Number(query.get("page")) - 1) * size
      return { total_count: count, jobs: jobs.slice(offset, offset + size) }
    }
    if (route.endsWith(`/commits/${SHA}`)) return { sha: SHA, parents: [{ sha: parent }], commit: { tree: { sha: tree } } }
    if (route.endsWith(`/commits/${tested}`)) return testedCommit
    if (route.includes("/commits?")) return []
    const workflow = /workflows\/([^/]+)\/runs/u.exec(route)[1]
    const list = mainRuns[workflow] ?? []
    return { workflow_runs: list, total_count: list.length }
  }
}
const mergedPr = [{ number: 7, merged_at: "2026-11-14T01:10:00Z", merge_commit_sha: SHA, head: { sha: prHead, ref: "topic", repo: repository }, base: { ref: "main", repo: repository } }]
const green = { "desk-mcp-tests.yml": [run("success")], "desk-windows-suite.yml": [run("success")] }
const decide = (options) => gate({ repo: REPO, head: SHA, event: "push", redMain: () => [], ...options })

test("a merge whose pull request was tested against the main it landed on is released at once, with no main run yet", () => {
  const result = decide({ api: fakeApi({ prs: mergedPr }) })
  assert.equal(result.release, true)
})

test("when another change landed on main while the pull request's checks ran, the release holds until main's own runs passed", () => {
  const queued = prRun("d".repeat(40))
  for (const proof of [{ prRuns: [queued] }, { prRuns: [{ ...prRun(parent), pull_requests: [] }], jobs: [windowsJob("success")] }]) {
    assert.equal(decide({ api: fakeApi({ prs: mergedPr, ...proof }) }).release, false, "a clean timestamp window cannot prove which base the PR tested")
  }
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, prRuns: [queued], mainRuns: green }) }).release, true, "main's own runs passed on the combination")
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, mainRuns: { ...green, "desk-windows-suite.yml": [run("failure")] } }) }).release, false)
})

test("a pull request run counts only when its Windows suite passed, so a draft's run releases nothing", () => {
  const judge = (jobs) => decide({ api: fakeApi({ prs: mergedPr, jobs }) }).release
  const others = [ci, ...Array.from({ length: 130 }, (_, index) => job(`Windows / shard ${index}`))]
  assert.equal(judge([...others, windowsJob("success")]), true, "a full run has more than one page of jobs")
  assert.equal(judge([...others, { name: "Windows suite starts when this is ready", conclusion: "success" }]), false)
  for (const conclusion of ["failure", "cancelled", "skipped", null]) assert.equal(judge([windowsJob(conclusion)]), false, String(conclusion))
  assert.equal(judge([]), false)
})

test("a docs exemption above an untested merge cannot release the combination as a full Windows pass", () => {
  const docs = { ...windowsJob("success"), steps: [{ ...windowsVerdict, conclusion: "skipped" }] }
  const jobs = [ci, docs, job("Windows", { conclusion: "skipped" })]
  const placeholder = run("skipped", { id: 69, head_sha: parent, run_attempt: 1 })
  const mainRuns = { "main-tests.yml": [placeholder, run("success", { id: 68, head_sha: "e".repeat(40) })] }
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, jobs, mainRuns }) }).release, false)
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, jobs, mainRuns: green }) }).release, true)
  for (const steps of [undefined, [], [windowsVerdict, windowsVerdict], [{ ...windowsVerdict, conclusion: "failure" }]]) {
    assert.equal(decide({ api: fakeApi({ prs: mergedPr, jobs: [ci, { ...docs, steps }] }) }).release, false)
  }
})

// After #4766 merged, run 53119913153 still had both verdicts and the tested merge still existed, but pull_requests was [].
test("a merged PR with no remaining run association ships only the tree tested on its actual parent", () => {
  const source = { ...prRun(parent), pull_requests: [] }
  const judge = (options) => decide({ api: fakeApi({ prs: mergedPr, prRuns: [source], ...options }) }).release
  assert.equal(judge({}), true)
  const later = { ...source, id: 71, created_at: "2026-11-14T03:00:00Z", conclusion: "failure" }
  assert.equal(judge({ prRuns: [{ ...later, head_branch: "other" }, source] }), true, "an unrelated branch shares the head")
  assert.equal(judge({ prRuns: [{ ...later, pull_requests: [{ number: 8, base: { ref: "release" } }] }, source] }), true)
  const api = fakeApi({ prs: mergedPr, prRuns: [source] })
  assert.equal(decide({ api: route => {
    if (!route.includes("event=pull_request")) return api(route)
    assert.match(route, /&branch=topic&/u)
    return route.endsWith("page=1") ? { workflow_runs: Array(100).fill({ ...later, head_branch: "other" }) } : api(route)
  } }).release, true)
  assert.equal(judge({ prRuns: [later, source] }), false, "the same branch's newer failure supersedes the pass")
  for (const testedCommit of [
    { ...merge, parents: [{ sha: SHA }, { sha: prHead }] }, { ...merge, parents: [{ sha: parent }, { sha: SHA }] },
    { ...merge, commit: { tree: { sha: SHA } } }, { ...merge, sha: parent }, { ...merge, parents: [] },
  ]) assert.equal(judge({ testedCommit }), false)
  for (const extra of [{ status: "queued" }, { run_attempt: 2 }, { head_sha: SHA }, { path: ".github/workflows/other.yml" }, { head_repository: { full_name: "fork/r" } }])
    assert.equal(judge({ prRuns: [{ ...source, ...extra }] }), false)
  for (const extra of [{ name: marker.name.replace("7", "8") }, { conclusion: "skipped" }, { status: "queued" }])
    assert.equal(judge({ jobs: [windowsJob("success"), { ...ci, steps: [{ ...marker, ...extra }] }] }), false)
  assert.equal(judge({ count: 3 }), false)
})

const running = run(null, { status: "in_progress", id: 70, run_attempt: 2, path: ".github/workflows/main-tests.yml", repository, head_repository: repository })
const mainJob = (name, extra) => job(name, { head_sha: SHA, run_attempt: 2, ...extra })
const mac = mainJob("Linux / macOS checks", { status: "queued", conclusion: null })
const ready = mainJob("Linux / Release checks")
const win = mainJob("Linux / Main Windows / Windows suite")
const passed = [ready, win, mac]
const early = (options = {}, overrides = {}) => decide({ api: fakeApi({
  prs: [], mainRuns: { "main-tests.yml": [running] }, jobs: passed, ...options,
}), ...overrides })

// The second attempt on #4778 returned 502 for a 100-job page, but five smaller pages returned all 214 jobs.
for (const route of ["PR", "main"]) test(`a large second ${route} attempt reads every job without a 100-job response`, () => {
  const pr = route === "PR"
  const inputs = pr ? { prs: mergedPr, prRuns: [{ ...prRun(parent), run_attempt: 2, pull_requests: [] }] } :
    { prs: [], mainRuns: { "main-tests.yml": [running] } }
  const verdicts = pr ? [ci, windowsJob("success")].map(item => ({ ...item, run_attempt: 2 })) : passed
  const judge = (count, last = {}, missing = false) => {
    const jobs = Array.from({ length: count - verdicts.length }, (_, i) =>
      job(`Shard ${i}`, { run_attempt: 2, head_sha: pr ? prHead : SHA })).concat(verdicts)
    jobs[jobs.length - 1] = { ...jobs.at(-1), ...last }
    const api = fakeApi({ ...inputs, jobs, count })
    return decide({ api: path => {
      const result = api(path)
      if (path.includes("/attempts/2/jobs?")) {
        const query = new URLSearchParams(path.split("?")[1])
        if (Number(query.get("per_page")) > 50) throw new Error("HTTP 502")
        if (missing && query.get("page") === "2") result.jobs.pop()
      }
      return result
    } }).release
  }
  assert.equal(judge(214), true)
  assert.equal(judge(214, {}, true), false, "a short middle page hides a job")
  assert.equal(judge(214, { run_attempt: 1 }), false, "the last page cannot come from another attempt")
  assert.equal(judge(214, { head_sha: parent }), false)
  assert.equal(judge(214, { id: verdicts[0].id }), false)
  assert.equal(judge(500), true, "preserve the previous job budget")
  assert.equal(judge(501), false)
})

test("a moved base can ship after both suites, before the Mac and its dependent jobs finish", () => {
  assert.equal(early().sha, SHA)
  assert.deepEqual(early().watch, [`70:2:${SHA}:ready`])
  assert.equal(early({ mainRuns: { "main-tests.yml": [{ ...running, status: "queued" }] } }).release, true, "GitHub can say queued while only the Mac is queued")
  assert.equal(early({ jobs: [ready, win, { ...mac, status: "in_progress" }] }).release, true)
  assert.equal(early({}, { event: "workflow_dispatch" }).release, false, "a requested stage still needs a full pass")
  assert.equal(early({}, { redMain: () => [{ label: "red", shas: [SHA] }] }).release, false)
  const red = early({ compare: { [SHA]: "identical" } }, { redMain: () => [{ label: "red", shas: [SHA] }] })
  assert.equal(red.release, false, "an early pass cannot clear even a carried failure")
  assert.deepEqual(red.stale, [])
  const tip = "8".repeat(40)
  assert.equal(early({}, { head: tip, candidates: () => [SHA] }).sha, SHA, "release the tested ancestor, not a newer untested merge")
  assert.equal(early({}, { current: SHA, event: "confirm" }).release, true, "post-build confirmation")
})

test("confirmation accepts a newly scheduled Mac or follow-up job only while it has no verdict", () => {
  for (const status of ["waiting", "pending", "requested"]) {
    const report = mainJob("Linux / Report main health", { status, conclusion: null })
    const jobs = [ready, win, { ...mac, status: "completed", conclusion: "success" }, report]
    assert.equal(early({ jobs }, { event: "confirm" }).release, true, status)
    assert.equal(early({ jobs: [ready, win, { ...mac, status }] }).release, true, status)
    for (const patch of [{ conclusion: "cancelled" }, { conclusion: "failure" }, { conclusion: undefined }, { status: "unknown" }, { name: "Linux / other" }]) {
      assert.equal(early({ jobs: [...jobs.slice(0, -1), { ...report, ...patch }] }).release, false)
    }
  }
})

// #4852: the PR passed, but Windows and then the Mac added jobs to its parent's still-running attempt.
test("an exact PR needs one complete read of the changing parent attempt, including a fresh first page", () => {
  const prior = { ...running, head_sha: parent, id: 61 }
  const api = fakeApi({ prs: mergedPr, mainRuns: { "main-tests.yml": [prior] } })
  const jobs = Array.from({ length: 51 }, (_, i) => mainJob(`Shard ${i}`, { head_sha: parent, run_id: 61 }))
  const judge = (change = {}, unstable = false, initial = {}) => {
    let reads = 0
    return decide({ api: route => {
      if (!route.includes("/runs/61/attempts/2/jobs?")) return api(route)
      if (route.endsWith("page=1")) {
        assert.ok(++reads <= 3, "do not wait indefinitely for a stable job list")
        const first = jobs.slice(0, 50)
        first[0] = { ...first[0], ...(reads === 1 ? initial : change) }
        return { total_count: unstable || reads === 1 ? 51 : 52, jobs: first }
      }
      return { total_count: 52, jobs: [jobs[50], mainJob("Linux / CI gate", { run_id: 61, head_sha: parent })] }
    } })
  }
  assert.equal(judge().release, true)
  assert.equal(judge({}, true).release, false)
  for (const change of [{ conclusion: "failure" }, { conclusion: "cancelled" }, { run_attempt: 3 }, { head_sha: SHA },
    { id: jobs[50].id }, { name: undefined }, { status: "unknown" }]) {
    assert.equal(judge(change).release, false)
    assert.equal(judge({}, false, change).release, false, "a changed count cannot erase a refusal")
  }
})

for (const pr of [true, false]) {
  test(`a changing ${pr ? "PR" : "main"} job list preserves refusals and allows expected skips`, () => {
    const checks = pr ? [ci, windowsJob("success"), job("macOS checks", { conclusion: "skipped" }), job("Quick checks")] :
      [...passed, mainJob("Linux / Windows", { conclusion: "skipped" }), mainJob("Linux / CI gate")]
    const jobs = [...checks, ...Array.from({ length: 52 - checks.length }, (_, i) => (pr ? job : mainJob)(`Shard ${i}`))]
    const api = fakeApi({ prs: pr ? mergedPr : [], mainRuns: pr ? {} : { "main-tests.yml": [running] }, jobs })
    const judge = (skip, final = {}) => {
      let first = true
      return decide({ api: route => {
        const result = api(route)
        if (first && result.jobs) {
          first = false
          result.total_count--
          if (skip) result.jobs = result.jobs.map(job => job.name === skip ? { ...job, conclusion: "skipped" } : job)
        } else if (result.jobs) {
          result.jobs = result.jobs.map(job => job.name === "Quick checks" ? { ...job, ...final } : job)
        }
        return result
      } }).release
    }
    assert.equal(judge(), true)
    for (const name of checks.slice(0, 2).map(check => check.name)) assert.equal(judge(name), false, name)
    if (!pr) assert.equal(judge("Linux / CI gate"), false)
    else {
      assert.equal(judge("Quick checks"), false)
      for (const conclusion of ["failure", "cancelled", "skipped"]) assert.equal(judge(null, { conclusion }), false)
      for (const status of ["unknown", "requested", "pending", "waiting", "queued", "in_progress"]) {
        assert.equal(judge(null, { status, conclusion: null }), false, "a successful PR run must have finished its jobs")
      }
    }
  })
}

const hasShell = process.platform !== "win32" && ["bash", "jq"].every(tool => spawnSync(tool, ["--version"]).status === 0)
test("the push rechecks the whole watched attempt after jobs appear and still refuses bad evidence", {
  skip: !hasShell && "needs bash and jq, as on the release runner",
}, () => {
  const { load } = createRequire(import.meta.url)("js-yaml")
  const workflow = load(readFileSync(path.join(scripts, "../workflows/desk-release.yml"), "utf8"))
  const push = workflow.jobs.push.steps.find(step => step.name === "Verify and push the release").run
  const check = push.match(/^check_pending\(\) \{[\s\S]*?^\}/mu)[0]
  const script = `set -euo pipefail
    gh() {
      case "$2" in
        */runs/70/attempts/2/jobs*) IFS= read -r pages && printf '%s\\n' "$pages" ;;
        */runs/70) printf '%s\\n' "$RUN" ;;
        *) return 1 ;;
      esac
    }
    ${check}
    check_pending || exit 1`
  const first = [...passed, ...Array.from({ length: 47 }, (_, i) => mainJob(`Shard ${i}`))]
  const pages = (status, count = 52, patch = {}, report = {}) => [
    { total_count: count, jobs: [{ ...first[0], ...patch }, ...first.slice(1)] },
    { total_count: 52, jobs: [mainJob("Linux / CI gate"), mainJob("Linux / Report main health", { status, conclusion: null, ...report })] },
  ]
  const judge = (reads, run = running, kind = "ready") => {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8", timeout: 10000, input: reads.map(data => JSON.stringify(data) + "\n").join(""),
      env: { ...process.env, GITHUB_REPOSITORY: REPO, WATCH: `70:2:${SHA}:${kind}`, RUN: JSON.stringify(run) },
    })
    assert.ifError(result.error)
    assert.ok(result.status === 0 || result.status === 1, result.stderr)
    return result.status
  }
  const changing = pages("queued", 51)
  const stable = pages("queued")
  assert.equal(judge([stable]), 0)
  assert.equal(judge([changing, stable]), 0)
  for (const status of ["waiting", "pending", "requested"]) assert.equal(judge([pages(status)]), 0, status)
  assert.equal(judge([changing, changing, changing, stable]), 1)
  assert.equal(judge([changing, stable], { ...running, run_attempt: 3 }), 1)
  assert.equal(judge([pages("pending", 51, { conclusion: "failure" }), stable]), 1)
  for (const name of [ready.name, win.name]) {
    const skipped = pages("queued", 51)
    skipped[0].jobs = skipped[0].jobs.map(job => job.name === name ? { ...job, conclusion: "skipped" } : job)
    assert.equal(judge([skipped, stable]), 1, name)
  }
  for (const report of [{ name: "Linux / other" }, { conclusion: undefined }, { conclusion: "cancelled" }]) {
    assert.equal(judge([pages("pending", 52, {}, report), stable]), 1)
  }
  for (const patch of [{ conclusion: "failure" }, { conclusion: "cancelled" }, { run_attempt: 1 }, { id: first[1].id }, { name: undefined }]) {
    assert.equal(judge([changing, pages("queued", 52, patch), stable]), 1)
  }
  assert.equal(judge([pages("unknown"), stable]), 1)
  for (const [kind, workflow, name] of [["linux", "desk-mcp-tests", "CI gate"], ["windows", "desk-windows-suite", "Windows suite"]]) {
    const dispatch = { ...running, event: "workflow_dispatch", path: `.github/workflows/${workflow}.yml` }
    const jobs = [mainJob("macOS checks"), mainJob("Report main health", { conclusion: "skipped" }), mainJob(name)]
    assert.equal(judge([[{ total_count: 3, jobs }]], dispatch, kind), 0)
    jobs[2].conclusion = "skipped"
    assert.equal(judge([[{ total_count: 3, jobs }]], dispatch, kind), 1)
  }
})

test("a missing or mixed verdict, a bad last page, or anything but the Mac still pending blocks early release", () => {
  for (const patch of [{ status: "completed", conclusion: "cancelled" }, { run_attempt: 3 }, { head_sha: parent }, { event: "workflow_dispatch", display_title: "Full" }, { path: "other" }, { repository: { full_name: "fork/r" } }])
    assert.equal(early({ mainRuns: { "main-tests.yml": [{ ...running, ...patch }] } }).release, false)
  for (const jobs of [[ready, mac], [win, mac], [ready, win], [...passed, win], [ready, win, { ...mac, status: "unknown" }],
    [ready, { ...win, run_id: 9 }, mac], [ready, { ...win, head_sha: parent }, mac], [ready, { ...win, run_attempt: 1 }, mac],
    [...passed, mainJob("Linux / other", { status: "queued", conclusion: null })],
    ...["failure", "cancelled", "skipped", null].map(conclusion => [ready, win, { ...mac, status: "completed", conclusion }]),
  ]) assert.equal(early({ jobs }).release, false, JSON.stringify(jobs))
  const large = [...passed, ...Array.from({ length: 210 }, (_, i) => mainJob(`Linux / shard ${i}`))]
  assert.equal(early({ jobs: large }).release, true)
  assert.equal(early({ jobs: large, count: 214 }).release, false)
  large.at(-1).conclusion = "failure"
  assert.equal(early({ jobs: large }).release, false)
  assert.equal(early({ mainRuns: { "main-tests.yml": [running], "desk-windows-suite.yml": [run("failure", { created_at: "2026-11-14T03:00:00Z" })] } }).release, false)
})

test("a late Mac failure blocks the next verified PR before the issue opens", () => {
  const prior = { ...running, head_sha: parent, id: 61 }
  const api = fakeApi({ prs: mergedPr, mainRuns: { "main-tests.yml": [prior] } })
  const result = decide({ api: route => route.includes("/runs/61/attempts/2/jobs") ?
    { total_count: 1, jobs: [{ ...mac, head_sha: parent, run_id: 61, status: "completed", conclusion: "failure" }] } : api(route) })
  assert.equal(result.release, false)
  assert.match(result.reason, /macOS checks failed/u)
})

test("confirmation cannot reuse a cancelled or superseded attempt or a late job failure", () => {
  for (const change of [{ run_attempt: 3, status: "queued" }, { status: "completed", conclusion: "cancelled" }, { status: "unknown" }]) {
    const api = fakeApi({ mainRuns: { "main-tests.yml": [running] }, jobs: passed })
    const verdict = decide({ event: "confirm", current: SHA, api: route => route.includes("&event=push") ?
      { total_count: 1, workflow_runs: [{ ...running, ...change }] } : api(route) })
    assert.equal(verdict.release, false)
  }
  let read = 0
  const api = fakeApi({ mainRuns: { "main-tests.yml": [running] }, jobs: passed })
  assert.equal(decide({ event: "confirm", current: SHA, api: route => route.includes("/attempts/2/jobs") && ++read === 2 ?
    { total_count: 3, jobs: [ready, win, { ...mac, status: "completed", conclusion: "cancelled" }] } : api(route) }).release, false)
})

test("neither shortcut jumps a pending main failure on page two, even with a short job response", () => {
  const skipped = Array.from({ length: 100 }, (_, id) => run("skipped", { id: id + 100, head_sha: "d".repeat(40) }))
  const prior = { ...running, head_sha: parent, id: 61, status: "queued" }
  for (const usePr of [true, false]) {
    for (const name of ["Linux / macOS checks", "Linux / Quick checks"]) {
      for (const count of [1, 2]) {
        const api = fakeApi(usePr ? { prs: mergedPr } : { prs: [], mainRuns: { "main-tests.yml": [running] }, jobs: passed })
        const verdict = decide({ api: route => {
          if (route.includes("&event=push&page=1")) return { total_count: 101, workflow_runs: usePr ? skipped : [running, ...skipped.slice(1)] }
          if (route.includes("&event=push&page=2")) return { total_count: 101, workflow_runs: [prior] }
          if (route.includes("/runs/61/attempts/2/jobs")) return { total_count: count, jobs: [mainJob(name, { run_id: 61, head_sha: parent, conclusion: "failure" })] }
          return api(route)
        } })
        assert.equal(verdict.release, false)
        assert.match(verdict.reason, /failed|Incomplete/u)
      }
    }
  }
})

test("confirmation keeps earlier watches, and a superseded or cancelled watched attempt stops the push", () => {
  const previous = [`70:2:${SHA}:ready`]
  const tip = "e".repeat(40)
  const pending = { ...running, id: 71, head_sha: tip }
  const mainRuns = { "main-tests.yml": [{ ...running, status: "completed", conclusion: "success" }, pending] }
  const fixture = fakeApi({ mainRuns })
  const judge = (initial, jobs = [{ ...mac, run_id: 71, head_sha: tip }], count = jobs.length) => decide({
    event: "confirm", current: tip, sinceProof: () => [tip], previous,
    api: route => {
      if (route.endsWith("/runs/70")) return initial
      if (route.includes("runs/71/attempts/2/jobs")) return { total_count: count, jobs }
      return fixture(route)
    },
  })
  const done = mainRuns["main-tests.yml"][0]
  assert.deepEqual(judge(done).watch, [...previous, `71:2:${tip}:mac`])
  for (const change of [{ run_attempt: 3 }, { conclusion: "cancelled" }, { status: "unknown" }])
    assert.equal(judge({ ...done, ...change }).release, false)
  assert.equal(judge(done, [], 1).release, false)
  assert.equal(judge(done, [{ ...mac, run_id: 71, head_sha: tip, status: "completed", conclusion: "cancelled" }]).release, false)
})

test("short or repeated pages do not establish that earlier main runs are healthy", () => {
  const api = fakeApi({ prs: [], mainRuns: { "main-tests.yml": [running] }, jobs: passed })
  const page = [running, ...Array.from({ length: 99 }, (_, id) => run("skipped", { id: id + 100, head_sha: parent }))]
  for (const first of [[running], page]) {
    const verdict = decide({ api: route => route.includes("&event=push") ?
      { total_count: 101, workflow_runs: route.endsWith("page=1") ? first : [page.at(-1)] } : api(route) })
    assert.equal(verdict.release, false)
  }
})

test("a newer passing Windows dispatch does not delay a ready run, but a failed Linux job in a full dispatch holds a PR", () => {
  const dispatch = run("success", { id: 60, event: "workflow_dispatch", display_title: "Full", created_at: "2026-11-14T03:00:00Z" })
  for (const suite of ["desk-windows-suite.yml", "desk-mcp-tests.yml"]) {
    assert.equal(early({ mainRuns: { "main-tests.yml": [running], [suite]: [dispatch] } }).release, true)
  }
  const linux = { ...dispatch, id: 60, run_attempt: 1, status: "in_progress", conclusion: null, repository, head_repository: repository, path: ".github/workflows/desk-mcp-tests.yml" }
  const api = fakeApi({ prs: mergedPr, mainRuns: { "desk-mcp-tests.yml": [linux] } })
  const check = (quick, mac) => {
    const jobs = [mainJob("Quick checks", { run_id: 60, run_attempt: 1, conclusion: quick })]
    if (mac) jobs.push(mainJob("macOS checks", { run_id: 60, run_attempt: 1, status: mac === "queued" ? mac : "completed", conclusion: mac === "queued" ? null : mac }))
    return decide({ api: route => route.includes("/runs/60/") ? { total_count: jobs.length, jobs } : api(route) }).release
  }
  assert.equal(check("failure", "queued"), false)
  assert.equal(check("skipped", "queued"), false)
  for (const mac of [null, "skipped", "failure", "queued", "success"]) assert.equal(check("success", mac), mac === "queued" || mac === "success")
})

test("a queued first attempt proves nothing and never becomes a required watch for an exact PR", () => {
  const initial = { ...running, status: "queued", run_attempt: 1 }
  const result = decide({ api: fakeApi({ prs: mergedPr, mainRuns: { "main-tests.yml": [initial] } }) })
  assert.equal(result.release, true)
  assert.deepEqual(result.watch, [])
})

test("a parent dispatch failure holds a later PR; a short page cannot conceal the latest dispatch", () => {
  const dispatch = run("failure", { id: 60, head_sha: parent, event: "workflow_dispatch", display_title: "Full", created_at: "2026-11-14T03:00:00Z" })
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, mainRuns: { "main-tests.yml": [run("success", { id: 70, head_sha: parent })], "desk-mcp-tests.yml": [dispatch] } }) }).release, false)
  const api = fakeApi({ prs: [], mainRuns: { "main-tests.yml": [running] }, jobs: passed })
  const partial = Array.from({ length: 100 }, (_, id) => ({ ...dispatch, id, head_sha: SHA, display_title: "Partial: one shard" }))
  assert.throws(() => decide({ api: route => route.includes("desk-windows-suite.yml") ? {
    total_count: 101, workflow_runs: route.endsWith("page=1") ? partial : [],
  } : api(route) }), /Incomplete workflow_runs/u)
  const pr = fakeApi({ prs: mergedPr })
  for (const conclusion of ["failure", "success"]) {
    const result = decide({ api: route => route.includes("desk-windows-suite.yml") && route.includes("event=workflow_dispatch") ? {
      total_count: 101, workflow_runs: route.endsWith("page=1") ? partial : [{ ...dispatch, id: 101, conclusion }],
    } : pr(route) })
    assert.equal(result.release, conclusion === "success")
  }
})

test("a newer Windows-only success cannot cover a Mac failure between the proof and the tip", () => {
  const tip = "e".repeat(40)
  const api = fakeApi({ prs: [], mainRuns: {
    "main-tests.yml": [running, run("success", { head_sha: parent })],
    "desk-windows-suite.yml": [run("success", { event: "workflow_dispatch", display_title: "Full", created_at: "2026-11-14T03:00:00Z" })],
  }, jobs: [ready, win, { ...mac, status: "completed", conclusion: "failure" }] })
  assert.equal(decide({ head: tip, candidates: () => [SHA, parent], api }).release, false)
  assert.equal(decide({ head: parent, event: "confirm", current: tip, sinceProof: () => [tip, SHA], api }).release, false)
})

test("a commit no pull request's passing checks cover is released only after main's runs passed on it", () => {
  assert.equal(decide({ api: fakeApi({ prs: [] }) }).release, false)
  assert.equal(decide({ api: fakeApi({ prs: [], mainRuns: green }) }).release, true)
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, prRuns: [{ conclusion: "failure", created_at: "2026-11-14T01:00:00Z" }] }) }).release, false, "a pull request whose newest run failed is not evidence")
})

test("a finished main run releases only when both latest main runs passed, whichever run started the release", () => {
  const judge = (windows) => decide({ event: "push", api: fakeApi({ prs: [], mainRuns: { ...green, "desk-windows-suite.yml": [windows] } }) })
  assert.equal(judge(run("success")).release, true)
  assert.deepEqual(judge(run("success")).stale, [], "the command line reads stale on every decision")
  assert.equal(judge(run("failure")).release, false)
  const half = judge(run(null, { status: "in_progress" }))
  assert.equal(half.release, false)
  assert.match(half.reason, /still running/u)
})

test("an automatic run leaves the changes to an unfinished requested release", () => {
  const title = "Desk release, rc requested"
  const held = (runs, push) => decide({
    api: fakeApi({ prs: mergedPr, mainRuns: green }),
    requested: () => requestedRelease(REPO, (route) => route.includes("/jobs") ? { jobs: push ? [{ name: "Push the Desk release to main", status: push }] : [] } : { workflow_runs: runs }),
  })
  for (const status of ["pending", "queued", "in_progress"]) assert.equal(held([{ status, display_title: title }]).release, false, status)
  assert.equal(held([{ status: "in_progress", display_title: title }], "in_progress").release, false)
  assert.equal(held([{ status: "in_progress", display_title: title }], "completed").release, true, "a release that is published or failed and only reporting holds nothing")
  assert.equal(held([{ status: "completed", display_title: title }, { status: "in_progress", display_title: "Desk release" }]).release, true)
})

test("a busy main releases the newest verified ancestor in main order, never a partial, foreign or superseded pass", () => {
  const older = "1".repeat(40)
  const ready = "2".repeat(40)
  const pending = "3".repeat(40)
  const success = (head_sha, extra) => run("success", { head_sha, ...extra })
  const runs = [success(older), success(ready), success(pending)]
  const choose = (windows, overrides = {}) => decide({
    event: "push", candidates: () => [pending, ready, older],
    api: fakeApi({ prs: [], mainRuns: { "desk-mcp-tests.yml": runs, "desk-windows-suite.yml": windows } }),
    ...overrides,
  })
  for (const extra of [
    { head_branch: "topic" }, { event: "pull_request" }, { event: "workflow_dispatch", display_title: "Partial: only x" },
    { status: "in_progress", conclusion: null },
  ]) {
    assert.equal(choose([success(ready), success(pending, extra), success(older)]).sha, ready)
  }
  assert.equal(choose([success(pending), success(ready), success(older)]).sha, pending)
  assert.equal(choose([success(pending, { id: 4 }), success(pending, { status: "queued", id: 5 }), success(ready)]).sha, ready)
  assert.equal(choose([success(ready, { event: "workflow_dispatch", display_title: "Full" })]).sha, ready)
  assert.equal(choose([success(older)], { candidates: () => [pending, ready] }).release, false, "no looking behind the release")
  assert.equal(choose(runs, { hasFragments: () => false }).release, false, "an empty ancestor is not a release")
  assert.equal(choose(runs, { redMain: () => [{ label: "red", shas: [] }] }).release, false)
  assert.equal(choose([...runs, run("failure")]).release, false, "a failed tip blocks fallback even before a red-main issue opens")
  assert.equal(choose([success(pending, { conclusion: "failure" }), success(ready)]).release, false, "a failure between the tip and candidate has not been cleared")
  assert.throws(() => choose([success(pending, { created_at: null })]), /order/u)
  assert.throws(() => choose([success(pending, { event: "workflow_dispatch" })]), /ran in full/u)
  assert.throws(() => choose([success(pending), success(pending, { status: "queued" })]), /order/u)
  assert.throws(() => choose([], { api: () => ({}) }), /workflow_runs/u)
  assert.throws(() => choose([], { api: () => { throw new Error("unavailable") } }), /unavailable/u)
})

test("a main run GitHub never started is no verdict, and a real failure beside or inside it still holds the release (#4956)", () => {
  const older = "1".repeat(40)
  const unstarted = run("startup_failure", { id: 90, head_sha: parent, created_at: "2026-11-14T03:00:00Z" })
  const skipped = [1, 2].map(() => ({ status: "completed", conclusion: "skipped" }))
  const judge = (below, jobs = skipped, options = {}) => {
    const api = fakeApi({ prs: options.prs ?? [], mainRuns: { "main-tests.yml": [unstarted, below] } })
    return decide({ candidates: () => [parent, older], api: (route) => route.includes("/runs/90/jobs?filter=all") ? { total_count: options.count ?? jobs.length, jobs } : api(route) })
  }
  const good = run("success", { id: 89, head_sha: older })
  const bad = run("failure", { id: 89, head_sha: older })
  assert.equal(judge(good).sha, older)
  assert.equal(judge(good, skipped, { prs: mergedPr }).sha, SHA, "nor does it hold a merge its pull request proved")
  for (const prs of [[], mergedPr]) {
    assert.match(judge(bad, skipped, { prs }).reason, /failure/u)
    assert.match(judge(good, [...skipped, { status: "completed", conclusion: "failure" }], { prs }).reason, /startup_failure/u, "an earlier attempt ran and failed")
    assert.equal(judge(good, skipped, { prs, count: 3 }).release, false, "a short job list proves nothing")
  }
})

test("the push passes over a newer main run GitHub never started, and still stops at one that failed", { skip: !hasShell && "needs bash and jq, as on the release runner" }, () => {
  const { load } = createRequire(import.meta.url)("js-yaml")
  const push = load(readFileSync(path.join(scripts, "../workflows/desk-release.yml"), "utf8")).jobs.push.steps.find(step => step.name === "Verify and push the release").run
  const script = `set -euo pipefail
    gh() {
      case "$2" in
        */main-tests.yml/runs*) printf '%s' "$RUNS" ;;
        */runs/90/jobs*) printf '%s' "$JOBS" ;;
        *) printf '{"total_count":0,"workflow_runs":[]}' ;;
      esac | jq -r "$4"
    }
    ${push.match(/^check_runs\(\) \{[\s\S]*?^\}/mu)[0]}
    check_runs <<< "${SHA}"`
  const judge = (conclusion, jobs) => {
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 10000, env: { ...process.env, GITHUB_REPOSITORY: REPO,
      RUNS: JSON.stringify({ total_count: 1, workflow_runs: [run(conclusion, { id: 90, run_attempt: 1 })] }), JOBS: JSON.stringify({ total_count: 2, jobs }) } })
    assert.ifError(result.error)
    return result
  }
  const ended = (...conclusions) => conclusions.map(conclusion => ({ status: "completed", conclusion }))
  const passedOver = judge("startup_failure", ended("skipped", "skipped"))
  assert.equal(passedOver.status, 0, passedOver.stdout + passedOver.stderr)
  for (const stopped of [judge("startup_failure", ended("skipped", "failure")), judge("startup_failure", ended("skipped")), judge("failure", [])]) {
    assert.equal(stopped.status, 1)
    assert.match(stopped.stdout, /main failed on/u)
  }
})

test("a full page of recent runs does not hide the only eligible commit", () => {
  const ready = "4".repeat(40)
  const busy = Array.from({ length: 100 }, (_, id) => run(null, { head_sha: "3".repeat(40), id, status: "queued" }))
  const result = decide({
    event: "schedule", candidates: () => [ready],
    api: (path) => ({ workflow_runs: path.includes("main-tests.yml") || path.includes(`head_sha=${SHA}`) ? [] :
      path.includes(`head_sha=${ready}`) || path.includes("page=2") ? [run("success", { head_sha: ready })] : busy }),
  })
  assert.equal(result.sha, ready)
})

test("a partial dispatch at the page boundary cannot hide a newer full pass or failure", () => {
  const newer = "4".repeat(40)
  const older = "5".repeat(40)
  const full = (head_sha, conclusion = "success") => run(conclusion, { head_sha })
  const partial = Array.from({ length: 100 }, (_, id) => run("success", { id, head_sha: newer, event: "workflow_dispatch", display_title: "Partial: only x" }))
  for (const conclusion of ["success", "failure"]) {
    const verdict = decide({
      event: "schedule", candidates: () => [newer, older],
      api: (route) => {
        if (route.includes("main-tests.yml") || route.includes(`head_sha=${SHA}`)) return { workflow_runs: [] }
        if (!route.includes("windows")) return { workflow_runs: [full(newer), full(older)] }
        if (route.includes(`head_sha=${newer}`)) return { workflow_runs: route.includes("&page=2") ? [full(newer, conclusion)] : partial }
        return { workflow_runs: [...partial.slice(1), full(older)] }
      },
    })
    assert.equal(verdict.sha, conclusion === "success" ? newer : undefined)
    assert.equal(verdict.release, conclusion === "success")
  }
})

test("an open main is red issue holds every release, whatever the pull request showed", () => {
  const result = decide({ api: fakeApi({ prs: mergedPr }), redMain: () => [{ label: "#9 main is red: CI gate", shas: [] }] })
  assert.equal(result.release, false)
  assert.deepEqual(result.red, ["#9 main is red: CI gate"])
})

test("a post-build check cannot reuse an earlier pass after main turns red or a workflow reruns", () => {
  const recheck = (mainRuns, issues = [], current = SHA) => decide({
    api: fakeApi({ mainRuns }), redMain: () => issues, event: "schedule", current, sinceProof: () => [current],
  })

  assert.equal(recheck(green).release, true)
  assert.equal(recheck(green, [{ label: "new red main", shas: [] }]).release, false)
  const rerun = run(null, { status: "in_progress", created_at: "2026-11-14T03:00:00Z" })
  assert.equal(recheck({ ...green, "desk-windows-suite.yml": [rerun, run("success")] }).release, false)
  const tip = "d".repeat(40)
  assert.equal(recheck({ ...green, "desk-windows-suite.yml": [run("failure", { head_sha: tip }), run("success")] }, [], tip).release, false)
})

test("confirmation keeps the selected artifact but holds a failure between it and a pending tip", () => {
  const middle = "b".repeat(40)
  const current = "c".repeat(40)
  const pending = (head_sha) => run(null, { status: "in_progress", head_sha })
  const recheck = (verdict) => decide({
    current, sinceProof: () => [current, middle], event: "schedule",
    api: fakeApi({ mainRuns: {
      "desk-mcp-tests.yml": [run("success"), pending(middle), pending(current)],
      "desk-windows-suite.yml": [run("success"), verdict, pending(current)],
    } }),
  })
  const failed = recheck(run("failure", { head_sha: middle }))
  assert.equal(failed.release, false)
  assert.ok(failed.reason.includes(middle))
  assert.equal(recheck(pending(middle)).sha, SHA)
})

test("a main is red issue the judged commit already outran does not hold the release, but any other still does", () => {
  const failed = "e".repeat(40)
  const issue = { label: "#9 main is red: CI gate", shas: [failed] }
  const released = decide({ api: fakeApi({ prs: mergedPr, mainRuns: green, compare: { [failed]: "ahead" } }), redMain: () => [issue] })
  assert.equal(released.release, true)
  assert.deepEqual(released.red, [])
  assert.deepEqual(released.stale, [issue.label])
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, mainRuns: green, compare: { [failed]: "identical" } }), redMain: () => [issue] }).release, true)
  for (const [why, options] of [
    ["main's CI failed on the commit", { mainRuns: { ...green, "desk-windows-suite.yml": [run("failure")] }, compare: { [failed]: "ahead" } }],
    ["the commit does not carry the failure", { mainRuns: green, compare: { [failed]: "behind" } }],
    ["the failure's ancestry cannot be read", { mainRuns: green, compare: {} }],
  ]) {
    const held = decide({ api: fakeApi({ prs: mergedPr, ...options }), redMain: () => [issue] })
    assert.equal(held.release, false, why)
    assert.deepEqual(held.red, [issue.label], why)
  }
  const half = decide({ api: fakeApi({ prs: mergedPr, mainRuns: green, compare: { [failed]: "ahead" } }), redMain: () => [{ label: "#9 x", shas: [failed, "f".repeat(40)] }] })
  assert.equal(half.release, false, "one failure the commit does not carry keeps the issue open")
})

test("while the head's CI is still running, a red-main issue it carries neither fails nor releases; failed CI or a foreign failure still fails; green releases", () => {
  const failed = "e".repeat(40)
  const issue = { label: "#9 main is red: CI gate", shas: [failed] }
  const running = { ...green, "desk-windows-suite.yml": [run(null, { status: "in_progress" })] }
  const waiting = decide({ api: fakeApi({ prs: mergedPr, mainRuns: running, compare: { [failed]: "ahead" } }), redMain: () => [issue] })
  assert.equal(waiting.release, false)
  assert.deepEqual(waiting.red, [])
  assert.match(waiting.reason, /waiting for CI on a{12}/u)
  const noRunYet = decide({ api: fakeApi({ prs: mergedPr, mainRuns: {}, compare: { [failed]: "ahead" } }), redMain: () => [issue] })
  assert.equal(noRunYet.release, false)
  assert.deepEqual(noRunYet.red, [])
  assert.match(noRunYet.reason, /waiting for CI on a{12}/u)
  const foreign = decide({ api: fakeApi({ prs: mergedPr, mainRuns: running, compare: { [failed]: "behind" } }), redMain: () => [issue] })
  assert.deepEqual(foreign.red, [issue.label])
  const broken = decide({ api: fakeApi({ prs: mergedPr, mainRuns: { ...running, "desk-mcp-tests.yml": [run("failure")] }, compare: { [failed]: "ahead" } }), redMain: () => [issue] })
  assert.deepEqual(broken.red, [issue.label])
  const done = decide({ api: fakeApi({ prs: mergedPr, mainRuns: green, compare: { [failed]: "ahead" } }), redMain: () => [issue] })
  assert.equal(done.release, true)
})

test("main's newest run counts, a partial dispatch never does, and a missing run is not green", () => {
  const judge = (runs) => mainVerified(SHA, (workflow) => workflow === "main-tests.yml" ? [] : runs)
  const older = run("failure", { created_at: "2026-11-14T01:00:00Z" })
  const newer = run("success", { created_at: "2026-11-14T02:00:00Z" })
  assert.equal(judge([older, newer]).ok, true)
  assert.equal(judge([newer, run("success", { event: "workflow_dispatch", display_title: "Partial: only x", created_at: "2026-11-14T03:00:00Z" })]).ok, true)
  assert.equal(judge([run("failure", { event: "workflow_dispatch", display_title: "Partial: only x", created_at: "2026-11-14T03:00:00Z" }), newer]).ok, true)
  assert.match(judge([]).reason, /has no run on this commit/u)
})

test("main's shared run answers for both suites, a replaced one is no verdict, and a newer dispatch of one suite overrides only that suite", () => {
  const later = "2026-11-14T03:00:00Z"
  const judge = (shared, rest = {}) => mainVerified(SHA, (workflow) => workflow === "main-tests.yml" ? [shared] : rest[workflow] ?? [])
  assert.equal(judge(run("success")).ok, true)
  assert.deepEqual(judge(run("failure")), { ok: false, waiting: false, reason: "main-tests.yml finished failure" })
  assert.equal(judge(run("cancelled")).waiting, true)
  assert.equal(judge(run(null, { status: "in_progress" })).waiting, true)
  assert.equal(judge(run("failure"), { "desk-windows-suite.yml": [run("success", { created_at: later })] }).ok, false, "the Linux suite has no newer pass")
  assert.equal(judge(run("success"), { "desk-windows-suite.yml": [run("failure", { created_at: later })] }).ok, false)
})

test("a requested release on a release commit whose run replaced the merge's own is judged by the release commit's finished run", () => {
  const tip = "f".repeat(40)
  const judge = (own, merge) => decide({
    event: "workflow_dispatch", releases: [tip],
    api: fakeApi({ prs: mergedPr, jobs: [{ ...mac, head_sha: tip }], mainRuns: {
      "main-tests.yml": [...own.map((extra) => ({ ...running, ...run("success", { head_sha: tip, ...extra }) })), run(merge, { id: 1 })],
    } }),
  })
  assert.equal(judge([{}], "cancelled").sha, tip)
  assert.equal(judge([{ conclusion: "failure" }], "success").release, false, "a failed release commit is not stepped over")
  for (const unfinished of [[], [{ conclusion: "cancelled" }], [{ status: "in_progress", conclusion: null }]]) {
    assert.equal(judge(unfinished, "success").sha, SHA)
    assert.equal(judge(unfinished, "cancelled").release, false)
  }
  const newest = "e".repeat(40)
  const older = "d".repeat(40)
  const line = { head: SHA, releases: [newest, tip], tip: newest }
  assert.equal(buildFrom(tip, line), newest, "proof on an older release commit still builds from the newest")
  assert.equal(buildFrom(SHA, line), newest)
  assert.equal(buildFrom(older, line), older, "an older merge is built as it was tested")
})

test("the newest commit whose shared run passed is released over replaced ones, without a lookup per suite for each merge", () => {
  const replaced = ["1", "2", "3"].map((digit) => digit.repeat(40))
  const ready = "4".repeat(40)
  const old = Array.from({ length: 100 }, (_, id) => run("success", { head_sha: "9".repeat(40), id }))
  const exact = []
  const result = decide({
    candidates: () => [...replaced, ready],
    api: (route) => {
      if (route.includes("/pulls")) return []
      const sha = /head_sha=([a-f0-9]{40})/u.exec(route)?.[1]
      if (sha) exact.push(sha)
      const shared = [run("cancelled"), ...replaced.map((head_sha) => run("cancelled", { head_sha })), run("success", { head_sha: ready })]
      if (route.includes("main-tests.yml")) return { workflow_runs: sha ? shared.filter((item) => item.head_sha === sha) : shared }
      return { workflow_runs: sha ? [] : old }
    },
  })
  assert.equal(result.sha, ready)
  assert.deepEqual([...new Set(exact)], [SHA, ready])
})

test("the gate retries a GitHub gateway timeout but fails at once on any other error", () => {
  const answers = [{ status: 1, stderr: "HTTP 504: 504 Gateway Timeout" }, { status: 0, stdout: "[]" }]
  assert.equal(gh(["issue", "list"], () => answers.shift(), () => {}), "[]")
  let calls = 0
  assert.throws(() => gh(["x"], () => (calls++, { status: 1, stderr: "HTTP 404" }), () => {}), /HTTP 404/)
  assert.equal(calls, 1)
  calls = 0
  assert.throws(() => gh(["x"], () => (calls++, { status: 1, stderr: "502 Bad Gateway" }), () => {}), /502/)
  assert.equal(calls, 5)
})
