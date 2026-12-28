// Two signs that Git's own upkeep of a desk's repository has stopped, read without a question that upkeep would speed up. Without it Git
// answers from an old commit-graph, and on a busy machine one ancestry question can take minutes instead of a moment (#4057).

import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import * as path from "node:path"

import { gitDirs } from "../runtime/fast-refs.js"
import { commandArgument } from "../runtime/pr-publication.js"
import { bootedAt } from "./index-lock.js"

const DAY_MS = 24 * 60 * 60_000
const GRAPH_LAG_DAYS = 3

const changedAt = (file) => {
  try { return statSync(file).mtimeMs } catch { return null }
}

// Reads two commits and no history, so it stays quick without a commit-graph. 0 when Git can't say.
function newestCommitAt(root) {
  for (const tips of [["HEAD", "@{upstream}"], ["HEAD"]]) {
    const read = spawnSync("git", ["-C", root, "log", "--no-walk", "--format=%ct", ...tips, "--"], { encoding: "utf8", timeout: 5000, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } })
    if (read.status === 0) return Math.max(0, ...read.stdout.split("\n").map(Number)) * 1000
  }
  return 0
}

/** `[{ code, problem, fix }]` for the repository that holds `root`; empty when nothing is wrong or it is not a Git checkout. */
export function gitUpkeepFindings(root, { booted = bootedAt() } = {}) {
  let dirs
  try { dirs = gitDirs(root) } catch { return [] }
  if (!dirs) return []
  const objects = path.join(dirs.commonDir, "objects")
  const git = `git -C ${commandArgument(root)}`
  const refresh = `${git} commit-graph write --reachable --split`
  const findings = []

  const lock = path.join(objects, "maintenance.lock")
  const locked = changedAt(lock)
  if (locked !== null && locked < booted) findings.push({
    code: "git_maintenance_lock_dead",
    problem: `${lock} is from ${new Date(locked).toISOString()}, before this machine last started, so nothing holds it and Git skips its own upkeep here`,
    fix: `Rename ${commandArgument(lock)} to maintenance.lock.old, then run ${refresh}`,
  })

  const graphs = [path.join(objects, "info", "commit-graph"), path.join(objects, "info", "commit-graphs", "commit-graph-chain")].map(changedAt).filter((at) => at !== null)
  // An idle desk needs no newer commit-graph, so its age counts to the newest commit, not to today.
  const days = graphs.length === 0 ? 0 : Math.floor((newestCommitAt(root) - Math.max(...graphs)) / DAY_MS)
  if (days >= GRAPH_LAG_DAYS) findings.push({
    code: "git_commit_graph_old",
    problem: `Git's commit-graph is ${days} days behind the newest commits, so questions about history can take minutes on a busy machine`,
    fix: `Run ${refresh}`,
  })
  return findings
}
