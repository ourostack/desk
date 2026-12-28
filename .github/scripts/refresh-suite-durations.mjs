// Refreshes both shard duration tables (the Windows suite's and the coverage shards') from their last few main runs, using suite-durations.mjs's own `refresh`.
// Usage: node refresh-suite-durations.mjs [--runs 4] [--dry-run]   (GH_TOKEN and GITHUB_REPOSITORY set; writes `changed=true|false` to $GITHUB_OUTPUT)
// It leaves a table alone when nothing moved enough to matter, so a quiet week opens no pull request and spends no CI on one.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { refreshTable } from "./suite-durations.mjs"
import { defaultTablePath, SHARD_TARGET_SECONDS } from "./suite-shards.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
// `root` is the folder a table's file names are relative to.
export const TABLES = [
  { workflow: "desk-windows-suite.yml", artifacts: "windows-standard-shard-*", table: defaultTablePath, root: path.join(repoRoot, "tests/desk/mcp/__tests__") },
  { workflow: "desk-mcp-tests.yml", artifacts: "desk-coverage-shard-*", table: path.join(repoRoot, "tools/desk-build/config/coverage-shards.json"), root: repoRoot },
]
// A file counts as moved when its weight changed by at least this many seconds and this fraction: measurement noise of a second or two is not worth a pull request and a full CI run.
export const MIN_SECONDS = 2
export const MIN_FRACTION = 0.25
// A file that no longer fits in one shard always counts, however little it moved: the shard test asks for it to be split.
const outgrewShard = (before, after) => before <= SHARD_TARGET_SECONDS && after > SHARD_TARGET_SECONDS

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
  const moved = []
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(file in before) || !(file in after)) moved.push(file)
    else if (Math.abs(after[file] - before[file]) >= Math.max(MIN_SECONDS, before[file] * MIN_FRACTION) || outgrewShard(before[file], after[file])) moved.push(file)
  }
  return moved.sort()
}

const realGh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

// One line on what it measured and what moved; `changed` says whether the table was (or, on a dry run, would be) rewritten.
function refresh({ workflow, artifacts, table, root }, { gh, repo, count, dryRun }) {
  const listed = JSON.parse(gh("run", "list", "--repo", repo, "--workflow", workflow, "--branch", "main", "--event", "push", "--status", "success", "--limit", "30", "--json", "databaseId,displayTitle,headBranch,conclusion"))
  const ids = pickRuns(listed, count)
  const name = path.basename(table)
  if (ids.length === 0) return { changed: false, summary: `${name}: no successful full main run of ${workflow} to measure; unchanged.` }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "suite-durations-"))
  const measuredIds = ids.filter((id) => {
    try {
      gh("run", "download", String(id), "--repo", repo, "--pattern", artifacts, "--dir", path.join(work, String(id)))
      return true
    } catch (error) {
      console.log(`::warning::${name}: skipped run ${id}, whose artifacts could not be downloaded (they may have expired): ${error.message}`)
      return false
    }
  })
  const previous = JSON.parse(fs.readFileSync(table, "utf8"))
  const next = refreshTable([work], root, previous)
  const moved = movedFiles(previous, next)
  const measured = `${name}: measured ${measuredIds.length} runs (${measuredIds.join(", ")})`
  if (moved.length === 0) return { changed: false, summary: `${measured}; no file moved by ${MIN_SECONDS}s and ${MIN_FRACTION * 100}% or more, so it is unchanged.` }
  if (!dryRun) fs.writeFileSync(table, JSON.stringify(next, null, 1) + "\n")
  return { changed: true, summary: `${measured}; ${moved.length} files moved: ${moved.slice(0, 10).join(", ")}${moved.length > 10 ? ", ..." : ""}.` }
}

// `gh`, `env` and `tables` are injectable so a test can drive the whole run without the network.
export function main(argv, { gh = realGh, env = process.env, tables = TABLES } = {}) {
  const count = Number(argv.includes("--runs") ? argv[argv.indexOf("--runs") + 1] : 4)
  const results = tables.map((table) => refresh(table, { gh, repo: env.GITHUB_REPOSITORY, count, dryRun: argv.includes("--dry-run") }))
  const summary = results.map((result) => result.summary).join("\n")
  console.log(summary)
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `changed=${results.some((result) => result.changed)}\n`)
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## Suite duration refresh\n${summary}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
