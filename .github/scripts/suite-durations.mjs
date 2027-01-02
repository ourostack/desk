// Keeps the shard duration tables honest: suite-durations.json (the Windows suite, the default here) and tools/desk-build/config/coverage-shards.json, whose names are relative to the repository root.
// Usage:
//   node suite-durations.mjs refresh <folder>... [--tests-root <folder>] [--table <file>]   take the median of the per-file times in every results.json or timings.json found under the folders into the table
//   node suite-durations.mjs check [--tests-root <folder>] [--table <file>] [--strict]       fail on an entry that is not a positive number; --strict also fails for a test file the table lacks (an entry for a file that is gone only warns)
// The folders are what `gh run download <run> -p "windows-standard-shard-*"` produces. Use several runs: the median ignores a single slow one.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { suiteFiles } from "./suite-files.mjs"
import { latestAttempts } from "./windows-suite-verdict.mjs"
import { assignShards, defaultTablePath, runsInParts, SHARD_TARGET_SECONDS, shardOutputs, shardsNeeded } from "./suite-shards.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const defaultTests = path.resolve(here, "..", "..", "tests", "desk", "mcp", "__tests__")
const repoRoot = path.resolve(here, "..", "..")
// Windows must also leave room for an eightfold slowdown before the per-file timeout.
const WINDOWS_FILE_SECONDS = Math.min(SHARD_TARGET_SECONDS, 1600 / 8)

// Include the run path in the key: the same shard number from two runs is two samples.
function findResults(folders) {
  const inputs = []
  for (const { name } of latestAttempts(folders.map((folder) => ({ name: path.resolve(folder) })))) {
    const children = []
    for (const entry of fs.readdirSync(name, { withFileTypes: true })) {
      const full = path.join(name, entry.name)
      if (entry.isDirectory()) children.push(full)
      else if (entry.name === "results.json" || entry.name === "timings.json") inputs.push(full)
    }
    if (children.length) inputs.push(...findResults(children))
  }
  return inputs
}

const mean = (values) => (values.length === 0 ? 1 : values.reduce((a, b) => a + b, 0) / values.length)
// The median, so one run that was slow (a loaded runner, a retry) cannot set a file's weight.
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Problems with a table against the test files that exist: `stale` entries name a file that is gone (a rename or delete the table missed), `unlisted` files fall back to the default weight, `invalid` entries are not a positive number.
export function checkTable(table, testsRoot = defaultTests) {
  const suite = new Set(suiteFiles(testsRoot))
  const entries = Object.entries(table.files ?? {})
  return {
    stale: entries.filter(([file]) => !suite.has(file)).map(([file]) => file),
    unlisted: [...suite].filter((file) => !(file in (table.files ?? {}))),
    invalid: [
      ...entries.filter(([, seconds]) => !(typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0)).map(([file]) => file),
      ...(typeof table.defaultSeconds === "number" && table.defaultSeconds > 0 ? [] : ["defaultSeconds"]),
    ],
  }
}

// Files whose measured time is far off the table's weight (twice or half, and by at least `minSeconds`): the table has drifted and the shards will no longer finish together. The runner warns with this list so a stale table shows in the run, not weeks later in the pull request time.
export function driftedFiles(results, table, { factor = 2, minSeconds = 20 } = {}) {
  return results
    .filter((r) => !r.timedOut)
    .map((r) => ({ file: r.file, actual: r.ms / 1000, weight: table.files?.[r.file] ?? table.defaultSeconds }))
    .filter(({ actual, weight }) => Math.abs(actual - weight) >= minSeconds && (actual >= weight * factor || actual * factor <= weight))
    .sort((a, b) => Math.abs(b.actual - b.weight) - Math.abs(a.actual - a.weight))
}

// The folder of the run a timings.json belongs to. CI keeps a shard's folder inside its machine's.
function runFolder(input) {
  const shard = path.dirname(input)
  const parent = path.dirname(shard)
  return /^desk-coverage-machine-/u.test(path.basename(parent)) ? path.dirname(parent) : parent
}

// Median seconds per file over every results.json (a Windows shard) or timings.json (a coverage shard) under the folders, for files that still exist under the root their names are relative to.
export function refreshTable(folders, root = defaultTests, previous = { files: {} }, { inventory, measured } = {}) {
  const samples = new Map()
  const inputs = findResults(folders)
  if (inputs.length === 0) throw new Error("no results.json or timings.json found under the given folders")
  const windows = inputs.some((input) => path.basename(input) === "results.json")
  // A long coverage file runs in parts, so its weight has no limit.
  const limitOf = (file) => (windows ? WINDOWS_FILE_SECONDS : runsInParts(file) ? Infinity : SHARD_TARGET_SECONDS)
  const runs = new Map()
  for (const input of inputs) {
    const { results, file_seconds } = JSON.parse(fs.readFileSync(input, "utf8"))
    if (results) {
      for (const r of results.filter((r) => !r.timedOut)) samples.set(r.file, [...(samples.get(r.file) ?? []), r.ms / 1000])
      continue
    }
    // The shards of one run each time their own part of a long file; together they are one sample.
    const run = runFolder(input)
    const totals = runs.get(run) ?? new Map()
    runs.set(run, totals)
    for (const [file, seconds] of Object.entries(file_seconds)) totals.set(file, (totals.get(file) ?? 0) + seconds)
  }
  for (const totals of runs.values()) {
    for (const [file, seconds] of totals) samples.set(file, [...(samples.get(file) ?? []), seconds])
  }
  const files = {}
  const overLimit = {}
  // A file with no new sample keeps its old weight; a file with none at all is left to the default.
  for (const file of [...new Set([...samples.keys(), ...Object.keys(previous.files ?? {})])].sort()) {
    if (inventory ? !inventory.has(file) : !fs.existsSync(path.join(root, file))) continue
    const seen = samples.get(file)
    if (seen) measured?.add(file)
    const seconds = seen ? Math.round(median(seen) * 10) / 10 : previous.overLimit?.[file] ?? previous.files[file]
    files[file] = Math.min(seconds, limitOf(file))
    if (seconds > limitOf(file)) overLimit[file] = seconds
  }
  if (Object.keys(files).length === 0) throw new Error(`none of the measured files exist under ${root}; pass the folder their names are relative to as --tests-root`)
  return {
    note: previous.note,
    generated: new Date().toISOString().slice(0, 10),
    inputs: inputs.length,
    // The mean of the per-file medians, not their median: most files take a second or two, but a new file that is slow is far likelier than a new file that is faster than typical, and a heavy guess only costs a little balance.
    defaultSeconds: Math.max(1, Math.round(mean(Object.values(files)))),
    files,
    ...(Object.keys(overLimit).length ? { overLimit } : {}),
  }
}

// A former coverage entry point can still exist as a standalone command after a split.
// Only the refresh needs the build tools; Windows verdicts have a sparse checkout.
export async function coverageInventory() {
  const { collectCoverageTestFiles } = await import("../../tools/desk-build/coverage/runner.js")
  return new Set(collectCoverageTestFiles({ repoRoot, offline: { selected: true } }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
  const tablePath = path.resolve(flag("--table", defaultTablePath))
  const testsRoot = path.resolve(flag("--tests-root", defaultTests))
  const [command, ...rest] = args
  const positional = rest.filter((a, i) => !a.startsWith("--") && !String(rest[i - 1] ?? "").startsWith("--"))
  const previous = fs.existsSync(tablePath) ? JSON.parse(fs.readFileSync(tablePath, "utf8")) : { files: {} }
  if (command === "refresh") {
    const table = refreshTable(positional.map((p) => path.resolve(p)), testsRoot, previous, { inventory: testsRoot === repoRoot ? await coverageInventory() : undefined })
    fs.writeFileSync(tablePath, JSON.stringify(table, null, 1) + "\n")
    for (const [file, seconds] of Object.entries(table.overLimit ?? {})) console.warn(`${file} takes ${seconds}s, above ${table.files[file]}s: split it or make it faster.`)
    const files = suiteFiles(testsRoot)
    const plan = assignShards(files, shardsNeeded(files, table), table)
    console.log(`wrote ${Object.keys(table.files).length} files from ${table.inputs} results files; default ${table.defaultSeconds}s; ${plan.length}-shard plan (minutes): ${plan.map((s) => Math.round(s.seconds / 60)).join(" ")}`)
  } else if (command === "check") {
    const { stale, unlisted, invalid } = checkTable(previous, testsRoot)
    for (const f of stale) console.log(`::warning::${f}: in the duration table but not a test file; harmless, and the next refresh drops it`)
    for (const f of invalid) console.log(`::error::${f}: not a positive number of seconds`)
    for (const f of unlisted) console.log(`::${args.includes("--strict") ? "error" : "warning"}::${f}: not in the duration table, so it gets the default weight`)
    process.exit(invalid.length + (args.includes("--strict") ? unlisted.length : 0) > 0 ? 1 : 0)
  } else if (command === "shards") {
    console.log(shardOutputs(suiteFiles(testsRoot), previous, { windowsPullRequest: process.env.GITHUB_EVENT_NAME === "pull_request" }))
  } else {
    console.log("usage: suite-durations.mjs refresh <folder>... | check [--strict] | shards")
    process.exit(2)
  }
}
