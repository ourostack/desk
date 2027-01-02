// Decides the Windows suite's verdict from the per-file results the standard-user shards uploaded, not from the shards' job conclusions.
// Usage: node windows-suite-verdict.mjs <folder holding one results folder per shard> <expected shard count> [<tests folder> [<only regex>]]
// Exit code: 0 only when every expected shard reported (its latest run attempt counts), each results file names the shard its folder says, the files reported across the shards are exactly the suite's test files, and every one passed and ran at least one test (passed, failed or skipped).
// The suite's files are found with the same code the shard runner uses (suite-files.mjs), so a shard that ran nothing, or a file no shard reported, is named and fails.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { suiteFiles } from "./suite-files.mjs"

// More than twice the usual time of the longest file (191 s), and well under the 1,600 s run-suite-files.mjs allows one (chosen in #3903, a judgement). It only warns: a slow runner alone has taken a file to several times its usual time, and that must not fail the pull request it happens to land on. The planned times are what fail (windows_suite_shards.test.js), because they are medians of several runs.
export const FILE_WARNING_SECONDS = 450

const defaultTests = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "desk", "mcp", "__tests__")

// Each run attempt uploads under `<name>-attempt-<n>` (and `-retry` if the primary upload failed after reserving the name), so reruns and upload retries keep earlier attempts intact. A shard is judged by its latest attempt (with `-retry` ranked after the primary upload of the same attempt); a folder without `-attempt-<n>` is attempt 0.
export function latestAttempts(folders) {
  const latest = new Map()
  for (const folder of folders) {
    const [, base, attempt, retry] = /^(.*?)(?:-attempt-(\d+))?(-retry)?$/u.exec(folder.name)
    const rank = { attempt: Number(attempt ?? 0), retry: retry ? 1 : 0 }
    const seen = latest.get(base)
    if (!seen || rank.attempt > seen.attempt || (rank.attempt === seen.attempt && rank.retry > seen.retry)) {
      latest.set(base, { folder, ...rank })
    }
  }
  return [...latest.values()].map((entry) => entry.folder)
}

export function verdict(root, expected, testsRoot = defaultTests, only = "") {
  const all = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, "results.json"))) : []
  const folders = latestAttempts(all)
  const problems = []
  const slow = []
  if (folders.length !== expected) problems.push(`${folders.length} of ${expected} shards reported results`)
  const reported = new Map()
  const numbers = new Set()
  for (const folder of folders) {
    const { shard, results, complete, running, runningFiles = running ? [running] : [] } = JSON.parse(fs.readFileSync(path.join(root, folder.name, "results.json"), "utf8"))
    if (complete === false) {
      const unfinished = runningFiles.map(r => `, ${r.file} was running since ${r.startedAt}`).join("")
      problems.push(`${folder.name}: the shard did not finish (${results.length} files reported${unfinished})`)
    }
    const named = /(\d+)(?:-attempt-\d+)?(?:-retry)?$/u.exec(folder.name)?.[1]
    if (!/^[1-9]\d*$/u.test(named) || Number(named) > expected) problems.push(`${folder.name}: expected a shard number from 1 to ${expected}`)
    if (shard !== `${named}/${expected}`) problems.push(`${folder.name}: its results say shard ${shard}, not ${named}/${expected}`)
    numbers.add(named)
    for (const r of results) {
      reported.set(r.file, (reported.get(r.file) ?? 0) + 1)
      const longestMs = Math.max(r.ms ?? 0, ...(r.runs ?? []).map((run) => run.ms ?? 0))
      if (longestMs >= FILE_WARNING_SECONDS * 1000) slow.push(`${folder.name}: ${r.file} took ${Math.round(longestMs / 1000)} s of the 1600 s one file may take; split it or speed it up before it starts timing out`)
      if (r.timedOut) problems.push(`${folder.name}: ${r.file} timed out`)
      else if (r.exitCode !== 0 || r.fail > 0) problems.push(`${folder.name}: ${r.file} failed (${r.fail} failed tests, exit ${r.exitCode})`)
      // A file that ran no test at all (it crashed while loading, or the runner printed nothing) is not a pass; an all-skipped file still ran its tests, so it counts.
      else if ((r.pass ?? 0) + (r.fail ?? 0) + (r.skipped ?? 0) < 1) problems.push(`${folder.name}: ${r.file} ran no tests`)
    }
  }
  if (numbers.size !== folders.length) problems.push("two result folders name the same shard")
  const suite = suiteFiles(testsRoot, only)
  for (const file of suite) if (!reported.has(file)) problems.push(`${file}: no shard reported it`)
  for (const [file, count] of reported) {
    if (!suite.includes(file)) problems.push(`${file}: reported but not a test file of this checkout`)
    else if (count > 1) problems.push(`${file}: reported by ${count} shards`)
  }
  return { files: reported.size, problems, slow }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { files, problems, slow } = verdict(process.argv[2], Number(process.argv[3]), process.argv[4] ? path.resolve(process.argv[4]) : defaultTests, process.argv[5] ?? "")
  console.log(`${files} test files reported.`)
  for (const file of slow) console.log(`::warning::${file}`)
  for (const problem of problems) console.log(`::error::${problem}`)
  process.exit(problems.length > 0 ? 1 : 0)
}
