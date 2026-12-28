// Two signs that Git's own upkeep of a desk's repository has stopped, read from file times alone. Without it Git
// answers from an old commit-graph, and on a busy machine one ancestry question can take minutes instead of a moment (#4057).

import { statSync } from "node:fs"
import * as path from "node:path"

import { gitDirs, readUpstreamRefs } from "../runtime/fast-refs.js"
import { commandArgument } from "../runtime/pr-publication.js"
import { bootedAt } from "./index-lock.js"

const DAY_MS = 24 * 60 * 60_000
const GRAPH_LAG_DAYS = 3

const changedAt = (file) => {
  try { return statSync(file).mtimeMs } catch { return null }
}

/** `[{ code, problem, fix }]` for the repository that holds `root`; empty when nothing is wrong or it is not a Git checkout. Local file reads only. */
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
  const tracking = readUpstreamRefs(root)?.tracking
  // An idle desk needs no newer commit-graph, so its age counts from the last commit or fetch that moved a branch.
  const moved = Math.max(...[path.join(dirs.gitDir, "logs", "HEAD"), ...(tracking ? [path.join(dirs.commonDir, "logs", tracking)] : [])].map((file) => changedAt(file) ?? 0))
  const days = graphs.length === 0 ? 0 : Math.floor((moved - Math.max(...graphs)) / DAY_MS)
  if (days >= GRAPH_LAG_DAYS) findings.push({
    code: "git_commit_graph_old",
    problem: `Git's commit-graph is ${days} days behind the newest commits, so questions about history can take minutes on a busy machine`,
    fix: `Run ${refresh}`,
  })
  return findings
}
