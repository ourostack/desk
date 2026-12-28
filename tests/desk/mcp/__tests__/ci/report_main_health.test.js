// Main's push runs finish out of order. A green run closes a red-main issue only when its commit carries every recorded failure,
// and a failed run leaves red-main untouched when a newer commit on main carrying it already passed the same workflow check.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const repo = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const scriptPath = path.join(repo, ".github", "scripts", "report-main-health.sh")
const hasJq = process.platform !== "win32" && spawnSync("jq", ["--version"]).status === 0

const REPO = "o/r"
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const SHA_C = "c".repeat(40)
const RUN_URL_A = "https://github.com/o/r/actions/runs/100"
const RUN_URL_B = "https://github.com/o/r/actions/runs/200"

const FAKE_GH = `
import { readFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"

const fixture = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"))
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n")

const jqIndex = args.indexOf("--jq")
const jqExpr = jqIndex >= 0 ? args[jqIndex + 1] : null

function respond(value) {
  const json = typeof value === "string" ? value : JSON.stringify(value)
  if (!jqExpr) {
    process.stdout.write(json + "\\n")
    process.exit(0)
  }
  const filtered = spawnSync("jq", ["-r", jqExpr], { input: json, encoding: "utf8" })
  if (filtered.status !== 0) {
    process.stderr.write(filtered.stderr)
    process.exit(filtered.status ?? 1)
  }
  process.stdout.write(filtered.stdout)
  process.exit(0)
}

if (args[0] === "issue" && args[1] === "list") respond(fixture.openIssues ?? [])
if (args[0] === "issue" && args[1] === "view") respond(fixture.issueView ?? { body: "", comments: [] })
if (args[0] === "issue" && (args[1] === "create" || args[1] === "comment" || args[1] === "close")) {
  process.stdout.write("https://github.com/o/r/issues/99\\n")
  process.exit(0)
}
if (args[0] === "label" && args[1] === "create") process.exit(0)
if (args[0] === "api") {
  const route = args.find((arg, index) => index > 0 && !arg.startsWith("-") && args[index - 1] !== "--jq")
  const entry = fixture.api?.[route]
  if (!entry || entry.fail) {
    process.stderr.write("mock api error for " + route + "\\n")
    process.exit(1)
  }
  if (entry.pages) {
    for (const page of entry.pages) process.stdout.write(JSON.stringify(page) + "\\n")
    process.exit(0)
  }
  respond(entry.body)
}
process.stderr.write("unexpected gh invocation: " + JSON.stringify(args) + "\\n")
process.exit(2)
`

function runHealth({ check = "Windows suite", result = "failure", runUrl = RUN_URL_A, sha = SHA_A, workflow = "main-tests.yml", base = null, env = {}, fixture = {} }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-report-main-health-"))
  try {
    const ghScript = path.join(dir, "fake-gh.mjs")
    const ghBin = path.join(dir, "gh")
    const fixtureFile = path.join(dir, "fixture.json")
    const logFile = path.join(dir, "calls.jsonl")
    writeFileSync(ghScript, FAKE_GH)
    writeFileSync(ghBin, `#!/bin/sh\nexec "${process.execPath}" "${ghScript}" "$@"\n`)
    chmodSync(ghBin, 0o755)
    writeFileSync(fixtureFile, JSON.stringify(fixture))
    writeFileSync(logFile, "")
    const cliArgs = [scriptPath, check, result, runUrl, sha, ...(workflow === null ? [] : [workflow]), ...(base === null ? [] : [base])]
    const proc = spawnSync("bash", cliArgs, {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: REPO,
        GITHUB_WORKFLOW_REF: "",
        FAKE_GH_FIXTURE: fixtureFile,
        FAKE_GH_LOG: logFile,
        ...env,
      },
    })
    const calls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, calls }
  } finally {
    removeTreeSync(dir)
  }
}

const fullRun = (overrides) => ({
  id: 200,
  head_sha: SHA_B,
  head_branch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  created_at: "2026-12-14T11:07:30Z",
  html_url: RUN_URL_B,
  display_title: "Release Desk",
  ...overrides,
})

test("a failure already superseded by a newer green full run on main leaves red-main untouched", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const out = runHealth({
    fixture: {
      api: {
        [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
        [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: { body: { workflow_runs: [fullRun()] } },
        [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
      },
    },
  })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, new RegExp(`superseded by green run on ${SHA_B.slice(0, 12)}: ${RUN_URL_B}`, "u"))
  assert.equal(out.calls.some((args) => args[0] === "issue" && (args[1] === "create" || args[1] === "comment")), false)
})

test("a failure superseded by a concurrent in-progress run whose check job already passed leaves red-main untouched, while an unfinished check job still opens it", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const baseApi = {
    [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
    [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: {
      body: { workflow_runs: [fullRun({ status: "in_progress", conclusion: null })] },
    },
    [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
  }
  const greenJob = runHealth({
    fixture: {
      api: {
        ...baseApi,
        [`repos/${REPO}/actions/runs/200/jobs?per_page=100`]: {
          pages: [
            { jobs: [{ name: "Windows standard (shard 1/26)", status: "completed", conclusion: "success" }] },
            { jobs: [{ name: "Windows / Windows suite", status: "completed", conclusion: "success" }, { name: "Windows / Report main health", status: "in_progress", conclusion: null }] },
          ],
        },
      },
    },
  })
  assert.equal(greenJob.status, 0, greenJob.stderr)
  assert.match(greenJob.stdout, /superseded by green Windows suite job/u)
  assert.equal(greenJob.calls.some((args) => args[0] === "issue" && args[1] === "create"), false)

  const stillRunning = runHealth({
    fixture: {
      api: {
        ...baseApi,
        [`repos/${REPO}/actions/runs/200/jobs?per_page=100`]: {
          body: { jobs: [{ name: "Windows / Windows suite", status: "in_progress", conclusion: null }] },
        },
      },
    },
  })
  assert.equal(stillRunning.status, 0, stillRunning.stderr)
  assert.equal(stillRunning.calls.some((args) => args[0] === "issue" && args[1] === "create"), true)
})

test("a failure on main HEAD opens the issue without listing workflow runs, and partial, older-green, non-ancestor or failed lookups still open it", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const onHead = runHealth({
    fixture: {
      api: { [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "identical", ahead_by: 0, commits: [] } } },
    },
  })
  assert.equal(onHead.status, 0, onHead.stderr)
  assert.equal(onHead.calls.some((args) => args[0] === "issue" && args[1] === "create"), true)
  assert.equal(onHead.calls.some((args) => args.some((part) => part.includes("/actions/workflows/"))), false)

  for (const [why, api] of [
    ["a Partial workflow_dispatch never supersedes a failure", {
      [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
      [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: {
        body: { workflow_runs: [fullRun({ event: "workflow_dispatch", display_title: "Partial: only foo" })] },
      },
      [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
    }],
    ["a commit whose newest run failed is not green", {
      [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
      [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: {
        body: {
          workflow_runs: [
            fullRun({ id: 201, created_at: "2026-12-14T11:07:30Z", conclusion: "success" }),
            fullRun({ id: 202, created_at: "2026-12-14T11:09:30Z", conclusion: "failure", event: "workflow_dispatch", display_title: "Full rerun" }),
          ],
        },
      },
      [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
    }],
    ["a commit that does not carry the failed commit cannot supersede it", {
      [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
      [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: { body: { workflow_runs: [fullRun()] } },
      [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "diverged" } },
    }],
    ["an API lookup failure falls through and reports the failure", {
      [`repos/${REPO}/compare/${SHA_A}...main`]: { fail: true },
    }],
  ]) {
    const out = runHealth({ fixture: { api } })
    assert.equal(out.status, 0, `${why}: ${out.stderr}`)
    assert.equal(out.calls.some((args) => args[0] === "issue" && args[1] === "create"), true, why)
  }
})

test("an intermediate green commit supersedes an older failure even while HEAD is running, including when workflow comes from GITHUB_WORKFLOW_REF", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const out = runHealth({
    check: "CI gate",
    workflow: null,
    env: { GITHUB_WORKFLOW_REF: "o/r/.github/workflows/main-tests.yml@refs/heads/main" },
    fixture: {
      openIssues: [{ number: 42, title: "main is red: CI gate" }],
      api: {
        [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 2, commits: [{ sha: SHA_B }, { sha: SHA_C }] } },
        [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: {
          body: {
            workflow_runs: [
              fullRun({ id: 201, head_sha: SHA_B, created_at: "2026-12-14T11:07:30Z", status: "completed", conclusion: "success" }),
              fullRun({ id: 202, head_sha: SHA_C, created_at: "2026-12-14T11:10:00Z", status: "in_progress", conclusion: null }),
            ],
          },
        },
        [`repos/${REPO}/compare/${SHA_A}...${SHA_C}`]: { body: { status: "ahead" } },
        [`repos/${REPO}/actions/runs/202/jobs?per_page=100`]: { body: { jobs: [{ name: "Linux / CI gate", status: "in_progress", conclusion: null }] } },
        [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
      },
    },
  })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, new RegExp(`superseded by green run on ${SHA_B.slice(0, 12)}`, "u"))
  assert.equal(out.calls.some((args) => args[0] === "issue" && (args[1] === "create" || args[1] === "comment")), false)
})

test("a green run still closes an open red-main issue only when its commit carries every recorded failure", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const openIssues = [{ number: 77, title: "main is red: Windows suite" }]
  const issueView = { body: `<!-- red-main-sha: ${SHA_A} -->`, comments: [] }
  const behind = runHealth({
    result: "success",
    sha: SHA_B,
    fixture: {
      openIssues,
      issueView,
      api: { [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "behind" } } },
    },
  })
  assert.equal(behind.status, 0, behind.stderr)
  assert.equal(behind.calls.some((args) => args[0] === "issue" && args[1] === "close"), false)

  const ahead = runHealth({
    result: "success",
    sha: SHA_B,
    fixture: {
      openIssues,
      issueView,
      api: { [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } } },
    },
  })
  assert.equal(ahead.status, 0, ahead.stderr)
  assert.equal(ahead.calls.some((args) => args[0] === "issue" && args[1] === "close"), true)
})

test("a newer run the other suite failed still supersedes this check's failure when this check passed there", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const report = (windows) => runHealth({
    fixture: {
      api: {
        [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
        [`repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&per_page=50`]: { body: { workflow_runs: [fullRun({ conclusion: "failure" })] } },
        [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
        [`repos/${REPO}/actions/runs/200/jobs?per_page=100`]: { body: { jobs: [
          { name: "Linux / CI gate", status: "completed", conclusion: "failure" }, { name: "Windows / Windows suite", status: "completed", conclusion: windows },
        ] } },
      },
    },
  }).calls.some((args) => args[0] === "issue" && args[1] === "create")
  assert.equal(report("success"), false)
  assert.equal(report("failure"), true)
})

test("the issue lists every merge the failing run tested, and links the comparison when it cannot", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const base = "0".repeat(40)
  const release = "e".repeat(40)
  const commit = (sha, message, parents, login) => ({ sha, commit: { message, author: { name: "Someone" } }, author: login && { login }, parents: parents.map((parent) => ({ sha: parent })) })
  const body = (compare) => {
    const out = runHealth({ sha: SHA_C, base, fixture: { api: { [`repos/${REPO}/compare/${base}...${SHA_C}`]: compare } } })
    assert.equal(out.status, 0, out.stderr)
    const create = out.calls.find((args) => args[0] === "issue" && args[1] === "create")
    return create[create.indexOf("--body") + 1]
  }
  const listed = body({ body: { status: "ahead", commits: [
    commit(SHA_A, "Fix `$HOME` paths (#1)\n\nDetails", [base], "ada"), commit(release, "Release Desk 1.0.0", [base]), commit(SHA_B, "Record Desk 1.0.0 on main", [SHA_A, release]), commit(SHA_C, "Speed up saves (#3)", [SHA_B], "bo"),
  ] } })
  assert.match(listed, /This run tested 3 merges together, newest first:\n\n- `c{12}` Speed up saves \(#3\) \(by bo\)\n- `b{12}` Record Desk 1\.0\.0 on main \(by Someone\)\n- `a{12}` Fix `\$HOME` paths \(#1\) \(by ada\)\n/u)
  assert.match(listed, new RegExp(`red-main-sha: ${SHA_C}`, "u"))
  for (const broken of [{ fail: true }, { body: { status: "ahead", commits: [commit(SHA_C, "x", [SHA_B])] } }]) {
    assert.match(body(broken), new RegExp(`every merge in https://github\\.com/o/r/compare/${base}\\.\\.\\.${SHA_C}`, "u"))
  }
})

test("a failing run that does not know its base says earlier merges may be included and links the last commit known to be tested", { skip: !hasJq && "needs bash and jq, as on the health job's Linux runner" }, () => {
  const runs = `repos/${REPO}/actions/workflows/main-tests.yml/runs?branch=main&event=push&status=completed&per_page=50`
  const ran = (run_number, head_sha, conclusion) => ({ run_number, head_sha, conclusion })
  const body = (base, api = {}) => {
    const out = runHealth({ sha: SHA_C, base, fixture: { api } })
    assert.equal(out.status, 0, out.stderr)
    const create = out.calls.find((args) => args[0] === "issue" && args[1] === "create")
    return create[create.indexOf("--body") + 1]
  }
  const newer = "d".repeat(40)
  const known = body("", {
    [runs]: { body: { workflow_runs: [ran(5, newer, "success"), ran(4, SHA_C, "failure"), ran(3, SHA_B, "cancelled"), ran(2, SHA_A, "failure")] } },
    [`repos/${REPO}/compare/${newer}...${SHA_C}`]: { body: { status: "behind" } },
    [`repos/${REPO}/compare/${SHA_A}...${SHA_C}`]: { body: { status: "ahead" } },
  })
  assert.match(known, new RegExp(`may have tested earlier merges too.*\\ba{12}\\b.*compare/${SHA_A}\\.\\.\\.${SHA_C}\\n`, "u"))
  assert.doesNotMatch(known, /This run tested/u)
  const unknown = body("")
  assert.match(unknown, /may have tested earlier merges too/u)
  assert.doesNotMatch(unknown, /compare\//u)
  assert.doesNotMatch(body(null), /earlier merges/u, "a check that runs on every merge passes no base")
})
