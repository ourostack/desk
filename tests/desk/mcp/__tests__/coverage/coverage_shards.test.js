// The sharded coverage gate: CI runs the instrumented suite as parallel shards and admits their combined raw coverage once.
//
// These tests hold the rules that keep a sharded run exactly as strict as one whole-suite run: every test file runs in exactly one shard, every shard of the split passed and measured the same changed files, and the 100% gate applies to the merged result.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import processOnSpawn from "process-on-spawn"
import {
  collectCoverageTestFiles,
  parseCoverageArguments,
  runCoverageCommand,
} from "../../../../../tools/desk-build/coverage/runner.js"
import { assignShards, inParts, loadDurations, PART_TARGET_SECONDS, runsInParts, SHARD_TARGET_SECONDS, shardsNeeded, weightOf } from "../../../../../.github/scripts/suite-shards.mjs"
import { removeTreeSync } from "../_remove_tree.js"

const { load } = createRequire(import.meta.url)("js-yaml")
const mcpRoot = fileURLToPath(new URL("../../../../../plugins/desk/mcp/", import.meta.url))
const realRepoRoot = path.resolve(mcpRoot, "..", "..", "..")
const sourceFile = "plugins/desk/mcp/src/covered.js"
const { groups } = createRequire(import.meta.url)("../../../../../scripts/test-skill-evals.cjs")
const contractGroups = groups.map((group) => `evals/offline/__tests__/skill-evals/${group}.cjs`).sort()
const testFiles = [
  "tests/desk/mcp/__tests__/a.test.js",
  "tests/desk/mcp/__tests__/nested/b.test.js",
  "tests/desk/mcp/__tests__/nested/deeper/c.test.js",
]

function metrics(pct = 100) {
  return { lines: { pct }, branches: { pct }, functions: { pct }, statements: { pct } }
}

function makeRoot(t, prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => removeTreeSync(root))
  return root
}

function write(root, relative, body = "") {
  const file = path.join(root, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, body)
  return file
}

/** A fixture repository with the gate's config, package script, workflow, one changed source file and three test files. */
function fixtureRepo(t, { weights, tests = testFiles } = {}) {
  const root = makeRoot(t, "desk-coverage-shards-")
  const repoRoot = path.join(root, "repo")
  const paths = {
    repoRoot,
    mcpRoot: path.join(repoRoot, "plugins/desk/mcp"),
    configPath: write(repoRoot, "plugins/desk/mcp/config/coverage-gate.json", JSON.stringify({
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
      exclusions: [],
    })),
    packageJsonPath: write(repoRoot, "plugins/desk/mcp/package.json", JSON.stringify({
      scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
    })),
    workflowPath: write(repoRoot, ".github/workflows/desk-mcp-tests.yml", [
      "on:",
      "  pull_request:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "  push:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "jobs:",
      "  tests:",
      "    steps:",
      "      - run: npm run test:coverage",
    ].join("\n")),
    ...(weights ? { shardWeightsPath: write(repoRoot, "plugins/desk/mcp/config/coverage-shards.json", JSON.stringify(weights)) } : {}),
  }
  write(repoRoot, sourceFile, "export const covered = true\n")
  for (const file of tests) write(repoRoot, file, "")
  return { root, repoRoot, paths }
}

/** Run the command against a fixture with a fake Git and a fake producer. `producer` answers the node invocation. */
function run(fixture, argv, { producer = () => ({ status: 0, stdout: "", stderr: "" }), changedFiles = [sourceFile], fsOps: fsOpsOverrides = {} } = {}) {
  const output = { stdout: "", stderr: "" }
  const invocations = []
  const reportDirectories = []
  const result = runCoverageCommand({
    argv,
    paths: fixture.paths,
    env: {},
    io: {
      stdout: { write: (text) => { output.stdout += text } },
      stderr: { write: (text) => { output.stderr += text } },
    },
    fsOps: {
      makeTempDir: () => {
        const directory = mkdtempSync(path.join(fixture.root, "report-"))
        reportDirectories.push(directory)
        return directory
      },
      removeDir: (directory) => removeTreeSync(directory),
      readText: (file) => readFileSync(file, "utf8"),
      writeText: (file, text) => writeFileSync(file, text),
      removeDirRetrying: (directory) => removeTreeSync(directory),
      listDir: (directory) => readdirSync(directory),
      ...fsOpsOverrides,
    },
    spawn: (command, args, options) => {
      if (command === process.execPath) {
        const configPath = args[args.indexOf("--nycrc-path") + 1]
        const invocation = { args, options, config: JSON.parse(readFileSync(configPath, "utf8")) }
        invocations.push(invocation)
        return producer(invocation)
      }
      assert.equal(command, "git")
      if (args.join(" ") === "merge-base origin/main HEAD") return { status: 0, stdout: "base\n", stderr: "" }
      if (args.join(" ") === "diff --name-only --no-renames --diff-filter=AMDT -z base..HEAD") return { status: 0, stdout: changedFiles.join("\0"), stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    },
  })
  for (const directory of reportDirectories) assert.equal(existsSync(directory), false, "the owned report directory must be removed")
  return { result, output, invocations }
}

/** A producer that behaves like one shard of nyc: raw coverage and process bookkeeping in its temp dir. */
function shardProducer({ status = 0, raw = { "coverage-1.json": "{}" } } = {}) {
  return ({ config }) => {
    mkdirSync(path.join(config.tempDir, "processinfo"), { recursive: true })
    writeFileSync(path.join(config.tempDir, "processinfo", "index.json"), "{}")
    for (const [name, body] of Object.entries(raw)) writeFileSync(path.join(config.tempDir, name), body)
    return { status, stdout: "tap output\n", stderr: "" }
  }
}

/** Write shard manifests the way a real shard would, under one merge input directory. */
function writeShards(fixture, manifests, { raw = true } = {}) {
  const input = path.join(fixture.root, "shards")
  for (const { attempt, directoryName, ...manifest } of manifests) {
    const directory = path.join(input, directoryName ?? `desk-coverage-shard-${manifest.index}${attempt ? `-attempt-${attempt}` : ""}`)
    write(directory, "shard.json", JSON.stringify({ schema_version: 1, status: 0, seconds: 1, required_files: [sourceFile], ...manifest }))
    if (raw) write(directory, `raw/coverage-${manifest.index}.json`, JSON.stringify({ shard: manifest.index }))
  }
  return input
}

function reportProducer(summary, result = { status: 0, stdout: "combined report\n", stderr: "report warnings\n" }) {
  return ({ args, config }) => {
    assert.equal(args[1], "report")
    if (summary) writeFileSync(path.join(config.reportDir, "coverage-summary.json"), JSON.stringify(summary))
    return result
  }
}

// A nested nyc process must not inherit the outer test run's measurement configuration.
function spawnProducer(args, options) {
  const isolateProducer = (child) => { child.env = { ...options.env } }
  processOnSpawn.addListener(isolateProducer)
  try {
    return spawnSync(process.execPath, args, { ...options, timeout: 60_000 })
  } finally {
    processOnSpawn.removeListener(isolateProducer)
  }
}

test("coverage arguments select a whole run, one shard of a split, or the merge", () => {
  assert.deepEqual(parseCoverageArguments([]), { mode: "full" })
  assert.deepEqual(parseCoverageArguments(["--shard", "2/8", "--output", "out"]), { mode: "shard", index: 2, total: 8, output: "out" })
  assert.deepEqual(parseCoverageArguments(["--merge", "in"]), { mode: "merge", input: "in" })
  for (const value of ["0/4", "5/4", "two/4"]) {
    assert.match(parseCoverageArguments(["--shard", value, "--output", "out"]).error, /--shard needs <index>\/<total>/u)
  }
  assert.match(parseCoverageArguments(["--shard"]).error, /--shard needs <index>\/<total> with 1 <= index <= total; got undefined/u)
  for (const rest of [[], ["--out", "dir"], ["--output", ""], ["--output", "dir", "extra"]]) {
    assert.match(parseCoverageArguments(["--shard", "1/2", ...rest]).error, /--shard needs --output <dir> and nothing else/u)
  }
  for (const argv of [["--merge"], ["--merge", ""], ["--merge", "in", "extra"], ["--whole"]]) {
    assert.match(parseCoverageArguments(argv).error, /unrecognized arguments/u)
  }
})

test("an unrecognized coverage argument measures nothing and claims no pass", (t) => {
  const fixture = fixtureRepo(t)
  const { result, output, invocations } = run(fixture, ["--shard", "3/2", "--output", "out"])
  assert.equal(result, 1)
  assert.equal(invocations.length, 0)
  assert.match(output.stderr, /--shard needs <index>\/<total>.*no coverage was measured/u)
  assert.doesNotMatch(output.stdout, /passed/u)
})

test("test-file discovery follows the whole-suite glob and adds the offline suite only when it is selected", (t) => {
  const root = makeRoot(t, "desk-coverage-discovery-")
  for (const file of [
    ...testFiles,
    "tests/desk/mcp/__tests__/helper.js",
    "tests/desk/mcp/__tests__/.hidden/d.test.js",
    "tests/desk/mcp/__tests__/node_modules/e.test.js",
    "evals/offline/__tests__/offline.test.mjs",
    "evals/offline/__tests__/helper.mjs",
    "scripts/test-skill-evals.cjs",
    "evals/offline/__tests__/skill-evals/notes.txt",
    ...contractGroups,
  ]) write(root, file)
  assert.deepEqual(collectCoverageTestFiles({ repoRoot: root, offline: { selected: false } }), testFiles)
  assert.deepEqual(collectCoverageTestFiles({ repoRoot: root, offline: { selected: true } }), [
    "evals/offline/__tests__/offline.test.mjs",
    ...testFiles,
    ...contractGroups,
  ].sort())

  const bare = makeRoot(t, "desk-coverage-discovery-bare-")
  assert.deepEqual(collectCoverageTestFiles({ repoRoot: bare, offline: { selected: true } }), [])
})

test("test-file discovery finds exactly the files the whole-suite glob runs in this repository", () => {
  const globbed = globSync("tests/desk/mcp/__tests__/**/*.test.js", { cwd: realRepoRoot }).map((file) => file.replaceAll(path.sep, "/")).sort()
  assert.ok(globbed.length > 100, "the real suite must be found")
  assert.deepEqual(collectCoverageTestFiles({ repoRoot: realRepoRoot, offline: { selected: false } }), globbed)
  const selected = collectCoverageTestFiles({ repoRoot: realRepoRoot, offline: { selected: true } })
  assert.ok(!selected.includes("scripts/test-skill-evals.cjs"), "the standalone check would run all the groups twice")
  assert.deepEqual(selected.filter((file) => file.startsWith("evals/offline/__tests__/skill-evals/")), contractGroups)
  const weights = loadDurations(path.join(realRepoRoot, "tools/desk-build/config/coverage-shards.json"))
  for (const group of contractGroups) {
    assert.ok(weights.files[group] > 0 && weights.files[group] <= SHARD_TARGET_SECONDS, group)
  }
})

test("offline test and helper changes select the same suite for shards and merge without becoming production files", (t) => {
  const offlineTest = "evals/offline/__tests__/offline.test.mjs"
  const helper = "evals/offline/__tests__/helpers/fixture.mjs"
  const contract = "scripts/test-skill-evals.cjs"
  const registration = "evals/offline/__tests__/helpers/register-coverage.mjs"
  for (const [changedFiles, selected, required] of [
    [[offlineTest], true, []],
    [[helper], true, []],
    [[helper, sourceFile], true, [sourceFile]],
    [[sourceFile], false, [sourceFile]],
    [["docs/ci.md"], false, []],
  ]) {
    const fixture = fixtureRepo(t, { tests: [...testFiles, offlineTest, helper, contract, ...contractGroups, registration] })
    const input = path.join(fixture.root, "shards")
    const output = path.join(input, "desk-coverage-shard-1")
    const shard = run(fixture, ["--shard", "1/1", "--output", output], { changedFiles, producer: shardProducer() })
    assert.equal(shard.result, 0, shard.output.stderr)
    const manifest = JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8"))
    assert.deepEqual(manifest.test_files, selected ? [offlineTest, ...contractGroups, ...testFiles] : testFiles, changedFiles.join(", "))
    assert.deepEqual(manifest.required_files, required)
    const { args, config } = shard.invocations[0]
    assert.deepEqual(config.include, required)
    assert.equal(args.includes(pathToFileURL(path.join(realpathSync(fixture.repoRoot), registration)).href), selected)
    const merge = run(fixture, ["--merge", input], { changedFiles, producer: reportProducer({ [sourceFile]: metrics() }) })
    assert.equal(merge.result, 0, merge.output.stderr)
    assert.deepEqual(merge.invocations[0].config.include, required)
    if (selected) {
      writeShards(fixture, [{ index: 1, total: 1, test_files: testFiles, required_files: required }])
      const missing = run(fixture, ["--merge", input], { changedFiles })
      assert.ok(missing.output.stderr.includes(`test files no shard ran: ${[offlineTest, ...contractGroups].join(", ")}`), missing.output.stderr)
    }
  }
})

test("a helper-only change fails its real shard for a write beside the runner's file timings", (t) => {
  const fixture = fixtureRepo(t, { tests: [] })
  const helper = "evals/offline/__tests__/helpers/timing.mjs"
  write(fixture.repoRoot, helper, `
    import fs from "node:fs"
    import path from "node:path"
    export function record() {
      const timings = process.env.DESK_COVERAGE_TIMINGS_PATH
      if (timings && path.isAbsolute(timings)) fs.appendFileSync(path.join(path.dirname(timings), "controller-failures.jsonl"), "{}\\n")
    }
  `)
  write(fixture.repoRoot, "evals/offline/__tests__/offline.test.mjs", `
    import { test } from "node:test"
    import { record } from "./helpers/timing.mjs"
    test("record timing", record)
  `)
  const home = path.join(fixture.root, "runner")
  const output = path.join(home, "work", "_temp", "desk-coverage-shard")
  const tmp = path.join(fixture.root, "tmp")
  mkdirSync(tmp)
  const shard = run(fixture, ["--shard", "1/1", "--output", output], {
    changedFiles: [helper],
    producer: ({ args, options }) => spawnProducer(args, {
      ...options,
      env: {
        ...options.env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: home, DESK_TEST_REAL_HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
      },
    }),
  })
  assert.equal(shard.result, 1, shard.output.stderr)
  assert.match(shard.output.stdout, /DESK_TEST_REAL_HOME_WRITE/u)
  assert.match(shard.output.stdout, /controller-failures\.jsonl/u)
  assert.equal(existsSync(path.join(output, "controller-failures.jsonl")), false)
})

test("CI starts as many coverage shards as the measured test times need, and no one file fills a shard", () => {
  const weights = loadDurations(path.join(realRepoRoot, "tools", "desk-build", "config", "coverage-shards.json"))
  const files = inParts(collectCoverageTestFiles({ repoRoot: realRepoRoot, offline: { selected: true } }), weights)
  const total = shardsNeeded(files, weights)
  const every = Array.from({ length: total }, (_, i) => i + 1)
  const machines = (event) => {
    const counted = spawnSync(process.execPath, [path.join(realRepoRoot, "tools", "desk-build", "scripts", "count-coverage-shards.js")], { encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: event } })
    assert.equal(counted.status, 0, counted.stderr)
    const [, count, list] = /^shards=(\d+)\nmachine-list=(.*)\n$/u.exec(counted.stdout)
    assert.equal(Number(count), total)
    return JSON.parse(list).map((machine) => machine.split(" ").map(Number))
  }
  for (const event of ["push", "workflow_dispatch"]) assert.deepEqual(machines(event), every.map((shard) => [shard]), "main times one file at a time")
  const shared = machines("pull_request")
  assert.equal(shared.length, Math.ceil(total / 4))
  assert.ok(shared.every((machine) => machine.length <= 4))
  assert.deepEqual(shared.flat().sort((a, b) => a - b), every, "every shard runs once")
  const { jobs } = load(readFileSync(path.join(realRepoRoot, ".github", "workflows", "desk-mcp-tests.yml"), "utf8"))
  const quick = jobs["quick-checks"]
  const count = quick.steps.find((step) => step.id === "shards")
  assert.equal(count.run, 'node tools/desk-build/scripts/count-coverage-shards.js >> "$GITHUB_OUTPUT"')
  assert.equal(count.if, undefined, "a skipped count would leave the matrix without a list")
  const job = jobs["desk-mcp-coverage-shards"]
  assert.equal(quick.outputs["machine-list"], "${{ steps.shards.outputs.machine-list }}")
  assert.equal(job.strategy.matrix.shards, "${{ fromJSON(needs.quick-checks.outputs.machine-list) }}")
  assert.equal(quick.outputs.shards, "${{ steps.shards.outputs.shards }}")
  assert.equal(job.steps.find((step) => step.name === "Run desk MCP coverage shard").env.TOTAL, "${{ needs.quick-checks.outputs.shards }}")
  for (const file of files) {
    const limit = runsInParts(file) ? PART_TARGET_SECONDS : SHARD_TARGET_SECONDS
    assert.ok(weightOf(file, weights) <= limit, `${file} takes ${weightOf(file, weights)} s, above its limit of ${limit} s`)
  }
})

test("a long file is planned in parts that never share a shard with more than the target, however much it grows", () => {
  const table = { defaultSeconds: 10, files: { "a.test.js": 105, "b.test.js": 106, "c.test.js": 900, "d.cjs": 200 } }
  const names = inParts(["a.test.js", "b.test.js", "c.test.js", "d.cjs", "new.test.js"], table)
  assert.deepEqual(names.filter((name) => !name.startsWith("c.")), ["a.test.js", "b.test.js#1of2", "b.test.js#2of2", "d.cjs", "new.test.js"])
  assert.equal(names.filter((name) => name.startsWith("c.test.js#")).length, 9)
  for (const shard of assignShards(names, shardsNeeded(names, table), table)) assert.ok(shard.seconds <= SHARD_TARGET_SECONDS)
})

test("a file in parts runs each top-level test once across its shards, and the merge needs every part", (t) => {
  const weights = { defaultSeconds: 1, files: { [testFiles[0]]: 210 } }
  const fixture = fixtureRepo(t, { weights })
  write(fixture.repoRoot, testFiles[0], [
    'import test, { after, describe, it } from "node:test"',
    'import { test as named } from "node:test"',
    'after(() => console.log("hook ran"))',
    'for (const n of [1, 2]) test(`looped ${n}`, async (t) => { await t.test(`inner ${n}`, () => {}) })',
    'named("named", () => {})',
    'describe("suite", () => { it("first", () => {}); it("second", () => {}) })',
    "",
  ].join("\n"))
  const passed = [1, 2].map((index) => {
    const output = path.join(fixture.root, "shards", `desk-coverage-shard-${index}-attempt-1`)
    const { result, output: io } = run(fixture, ["--shard", `${index}/2`, "--output", output], {
      producer: ({ args, options }) => spawnProducer(args, options),
    })
    assert.equal(result, 0, io.stderr)
    assert.match(io.stdout, /hook ran/u)
    const manifest = JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8"))
    assert.ok(manifest.test_files.includes(`${testFiles[0]}#${index}of2`))
    return [...io.stdout.matchAll(/^\s*ok \d+ - (.+)$/gmu)].map((match) => match[1]).filter((name) => !name.endsWith(".test.js"))
  })
  assert.deepEqual(passed.flat().sort(), ["first", "inner 1", "inner 2", "looped 1", "looped 2", "named", "second", "suite"])
  assert.ok(passed.every((names) => names.length > 0))

  const planned = assignShards(inParts(testFiles, weights), 2, weights)
  const missing = makeRoot(t, "desk-coverage-missing-part-")
  for (const [i, shard] of planned.entries()) {
    const directory = path.join(missing, `desk-coverage-shard-${i + 1}-attempt-1`)
    write(directory, "shard.json", JSON.stringify({ schema_version: 1, index: i + 1, total: 2, status: 0, seconds: 1, required_files: [sourceFile], test_files: shard.files.filter((name) => !name.endsWith("#2of2")) }))
    write(directory, "raw/coverage-1.json", "{}")
  }
  const merged = run(fixture, ["--merge", missing], { producer: reportProducer({ total: metrics() }) })
  assert.equal(merged.result, 1)
  assert.match(merged.output.stderr, /a\.test\.js#2of2/u)
})

test("a shard runs only its own files, serially, and records raw coverage, timings and a manifest for the merge", (t) => {
  const fixture = fixtureRepo(t, { weights: { defaultSeconds: 1, files: { [testFiles[2]]: 5 } } })
  const output = path.join(fixture.root, "shard-2")
  const { result, output: io, invocations } = run(fixture, ["--shard", "2/2", "--output", output], { producer: shardProducer() })
  assert.equal(result, 0)
  assert.equal(invocations.length, 1)
  const { args, config, options } = invocations[0]
  const shardFiles = [testFiles[0], testFiles[1]]
  assert.deepEqual(args.slice(-2), shardFiles.map((file) => path.join(realpathSync(fixture.repoRoot), file)))
  assert.ok(args.includes("--test-concurrency=1"), "instrumented files stay serial inside a shard")
  assert.ok(args.includes("--test-reporter=tap") && args.includes("--test-reporter-destination=stdout"), "the shard keeps its TAP log")
  assert.equal(args.filter((arg) => arg === "--test-reporter-destination=stdout").length, 2)
  assert.ok(!args.includes(`--test-reporter-destination=${path.join(output, "timings.json")}`), "Node must not open a second writer to the reporter-owned timing file")
  assert.equal(options.env.DESK_COVERAGE_TIMINGS_PATH, path.join(output, "timings.json"))
  assert.ok(args.includes(`--test-reporter=${pathToFileURL(path.join(mcpRoot, "../../../tests/desk/mcp/__tests__/_file_timing_reporter.mjs")).href}`))
  assert.equal(config.tempDir, path.join(output, "raw"))
  assert.equal(config.silent, true, "a shard reports nothing on its own")
  assert.deepEqual(config.include, [sourceFile])
  assert.deepEqual(readdirSync(path.join(output, "raw")), ["coverage-1.json"], "process bookkeeping does not travel to the merge")
  const manifest = JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8"))
  assert.equal(manifest.schema_version, 1)
  assert.deepEqual({ ...manifest, seconds: 0 }, { schema_version: 1, index: 2, total: 2, status: 0, seconds: 0, required_files: [sourceFile], test_files: shardFiles })
  assert.match(io.stdout, /tap output/u)
  assert.match(io.stdout, /shard 2\/2 ran 2 test file\(s\) in [\d.]+ s with status 0; the merge step owns admission/u)
  assert.doesNotMatch(io.stdout, /passed/u)
})

test("a failing shard returns its status and records it, and an unfinished run is named", (t) => {
  const fixture = fixtureRepo(t)
  const failed = run(fixture, ["--shard", "1/1", "--output", path.join(fixture.root, "failed")], { producer: shardProducer({ status: 3 }) })
  assert.equal(failed.result, 3)
  assert.equal(JSON.parse(readFileSync(path.join(fixture.root, "failed", "shard.json"), "utf8")).status, 3)
  assert.doesNotMatch(failed.output.stderr, /could not finish/u)

  for (const [error, expected] of [[{ code: "ENOBUFS" }, /could not finish \(ENOBUFS\)/u], [{ message: "spawn failed" }, /could not finish \(spawn failed\)/u]]) {
    const output = path.join(fixture.root, `unfinished-${expected.source.length}`)
    const unfinished = run(fixture, ["--shard", "1/1", "--output", output], { producer: () => ({ status: null, error }) })
    assert.equal(unfinished.result, 1)
    assert.match(unfinished.output.stderr, expected)
    assert.equal(JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8")).status, 1)
  }
})

test("an empty shard runs no tests and still reports itself to the merge", (t) => {
  const fixture = fixtureRepo(t, { tests: [testFiles[0]] })
  // A missing weights file only loses balance, never files.
  fixture.paths.shardWeightsPath = path.join(fixture.root, "absent-weights.json")
  const output = path.join(fixture.root, "empty")
  const { result, invocations } = run(fixture, ["--shard", "2/2", "--output", output])
  assert.equal(result, 0)
  assert.equal(invocations.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8")).test_files, [])
})

test("a shard refuses an output directory that already has content", (t) => {
  const fixture = fixtureRepo(t)
  const output = path.join(fixture.root, "occupied")
  write(output, "keep.txt", "keep")
  const { result, output: io, invocations } = run(fixture, ["--shard", "1/1", "--output", output])
  assert.equal(result, 1)
  assert.equal(invocations.length, 0)
  assert.match(io.stderr, /already has content; no coverage was measured/u)
  assert.equal(readFileSync(path.join(output, "keep.txt"), "utf8"), "keep")
})

test("a shard whose processinfo cleanup still fails after the retry warns by name and keeps its own status", (t) => {
  const fixture = fixtureRepo(t)
  const output = path.join(fixture.root, "leftover")
  const { result, output: io } = run(fixture, ["--shard", "1/1", "--output", output], {
    producer: shardProducer(),
    fsOps: { removeDirRetrying: () => { throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" }) } },
  })
  assert.equal(result, 0, "process bookkeeping left behind must not fail an otherwise-passing shard")
  assert.match(io.stderr, /could not remove .*processinfo.* after the retry \(ENOTEMPTY\); it is process bookkeeping, not coverage, so the shard continues/u)
  assert.match(io.stderr, /leftover file\(s\): index\.json/u)
  // The retry's own failure is left as it was, not papered over by a second, different deletion attempt.
  assert.deepEqual(readdirSync(path.join(output, "raw", "processinfo")), ["index.json"])
  assert.equal(JSON.parse(readFileSync(path.join(output, "shard.json"), "utf8")).status, 0)
})

test("a shard warns 'none listed' when the leftover directory cannot even be read back", (t) => {
  const fixture = fixtureRepo(t)
  const output = path.join(fixture.root, "leftover-unreadable")
  const { result, output: io } = run(fixture, ["--shard", "1/1", "--output", output], {
    producer: shardProducer(),
    fsOps: {
      removeDirRetrying: () => { throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" }) },
      listDir: () => { throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" }) },
    },
  })
  assert.equal(result, 0)
  assert.match(io.stderr, /leftover file\(s\): \(none listed; the directory itself could not be read\)/u)
})

test("a shard whose processinfo removal fails with no error code names the warning by the error's message instead", (t) => {
  const fixture = fixtureRepo(t)
  const output = path.join(fixture.root, "leftover-no-code")
  // Not every thrown error carries `.code` (a real fs error like ENOTEMPTY always does; this covers the case where
  // it does not), so the warning falls back to the error's own message instead of leaving that half blank.
  const { result, output: io } = run(fixture, ["--shard", "1/1", "--output", output], {
    producer: shardProducer(),
    fsOps: { removeDirRetrying: () => { throw new Error("some other removal failure") } },
  })
  assert.equal(result, 0, "process bookkeeping left behind must not fail an otherwise-passing shard")
  assert.match(io.stderr, /could not remove .*processinfo.* after the retry \(some other removal failure\); it is process bookkeeping, not coverage, so the shard continues/u)
})

test("the merge reports every shard's raw coverage once and applies the gate to the combined result", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 2, test_files: [testFiles[0], testFiles[2]] },
    { index: 2, total: 2, test_files: [testFiles[1]] },
  ])
  write(input, "stray-file.txt", "not a shard")
  mkdirSync(path.join(input, "not-a-shard"))
  write(input, "desk-coverage-shard-2/raw/notes.txt", "not coverage")
  let merged
  const { result, output, invocations } = run(fixture, ["--merge", input], {
    producer: (invocation) => {
      merged = readdirSync(invocation.config.tempDir).sort()
      return reportProducer({ [sourceFile]: metrics(), total: metrics() })(invocation)
    },
  })
  assert.equal(result, 0, output.stderr)
  assert.equal(invocations.length, 1)
  assert.deepEqual(merged, ["shard-1-coverage-1.json", "shard-2-coverage-2.json"])
  assert.deepEqual(invocations[0].config.include, [sourceFile])
  assert.equal(invocations[0].config.silent, undefined)
  assert.equal(invocations[0].options.env.DESK_COVERAGE_RUNNER_CHILD, "1")
  assert.match(output.stdout, /shard 1\/2: 2 test file\(s\) in 1 s\n.*shard 2\/2: 1 test file\(s\) in 1 s\ncombined report\n/su)
  assert.match(output.stderr, /report warnings/u)
  assert.match(output.stdout, /passed for 1 changed production file/u)
})

test("a failed shard still produces the coverage report and fails the gate", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 2, status: 1, test_files: [testFiles[0], testFiles[2]] },
    { index: 2, total: 2, test_files: [testFiles[1]] },
  ])
  const { result, output, invocations } = run(fixture, ["--merge", input], {
    producer: reportProducer({ [sourceFile]: metrics(75), total: metrics(75) }),
  })
  assert.equal(result, 1)
  assert.equal(invocations.length, 1)
  assert.match(output.stdout, /combined report/u)
  assert.match(output.stderr, /coverage shard 1\/2 finished with status 1/u)
  assert.match(output.stderr, /coverage (?:numbers|report) may be incomplete/iu)
  assert.match(output.stderr, /covered\.js lines coverage 75 is below 100/u)
  assert.doesNotMatch(output.stdout, /passed for/u)
  const fullyCovered = run(fixture, ["--merge", input], {
    producer: reportProducer({ [sourceFile]: metrics(), total: metrics() }),
  })
  assert.equal(fullyCovered.result, 1)
  assert.match(fullyCovered.output.stderr, /coverage shard 1\/2 finished with status 1/u)
  assert.doesNotMatch(fullyCovered.output.stdout, /passed for/u)
})

test("the merge takes the newest attempt of each shard and keeps older attempts out of the report", (t) => {
  const fixture = fixtureRepo(t)
  // A failed-job-only rerun: shard 1 passed once in attempt 1; shard 2 failed in attempt 1 and passed in attempt 2.
  const input = writeShards(fixture, [
    { index: 1, total: 2, attempt: 1, test_files: [testFiles[0], testFiles[2]] },
    { index: 2, total: 2, attempt: 1, status: 1, test_files: [testFiles[1]] },
    { index: 2, total: 2, attempt: 2, test_files: [testFiles[1]] },
  ])
  let merged
  const { result, output } = run(fixture, ["--merge", input], {
    producer: (invocation) => {
      merged = readdirSync(invocation.config.tempDir).sort()
      return reportProducer({ [sourceFile]: metrics(), total: metrics() })(invocation)
    },
  })
  assert.equal(result, 0, output.stderr)
  assert.deepEqual(merged, ["shard-1-coverage-1.json", "shard-2-coverage-2.json"])
  assert.equal(readdirSync(input).length, 3, "the failed attempt's evidence stays where it was retained")
})

test("the merge fails on a shard's newest attempt even when an older attempt passed, and does not fall back", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 1, attempt: 1, test_files: testFiles },
    { index: 1, total: 1, attempt: 2, status: 1, test_files: testFiles },
  ])
  const { result, output } = run(fixture, ["--merge", input])
  assert.equal(result, 1)
  assert.match(output.stderr, /coverage shard 1\/1 finished with status 1/u)
})

test("a newer attempt that left no manifest fails the merge instead of falling back to an older pass", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [{ index: 1, total: 1, attempt: 1, test_files: testFiles }])
  write(input, "desk-coverage-shard-1-attempt-2/status-request-diagnostics.jsonl", "{}\n")
  const { result, output } = run(fixture, ["--merge", input])
  assert.equal(result, 1)
  assert.match(output.stderr, /desk-coverage-shard-1-attempt-2 has no shard\.json/u)
})

test("a manifest cannot rename its own directory to win the newest-attempt choice", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 1, attempt: 1, test_files: testFiles },
    { index: 1, total: 1, attempt: 2, status: 1, name: "desk-coverage-shard-1", directory: "/elsewhere", test_files: testFiles },
  ])
  const { result, output } = run(fixture, ["--merge", input])
  assert.equal(result, 1)
  assert.match(output.stderr, /coverage shard 1\/1 finished with status 1/u)
})

test("an unreadable older attempt does not block a healthy newer one, and long attempt numbers compare exactly", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 1, attempt: 1, test_files: testFiles },
    { index: 1, total: 1, attempt: 2, test_files: testFiles },
  ])
  write(input, "desk-coverage-shard-1-attempt-1/shard.json", "{ not json")
  const healthy = run(fixture, ["--merge", input], { producer: reportProducer({ [sourceFile]: metrics(), total: metrics() }) })
  assert.equal(healthy.result, 0, healthy.output.stderr)
  const exact = writeShards(fixtureRepo(t), [
    { index: 1, total: 1, attempt: "9007199254740992", test_files: testFiles },
    { index: 1, total: 1, attempt: "9007199254740993", status: 1, test_files: testFiles },
  ])
  const result = run(fixtureRepo(t), ["--merge", exact])
  assert.equal(result.result, 1)
  assert.match(result.output.stderr, /coverage shard 1\/1 finished with status 1/u)
})

test("the merge refuses a shard directory whose name and manifest disagree or follow no rule", (t) => {
  for (const [directoryName, pattern] of [
    ["desk-coverage-shard-2-attempt-1", /desk-coverage-shard-2-attempt-1 holds a manifest for shard 1/u],
    ["desk-coverage-shard-1-attempt-x", /desk-coverage-shard-1-attempt-x is not named/u],
    ["desk-coverage-shard-01", /desk-coverage-shard-01 is not named/u],
    ["desk-coverage-shard-1-attempt-01", /desk-coverage-shard-1-attempt-01 is not named/u],
    ["desk-coverage-shard-1-attempt-0", /desk-coverage-shard-1-attempt-0 is not named/u],
    ["desk-coverage-shard-1-retry", /desk-coverage-shard-1-retry is not named/u],
    ["desk-coverage-shard-1-attempt-1-retry-2", /desk-coverage-shard-1-attempt-1-retry-2 is not named/u],
  ]) {
    const fixture = fixtureRepo(t)
    const input = writeShards(fixture, [{ index: 1, total: 1, directoryName, test_files: testFiles }])
    const { result, output } = run(fixture, ["--merge", input])
    assert.equal(result, 1)
    assert.match(output.stderr, pattern)
  }
})

test("the merge accepts -retry uploads for an attempt, ranks them after the primary upload, and still prefers a newer attempt", (t) => {
  // Primary upload never finalized, so only the -retry artifact is downloaded.
  const retryOnlyFixture = fixtureRepo(t)
  const retryOnly = writeShards(retryOnlyFixture, [
    { index: 1, total: 2, attempt: 1, test_files: [testFiles[0], testFiles[2]] },
    { index: 2, total: 2, directoryName: "desk-coverage-shard-2-attempt-1-retry", test_files: [testFiles[1]] },
  ])
  const retryOnlyResult = run(retryOnlyFixture, ["--merge", retryOnly], { producer: reportProducer({ [sourceFile]: metrics(), total: metrics() }) })
  assert.equal(retryOnlyResult.result, 0, retryOnlyResult.output.stderr)

  // Both primary and retry finalized for attempt 1: -retry wins for that attempt.
  const retryBeatsPrimaryFixture = fixtureRepo(t)
  const retryBeatsPrimary = writeShards(retryBeatsPrimaryFixture, [
    { index: 1, total: 1, attempt: 1, status: 1, test_files: testFiles },
    { index: 1, total: 1, directoryName: "desk-coverage-shard-1-attempt-1-retry", status: 0, test_files: testFiles },
  ])
  const retryBeatsPrimaryResult = run(retryBeatsPrimaryFixture, ["--merge", retryBeatsPrimary], { producer: reportProducer({ [sourceFile]: metrics(), total: metrics() }) })
  assert.equal(retryBeatsPrimaryResult.result, 0, retryBeatsPrimaryResult.output.stderr)

  // A newer run attempt still beats an earlier attempt's -retry upload.
  const newerAttemptFixture = fixtureRepo(t)
  const newerAttempt = writeShards(newerAttemptFixture, [
    { index: 1, total: 1, directoryName: "desk-coverage-shard-1-attempt-1-retry", status: 0, test_files: testFiles },
    { index: 1, total: 1, attempt: 2, status: 1, test_files: testFiles },
  ])
  const newerAttemptResult = run(newerAttemptFixture, ["--merge", newerAttempt])
  assert.equal(newerAttemptResult.result, 1)
  assert.match(newerAttemptResult.output.stderr, /coverage shard 1\/1 finished with status 1/u)
})

test("the merge fails a combined result below the gate", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [{ index: 1, total: 1, test_files: testFiles }], { raw: false })
  const { result, output } = run(fixture, ["--merge", input], { producer: reportProducer({ [sourceFile]: metrics(75) }, { status: 0 }) })
  assert.equal(result, 1)
  assert.match(output.stderr, /covered\.js lines coverage 75 is below 100/u)
})

test("the merge refuses a split that is incomplete, repeated or mixed before reporting anything", (t) => {
  const fixture = fixtureRepo(t)
  const cases = [
    [[], /no coverage shard manifests/u],
    [[{ index: 1, total: 2, test_files: testFiles }], /exactly 1\.\.2 of one split; found 1\/2/u],
    [[{ index: 1, total: 2, test_files: testFiles }, { index: 2, total: 3, test_files: [] }], /found 1\/2, 2\/3/u],
    [[{ index: 1, total: 1, schema_version: 2, test_files: testFiles }], /exactly 1\.\.1 of one split/u],
  ]
  for (const [manifests, expected] of cases) {
    const shardFixture = fixtureRepo(t)
    const input = writeShards(shardFixture, manifests)
    const { result, output, invocations } = run(shardFixture, ["--merge", input])
    assert.equal(result, 1)
    assert.equal(invocations.length, 0, "nothing is reported for a refused split")
    assert.match(output.stderr, expected)
  }
  const missing = run(fixture, ["--merge", path.join(fixture.root, "absent")])
  assert.match(missing.output.stderr, /no coverage shard manifests/u)
})

test("the merge refuses a failed shard, a different changed-file set, and any test file run twice, never or unknown", (t) => {
  const fixture = fixtureRepo(t)
  const input = writeShards(fixture, [
    { index: 1, total: 3, status: 1, test_files: [testFiles[0], "tests/desk/mcp/__tests__/gone.test.js"] },
    { index: 2, total: 3, required_files: [], test_files: [testFiles[0]] },
    { index: 3, total: 3, test_files: undefined },
  ])
  const { result, output, invocations } = run(fixture, ["--merge", input])
  assert.equal(result, 1)
  assert.equal(invocations.length, 0)
  for (const expected of [
    /coverage shard 1\/3 finished with status 1/u,
    /coverage shard 2\/3 measured a different changed-file set than this merge/u,
    /coverage shard 3\/3 does not list its test files/u,
    /test files ran in more than one shard: tests\/desk\/mcp\/__tests__\/a\.test\.js/u,
    /test files no shard ran: tests\/desk\/mcp\/__tests__\/nested\/b\.test\.js, tests\/desk\/mcp\/__tests__\/nested\/deeper\/c\.test\.js/u,
    /shards ran test files this checkout does not have: tests\/desk\/mcp\/__tests__\/gone\.test\.js/u,
  ]) assert.match(output.stderr, expected)
})

test("the merge fails when the combined report cannot be produced", (t) => {
  for (const [answer, expected] of [
    [{ status: 2, stdout: "", stderr: "" }, /could not be produced \(status 2\)/u],
    [{ status: null, error: { code: "ENOBUFS" } }, /could not be produced \(ENOBUFS\)/u],
    [{ status: null, error: { message: "spawn failed" } }, /could not be produced \(spawn failed\)/u],
  ]) {
    const fixture = fixtureRepo(t)
    const input = writeShards(fixture, [{ index: 1, total: 1, test_files: testFiles }])
    const { result, output } = run(fixture, ["--merge", input], { producer: reportProducer(undefined, answer) })
    assert.equal(result, 1)
    assert.match(output.stderr, expected)
  }
})

test("real shards each cover part of a file, and only their merged coverage passes the gate", (t) => {
  const root = makeRoot(t, "desk-coverage-shards-real-")
  const repoRoot = path.join(root, "repo")
  const templateDirectory = path.join(root, "empty-template")
  mkdirSync(templateDirectory)
  const env = Object.fromEntries(
    ["PATH", "HOME", "SystemRoot", "WINDIR", "TEMP", "TMP"]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  )
  Object.assign(env, {
    DESK_COVERAGE_BASE_REF: "HEAD",
    GIT_CONFIG_GLOBAL: write(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: templateDirectory,
  })
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=Coverage Shards Test", "-c", "user.email=coverage-shards@example.invalid", ...args], { cwd: repoRoot, env, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
  }
  mkdirSync(repoRoot)
  git("init", "--quiet")
  git("commit", "--allow-empty", "--quiet", "-m", "fixture baseline")
  const paths = {
    repoRoot,
    mcpRoot: path.join(repoRoot, "plugins/desk/mcp"),
    configPath: write(repoRoot, "plugins/desk/mcp/config/coverage-gate.json", JSON.stringify({
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
      exclusions: [],
    })),
    packageJsonPath: write(repoRoot, "plugins/desk/mcp/package.json", JSON.stringify({
      type: "module",
      scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
    })),
    workflowPath: write(repoRoot, ".github/workflows/desk-mcp-tests.yml", [
      "on:",
      "  pull_request:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "  push:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "jobs:",
      "  tests:",
      "    steps:",
      "      - run: npm run test:coverage",
    ].join("\n")),
  }
  write(repoRoot, sourceFile, [
    "export function choose(flag) {",
    "  if (flag) return \"left\"",
    "  return \"right\"",
    "}",
    "",
  ].join("\n"))
  for (const [name, flag, expected] of [["left", true, "left"], ["right", false, "right"]]) {
    write(repoRoot, `tests/desk/mcp/__tests__/${name}.test.js`, [
      'import { test } from "node:test"',
      'import { strict as assert } from "node:assert"',
      'import { choose } from "../../../../plugins/desk/mcp/src/covered.js"',
      `test("${name} arm", () => assert.equal(choose(${flag}), "${expected}"))`,
      "",
    ].join("\n"))
  }
  const output = { stdout: "", stderr: "" }
  const command = (argv) => runCoverageCommand({
    argv,
    paths,
    env,
    io: {
      stdout: { write: (text) => { output.stdout += text } },
      stderr: { write: (text) => { output.stderr += text } },
    },
    spawn: (program, args, options) => program === process.execPath
      ? spawnProducer(args, options)
      : spawnSync(program, args, { env, ...options, timeout: 60_000 }),
  })
  const shards = path.join(root, "shards")
  assert.equal(command(["--shard", "1/2", "--output", path.join(shards, "desk-coverage-shard-1-attempt-1")]), 0, output.stderr)
  assert.equal(command(["--shard", "2/2", "--output", path.join(shards, "desk-coverage-shard-2-attempt-1")]), 0, output.stderr)
  const ran = ["desk-coverage-shard-1-attempt-1", "desk-coverage-shard-2-attempt-1"].map((name) => JSON.parse(readFileSync(path.join(shards, name, "shard.json"), "utf8")).test_files)
  assert.deepEqual(ran, [["tests/desk/mcp/__tests__/left.test.js"], ["tests/desk/mcp/__tests__/right.test.js"]])
  const timings = JSON.parse(readFileSync(path.join(shards, "desk-coverage-shard-1-attempt-1", "timings.json"), "utf8"))
  // The reporter keys files relative to this repository, so a fixture outside it shows up as a relative path that ends in the shard's one file.
  assert.equal(Object.keys(timings.file_seconds).length, 1)
  assert.ok(Object.keys(timings.file_seconds)[0].endsWith("tests/desk/mcp/__tests__/left.test.js"))
  assert.equal(typeof Object.values(timings.file_seconds)[0], "number")
  assert.match(output.stdout, /ok 1 - left arm/u, "a shard keeps its TAP log")

  output.stdout = ""
  assert.equal(command(["--merge", shards]), 0, output.stderr)
  assert.match(output.stdout, /passed for 1 changed production file/u)

  // Without the second shard's raw coverage the same complete split no longer covers the file.
  removeTreeSync(path.join(shards, "desk-coverage-shard-2-attempt-1", "raw"))
  output.stderr = ""
  assert.equal(command(["--merge", shards]), 1)
  assert.match(output.stderr, /covered\.js (?:branches|lines|statements) coverage \d+(?:\.\d+)? is below 100/u)
  write(repoRoot, "tests/desk/mcp/__tests__/right.test.js", [
    'import { test } from "node:test"',
    'test("held receipt", () => { throw new Error("stale receipt") })',
    "",
  ].join("\n"))
  assert.equal(command(["--shard", "2/2", "--output", path.join(shards, "desk-coverage-shard-2-attempt-2")]), 1)
  output.stdout = ""
  output.stderr = ""
  assert.equal(command(["--merge", shards]), 1)
  assert.match(output.stderr, /coverage shard 2\/2 finished with status 1/u)
  assert.match(output.stderr, /coverage (?:numbers|report) may be incomplete/iu)
  assert.match(output.stdout, /covered\.js\s+\|[^\n]*\|\s*3\s*$/mu)
  assert.match(output.stderr, /covered\.js (?:branches|lines|statements) coverage/u)
  assert.match(output.stderr, /^- .*covered\.js uncovered lines: 3$/mu)
})

test("a real shard's own processinfo bookkeeping, genuinely undeletable, warns with the real leftover names and the default fs hooks", { skip: process.platform === "win32" ? "POSIX permission bits only" : false }, (t) => {
  const root = makeRoot(t, "desk-coverage-shards-real-leftover-")
  const repoRoot = path.join(root, "repo")
  const templateDirectory = path.join(root, "empty-template")
  mkdirSync(templateDirectory)
  const env = Object.fromEntries(
    ["PATH", "HOME", "SystemRoot", "WINDIR", "TEMP", "TMP"]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  )
  Object.assign(env, {
    DESK_COVERAGE_BASE_REF: "HEAD",
    GIT_CONFIG_GLOBAL: write(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: templateDirectory,
  })
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=Coverage Shards Test", "-c", "user.email=coverage-shards@example.invalid", ...args], { cwd: repoRoot, env, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
  }
  mkdirSync(repoRoot)
  git("init", "--quiet")
  git("commit", "--allow-empty", "--quiet", "-m", "fixture baseline")
  const paths = {
    repoRoot,
    mcpRoot: path.join(repoRoot, "plugins/desk/mcp"),
    configPath: write(repoRoot, "plugins/desk/mcp/config/coverage-gate.json", JSON.stringify({
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
      exclusions: [],
    })),
    packageJsonPath: write(repoRoot, "plugins/desk/mcp/package.json", JSON.stringify({
      type: "module",
      scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
    })),
    workflowPath: write(repoRoot, ".github/workflows/desk-mcp-tests.yml", [
      "on:",
      "  pull_request:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "  push:",
      "    paths:",
      '      - "scripts/*.cjs"',
      "jobs:",
      "  tests:",
      "    steps:",
      "      - run: npm run test:coverage",
    ].join("\n")),
  }
  write(repoRoot, sourceFile, "export const covered = true\n")
  write(repoRoot, "tests/desk/mcp/__tests__/only.test.js", [
    'import { test } from "node:test"',
    'import { strict as assert } from "node:assert"',
    'import { covered } from "../../../../plugins/desk/mcp/src/covered.js"',
    'test("only arm", () => assert.equal(covered, true))',
    "",
  ].join("\n"))
  const output = { stdout: "", stderr: "" }
  const processInfoDirectories = []
  // Restored in `finally`, not `t.after`: `makeRoot`'s own `t.after` (registered above, when `root` was made) must
  // never run its whole-tree removal while a directory here is still deliberately locked, and hook order across
  // several `t.after` registrations is registration order, not reverse order.
  try {
    // No fsOps override here (unlike every other test in this file): this exercises the real default
    // `removeDirRetrying`/`listDir` hooks against a real instrumented subprocess's own real processinfo directory,
    // not a mock of either.
    const result = runCoverageCommand({
      argv: ["--shard", "1/1", "--output", path.join(root, "shard")],
      paths,
      env,
      io: {
        stdout: { write: (text) => { output.stdout += text } },
        stderr: { write: (text) => { output.stderr += text } },
      },
      spawn: (program, args, options) => {
        if (program !== process.execPath) return spawnSync(program, args, { ...options, env: options?.env ?? env })
        const isolateProducer = (child) => { child.env = { ...(options.env ?? env) } }
        processOnSpawn.addListener(isolateProducer)
        let outcome
        try {
          outcome = spawnSync(program, args, { env, ...options, timeout: 60_000 })
        } finally {
          processOnSpawn.removeListener(isolateProducer)
        }
        // The real instrumented run just wrote its own real processinfo bookkeeping. Deny write on that directory
        // itself (not its parent), so the runner's own recursive removal can still list it afterward but genuinely
        // fails to delete the file(s) inside -- the same shape as the CI race (a file the removal cannot clear),
        // proven against real content, not a fabricated error.
        const configPath = args[args.indexOf("--nycrc-path") + 1]
        const processInfoDirectory = path.join(JSON.parse(readFileSync(configPath, "utf8")).tempDir, "processinfo")
        assert.notEqual(readdirSync(processInfoDirectory).length, 0, "the real run must leave real bookkeeping to protect")
        processInfoDirectories.push(processInfoDirectory)
        chmodSync(processInfoDirectory, 0o500)
        return outcome
      },
    })
    assert.equal(result, 0, "process bookkeeping left behind must not fail an otherwise-passing shard")
    assert.match(output.stderr, /\[coverage-gate\] could not remove .*processinfo after the retry \(EACCES\); it is process bookkeeping, not coverage, so the shard continues; leftover file\(s\): /u)
    assert.doesNotMatch(output.stderr, /none listed/u, "a real, readable leftover directory names its real files, not the unreadable fallback")
  } finally {
    for (const directory of processInfoDirectories) chmodSync(directory, 0o700)
  }
})

test("CI runs the merge after a failed shard, so the aggregate check fails instead of being skipped", () => {
  const workflow = readFileSync(path.join(realRepoRoot, ".github", "workflows", "desk-mcp-tests.yml"), "utf8").replace(/\r\n/gu, "\n")
  // A job's block runs from its two-space key to the next two-space key; a step's block from its "- name:" line to the next.
  const job = (name) => workflow.match(new RegExp(`^  ${name}:\\n(?:(?!  \\S).*\\n)*`, "mu"))?.[0] ?? ""
  const step = (block, name) => block.match(new RegExp(`^      - name: ${name}\\n(?:(?!      - ).*\\n)*`, "mu"))?.[0] ?? ""
  const merge = job("desk-mcp-tests")
  for (const [block, name] of [[job("desk-mcp-coverage-shards"), "Run desk MCP coverage shard"], [merge, "Run desk MCP coverage gate"]]) {
    const coverage = step(block, name)
    assert.match(coverage, /DESK_COVERAGE_BASE_REF: \$\{\{ github\.event_name == 'pull_request' && 'HEAD\^1' \|\| inputs\.base \|\| github\.event_name == 'push' && 'HEAD~30' \|\| '' \}\}/u, "an unknown base must not leave the gate comparing main with itself")
    assert.match(coverage, /git rev-parse --verify (?:--quiet )?HEAD\^2/u)
  }
  assert.match(merge, /^    needs: \[quick-checks, desk-mcp-coverage-shards\]$/mu)
  // Skipped only for a docs-only pull request, which Quick checks decides and the CI gate checks.
  assert.match(merge, /^    if: \$\{\{ !cancelled\(\) && needs\.quick-checks\.outputs\.code == 'true' \}\}$/mu, "a failed shard must still reach the merge")
  const upload = step(job("desk-mcp-coverage-shards"), "Retain the shard's raw coverage")
  assert.match(upload, /uses: actions\/upload-artifact@/u)
  assert.match(upload, /^        if: \$\{\{ !cancelled\(\) \}\}$/mu, "a failed shard must still hand its manifest to the merge")
  assert.match(upload, /^        timeout-minutes: [1-9]\d*$/mu, "a stuck primary upload must time out before the job timeout cancels the retry")
  assert.match(upload, /name: desk-coverage-machine-\$\{\{ strategy\.job-index \}\}-attempt-\$\{\{ github\.run_attempt \}\}$/mu, "a rerun must not replace the failed attempt's artifact")
  assert.doesNotMatch(upload, /overwrite:\s*true/u)
  const retry = step(job("desk-mcp-coverage-shards"), "Retain the shard's raw coverage \\(retry\\)")
  assert.match(retry, /name: desk-coverage-machine-\$\{\{ strategy\.job-index \}\}-attempt-\$\{\{ github\.run_attempt \}\}-retry$/mu)
  assert.doesNotMatch(retry, /overwrite:\s*true/u)
})

// Each machine's folders are packed inside one artifact, so the merge has to unpack them side by side to find each shard by its name.
test("the merge collects every machine's shard folders side by side", () => {
  const { jobs } = load(readFileSync(path.join(realRepoRoot, ".github", "workflows", "desk-mcp-tests.yml"), "utf8"))
  const collect = jobs["desk-mcp-tests"].steps.filter((step) => step.uses?.startsWith("actions/download-artifact@") && step.with.pattern)
  assert.equal(collect.length, 2)
  for (const step of collect) assert.deepEqual(step.with, { pattern: "desk-coverage-machine-*", path: "${{ runner.temp }}/desk-coverage-shards", "merge-multiple": true })
})

test("the shards on one machine each keep their own output, and one failed or stuck shard fails the machine", { skip: process.platform !== "linux" }, (t) => {
  const { jobs } = load(readFileSync(path.join(realRepoRoot, ".github", "workflows", "desk-mcp-tests.yml"), "utf8"))
  const script = jobs["desk-mcp-coverage-shards"].steps.find((step) => step.name === "Run desk MCP coverage shard").run
  const root = makeRoot(t, "desk-coverage-machine-")
  const bin = path.join(root, "bin")
  write(root, "bin/npm", `#!/bin/bash
echo "ran $5"; echo "$5" > "$7/shard.json"; echo "$DESK_CONTROLLER_FAILURES_OUTPUT" > "$7/receipt"
case "$5" in $STUCK/*) sleep 60 ;; $RED/*) exit 3 ;; esac
`)
  chmodSync(path.join(bin, "npm"), 0o755)
  const machine = (name, env) => {
    const temp = path.join(root, name)
    mkdirSync(temp)
    const result = spawnSync("bash", ["-e", "-c", script.replace("sleep 420", "sleep 2").replace("sleep 10\n", "sleep 1\n")], {
      encoding: "utf8", timeout: 30000,
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_EVENT_NAME: "push", GITHUB_RUN_ATTEMPT: "2", GITHUB_WORKSPACE: "/ws", RUNNER_TEMP: temp, SHARDS: "1 13 25", TOTAL: "30", STUCK: "none", RED: "none", ...env },
    })
    return { ...result, folder: (n) => path.join(temp, "desk-coverage-shards", `desk-coverage-shard-${n}-attempt-2`) }
  }
  const green = machine("green", {})
  assert.equal(green.status, 0, green.stderr)
  for (const n of [1, 13, 25]) {
    assert.equal(readFileSync(path.join(green.folder(n), "shard.json"), "utf8"), `${n}/30\n`)
    assert.equal(readFileSync(path.join(green.folder(n), "receipt"), "utf8"), `/ws/controller-failures-${n}.jsonl\n`)
    assert.match(green.stdout, new RegExp(`Shard ${n}/30 exited 0\\nran ${n}/30`, "u"))
  }
  const red = machine("red", { RED: "13" })
  assert.equal(red.status, 1, red.stderr)
  assert.match(red.stdout, /::error::Coverage shard 13\/30 failed/u)
  assert.match(red.stdout, /Shard 25\/30 exited 0/u, "the others still finish and report")
  const stuck = machine("stuck", { STUCK: "13" })
  assert.equal(stuck.status, 1, stuck.stderr)
  assert.match(stuck.stdout, /Coverage shard 13\/30 is stuck/u)
  assert.doesNotMatch(stuck.stdout, /Coverage shard (?:1|25)\/30 (?:is stuck|failed)/u, "only the stuck shard is stopped")
  assert.ok(existsSync(path.join(stuck.folder(13), "stuck-process-tree.txt")))
})
