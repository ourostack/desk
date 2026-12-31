// A job whose machine stopped answering is rerun once; a real failure never is (#4001).
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts")
const { main } = await import(pathToFileURL(path.join(scripts, "rerun-lost-machine.mjs")).href)

// The step states GitHub recorded for shard 5 of run 52238783414, attempt 1.
const lost = (id = 5) => ({
  id, name: `shard ${id}`, status: "completed", conclusion: "cancelled", html_url: `https://example.test/${id}`, runner_name: `machine ${id}`,
  steps: [{ name: "Install", status: "completed", conclusion: "success" }, { name: "Run shard", status: "in_progress", conclusion: null }, { name: "Upload", status: "pending", conclusion: null }],
})
const ended = (conclusion) => ({ id: 6, name: "shard 6", status: "completed", conclusion, steps: [{ name: "Run shard", status: "completed", conclusion }] })

function rerun({ jobs, run = {}, prs = [{ head: { sha: "head" } }] }) {
  const posts = []
  const said = main({
    env: { GITHUB_REPOSITORY: "o/r", RUN_ID: "1" },
    gh: (...args) => {
      const url = args.find((arg) => arg.startsWith("repos/"))
      if (args.includes("POST")) return posts.push(url) && ""
      if (url.includes("/jobs?")) return JSON.stringify(jobs.map((job) => ({ jobs: [job] })))
      if (url.includes("/pulls?")) return JSON.stringify(prs)
      return JSON.stringify({ run_attempt: 1, status: "completed", conclusion: "cancelled", event: "pull_request", head_sha: "head", head_branch: "b", head_repository: { owner: { login: "o" } }, ...run })
    },
  })
  return { said, posts }
}

test("only the lost job is rerun, beside a real failure that stays red", () => {
  const { said, posts } = rerun({ jobs: [ended("failure"), lost(), ended("success")] })
  assert.deepEqual(posts, ["repos/o/r/actions/jobs/5/rerun"])
  assert.match(said, /shard 5.*machine 5.*"Run shard"/u)
})

test("a failed, timed-out or cancelled job is not taken for a lost machine, nor is a passed job with a stale step", () => {
  for (const conclusion of ["failure", "timed_out", "cancelled"]) assert.deepEqual(rerun({ jobs: [ended(conclusion)] }).posts, [], conclusion)
  assert.deepEqual(rerun({ jobs: [{ ...lost(), conclusion: "success" }] }).posts, [])
})

test("two lost machines, a second attempt and a pull request that moved on are left alone", () => {
  assert.match(rerun({ jobs: [lost(5), lost(7)] }).said, /^Left red: 2 machines/u)
  assert.deepEqual(rerun({ jobs: [lost(5), lost(7)] }).posts, [])
  assert.deepEqual(rerun({ jobs: [lost()], run: { run_attempt: 2 } }).posts, [])
  assert.deepEqual(rerun({ jobs: [lost()], prs: [{ head: { sha: "newer" } }] }).posts, [])
  assert.deepEqual(rerun({ jobs: [lost()], prs: [] }).posts, [])
})

test("a run someone cancelled stays cancelled", () => {
  assert.deepEqual(rerun({ jobs: [lost(), ended("cancelled")] }).posts, [])
})

test("the workflow wakes for a first attempt GitHub calls cancelled, and runs only main's code", () => {
  const workflow = readFileSync(path.join(scripts, "..", "workflows", "rerun-lost-machine.yml"), "utf8").replaceAll("\r\n", "\n")
  assert.match(workflow, /workflows: \["Main tests", "desk MCP tests", /u, "main's runs are named Main tests")
  assert.match(workflow, /if: contains\(fromJSON\('\["failure", "cancelled"\]'\), github\.event\.workflow_run\.conclusion\) && github\.event\.workflow_run\.run_attempt == \(github\.event\.workflow_run\.name == 'Main tests' && 2 \|\| 1\)\n/u)
  assert.match(workflow, /ref: refs\/heads\/main\n\s+persist-credentials: false/u)
  assert.deepEqual(workflow.match(/run: .+/gu), ["run: node .github/scripts/rerun-lost-machine.mjs"])
})

test("a lost machine on main is rerun without looking for a pull request", () => {
  const path = ".github/workflows/main-tests.yml"
  assert.equal(rerun({ jobs: [lost()], run: { event: "push", path, run_attempt: 2 }, prs: [] }).posts.length, 1, "main's first attempt skips itself, so the second is the first that ran")
  assert.deepEqual(rerun({ jobs: [lost()], run: { event: "push", path, run_attempt: 3 }, prs: [] }).posts, [])
})
