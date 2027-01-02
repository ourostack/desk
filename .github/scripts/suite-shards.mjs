// Splits the Desk unit test files over the Windows shards, and over the Linux coverage shards, by how long each file takes, so the shards finish at about the same time.
// The caller finds the files (suite-files.mjs, or collectCoverageTestFiles for coverage); this module only decides which shard runs which file.
// The weights are a checked-in table (suite-durations.json, or coverage-shards.json for coverage) of seconds per file measured in CI. A file the table does not list (a new test file) gets the table's default weight, so a stale table makes a plan less even but never drops or duplicates a file.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const defaultTablePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "suite-durations.json")
// The predicted test time each shard should stay within (docs/ci.md, "Keep the pull request under 10 minutes").
export const SHARD_TARGET_SECONDS = 3.5 * 60

// A missing table is not an error: every file then weighs the same and the plan is an even split by count.
export function loadDurations(file = defaultTablePath) {
  if (!fs.existsSync(file)) return { defaultSeconds: 1, files: {} }
  const table = JSON.parse(fs.readFileSync(file, "utf8"))
  return { defaultSeconds: table.defaultSeconds ?? 1, files: table.files ?? {} }
}

// The most of a coverage shard that one test file takes: a longer file runs in parts, so growing it never fills a shard and nobody splits it by hand (docs/ci.md, "Long coverage files run in parts").
export const PART_TARGET_SECONDS = SHARD_TARGET_SECONDS / 2
// Only files that register their tests through an import of node:test can be dealt out (file-part.mjs).
export const runsInParts = (file) => /\.test\.m?js$/u.test(file)

// `a.test.js#2of3` is the second part of a.test.js; any other name is a whole file.
export function partOf(name) {
  const [, file, part, of] = /^(.*)#(\d+)of(\d+)$/u.exec(name) ?? [null, name, 1, 1]
  return { file, part: Number(part), of: Number(of) }
}

// The files, with each long one replaced by its parts.
export function inParts(files, table) {
  return files.flatMap((file) => {
    const of = runsInParts(file) ? Math.ceil(weightOf(file, table) / PART_TARGET_SECONDS) : 1
    return of > 1 ? Array.from({ length: of }, (_, i) => `${file}#${i + 1}of${of}`) : [file]
  })
}

export function weightOf(name, table) {
  const { file, of } = partOf(name)
  return (table.files[file] ?? table.defaultSeconds) / of
}

// Longest first: each file, heaviest first (ties by name), goes to the shard with the least load so far (ties to the lowest shard number). Nothing but the inputs decides the result, so every shard job computes the same plan.
// Returns one { files, seconds } per shard; the files of a shard are in name order.
export function assignShards(files, total, table = loadDurations()) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`shard count must be a positive integer, got ${total}`)
  const shards = Array.from({ length: total }, () => ({ files: [], seconds: 0 }))
  const order = [...new Set(files)].sort((a, b) => weightOf(b, table) - weightOf(a, table) || (a < b ? -1 : a > b ? 1 : 0))
  for (const file of order) {
    const lightest = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best))
    lightest.files.push(file)
    lightest.seconds += weightOf(file, table)
  }
  for (const shard of shards) shard.files.sort()
  return shards
}

// The fewest serial groups that keep each one within the target. A file that takes longer than the target alone gets its own group, and more groups would not help it.
export function shardsNeeded(files, table = loadDurations()) {
  let total = 1
  while (assignShards(files, total, table).some((shard) => shard.seconds > SHARD_TARGET_SECONDS && shard.files.length > 1)) total += 1
  return total
}

// These tests check exited PIDs against the real process table. Other groups rapidly start processes on the same machine (#4901, #4908).
const isolated = new Set(["launch/web.test.js", "runtime/workspace_tidy_boot.test.js", "runtime/workspace_tidy_receipts.test.js"])

// Share the four cores of a public runner: up to four Windows groups, or two coverage shards. A timing run on main gives each group its own, so the tables measure one file at a time (main-turn.mjs).
function shareMachines(groups, perMachine, alone = () => false) {
  const width = Math.ceil(groups.length / perMachine)
  const jobs = Array.from({ length: width }, () => [])
  groups.forEach((group, i) => {
    if (alone(group)) jobs.push([group])
    else jobs[i % width].push(group)
  })
  return jobs.filter(job => job.length)
}

export const windowsSharedJobs = (files, table) =>
  shareMachines(assignShards(files, shardsNeeded(files, table), table), 4, group => group.files.some(file => isolated.has(file)))

// With four on a machine the shards took 1.3 to 1.5 times their planned time, one passed its limit, and a test with a one-second limit failed twice in nine runs (docs/ci.md).
export const SHARDS_PER_MACHINE = 2

// The coverage shards each machine runs side by side, as the step outputs the coverage matrix is built from: every shard once, as "1 25". Without `share` each has its own machine.
// No shard has one to itself. The three Windows files above check for processes that had just ended; on Linux they run beside other shards until one is seen to fail for it.
export function coverageMachines(files, table, { share = false } = {}) {
  const shards = Array.from({ length: shardsNeeded(files, table) }, (_, i) => i + 1)
  const machines = share ? shareMachines(shards, SHARDS_PER_MACHINE) : shards.map(shard => [shard])
  return `shards=${shards.length}\nmachine-list=${JSON.stringify(machines.map(machine => machine.join(" ")))}`
}

// The step outputs a workflow builds its shard matrix from.
export function shardOutputs(files, table, { share = false } = {}) {
  const total = share ? windowsSharedJobs(files, table).length : shardsNeeded(files, table)
  return `shards=${total}\nshard-list=${JSON.stringify(Array.from({ length: total }, (_, i) => i + 1))}`
}

// The files of shard `index` (1-based) of `total`.
export const shardFiles = (files, index, total, table = loadDurations()) => assignShards(files, total, table)[index - 1]?.files ?? []
