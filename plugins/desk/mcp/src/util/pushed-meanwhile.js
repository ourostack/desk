// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is order. The versions the default branch went
// through since this branch last took it in must be ones this branch went through in the same order; versions this branch never had, and which
// were gone again before it saved, don't count.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

/**
 * Remembers, for this worktree only, that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own
 * history can't be relied on for that: the local commit after a publication can fail. `branch` is kept only then, because the branch's commits
 * don't show whose version it is.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, branch, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const [head, landed, held] = [spawnGit("git", ["-C", top, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).stdout?.trim(), read(commit), read("HEAD")]
  // A branch that followed the publication has it in its history.
  if (!head || head === commit || landed === null || held === null) return
  try {
    mkdirSync(path.join(gitDir, FOLDER), { recursive: true })
    for (const file of files) {
      const version = lineOf(wanted, file)
      if (lineOf(landed, file) === version) writeFileSync(recordPath(gitDir, file), JSON.stringify({ version, commit, head, ...(lineOf(held, file) === version ? {} : { branch }) }))
    }
  } catch {
    // The save is published. Without the record, a later save has only the branch's history to go by.
  }
}

function recordOf(gitDir, file) {
  try {
    return JSON.parse(readFileSync(recordPath(gitDir, file), "utf8"))
  } catch {
    return null
  }
}

// The versions a `git log --format=%x01%H%x02 --raw -z` names for each file, newest first, each with its commit. A deletion is undefined.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commit, changes] = part.split("\u0002")
    for (const [, mode, sha, file] of changes.matchAll(/:\d+ (\d+) \S+ (\S+) [A-Z]\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, version: mode === "000000" ? undefined : `${mode} ${sha}\t${file}` }])
  }
  return (file) => all.get(file) ?? []
}

function inOrder(theirs, mine) {
  const shared = theirs.filter((version) => mine.includes(version)).filter((version, i, all) => i === 0 || version !== all[i - 1])
  let at = -1
  return shared.every((version) => {
    at = mine.indexOf(version, at + 1)
    return at !== -1
  })
}

/**
 * The files among `files`, and those `onto` has below one of them, whose version there this branch never took in: publishing would drop somebody's
 * push. `unseen` names those among them that HEAD already has in that version, so taking them in changes nothing there. Null when Git gave no answer.
 */
export function pushedMeanwhile({ git, spawnGit, top, gitDir, head, branch, held, onto, previous, wanted, files, full }) {
  if (held === null) return null
  const below = previous.map((line) => detailsAndPath(line)[1]).filter((file) => !full.includes(file))
  const now = (file) => lineOf(previous, file)
  const records = new Map()
  const apart = [...files, ...below].filter((file) => {
    if (now(file) === lineOf(wanted, file)) return false
    const record = recordOf(gitDir, file)
    if (now(file) === lineOf(held, file) && (record === null || record.version === now(file))) return false
    records.set(file, record)
    return true
  })
  if (apart.length === 0) return { files: [], unseen: [] }

  const merged = git(["merge-base", head, onto])
  const base = merged.stdout.trim()
  if (merged.status !== 0 && merged.status !== 1) return null
  const range = (tip) => base === "" ? [tip] : ["--ancestry-path", `${base}..${tip}`]
  const log = (...args) => git(["--literal-pathspecs", "log", "--topo-order", "--full-history", "-m", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H%x02", "-z", ...args, "--", ...apart])
  // The default branch's own line of commits: a merge there counts for what it changed on that line, not for how old the merged branch was.
  // `--sparse` on this side keeps a merge that left the file as this branch had it: the merge is what brought that version past the base.
  const answers = [git(["rev-list", ...range(onto)]), log("--first-parent", base === "" ? onto : `${base}..${onto}`), log("--sparse", ...range(head))]
  const start = base === "" ? [] : treeLines(spawnGit, top, base, apart)
  if (start === null || answers.some((answer) => answer.status !== 0)) return null
  const since = new Set(answers[0].stdout.split("\n"))
  const [theirs, mine] = answers.slice(1).map((answer) => versionsIn(answer.stdout))

  const has = (commit, tip) => git(["merge-base", "--is-ancestor", commit, tip]).status === 0
  const pushed = apart.filter((file) => {
    let record = records.get(file)
    // A record counts until the branch takes in the commit it names, and only for the branch that made it or one that grew from it.
    if (record !== null && ((record.branch !== undefined && record.branch !== branch) || has(record.commit, head) || !has(record.head, head))) record = null
    if (record === null && now(file) === lineOf(held, file)) return false
    const newer = record === null ? null : new Set(git(["rev-list", `${record.head}..${head}`]).stdout.split("\n"))
    const own = mine(file)
    const had = record === null ? own.map(({ version }) => version)
      : [...own.filter(({ commit }) => newer.has(commit)).map(({ version }) => version), record.version, ...own.filter(({ commit }) => !newer.has(commit)).map(({ version }) => version)]
    had.push(lineOf(start, file))
    const went = [now(file), ...theirs(file).filter(({ commit }) => since.has(commit)).map(({ version }) => version), lineOf(start, file)]
    return !had.includes(now(file)) || !inOrder(went, had)
  })
  return { files: pushed, unseen: pushed.filter((file) => now(file) === lineOf(held, file)) }
}

const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]]

/** The Git command that is under way in this checkout, if any: a file can't be committed on its own until it is finished. */
export const gitUnderWay = (gitDir) => OPERATIONS.find(([name]) => existsSync(path.join(gitDir, name)))?.[1]
