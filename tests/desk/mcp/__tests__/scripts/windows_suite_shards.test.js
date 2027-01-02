// The Windows suite splits the test files over its shards by measured duration. The split must give every file to exactly one shard, come out the same every time, keep the shards close to even, and stay in step with the checked-in duration table.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { globSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts")
const { assignShards, shardFiles, loadDurations, defaultTablePath, shardsNeeded, SHARD_TARGET_SECONDS, windowsPullRequestJobs } = await import(pathToFileURL(path.join(scripts, "suite-shards.mjs")).href)
const { checkTable, refreshTable, driftedFiles } = await import(pathToFileURL(path.join(scripts, "suite-durations.mjs")).href)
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

test("a pull request shares machines without changing any Windows test group or its time budget", () => {
  const files = suiteFiles(testsRoot)
  const durations = loadDurations()
  const before = assignShards(files, shardsNeeded(files, durations), durations)
  const jobs = windowsPullRequestJobs(files, durations)
  assert.ok(jobs.length < before.length / 2)
  assert.ok(jobs.every(job => job.length > 0 && job.length <= 4))
  for (const file of ["launch/web.test.js", "runtime/workspace_tidy_boot.test.js", "runtime/workspace_tidy_receipts.test.js"]) {
    const machine = jobs.find(job => job.some(group => group.files.includes(file)))
    assert.equal(machine.length, 1, `${file} must not check process exit while other groups start processes`)
  }
  assert.deepEqual(jobs.flat().sort((a, b) => a.files[0].localeCompare(b.files[0])), before.sort((a, b) => a.files[0].localeCompare(b.files[0])))
  assert.deepEqual(jobs.flatMap(job => job.flatMap(group => group.files)).sort(), [...files].sort())

  const count = (event) => {
    const result = spawnSync(process.execPath, [path.join(scripts, "suite-durations.mjs"), "shards"], { encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: event } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  for (const [event, total] of [["pull_request", jobs.length], ["push", before.length], ["workflow_dispatch", before.length]]) {
    assert.equal(count(event), `shards=${total}\nshard-list=${JSON.stringify(Array.from({ length: total }, (_, i) => i + 1))}`)
  }
})

test("sync delivery groups run once on separate Windows shards and each fits the shard target (#3638)", () => {
  const durations = loadDurations()
  const files = suiteFiles(testsRoot)
  const plan = assignShards(files, shardsNeeded(files, durations), durations)
  const groups = ["publication", "recovery", "replay", "workers_part1", "workers_part2"]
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

test("round-robin test groups leave no missing or repeated part in the suite (#4710)", () => {
  // Start from the cases, not just the entry points: losing every part must also fail.
  const groups = new Map()
  for (const helper of globSync("**/_*.js", { cwd: testsRoot })) {
    const cases = path.resolve(testsRoot, helper)
    if (/^export function tests\(test\)/mu.test(readFileSync(cases, "utf8"))) groups.set(cases, [])
  }
  for (const file of suiteFiles(testsRoot)) {
    const label = file.match(/_part(\d+)(?:of(\d+))?\.test\.js$/u)
    if (!label) continue
    const source = readFileSync(path.join(testsRoot, file), "utf8")
    if (!source.includes("/_part.js")) continue
    const helper = source.match(/import\s*\{\s*tests\s*\}\s*from\s*["']([^"']+)["']/u)
    const registrations = [...source.matchAll(/tests\(\s*part\(\s*(\d+),\s*(\d+)\s*\)\s*\)/gu)]
    assert.ok(helper, `missing test group in ${file}`)
    assert.equal(registrations.length, 1, `expected one part in ${file}`)
    assert.equal(registrations[0][1], label[1], `wrong part number in ${file}`)
    if (label[2]) assert.equal(registrations[0][2], label[2], `wrong part count in ${file}`)
    const cases = path.resolve(testsRoot, path.dirname(file), helper[1])
    assert.ok(groups.has(cases), `unknown test group in ${file}`)
    groups.get(cases).push(registrations[0].slice(1).map(Number))
  }
  for (const [cases, parts] of groups) {
    assert.ok(parts.length, `no parts run ${cases}`)
    assert.deepEqual(parts.sort(([a], [b]) => a - b), Array.from({ length: parts.length }, (_, i) => [i + 1, parts.length]), cases)
  }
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

test("the shard count is the fewest that keep each shard within the target, and a file longer than the target doesn't add more", () => {
  const files = (n) => Array.from({ length: n }, (_, i) => `f${i}.test.js`)
  const each = (seconds, extra = {}) => ({ defaultSeconds: seconds, files: extra })
  assert.equal(shardsNeeded(files(6), each(SHARD_TARGET_SECONDS / 2)), 3)
  assert.equal(shardsNeeded(files(7), each(SHARD_TARGET_SECONDS / 2)), 4)
  assert.equal(shardsNeeded(files(3), each(1, { "f0.test.js": SHARD_TARGET_SECONDS + 50 })), 2)
  assert.equal(shardsNeeded(files(4), each(SHARD_TARGET_SECONDS / 2 + 10, { "f0.test.js": SHARD_TARGET_SECONDS + 50 })), 4, "a long file doesn't loosen the target for the others")
  assert.equal(shardsNeeded(files(3), each(SHARD_TARGET_SECONDS, { "f0.test.js": SHARD_TARGET_SECONDS + 50 })), 3)
})

test("every measured test file fits in one shard", () => {
  const { files } = loadDurations()
  for (const file of suiteFiles(testsRoot)) assert.ok(!(files[file] > SHARD_TARGET_SECONDS), `${file} takes ${files[file]} s, above the ${SHARD_TARGET_SECONDS} s a shard may take: split it`)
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

test("the Windows suite skips only the docs no test reads", () => {
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "desk-windows-suite.yml"), "utf8"))
  // Every pull request, and the newest merges on main through main-tests.yml. The docs it may skip are exactly the ones Quick checks lets a pull request skip: on a pull request
  // through Quick checks (the required "Windows suite" check must still report), on main through paths-ignore.
  const main = load(readFileSync(path.join(scripts, "..", "workflows", "main-tests.yml"), "utf8"))
  assert.equal(main.on.push.paths, undefined)
  const tests = load(readFileSync(path.join(scripts, "..", "workflows", "desk-mcp-tests.yml"), "utf8"))
  assert.equal(tests.on.pull_request.paths ?? tests.on.pull_request["paths-ignore"], undefined, "no path filter on a pull request, or the required check would never report")
  const quick = tests.jobs["quick-checks"]
  const outside = /changed-scope\.mjs --outside "\$BASE" ([^)\n]+)\)/u.exec(quick.steps.find((step) => step.id === "scope").run)[1].split(" ")
  const ignored = outside.map((entry) => (entry.endsWith("/") ? `${entry}**` : entry))
  assert.deepEqual(main.on.push["paths-ignore"], ignored)
  const scope = workflow.jobs.scope.steps.find((step) => step.id === "scope")
  assert.equal(scope.env.BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}")
  assert.deepEqual(/changed-scope\.mjs --outside "\$BASE" ([^)\n]+)\)/u.exec(scope.run)[1].split(" "), outside)
  assert.match(workflow.jobs["windows-suite"].if, /needs\.scope\.outputs\.code == 'true'/u)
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
  // The image main's shards name; a pull request's `windows-latest` is the same one.
  assert.equal(cache["runs-on"], "windows-2025")
  assert.ok(shard["runs-on"].includes(`'${cache["runs-on"]}'`))
  assert.deepEqual(warm.on.push.branches, ["main"])
  assert.ok(warm.on.push.paths.includes("plugins/desk/mcp/package-lock.json"))
  assert.ok("schedule" in warm.on, "a daily run restores a cache GitHub evicted")
})

test("a test file gets eight times its usual time before it is stopped, and the shard job outlasts it", () => {
  const runner = readFileSync(path.join(scripts, "run-suite-files.mjs"), "utf8")
  const fileMs = Number(/"--timeout-ms", "(\d+)"/u.exec(runner)[1])
  assert.ok(fileMs <= 30 * 60_000, `a hung file may hold a shard for ${fileMs / 60_000} min`)
  const [file, seconds] = Object.entries(loadDurations().files).sort((a, b) => b[1] - a[1])[0]
  assert.ok(fileMs >= 8 * seconds * 1000, `${file} usually takes ${seconds} s, so a slow runner can time it out: split it`)
  const workflow = load(readFileSync(path.join(scripts, "..", "workflows", "desk-windows-suite.yml"), "utf8"))
  const jobMinutes = workflow.jobs["windows-suite"]["timeout-minutes"]
  assert.ok(jobMinutes * 60_000 >= 2 * fileMs, "a job must outlast a timed-out file plus the rest of its shard")
})
