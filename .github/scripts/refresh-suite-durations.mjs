// Refreshes both shard duration tables (the Windows suite's and the coverage shards') from their last few main runs, using suite-durations.mjs's own `refresh`.
// Usage: node refresh-suite-durations.mjs [--runs 4] [--dry-run]   (GH_TOKEN and GITHUB_REPOSITORY set; writes `changed=true|false` to $GITHUB_OUTPUT)
// It leaves a table alone when nothing moved enough to matter, so a quiet week opens no pull request and spends no CI on one.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { coverageInventory, refreshTable } from "./suite-durations.mjs"
import { defaultTablePath, SHARD_TARGET_SECONDS } from "./suite-shards.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
// `root` is the folder a table's file names are relative to.
export const TABLES = [
  { suite: "Windows", workflow: "main-tests.yml", artifacts: "windows-standard-shard-*", table: defaultTablePath, root: path.join(repoRoot, "tests/desk/mcp/__tests__") },
  { suite: "Linux coverage", workflow: "main-tests.yml", artifacts: "desk-coverage-shard-*", table: path.join(repoRoot, "tools/desk-build/config/coverage-shards.json"), root: repoRoot, inventory: await coverageInventory() },
]
// A file counts as moved when its weight changed by at least this many seconds and this fraction: measurement noise of a second or two is not worth a pull request and a full CI run.
export const MIN_SECONDS = 2
export const MIN_FRACTION = 0.25

/** The newest `count` runs worth measuring: successful, from main, full (a dispatch titled "Partial: ..." ran only some files), as { databaseId, displayTitle, headBranch, conclusion } rows newest first. */
export function pickRuns(runs, count) {
  return runs
    .filter((run) => run.conclusion === "success" && run.headBranch === "main" && !/^Partial:/u.test(run.displayTitle ?? ""))
    .slice(0, count)
    .map((run) => run.databaseId)
}

/** The files whose weight moved enough to matter between two tables, plus files added or dropped. Empty means "leave the table alone". */
export function movedFiles(previous, next) {
  const before = previous.files ?? {}
  const after = next.files ?? {}
  const over = (table, file) => Object.hasOwn(table.overLimit ?? {}, file) || table.files[file] > SHARD_TARGET_SECONDS
  const moved = []
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(file in before) || !(file in after)) moved.push(file)
    else if (over(previous, file) !== over(next, file)
      || Math.abs(after[file] - before[file]) >= Math.max(MIN_SECONDS, before[file] * MIN_FRACTION)) moved.push(file)
  }
  return moved.sort()
}

const realGh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

// One line on what it measured and what moved; `changed` says whether the table was (or, on a dry run, would be) rewritten.
function refresh({ suite, workflow, artifacts, table, root, inventory }, { gh, repo, count, dryRun }) {
  const listed = JSON.parse(gh("run", "list", "--repo", repo, "--workflow", workflow, "--branch", "main", "--event", "push", "--status", "success", "--limit", "30", "--json", "databaseId,displayTitle,headBranch,conclusion"))
  const ids = pickRuns(listed, count)
  const name = path.basename(table)
  if (ids.length === 0) return { changed: false, summary: `${name}: no successful full main run of ${workflow} to measure; unchanged.` }
  const previous = JSON.parse(fs.readFileSync(table, "utf8"))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "suite-durations-"))
  const measuredIds = []
  let next
  try {
    for (const id of ids) {
      try {
        gh("run", "download", String(id), "--repo", repo, "--pattern", artifacts, "--dir", path.join(work, String(id)))
        measuredIds.push(id)
      } catch (error) {
        console.log(`::warning::${name}: skipped run ${id}, whose artifacts could not be downloaded (they may have expired): ${error.message}`)
      }
    }
    next = refreshTable(measuredIds.map((id) => path.join(work, String(id))), root, previous, inventory)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  const moved = movedFiles(previous, next)
  const measured = `${name}: measured ${measuredIds.length} run${measuredIds.length === 1 ? "" : "s"} (${measuredIds.join(", ")})`
  const split = Object.entries(next.overLimit ?? {}).sort((a, b) => b[1] - a[1])
    .map(([file, seconds]) => `- ${suite}: \`${file}\` took ${seconds}s (limit ${next.files[file]}s).`)
  if (moved.length === 0) return { changed: false, split, summary: `${measured}; unchanged.` }
  if (!dryRun) fs.writeFileSync(table, JSON.stringify(next, null, 1) + "\n")
  return { changed: true, split, summary: `${measured}; ${moved.length} files moved: ${moved.slice(0, 10).join(", ")}${moved.length > 10 ? ", ..." : "."}` }
}

// `gh`, `env` and `tables` are injectable so a test can drive the whole run without the network.
export function main(argv, { gh = realGh, env = process.env, tables = TABLES } = {}) {
  const count = Number(argv.includes("--runs") ? argv[argv.indexOf("--runs") + 1] : 4)
  const results = tables.map((table) => refresh(table, { gh, repo: env.GITHUB_REPOSITORY, count, dryRun: argv.includes("--dry-run") }))
  const split = results.flatMap((result) => result.split ?? [])
  const report = split.length ? [
    "Split these files or make them faster. Check existing work on slow checks before taking a file.",
    `Each shard has ${SHARD_TARGET_SECONDS}s. Windows files (relative to \`tests/desk/mcp/__tests__/\`) must also leave room for an eightfold slowdown before the 1,600s timeout. The tables use the limit for planning and keep the actual medians in \`overLimit\`.`,
    "", ...split, "",
    "Check the new file times in the Windows shard's `results.json` or the coverage shard's `timings.json`. The next refresh checks the medians again.",
  ].join("\n") : ""
  const summary = [...results.map((result) => result.summary), "", report].join("\n").trimEnd()
  console.log(summary)
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `changed=${results.some((result) => result.changed)}\n`)
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## Suite duration refresh\n${summary}\n`)
  if (env.SPLIT_REPORT && !argv.includes("--dry-run") && results.every((result) => result.split)) fs.writeFileSync(env.SPLIT_REPORT, report)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
