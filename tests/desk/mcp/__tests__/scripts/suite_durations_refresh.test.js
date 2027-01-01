// The daily shard-duration refresh picks only full main runs, leaves a quiet table alone, and runs as a locked-down Linux workflow.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts")
const { pickRuns, movedFiles, main } = await import(pathToFileURL(path.join(scripts, "refresh-suite-durations.mjs")).href)
const require = createRequire(import.meta.url)
const { load } = require("js-yaml")

test("only successful, full main runs are measured, newest first", () => {
  const run = (databaseId, extra = {}) => ({ databaseId, displayTitle: "Merge", headBranch: "main", conclusion: "success", ...extra })
  const runs = [run(5, { conclusion: "failure" }), run(4, { displayTitle: "Partial: only ^a$" }), run(3, { headBranch: "other" }), run(2), run(1)]
  assert.deepEqual(pickRuns(runs, 4), [2, 1])
  assert.deepEqual(pickRuns([run(9), run(8), run(7)], 2), [9, 8])
})

test("a weight must move by 2 seconds and 25% to count, and added or dropped files always count", () => {
  const previous = { files: { "a.test.js": 100, "b.test.js": 4, "c.test.js": 100, "gone.test.js": 3 } }
  const next = { files: { "a.test.js": 110, "b.test.js": 5.5, "c.test.js": 140, "new.test.js": 1 } }
  assert.deepEqual(movedFiles(previous, next), ["c.test.js", "gone.test.js", "new.test.js"])
  assert.deepEqual(movedFiles(previous, previous), [])
})

test("a file that outgrows one shard counts however little it moved, and one already over the target does not count again", () => {
  assert.deepEqual(movedFiles({ files: { "a.test.js": 200, "b.test.js": 220 } }, { files: { "a.test.js": 212, "b.test.js": 230 } }), ["a.test.js"])
})

test("a run whose medians match the tables changes nothing, and one moved file of either suite reports changed=true", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-durations-refresh-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    writeFileSync(path.join(tests, "a.test.js"), "")
    const table = path.join(dir, "table.json")
    const coverageTable = path.join(dir, "coverage.json")
    const original = JSON.stringify({ note: "n", generated: "2020-01-01", inputs: 1, defaultSeconds: 10, files: { "a.test.js": 10 } }, null, 1) + "\n"
    writeFileSync(table, original)
    writeFileSync(coverageTable, original)
    const tables = [
      { workflow: "windows.yml", artifacts: "windows-*", table, root: tests },
      { workflow: "coverage.yml", artifacts: "coverage-*", table: coverageTable, root: tests },
    ]
    // A stand-in gh: lists two main runs and "downloads" the report each suite writes, with the given time for a.test.js.
    const fakeGh = (ms, coverageSeconds) => (...args) => {
      if (args[0] === "run" && args[1] === "list") return JSON.stringify([{ databaseId: 2, displayTitle: "Merge", headBranch: "main", conclusion: "success" }, { databaseId: 1, displayTitle: "Merge", headBranch: "main", conclusion: "success" }])
      assert.deepEqual(args.slice(0, 2), ["run", "download"])
      const target = path.join(args[args.indexOf("--dir") + 1], "shard-1")
      mkdirSync(target, { recursive: true })
      if (args.includes("coverage-*")) writeFileSync(path.join(target, "timings.json"), JSON.stringify({ file_seconds: { "a.test.js": coverageSeconds, "gone.test.js": 90 } }))
      else writeFileSync(path.join(target, "results.json"), JSON.stringify({ results: [{ file: "a.test.js", ms }] }))
      return ""
    }
    const output = path.join(dir, "output.txt")
    const run = (ms, coverageSeconds) => {
      const log = console.log
      console.log = () => {}
      try {
        main([], { tables, gh: fakeGh(ms, coverageSeconds), env: { GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: output } })
      } finally {
        console.log = log
      }
    }
    run(10400, 9.8)
    assert.equal(readFileSync(output, "utf8"), "changed=false\n")
    assert.equal(readFileSync(table, "utf8"), original, "the date-only difference must not rewrite the table")
    run(10400, 40)
    assert.match(readFileSync(output, "utf8"), /changed=true\n$/u)
    assert.equal(readFileSync(table, "utf8"), original, "the suite that did not move keeps its table")
    assert.deepEqual(JSON.parse(readFileSync(coverageTable, "utf8")).files, { "a.test.js": 40 })
    run(30000, 40)
    assert.equal(JSON.parse(readFileSync(table, "utf8")).files["a.test.js"], 30)
  } finally {
    removeTreeSync(dir)
  }
})

test("the workflow is daily and manual, Linux only, bounded, never overlaps, and writes only through its own branch", () => {
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "suite-durations-refresh.yml"), "utf8"))
  assert.ok(workflow.on.schedule.length === 1 && "workflow_dispatch" in workflow.on)
  assert.match(workflow.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/u, "a new test file counts as a few seconds until the next refresh, so it runs every day")
  assert.equal(workflow.concurrency["cancel-in-progress"], false)
  assert.ok(workflow.concurrency.group)
  assert.deepEqual(workflow.permissions, {})
  const job = workflow.jobs.refresh
  assert.equal(job["runs-on"], "ubuntu-latest")
  assert.ok(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 30)
  assert.equal(job.env.GH_TOKEN, "${{ github.token }}")
  const steps = job.steps.map((step) => step.run ?? "").join("\n")
  assert.match(steps, /gh pr merge .* --auto --squash/u)
  assert.match(steps, /runs\/\$id\/approve/u, "the held pull_request runs are approved")
  assert.match(steps, /git push --force origin "HEAD:refs\/heads\/\$BRANCH"/u)
  assert.equal(job.steps.find((s) => s.id === "refresh").run.includes("git push"), false, "the no-change path pushes nothing")
  assert.match(job.steps.find((s) => s.run?.includes("git push"))["if"], /steps\.refresh\.outputs\.changed == 'true'/u)
})
