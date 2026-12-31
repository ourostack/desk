// The Desk release never waits for a run. It builds at once when its pull request was tested against the main it landed on, holds
// when main moved meanwhile until main's own runs passed on the commit, and holds while a "main is red" issue is open.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import path from "node:path"
import { pathToFileURL } from "node:url"

const scripts = path.resolve(import.meta.dirname, "..", "..", "..", "..", "..", ".github", "scripts")
const { buildFrom, gate, gh, mainVerified, requestedRelease } = await import(pathToFileURL(path.join(scripts, "release-gate.mjs")).href)

const REPO = "o/r"
const SHA = "a".repeat(40)
const parent = "c".repeat(40)
const prHead = "b".repeat(40)
const run = (conclusion, extra = {}) => ({ event: "push", head_branch: "main", head_sha: SHA, status: "completed", conclusion, created_at: "2026-11-14T02:00:00Z", ...extra })
const prRun = (base) => run("success", { id: 70, event: "pull_request", head_sha: prHead, run_started_at: "2026-11-14T01:00:05Z",
  pull_requests: [{ number: 7, base: { ref: "main", sha: base }, head: { sha: prHead } }] })

const windowsJob = (conclusion) => ({ name: "Windows suite", conclusion })

// Return a clean timestamp window even if a queued run names an older base.
function fakeApi({ prs, prRuns = [prRun(parent)], jobs = [windowsJob("success")], mainRuns = {}, compare = {} }) {
  return (route) => {
    if (route.includes("/compare/")) {
      const status = compare[route.split("/compare/")[1].split("...")[0]]
      if (!status) throw new Error("compare failed")
      return { status }
    }
    if (route.includes("/pulls")) return prs
    if (route.includes("event=pull_request")) return { workflow_runs: route.includes("/desk-mcp-tests.yml/") ? prRuns : [] }
    if (route.includes("/actions/runs/70/jobs?")) return { jobs: jobs.slice(100 * (Number(/&page=(\d+)/u.exec(route)[1]) - 1)).slice(0, 100) }
    if (route.endsWith(`/commits/${SHA}`)) return { sha: SHA, parents: [{ sha: parent }] }
    if (route.includes("/commits?")) return []
    const workflow = /workflows\/([^/]+)\/runs/u.exec(route)[1]
    return { workflow_runs: mainRuns[workflow] ?? [] }
  }
}
const mergedPr = [{ number: 7, merged_at: "2026-11-14T01:10:00Z", merge_commit_sha: SHA, head: { sha: "b".repeat(40) } }]
const green = { "desk-mcp-tests.yml": [run("success")], "desk-windows-suite.yml": [run("success")] }
const decide = (options) => gate({ repo: REPO, head: SHA, event: "push", redMain: () => [], ...options })

test("a merge whose pull request was tested against the main it landed on is released at once, with no main run yet", () => {
  const result = decide({ api: fakeApi({ prs: mergedPr }) })
  assert.equal(result.release, true)
})

test("when another change landed on main while the pull request's checks ran, the release holds until main's own runs passed", () => {
  const queued = prRun("d".repeat(40))
  for (const proof of [{ prRuns: [queued] }, { prRuns: [{ ...prRun(parent), pull_requests: [] }] }]) {
    assert.equal(decide({ api: fakeApi({ prs: mergedPr, ...proof }) }).release, false, "a clean timestamp window cannot prove which base the PR tested")
  }
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, prRuns: [queued], mainRuns: green }) }).release, true, "main's own runs passed on the combination")
  assert.equal(decide({ api: fakeApi({ prs: mergedPr, mainRuns: { ...green, "desk-windows-suite.yml": [run("failure")] } }) }).release, false)
})

test("a pull request run counts only when its Windows suite passed, so a draft's run releases nothing", () => {
  const judge = (jobs) => decide({ api: fakeApi({ prs: mergedPr, jobs }) }).release
  const others = Array.from({ length: 130 }, (_, index) => ({ name: `Windows / shard ${index}`, conclusion: "success" }))
  assert.equal(judge([...others, windowsJob("success")]), true, "a full run has more than one page of jobs")
  assert.equal(judge([...others, { name: "Windows suite starts when this is ready", conclusion: "success" }]), false)
  for (const conclusion of ["failure", "cancelled", "skipped", null]) assert.equal(judge([windowsJob(conclusion)]), false, String(conclusion))
  assert.equal(judge([]), false)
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
    api: fakeApi({ prs: mergedPr, mainRuns: { "main-tests.yml": [...own.map((extra) => run("success", { head_sha: tip, id: 2, ...extra })), run(merge, { id: 1 })] } }),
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
