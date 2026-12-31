// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is the newest commit on the default branch whose
// version of the file this branch took in: by history or a merge under way, by publishing it from here, by the steps of a refused save, or because
// a version this branch made landed there another way. While the default branch still has that version, nobody's push is in the way.
// A commit that a reset, an amend or a rebase dropped takes nothing in, but what it landed there may have been undone since (#4521).

import { createHash } from "node:crypto"
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

// Three notes for each file, in this worktree only: `published`, what Desk last published from here, `sent`, what it has tried to publish since, which
// has landed without an answer if the commit it sent is there, and `offered`, what a refused save said to take in. `ours` lists every version Desk sent from here, each with its
// branch and the commit it was sent in: an amend can drop one from the branch's history.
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

/** Remembers, before a push, that `commit`, with the `wanted` version of `files`, is about to go on top of `onto`. `merging` is what a merge under way brings into it. */
export function rememberSent({ gitDir, files, wanted, commit, onto, head, branch, merging }) {
  writeRecords(gitDir, files.map((file) => {
    const [record, version] = [recordOf(gitDir, file), lineOf(wanted, file)]
    const sent = (record.sent ?? []).filter((note) => note.version !== version)
    const ours = (record.ours ?? []).filter((each) => each.version !== version || each.branch !== branch)
    return [file, { ...record, ours: [{ version, branch, commit }, ...ours], sent: [{ version, sent: commit, commit: onto, head, branch, merging, local: false }, ...sent] }]
  }))
}

/**
 * Remembers that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own history can't be relied on
 * for that, even when it followed the publication, because an amend drops it: `local` is false when the commit on this branch failed, and then only `branch` tells whose version it is.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, branch, merging, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const [head, landed, held] = [spawnGit("git", ["-C", top, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).stdout?.trim(), read(commit), read("HEAD")]
  if (!head || landed === null || held === null) return
  writeRecords(gitDir, files.filter((file) => lineOf(landed, file) === lineOf(wanted, file)).map((file) => {
    const version = lineOf(wanted, file)
    return [file, { ours: recordOf(gitDir, file).ours, published: { version, commit, head, branch, merging, local: lineOf(held, file) === version } }]
  }))
}

// The versions a `git log -m --format=%x01%H %P%x02 --raw -z` names for each file, each with its commit and how many parents that has. A deletion is undefined.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commits, changes] = part.split("\u0002")
    const [commit, ...parents] = commits.trim().split(" ")
    for (const [, mode, sha, file] of changes.matchAll(/:\d+ (\d+) \S+ (\S+) [A-Z]\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, parents: parents.length, version: mode === "000000" ? undefined : `${mode} ${sha}\t${file}` }])
  }
  return (file) => all.get(file) ?? []
}

// A merge that has the file as one of its parents did changed nothing.
const changing = (all) => all.filter(({ commit, parents }) => parents < 2 || all.filter((each) => each.commit === commit).length === parents)

// The reflog subjects of moves that keep what the branch had. After any other move, the commit it was on may have been left behind.
const FORWARD = /^(commit(?! \(amend\))|checkout:|branch: Created|clone:|desk:|cherry-pick|revert|(merge|pull)\b.*(Fast-forward|Merge made))/u

// The commits this branch, or HEAD in this worktree, moved away from by a reset, an amend or a rebase. Only the reflog is read, not the history.
function leftBehind(git, branch) {
  const tips = new Set()
  for (const ref of ["HEAD", ...(branch ? [`refs/heads/${branch}`] : [])]) {
    const reflog = git(["log", "--walk-reflogs", "--no-show-signature", "--format=%H %gs", ref, "--"])
    if (reflog.status !== 0) return null
    const moves = reflog.stdout.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)])
    for (let i = 0; i + 1 < moves.length; i += 1) if (moves[i][0] !== moves[i + 1][0] && !FORWARD.test(moves[i][1])) tips.add(moves[i + 1][0])
  }
  return [...tips]
}

/** The commits a merge under way in this checkout brings in. */
export function mergingIn(gitDir) {
  const file = path.join(gitDir, "MERGE_HEAD")
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

/**
 * The files among `files`, and those `onto` has below one of them, whose version there this branch never took in: publishing would drop somebody's
 * push. `merging` are the commits a merge under way here brings in. `unseen` names those among them that HEAD already has in that version, so taking them in changes nothing there.
 * `ownOnly` says that nothing newer is there than what this worktree saved from this branch. Null when Git gave no answer.
 */
export function pushedMeanwhile({ git, spawnGit, top, gitDir, head, merging, branch, held, onto, previous, wanted, files, full }) {
  if (held === null) return null
  const below = previous.map((line) => detailsAndPath(line)[1]).filter((file) => !full.includes(file))
  const now = (file) => lineOf(previous, file)
  const flags = ["--topo-order", "--full-history", "--sparse", "-m", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H %P%x02", "-z"]
  // What the commits left behind made of these files. None of it counts as taken in: it can only add a refusal.
  const tips = leftBehind(git, branch)
  if (tips === null) return null
  let dropped = ""
  // In parts, so a long reflog still fits on a command line.
  for (let i = 0; i < tips.length; i += 500) {
    const log = git(["--literal-pathspecs", "log", ...flags, "--ignore-missing", ...tips.slice(i, i + 500), "--not", head, ...merging, "--", ...files, ...below])
    if (log.status !== 0) return null
    dropped += log.stdout
  }
  const droppedIn = versionsIn(dropped)
  const gone = (file) => changing(droppedIn(file))
  const records = new Map()
  const apart = [...files, ...below].filter((file) => {
    if (now(file) === lineOf(wanted, file)) return false
    const record = recordOf(gitDir, file)
    if (gone(file).length === 0 && now(file) === lineOf(held, file) && record.sent === undefined && (record.published ?? { version: now(file) }).version === now(file)) return false
    records.set(file, record)
    return true
  })
  if (apart.length === 0) return { files: [], unseen: [], ownOnly: false }

  const has = (commit, tip) => tip !== "" && git(["merge-base", "--is-ancestor", commit, tip]).status === 0
  const shared = [head, ...merging].map((tip) => git(["merge-base", tip, onto]))
  if (shared.some(({ status }) => status !== 0 && status !== 1)) return null
  const bases = shared.map(({ stdout }) => stdout.trim())
  const base = bases.reduce((newest, other) => other !== "" && !has(other, newest) ? other : newest)
  const start = base === "" ? [] : treeLines(spawnGit, top, base, apart)
  let unread = start === null
  // What each file became in the commits of `tip` that `from` doesn't have, newest first. `--sparse` keeps a merge that left the file as this branch had it.
  const logs = new Map()
  const changesIn = (from, tip) => {
    const range = from === "" ? tip : `${from}..${tip}`
    if (!logs.has(range)) {
      const log = git(["--literal-pathspecs", "log", ...flags, range, "--", ...apart])
      if (log.status !== 0) unread = true
      logs.set(range, versionsIn(log.stdout))
    }
    return logs.get(range)
  }
  const versions = changesIn(bases[0], head)
  if (unread) return null

  const pushed = apart.filter((file) => {
    const version = now(file)
    const madeSince = (at) => {
      const newer = new Set(git(["rev-list", `${at}..${head}`]).stdout.split("\n"))
      return versions(file).filter(({ commit }) => newer.has(commit))
    }
    // What the default branch's commits made of the file.
    const changedThere = (from, to) => changing(changesIn(from, to)(file))
    const among = (made) => ({ version }) => made.some((each) => each.version === version)
    // A deletion has no text to look for, so it counts as having stood before.
    const stoodBefore = (version, at) => {
      if (version === undefined) return true
      const before = git(["--literal-pathspecs", "log", "--full-history", "-m", "-1", "--format=%H", `--find-object=${version.split(/[ \t]/u)[1]}`, at, "--", file])
      return before.status !== 0 || before.stdout.trim() !== ""
    }
    // A version this branch made before it merged somebody's change to the file lacks that change, so it can't stand for this branch any more.
    // Merging back its own work that had landed brings in nothing it lacks. After that, text that had stood there before is an undo of that work.
    const current = ({ commit, version }) => {
      const fork = git(["merge-base", commit, base === "" ? onto : base]).stdout.trim()
      return fork === base || lineOf(treeLines(spawnGit, top, fork, [file]), file) === lineOf(start, file)
        || (changedThere(fork, base).every(among(versions(file).filter((each) => has(each.commit, commit)))) && !stoodBefore(version, base))
    }
    const { published, sent = [], offered, ours: sentFromHere = [] } = records.get(file)
    const holdsTheirs = (note) => changedThere(base, note.commit).filter((there) => !among(sentFromHere.filter((each) => each.branch === branch))(there)).slice(0, 1).every(among(versions(file)))
    // A note counts for the branch that made it, also after an amend or a rebase that kept a change to the file, and for a branch that grew from it.
    // After a reset, the branch may no longer hold the last thing others had pushed under that publication, and then the note says nothing about it.
    // One made during a merge counts only while that merge is under way or once it is finished: after an abort, the merged text is gone from here.
    const counts = (note) => note !== undefined && has(note.commit, onto) && note.merging.every((commit) => merging.includes(commit) || has(commit, head)) && (has(note.head, head)
      ? note.local || note.branch === branch
      : note.branch === branch && lineOf(held, file) !== lineOf(start, file) && holdsTheirs(note))
    // A cut-off save landed only if the commit it sent is there: the same text there may be somebody else's.
    const arrived = (note) => counts(note) && note.sent !== undefined && has(note.sent, onto) ? changesIn(note.commit, onto)(file).find((each) => each.version === note.version) : undefined
    const landed = sent.find(arrived)
    const note = landed === undefined ? published : { ...landed, commit: arrived(landed).commit }
    let took = { commit: base, version: lineOf(start, file), made: versions(file) }
    const own = counts(note) && !has(note.commit, base)
    if (own) took = { ...note, made: madeSince(note.head) }
    if (counts(offered) && !has(offered.commit, took.commit)) {
      const since = madeSince(offered.head)
      const taken = since.findIndex((made) => made.version === offered.version)
      if (taken !== -1) took = { ...offered, made: since.slice(0, taken) }
    }
    // This branch's own work can also land another way, as a squashed pull request does. The newest version that did is the one somebody may have undone.
    const floor = took
    const { made } = took
    const there = changesIn(took.commit, onto)(file)
    for (const mine of made) {
      const arrival = there.find((each) => each.version === mine.version)
      if (arrival === undefined && mine.version === took.version) break
      if (arrival === undefined || !current(mine)) continue
      took = arrival
      break
    }
    const ours = made.some((each) => each.version === version && current(each))
    // What a dropped commit landed there, and somebody has changed since, stays changed until the branch takes that in.
    const left = gone(file).length === 0 ? undefined : changesIn(floor.commit, onto)(file).find(among(gone(file)))
    if (left !== undefined && left.version !== version && !(ours && !stoodBefore(version, left.commit))) return true
    if (took.version === version) return false
    if (version === lineOf(held, file)) return own && !ours
    // A version from before `took` is somebody's undo.
    return !ours || stoodBefore(version, took.commit)
  })
  const ownOnly = pushed.length > 0 && pushed.every((file) => {
    const there = changing(changesIn(base, onto)(file))
    return there.length > 0 && there.every(({ commit }) => (records.get(file).ours ?? []).some((each) => each.branch === branch && each.commit === commit))
  })
  if (unread) return null
  writeRecords(gitDir, pushed.map((file) => [file, { ...records.get(file), offered: { version: now(file), commit: onto, head, branch, merging: [], local: true } }]))
  return { files: pushed, unseen: pushed.filter((file) => now(file) === lineOf(held, file)), ownOnly }
}

const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]]

/** The Git command that is under way in this checkout, if any: a file can't be committed on its own until it is finished. */
export const gitUnderWay = (gitDir) => OPERATIONS.find(([name]) => existsSync(path.join(gitDir, name)))?.[1]
