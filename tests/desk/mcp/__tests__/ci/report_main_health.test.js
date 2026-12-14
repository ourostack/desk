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

function runHealth({ check = "Windows suite", result = "failure", runUrl = RUN_URL_A, sha = SHA_A, workflow = "desk-windows-suite.yml", env = {}, fixture = {} }) {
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
    const cliArgs = [scriptPath, check, result, runUrl, sha, ...(workflow === null ? [] : [workflow])]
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
        [`repos/${REPO}/actions/workflows/desk-windows-suite.yml/runs?branch=main&per_page=50`]: { body: { workflow_runs: [fullRun()] } },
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
    [`repos/${REPO}/actions/workflows/desk-windows-suite.yml/runs?branch=main&per_page=50`]: {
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
            { jobs: [{ name: "Windows suite", status: "completed", conclusion: "success" }, { name: "Report main health", status: "in_progress", conclusion: null }] },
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
          body: { jobs: [{ name: "Windows suite", status: "in_progress", conclusion: null }] },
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
      [`repos/${REPO}/actions/workflows/desk-windows-suite.yml/runs?branch=main&per_page=50`]: {
        body: { workflow_runs: [fullRun({ event: "workflow_dispatch", display_title: "Partial: only foo" })] },
      },
      [`repos/${REPO}/compare/${SHA_A}...${SHA_B}`]: { body: { status: "ahead" } },
    }],
    ["a commit whose newest run failed is not green", {
      [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 1, commits: [{ sha: SHA_B }] } },
      [`repos/${REPO}/actions/workflows/desk-windows-suite.yml/runs?branch=main&per_page=50`]: {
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
      [`repos/${REPO}/actions/workflows/desk-windows-suite.yml/runs?branch=main&per_page=50`]: { body: { workflow_runs: [fullRun()] } },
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
    env: { GITHUB_WORKFLOW_REF: "o/r/.github/workflows/desk-mcp-tests.yml@refs/heads/main" },
    fixture: {
      openIssues: [{ number: 42, title: "main is red: CI gate" }],
      api: {
        [`repos/${REPO}/compare/${SHA_A}...main`]: { body: { status: "ahead", ahead_by: 2, commits: [{ sha: SHA_B }, { sha: SHA_C }] } },
        [`repos/${REPO}/actions/workflows/desk-mcp-tests.yml/runs?branch=main&per_page=50`]: {
          body: {
            workflow_runs: [
              fullRun({ id: 201, head_sha: SHA_B, created_at: "2026-12-14T11:07:30Z", status: "completed", conclusion: "success" }),
              fullRun({ id: 202, head_sha: SHA_C, created_at: "2026-12-14T11:10:00Z", status: "in_progress", conclusion: null }),
            ],
          },
        },
        [`repos/${REPO}/compare/${SHA_A}...${SHA_C}`]: { body: { status: "ahead" } },
        [`repos/${REPO}/actions/runs/202/jobs?per_page=100`]: { body: { jobs: [{ name: "CI gate", status: "in_progress", conclusion: null }] } },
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
