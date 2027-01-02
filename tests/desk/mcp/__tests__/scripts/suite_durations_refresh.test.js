// The shard-duration refresh picks only full main runs, leaves a quiet table alone, and runs as a locked-down Linux workflow.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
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
  const all = new Set([1, 2, 3, 4, 5, 7, 8, 9])
  assert.deepEqual(pickRuns(runs, 4, all), [2, 1])
  assert.deepEqual(pickRuns([run(9), run(8), run(7)], 2, all), [9, 8])
  assert.deepEqual(pickRuns([run(9), run(8), run(7)], 2, new Set([8, 7])), [8, 7], "files that shared a machine aren't measured")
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

test("both tables advance past over-budget medians, report every offender even on quiet runs, and recover", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-duration-limits-"))
  t.after(() => removeTreeSync(root))
  const inventory = new Set(["normal", "slow", "new", "edge"])
  const tables = ["windows", "coverage"].map((name) => ({ suite: name, root, inventory, artifacts: `${name}-*`, table: path.join(root, `${name}.json`) }))
  const env = { GITHUB_OUTPUT: path.join(root, "output"), GITHUB_STEP_SUMMARY: path.join(root, "summary"), SPLIT_REPORT: path.join(root, "report") }
  for (const { table } of tables) writeFileSync(table, JSON.stringify({ files: { slow: 199, normal: 4 } }))
  const run = (windows, coverage, argv = []) => {
    const gh = (...args) => {
      if (args[0] === "api") return JSON.stringify({ artifacts: [{ created_at: "2027-01-02T00:00:00Z", workflow_run: { id: 1, head_branch: "main" } }] })
      if (args[1] === "list") return JSON.stringify([{ databaseId: 1, headBranch: "main", conclusion: "success" }])
      const folder = args[args.indexOf("--dir") + 1]
      mkdirSync(folder)
      if (args.includes("windows-*")) {
        const results = Object.entries(windows).map(([file, seconds]) => ({ file, ms: seconds * 1000 }))
        writeFileSync(path.join(folder, "results.json"), JSON.stringify({ results }))
      } else writeFileSync(path.join(folder, "timings.json"), JSON.stringify({ file_seconds: coverage }))
    }
    main(argv, { tables, gh, env })
    return tables.map(({ table }) => JSON.parse(readFileSync(table, "utf8")))
  }
  const win = { normal: 20, slow: 200.3, new: 532.4, edge: 200 }
  const linux = { normal: 22, slow: 210.1, new: 290.7, edge: 210 }
  const dry = run(win, linux, ["--dry-run"])
  assert.equal(dry[0].files.slow, 199)
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /532\.4s/u)
  const [windows, coverage] = run(win, linux)
  assert.deepEqual(windows.files, { normal: 20, slow: 200, new: 200, edge: 200 })
  assert.deepEqual(coverage.files, { normal: 22, slow: 210, new: 210, edge: 210 })
  assert.deepEqual(windows.overLimit, { slow: 200.3, new: 532.4 })
  assert.deepEqual(coverage.overLimit, { slow: 210.1, new: 290.7 })
  assert.deepEqual(run({ ...win, slow: 201 }, linux), [windows, coverage])
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /changed=true\nchanged=false\n$/u)
  const report = readFileSync(env.SPLIT_REPORT, "utf8")
  for (const seconds of [201, 532.4, 210.1, 290.7]) assert.ok(report.includes(`${seconds}s`))
  assert.match(report, /windows: `slow`.*201s.*200s/u)
  assert.match(report, /coverage: `new`.*290\.7s.*210s/u)
  assert.doesNotMatch(report, /`edge`|`normal`/u)
  // The timing PR hasn't merged, and these coverage groups didn't run in the next window.
  env.PREVIOUS_SPLIT_REPORT = env.SPLIT_REPORT
  writeFileSync(tables[1].table, JSON.stringify(dry[1]))
  run(win, { normal: 22 })
  assert.match(readFileSync(env.SPLIT_REPORT, "utf8"), /coverage: `new` took 290\.7s .*no new sample/u)
  run(win, { ...linux, new: 353.2 })
  run(win, { normal: 22 })
  assert.match(readFileSync(env.SPLIT_REPORT, "utf8"), /coverage: `new` took 353\.2s .*no new sample/u)
  run(win, { ...linux, new: 190 })
  writeFileSync(tables[1].table, JSON.stringify(coverage))
  run(win, { normal: 22 })
  assert.doesNotMatch(readFileSync(env.SPLIT_REPORT, "utf8"), /coverage: `new`/u)
  assert.match(readFileSync(env.SPLIT_REPORT, "utf8"), /coverage: `slow` took 210\.1s .*no new sample/u)
  const recovered = run({ ...win, slow: 200, new: 199 }, { ...linux, new: 210, slow: 209 })
  assert.equal(recovered[0].files.new, 199)
  assert.equal(recovered[1].files.slow, 209)
  assert.ok(recovered.every((table) => !table.overLimit))
  assert.equal(readFileSync(env.SPLIT_REPORT, "utf8"), "")
})

test("a rerun and its upload retry replace only their own shard in each run's median", async (t) => {
  const { refreshTable } = await import(pathToFileURL(path.join(scripts, "suite-durations.mjs")).href)
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-duration-attempts-"))
  t.after(() => removeTreeSync(root))
  for (const file of ["slow", "other"]) writeFileSync(path.join(root, file), "")
  for (const windows of [true, false]) {
    const suite = windows ? "windows-standard" : "desk-coverage"
    const folders = [300, 100, 300, 200].map((seconds, index) => {
      const run = path.join(root, suite, String(index))
      const write = (name, file, value) => {
        const dir = path.join(run, `${suite}-shard-${name}`)
        mkdirSync(dir, { recursive: true })
        const data = windows ? { results: [{ file, ms: value * 1000 }] } : { file_seconds: { [file]: value } }
        writeFileSync(path.join(dir, windows ? "results.json" : "timings.json"), JSON.stringify(data))
      }
      write("2-attempt-1", "other", 12)
      if (index === 0) {
        write("1-attempt-2", "slow", 100)
        write("1-attempt-10", "slow", 100)
      }
      write("1-attempt-10-retry", "slow", seconds)
      return run
    })
    const result = refreshTable(folders, root)
    assert.equal(result.inputs, 8)
    assert.deepEqual(result.overLimit, { slow: 250 })
    assert.deepEqual(result.files, { other: 12, slow: windows ? 200 : 210 })
    const artifacts = folders.flatMap((dir) => readdirSync(dir).map((name) => path.join(dir, name)))
    assert.deepEqual(refreshTable(artifacts, root), result)
  }
})

test("a coverage file's weight is the sum of its parts in each run, and has no limit when it can run in parts", async (t) => {
  const { refreshTable } = await import(pathToFileURL(path.join(scripts, "suite-durations.mjs")).href)
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-duration-parts-"))
  t.after(() => removeTreeSync(root))
  for (const file of ["long.test.js", "whole.cjs"]) writeFileSync(path.join(root, file), "")
  const runs = [[100, 130, 90], [300], [110, 200]].map((parts, run) => {
    const folder = path.join(root, "runs", String(run))
    parts.forEach((seconds, shard) => {
      // CI keeps a shard's folder inside its machine's; older runs have it at the top.
      const dir = path.join(folder, ...(run ? [`desk-coverage-machine-${shard}-attempt-1`] : []), `desk-coverage-shard-${shard + 1}-attempt-1`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "timings.json"), JSON.stringify({ file_seconds: { "long.test.js": seconds, ...(shard === 0 ? { "whole.cjs": 250 } : {}) } }))
    })
    return folder
  })
  const { files, overLimit } = refreshTable(runs, root)
  assert.deepEqual(files, { "long.test.js": 310, "whole.cjs": 210 })
  assert.deepEqual(overLimit, { "whole.cjs": 250 })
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
      if (args[0] === "api") return JSON.stringify({ artifacts: [1, 2].map((id) => ({ created_at: "2027-01-02T00:00:00Z", workflow_run: { id, head_branch: "main" } })) })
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

test("the workflow is scheduled and manual, Linux only, bounded, never overlaps, and writes only through its own branch", () => {
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "suite-durations-refresh.yml"), "utf8"))
  assert.ok(workflow.on.schedule.length === 1 && "workflow_dispatch" in workflow.on)
  assert.match(workflow.on.schedule[0].cron, /^\d+ \*\/6 \* \* \*$/u, "a file can grow by minutes in a day, so a daily refresh left shards planned on old times")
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
  const report = job.steps.find((step) => step.run?.includes("gh issue create"))
  assert.equal(job.permissions.issues, "write")
  assert.ok(job.steps.indexOf(report) > job.steps.findIndex((step) => step.run?.includes("git push")))
  assert.equal(report.if, "${{ !cancelled() && steps.refresh.outcome == 'success' }}")
  const previous = job.steps.find((step) => step.id === "previous")
  assert.match(previous.run, /creator=github-actions\[bot\]/u)
  assert.equal(previous["continue-on-error"], true)
  assert.match(report.run, /gh issue close/u)
})
