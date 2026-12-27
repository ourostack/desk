// The Windows suite splits the test files over its shards by measured duration. The split must give every file to exactly one shard, come out the same every time, keep the shards close to even, and stay in step with the workflow and the checked-in duration table.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts")
const { assignShards, shardFiles, loadDurations, defaultTablePath, WINDOWS_SHARDS, SHARD_TARGET_SECONDS, FILE_WARNING_SECONDS } = await import(pathToFileURL(path.join(scripts, "suite-shards.mjs")).href)
const { checkTable, refreshTable, driftedFiles } = await import(pathToFileURL(path.join(scripts, "suite-durations.mjs")).href)
const { SLOW_FILES_MS } = await import(pathToFileURL(path.join(scripts, "run-suite-files.mjs")).href)
const { suiteFiles } = await import(pathToFileURL(path.join(scripts, "suite-files.mjs")).href)
const require = createRequire(import.meta.url)
const { load } = require("js-yaml")
const testsRoot = path.resolve(scripts, "..", "..", "tests", "desk", "mcp", "__tests__")

const table = { defaultSeconds: 10, files: { "big.test.js": 100, "mid1.test.js": 50, "mid2.test.js": 50, "small.test.js": 5 } }

test("archive handoff and identity observations cannot overwrite each other and both survive artifact collection", async () => {
  const handoffFile = path.join(testsRoot, "tools", "archive_handoff_qualification.test.js")
  const handoffSource = readFileSync(handoffFile, "utf8")
  const handoffTarget = handoffSource.match(/new URL\("([^"]+windows-archive-race-observations\.json)"/u)
  assert.ok(handoffTarget, "the handoff producer must declare its artifact destination")
  const handoffPath = fileURLToPath(new URL(handoffTarget[1], pathToFileURL(handoffFile)))
  const { identityArtifactPath } = await import(pathToFileURL(path.join(testsRoot, "tools", "_windows_archive_identity.mjs")).href)
  const identityPath = identityArtifactPath()
  assert.notEqual(identityPath, handoffPath, "a later identity fixture must not replace the earlier handoff receipts")
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "desk-windows-suite.yml"), "utf8"))
  const uploads = workflow.jobs["windows-suite"].steps.filter(step =>
    step.uses === "actions/upload-artifact@v4" && step.with.name.startsWith("windows-archive-race-"))
  const controlFile = path.join(testsRoot, "tools", "archive_handoff_receipts.test.js")
  const controlTarget = readFileSync(controlFile, "utf8").match(/new URL\("([^"]+windows-archive-receipt-control-observations\.json)"/u)
  assert.ok(controlTarget, "the receipts control must write its receipts where the workflow uploads them")
  const controlPath = fileURLToPath(new URL(controlTarget[1], pathToFileURL(controlFile)))
  assert.deepEqual(new Set([handoffPath, identityPath, controlPath]).size, 3, "control receipts stay apart from qualification evidence")
  assert.equal(path.dirname(controlPath), path.dirname(handoffPath), "uploads read the repository root")
  assert.equal(uploads.length, 2, "primary and retry uploads must retain every producer")
  assert.equal(uploads[1].with.name, `${uploads[0].with.name}-retry`, "retry upload must use a distinct -retry name to avoid 409 Conflict on unfinalized uploads")
  for (const step of uploads) {
    assert.deepEqual(step.with.path.trim().split(/\s+/u).sort(),
      [path.basename(handoffPath), path.basename(identityPath), path.basename(controlPath)].sort())
    for (const file of [handoffPath, identityPath, controlPath]) {
      assert.ok(step.if.includes(`hashFiles('${path.basename(file)}') != ''`), "either producer can create the artifact")
    }
    assert.match(step.if, /\|\|/u)
    assert.ok(step.with.name.includes("github.run_attempt"), "a retry cannot overwrite the original attempt")
    assert.notEqual(step.with.overwrite, true, "uploads must not rely on overwrite: true")
  }
})

test("the heaviest file goes first to the lightest shard, ties go by name and then the lowest shard", () => {
  const plan = assignShards(["small.test.js", "mid2.test.js", "big.test.js", "mid1.test.js"], 2, table)
  // big (100) -> shard 1; mid1 (50) -> shard 2; mid2 (50) -> shard 2 (50 < 100); small (5) -> shard 1 (a 100 to 100 tie goes to the lowest shard).
  assert.deepEqual(plan[0].files, ["big.test.js", "small.test.js"])
  assert.deepEqual(plan[1].files, ["mid1.test.js", "mid2.test.js"])
  assert.deepEqual(plan.map((s) => s.seconds), [105, 100])
})

test("a file the table does not list gets the default weight", () => {
  const plan = assignShards(["big.test.js", "new.test.js"], 2, table)
  assert.deepEqual(plan.map((s) => s.seconds), [100, 10])
  assert.ok(plan[1].files.includes("new.test.js"))
})

test("the plan is the same for any input order and any repeat", () => {
  const files = ["a.test.js", "b.test.js", "c.test.js", "d.test.js", "big.test.js", "mid1.test.js", "mid2.test.js", "small.test.js"]
  const first = assignShards(files, 3, table)
  assert.deepEqual(assignShards([...files].reverse(), 3, table), first)
  assert.deepEqual(assignShards(files, 3, table), first)
})

test("every file lands on exactly one shard, for the real suite at every shard count", () => {
  const files = suiteFiles(testsRoot)
  const real = loadDurations()
  for (const total of [1, 2, 7, 8, 9, 50]) {
    const assigned = assignShards(files, total, real).flatMap((s) => s.files)
    assert.equal(assigned.length, files.length, `${total} shards`)
    assert.deepEqual([...assigned].sort(), [...files].sort(), `${total} shards`)
    assert.equal(new Set(assigned).size, files.length, `${total} shards`)
  }
  assert.deepEqual(shardFiles(files, 1, 8, real), assignShards(files, 8, real)[0].files)
})

test("sync delivery groups run once on separate Windows shards and each fits the shard target (#3638)", () => {
  const durations = loadDurations()
  const plan = assignShards(suiteFiles(testsRoot), WINDOWS_SHARDS, durations)
  const groups = ["publication", "recovery", "replay", "workers"]
  const owners = new Set()
  for (const group of groups) {
    const file = `runtime/sync_deliver_${group}.test.js`
    const assigned = plan.filter(shard => shard.files.includes(file))
    assert.equal(assigned.length, 1, `${file} must run exactly once`)
    assert.ok(durations.files[file] <= SHARD_TARGET_SECONDS, `${file} needs a weight within the ${SHARD_TARGET_SECONDS}s shard target`)
    owners.add(assigned[0])
  }
  assert.equal(owners.size, groups.length, "do not stack delivery groups on one Windows shard")
})

test("more shards than files leaves empty shards, and a shard count that is not a positive integer is refused", () => {
  assert.deepEqual(assignShards(["a.test.js"], 3, table).map((s) => s.files.length), [1, 0, 0])
  assert.throws(() => assignShards(["a.test.js"], 0, table))
  assert.throws(() => assignShards(["a.test.js"], 1.5, table))
})

test("with no table every file weighs the same, so the split is even by count", () => {
  const files = Array.from({ length: 10 }, (_, i) => `f${i}.test.js`)
  const plan = assignShards(files, 4, loadDurations(path.join(os.tmpdir(), "no-such-table.json")))
  assert.deepEqual(plan.map((s) => s.files.length).sort(), [2, 2, 3, 3])
})

test("the checked-in table plans the workflow's shards inside the target and none far above the mean", () => {
  const real = loadDurations()
  const plan = assignShards(suiteFiles(testsRoot), WINDOWS_SHARDS, real)
  const mean = plan.reduce((n, s) => n + s.seconds, 0) / plan.length
  const worst = Math.max(...plan.map((s) => s.seconds))
  assert.ok(worst <= SHARD_TARGET_SECONDS, `the longest shard is predicted at ${Math.round(worst)} s, above the ${SHARD_TARGET_SECONDS} s target`)
  assert.ok(worst <= mean * 1.1, `the longest shard (${Math.round(worst)} s) is more than 10% above the mean (${Math.round(mean)} s)`)
  assert.ok(Math.max(...suiteFiles(testsRoot).map((file) => real.files[file] ?? real.defaultSeconds)) < FILE_WARNING_SECONDS, "a single file is within 150 seconds of the 600-second limit")
})

// Every shard pays about 1.75 minutes of setup the table does not count, so a shard more than the measured times need is waste. A count may sit one above the fewest
// that meets the target, so deleting a few seconds of tests does not fail an unrelated pull request; past that, cut WINDOWS_SHARDS or refresh the table first.
test("the workflow runs no more shards than the measured times need to keep each one within the target", () => {
  const real = loadDurations()
  const files = suiteFiles(testsRoot)
  const worst = (total) => Math.max(...assignShards(files, total, real).map((s) => s.seconds))
  let fewest = 1
  while (worst(fewest) > SHARD_TARGET_SECONDS && fewest < files.length) fewest += 1
  assert.ok(WINDOWS_SHARDS <= fewest + 1, `${fewest} shards keep every shard within ${SHARD_TARGET_SECONDS / 60} min by the measured table, but WINDOWS_SHARDS is ${WINDOWS_SHARDS}; set it to ${fewest}, or refresh suite-durations.json from recent runs if the times grew`)
})

// An entry for a test file that is gone is harmless (the plan only looks up files that exist, and a refresh drops it), so deleting a test needs no edit to this table.
test("the checked-in table has only positive numbers", () => {
  assert.deepEqual(checkTable(JSON.parse(readFileSync(defaultTablePath, "utf8")), testsRoot).invalid, [])
})

test("checkTable names stale, unlisted and invalid entries", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-durations-"))
  try {
    writeFileSync(path.join(dir, "a.test.js"), "")
    writeFileSync(path.join(dir, "b.test.js"), "")
    const result = checkTable({ defaultSeconds: 5, files: { "a.test.js": 3, "gone.test.js": 4, "b.test.js": -1 } }, dir)
    assert.deepEqual(result.stale, ["gone.test.js"])
    assert.deepEqual(result.invalid, ["b.test.js"])
    assert.deepEqual(result.unlisted, [])
    assert.deepEqual(checkTable({ defaultSeconds: 5, files: {} }, dir).unlisted, ["a.test.js", "b.test.js"])
  } finally {
    removeTreeSync(dir)
  }
})

test("refresh takes the median of the runs, drops files that are gone and keeps an old weight for a file with no new sample", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-durations-"))
  try {
    for (const f of ["a", "b", "c"]) writeFileSync(path.join(dir, `${f}.test.js`), "")
    const results = (name, rows) => { mkdirSync(path.join(dir, "r", name), { recursive: true }); writeFileSync(path.join(dir, "r", name, "results.json"), JSON.stringify({ results: rows })) }
    results("one", [{ file: "a.test.js", ms: 10000 }, { file: "gone.test.js", ms: 5000 }, { file: "c.test.js", ms: 99999, timedOut: true }])
    results("two", [{ file: "a.test.js", ms: 20000 }])
    const out = refreshTable([path.join(dir, "r")], dir, { files: { "b.test.js": 7 } })
    assert.deepEqual(out.files, { "a.test.js": 15, "b.test.js": 7 })
    assert.equal(out.inputs, 2)
    assert.throws(() => refreshTable([], dir))
  } finally {
    removeTreeSync(dir)
  }
})

test("driftedFiles names files far off their weight, worst first, and ignores small or unlisted-but-near ones", () => {
  const table = { defaultSeconds: 12, files: { "a.test.js": 50, "b.test.js": 100, "c.test.js": 5, "d.test.js": 60 } }
  const results = [
    { file: "a.test.js", ms: 165000 },
    { file: "b.test.js", ms: 30000 },
    { file: "c.test.js", ms: 15000 },
    { file: "d.test.js", ms: 70000 },
    { file: "new.test.js", ms: 54000 },
    { file: "slow.test.js", ms: 900000, timedOut: true },
  ]
  assert.deepEqual(driftedFiles(results, table).map((d) => d.file), ["a.test.js", "b.test.js", "new.test.js"])
})

test("the shard runner warns when files drift from the table", () => {
  assert.match(readFileSync(path.join(scripts, "run-suite-files.mjs"), "utf8"), /driftedFiles\(results, durations\)/u)
})

test("refresh takes the median per file, so one outlier run does not set the weight", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-durations-median-"))
  try {
    writeFileSync(path.join(dir, "a.test.js"), "")
    for (const [name, ms] of [["one", 40000], ["two", 36000], ["three", 800000], ["four", 38000]]) {
      mkdirSync(path.join(dir, "r", name), { recursive: true })
      writeFileSync(path.join(dir, "r", name, "results.json"), JSON.stringify({ results: [{ file: "a.test.js", ms }] }))
    }
    assert.deepEqual(refreshTable([path.join(dir, "r")], dir).files, { "a.test.js": 39 })
  } finally {
    removeTreeSync(dir)
  }
})

test("the workflow's shard list, shard arguments and verdict all say the same number, and it skips only the docs no test reads", () => {
  const text = readFileSync(path.join(scripts, "..", "workflows", "desk-windows-suite.yml"), "utf8")
  const workflow = load(text)
  assert.equal(workflow.jobs["windows-suite"].strategy["max-parallel"], WINDOWS_SHARDS)
  const shards = workflow.jobs["windows-suite"].strategy.matrix.shard
  assert.deepEqual(shards, Array.from({ length: WINDOWS_SHARDS }, (_, i) => i + 1))
  const totals = [...text.matchAll(/matrix\.shard \}\}\/(\d+)/gu)].map((m) => Number(m[1]))
  assert.ok(totals.length >= 3)
  for (const total of totals) assert.equal(total, shards.length)
  assert.equal(Number(/windows-suite-verdict\.mjs shard-results (\d+)/u.exec(text)[1]), shards.length)
  // Every pull request and every push to main. The docs it may skip are exactly the ones Quick checks lets a pull request skip: on a pull request
  // through its scope job (the required "Windows suite" check must still report), on main through paths-ignore.
  assert.ok("pull_request" in workflow.on)
  assert.equal(workflow.on.pull_request, null, "no path filter on a pull request, or the required check would never report")
  assert.deepEqual(workflow.on.push.branches, ["main"])
  assert.equal(workflow.on.push.paths, undefined)
  const tests = load(readFileSync(path.join(scripts, "..", "workflows", "desk-mcp-tests.yml"), "utf8"))
  const quick = tests.jobs["quick-checks"]
  const outside = /changed-scope\.mjs --outside "\$BASE" ([^)\n]+)\)/u.exec(quick.steps.find((step) => step.id === "scope").run)[1].split(" ")
  const ignored = outside.map((entry) => (entry.endsWith("/") ? `${entry}**` : entry))
  assert.deepEqual(workflow.on.push["paths-ignore"], ignored)
  assert.deepEqual(tests.on.push["paths-ignore"], ignored)
  const scope = workflow.jobs.scope.steps.find((step) => step.id === "scope")
  assert.equal(scope.env.BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}")
  assert.deepEqual(/changed-scope\.mjs --outside "\$BASE" ([^)\n]+)\)/u.exec(scope.run)[1].split(" "), outside)
  assert.equal(workflow.jobs["windows-suite"].if, "needs.scope.outputs.code == 'true'")
  assert.equal(tests.on.push.paths, undefined)
  // A test reads the root README (superpowers_callers.test.js), so a README change is never skipped.
  assert.ok(!ignored.includes("README.md"))
})

test("the shard runner runs only its own files and reports its predicted load", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-shard-run-"))
  try {
    const tests = path.join(dir, "tests")
    mkdirSync(tests)
    for (const f of ["a", "b", "c"]) writeFileSync(path.join(tests, `${f}.test.js`), `import { test } from "node:test"\ntest("${f}", () => {})\n`)
    const durations = path.join(dir, "d.json")
    writeFileSync(durations, JSON.stringify({ defaultSeconds: 1, files: { "a.test.js": 100, "b.test.js": 10, "c.test.js": 10 } }))
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const ran = (n) => {
      const out = path.join(dir, `r${n}.json`)
      const result = spawnSync(process.execPath, [path.join(scripts, "run-suite-files.mjs"), "--shard", `${n}/2`, "--out", out, "--tests-root", tests, "--durations", durations], { encoding: "utf8", env, timeout: 120000 })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      return JSON.parse(readFileSync(out, "utf8")).results.map((r) => r.file)
    }
    assert.deepEqual(ran(1), ["a.test.js"])
    assert.deepEqual(ran(2), ["b.test.js", "c.test.js"])
  } finally {
    removeTreeSync(dir)
  }
})

// A dispatched branch run can restore a cache saved on main but not one another branch saved, so main keeps the cache under the suite's exact key.
test("main keeps the Windows suite's installed dependencies cached under the key the shards restore", () => {
  const read = (name) => load(readFileSync(path.join(scripts, "..", "workflows", name), "utf8"))
  const suite = read("desk-windows-suite.yml")
  const warm = read("windows-suite-dependencies.yml")
  const step = (job, name) => job.steps.find((s) => s.name === name)
  const shard = suite.jobs["windows-suite"]
  const cache = warm.jobs.cache
  assert.equal(step(cache, "Restore installed dependencies").with.key, step(shard, "Restore installed dependencies").with.key)
  assert.equal(step(cache, "Restore installed dependencies").with.path, step(shard, "Restore installed dependencies").with.path)
  assert.equal(step(cache, "Set up Node").with["node-version"], step(shard, "Set up Node").with["node-version"])
  assert.equal(cache["runs-on"], shard["runs-on"])
  assert.deepEqual(warm.on.push.branches, ["main"])
  assert.ok(warm.on.push.paths.includes("plugins/desk/mcp/package-lock.json"))
  assert.ok("schedule" in warm.on, "a daily run restores a cache GitHub evicted")
})

test("a hung test file is killed within 10 minutes unless it is listed as slow, well inside the shard job's own limit", () => {
  const runner = readFileSync(path.join(scripts, "run-suite-files.mjs"), "utf8")
  const fileMs = Number(/"--timeout-ms", "(\d+)"/u.exec(runner)[1])
  assert.ok(fileMs <= 10 * 60_000, `a hung file may hold a shard for ${fileMs / 60_000} min`)
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "desk-windows-suite.yml"), "utf8"))
  const jobMinutes = workflow.jobs["windows-suite"]["timeout-minutes"]
  assert.ok(jobMinutes * 60_000 >= 2 * fileMs, "a job must outlast a timed-out file plus the rest of its shard")
  for (const [file, ms] of Object.entries(SLOW_FILES_MS)) {
    assert.ok(ms > fileMs && jobMinutes * 60_000 >= 2 * ms, `${file}: the longer limit must still leave the job time for the rest of its shard`)
  }
})
