// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is the newest commit on the default branch whose
// version of the file this branch took in: by history or a merge under way, by publishing it from here, or by the steps of a refused save. While
// the default branch still has that version, nobody's push is in the way.

import { createHash } from "node:crypto"
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

// Two notes for each file, in this worktree only: `published`, what Desk last published from here, and `offered`, what a refused save said to take in.
function recordOf(gitDir, file) {
  try {
    return JSON.parse(readFileSync(recordPath(gitDir, file), "utf8"))
  } catch {
    return {}
  }
}

function writeRecords(gitDir, records) {
  try {
    mkdirSync(path.join(gitDir, FOLDER), { recursive: true })
    for (const [file, record] of records) writeFileSync(recordPath(gitDir, file), JSON.stringify(record))
  } catch {
    // The answer stands. Without the note, a later save has only the branch's history to go by.
  }
}

/**
 * Remembers that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own history can't be relied on
 * for that: `local` is false when the commit on this branch failed, and then only `branch` tells whose version it is.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, branch, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const [head, landed, held] = [spawnGit("git", ["-C", top, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).stdout?.trim(), read(commit), read("HEAD")]
  // A branch that followed the publication has it in its history.
  if (!head || head === commit || landed === null || held === null) return
  writeRecords(gitDir, files.filter((file) => lineOf(landed, file) === lineOf(wanted, file)).map((file) => {
    const version = lineOf(wanted, file)
    return [file, { published: { version, commit, head, branch, local: lineOf(held, file) === version } }]
  }))
}

// The versions a `git log --format=%x01%H%x02 --raw -z` names for each file, each with its commit. A deletion is undefined.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commit, changes] = part.split("\u0002")
    for (const [, mode, sha, file] of changes.matchAll(/:\d+ (\d+) \S+ (\S+) [A-Z]\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, version: mode === "000000" ? undefined : `${mode} ${sha}\t${file}` }])
  }
  return (file) => all.get(file) ?? []
}

/** The commits a merge under way in this checkout brings in. */
export function mergingIn(gitDir) {
  const file = path.join(gitDir, "MERGE_HEAD")
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

/**
 * The files among `files`, and those `onto` has below one of them, whose version there this branch never took in: publishing would drop somebody's
 * push. `merging` are the commits a merge under way here brings in. `unseen` names those among them that HEAD already has in that version, so taking them in changes nothing there. Null when Git gave no answer.
 */
export function pushedMeanwhile({ git, spawnGit, top, gitDir, head, merging, branch, held, onto, previous, wanted, files, full }) {
  if (held === null) return null
  const below = previous.map((line) => detailsAndPath(line)[1]).filter((file) => !full.includes(file))
  const now = (file) => lineOf(previous, file)
  const records = new Map()
  const apart = [...files, ...below].filter((file) => {
    if (now(file) === lineOf(wanted, file)) return false
    const record = recordOf(gitDir, file)
    if (now(file) === lineOf(held, file) && (record.published ?? { version: now(file) }).version === now(file)) return false
    records.set(file, record)
    return true
  })
  if (apart.length === 0) return { files: [], unseen: [] }

  const has = (commit, tip) => tip !== "" && git(["merge-base", "--is-ancestor", commit, tip]).status === 0
  const shared = [head, ...merging].map((tip) => git(["merge-base", tip, onto]))
  if (shared.some(({ status }) => status !== 0 && status !== 1)) return null
  const bases = shared.map(({ stdout }) => stdout.trim())
  const base = bases.reduce((newest, other) => other !== "" && !has(other, newest) ? other : newest)
  const start = base === "" ? [] : treeLines(spawnGit, top, base, apart)
  // `--sparse` keeps a merge that left the file as this branch had it: the merge is what brought that version past the base.
  const log = git(["--literal-pathspecs", "log", "--full-history", "--sparse", "-m", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H%x02", "-z",
    ...(bases[0] === "" ? [head] : ["--ancestry-path", `${bases[0]}..${head}`]), "--", ...apart])
  if (start === null || log.status !== 0) return null
  const versions = versionsIn(log.stdout)

  const pushed = apart.filter((file) => {
    const version = now(file)
    const madeSince = (at) => {
      const newer = new Set(git(["rev-list", `${at}..${head}`]).stdout.split("\n"))
      return versions(file).filter(({ commit }) => newer.has(commit))
    }
    // A note counts for the branch that made it, also after an amend or a rebase that kept a change to the file, and for a branch that grew from it.
    const counts = (note) => note !== undefined && has(note.commit, onto) && (has(note.head, head)
      ? note.local || note.branch === branch
      : note.branch === branch && lineOf(held, file) !== lineOf(start, file))
    const { published, offered } = records.get(file)
    let took = { commit: base, version: lineOf(start, file), made: versions(file) }
    const own = counts(published) && !has(published.commit, base)
    if (own) took = { ...published, made: madeSince(published.head) }
    if (counts(offered) && !has(offered.commit, took.commit) && madeSince(offered.head).some((made) => made.version === offered.version)) took = offered
    if (took.version === version) return false
    const made = took.made?.some((each) => each.version === version)
    if (version === lineOf(held, file)) return own && !made
    // This branch's own work can also land another way, as a squashed pull request does. A version from before `took` is somebody's undo instead.
    if (!made || version === undefined) return true
    if (took.commit === "") return false
    const before = git(["--literal-pathspecs", "log", "--full-history", "-m", "-1", "--format=%H", `--find-object=${version.split(/[ \t]/u)[1]}`, took.commit, "--", file])
    return before.status !== 0 || before.stdout.trim() !== ""
  })
  writeRecords(gitDir, pushed.map((file) => [file, { ...records.get(file), offered: { version: now(file), commit: onto, head, branch, local: true } }]))
  return { files: pushed, unseen: pushed.filter((file) => now(file) === lineOf(held, file)) }
}

const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]]

/** The Git command that is under way in this checkout, if any: a file can't be committed on its own until it is finished. */
export const gitUnderWay = (gitDir) => OPERATIONS.find(([name]) => existsSync(path.join(gitDir, name)))?.[1]
