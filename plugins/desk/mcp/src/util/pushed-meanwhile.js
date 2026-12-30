// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is the newest commit on the default branch whose
// version of the file this branch took in: by history or a merge under way, by publishing it from here, by the steps of a refused save, or because
// a version this branch made landed there another way. While the default branch still has that version, nobody's push is in the way.

import { createHash } from "node:crypto"
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
// Only a save after an amend or a reset reads `mine`, and forgetting an older one can only refuse that save.
const REMEMBERED = 500
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

// Three notes for each file, in this worktree only: `published`, what Desk last published from here, `sent`, what it has tried to publish since, which
// may have landed without an answer, and `offered`, what a refused save said to take in. `mine` lists what Desk sent from here, newest first: each
// version, its branch, the default branch's commit it went on top of (`onto`) and the version it replaced there (`over`). An amend or a reset can drop
// one from the branch's history.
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

/** Remembers, before a push, that the `wanted` version of `files` is about to go on top of `onto`, whose files are `previous`. `merging` is what a merge under way brings into it. */
export function rememberSent({ gitDir, files, wanted, previous, onto, head, branch, merging }) {
  writeRecords(gitDir, files.map((file) => {
    const [record, version] = [recordOf(gitDir, file), lineOf(wanted, file)]
    const sent = (record.sent ?? []).filter((note) => note.version !== version)
    const mine = [{ version, branch, onto, over: lineOf(previous, file) }, ...(record.mine ?? [])].slice(0, REMEMBERED)
    return [file, { ...record, mine, sent: [{ version, commit: onto, head, branch, merging, local: false }, ...sent] }]
  }))
}

// Whether `branch` is where `note` was made or carries on from it. A branch made at that commit keeps it in its reflog, also after an amend.
const carriesOn = (git, note, branch) => note.branch === branch
  || (note.local && git(["rev-list", "--walk-reflogs", `refs/heads/${branch}`]).stdout.split("\n").includes(note.head))

/**
 * Remembers that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own history can't be relied on
 * for that, even when it followed the publication, because an amend drops it: `local` is false when the commit on this branch failed, and then only `branch` tells whose version it is.
 * `from` names the branches that `branch` carried on from.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, branch, merging, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const git = (args) => ({ stdout: spawnGit("git", ["-C", top, ...args], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).stdout ?? "" })
  const [head, landed, held] = [git(["rev-parse", "--verify", "HEAD"]).stdout.trim(), read(commit), read("HEAD")]
  if (!head || landed === null || held === null) return
  writeRecords(gitDir, files.filter((file) => lineOf(landed, file) === lineOf(wanted, file)).map((file) => {
    const version = lineOf(wanted, file)
    const { mine, published: last } = recordOf(gitDir, file)
    const from = last !== undefined && carriesOn(git, last, branch) ? [last.branch, ...(last.from ?? [])].filter((each) => each !== branch) : []
    return [file, { mine, published: { version, commit, head, branch, from, merging, local: lineOf(held, file) === version } }]
  }))
}

// The versions a `git log -m --format=%x01%H %P%x02 --raw -z` names for each file, each with its commit and that commit's parents. A deletion is undefined.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commits, changes] = part.split("\u0002")
    const [commit, ...parents] = commits.trim().split(" ")
    for (const [, mode, sha, file] of changes.matchAll(/:\d+ (\d+) \S+ (\S+) [A-Z]\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, parents, version: mode === "000000" ? undefined : `${mode} ${sha}\t${file}` }])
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
    if (now(file) === lineOf(held, file) && record.sent === undefined && (record.published ?? { version: now(file) }).version === now(file)) return false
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
  let unread = start === null
  // What each file became in the commits of `tip` that `from` doesn't have, newest first. `--sparse` keeps a merge that left the file as this branch had it.
  const logs = new Map()
  const changesIn = (from, tip) => {
    const range = from === "" ? tip : `${from}..${tip}`
    if (!logs.has(range)) {
      const log = git(["--literal-pathspecs", "log", "--topo-order", "--full-history", "--sparse", "-m", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H %P%x02", "-z", range, "--", ...apart])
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
    // What those commits made of the file. A merge that has it as one of its parents did changed nothing.
    const changesOf = (all) => all.filter(({ commit, parents }) => parents.length < 2 || all.filter((each) => each.commit === commit).length === parents.length)
    const changedThere = (from, to) => changesOf(changesIn(from, to)(file))
    const among = (made) => ({ version }) => made.some((each) => each.version === version)
    const stoodBefore = (version, at) => {
      const which = version === undefined ? "--diff-filter=D" : `--find-object=${version.split(/[ \t]/u)[1]}`
      const before = git(["--literal-pathspecs", "log", "--full-history", "-m", "-1", "--format=%H", which, at, "--", file])
      return before.status !== 0 || before.stdout.trim() !== ""
    }
    // A version this branch made before it merged somebody's change to the file lacks that change, so it can't stand for this branch any more.
    // Merging back its own work that had landed brings in nothing it lacks. After that, text that had stood there before is an undo of that work.
    const current = ({ commit, version }) => {
      const fork = git(["merge-base", commit, base === "" ? onto : base]).stdout.trim()
      return fork === base || lineOf(treeLines(spawnGit, top, fork, [file]), file) === lineOf(start, file)
        || (changedThere(fork, base).every(among(versions(file).filter((each) => has(each.commit, commit)))) && !stoodBefore(version, base))
    }
    const { published, sent = [], offered, mine: sentFromHere = [] } = records.get(file)
    // Does this branch still hold the last thing somebody else had put on the default branch by `note.commit`? Goes back through what stood there:
    // from each save this branch published to the version it replaced, until a version comes that none of them made.
    const holdsTheirs = (note) => {
      const there = changesIn(base, note.commit)(file)
      const published = ({ onto: parent, version: sentVersion }) => there.some(({ parents, version: landed }) => landed === sentVersion && parents.length === 1 && parents[0] === parent)
      const saves = sentFromHere.filter((each) => (each.branch === note.branch || note.from?.includes(each.branch)) && published(each))
      let stood = note.version
      let next = 0
      while (next < saves.length && saves[next].version === stood) stood = saves[next++].over
      if (next === saves.length && stood === lineOf(start, file)) return true
      // The same text can also be this branch's own, from before. Then it took theirs in only if it has that text again after the save theirs replaced,
      // or, once an amend dropped that save, more often than it published it.
      const own = changesOf(versions(file)).map((each) => each.version)
      const replaced = next < saves.length ? own.indexOf(saves[next].version) : -1
      if (replaced !== -1) return own.slice(0, replaced).includes(stood)
      return own.filter((each) => each === stood).length > saves.slice(next).filter((each) => each.version === stood).length
    }
    // A reset can put the branch back at `start` and still leave the note's text in the file: everything the note changed since `start` is in what is saved now.
    const keepsText = (note) => {
      const textOf = (line) => line === undefined ? [] : git(["cat-file", "blob", line.split(/[ \t]/u)[1]]).stdout.split("\n").filter(Boolean)
      const [before, then, saved] = [lineOf(start, file), note.version, lineOf(wanted, file)].map(textOf)
      return then.every((line) => before.includes(line) || saved.some((each) => each.includes(line))) && before.every((line) => then.includes(line) || !saved.includes(line))
    }
    // A note counts for the branch that made it, also after an amend, a rebase or a reset that kept a change to the file, and for a branch that grew from it.
    // After a reset, the branch may no longer hold the last thing others had pushed under that publication, and then the note says nothing about it.
    // One made during a merge counts only while that merge is under way or once it is finished: after an abort, the merged text is gone from here.
    const counts = (note) => note !== undefined && has(note.commit, onto) && note.merging.every((commit) => merging.includes(commit) || has(commit, head)) && (has(note.head, head)
      ? note.local || note.branch === branch
      : carriesOn(git, note, branch) && (lineOf(held, file) !== lineOf(start, file) || keepsText(note)) && holdsTheirs(note))
    const arrived = (note) => has(note.commit, onto) ? changesIn(note.commit, onto)(file).filter((each) => each.version === note.version).slice(0, 1).map(({ commit }) => ({ ...note, commit })) : []
    const note = sent.flatMap(arrived).find(counts) ?? published
    let took = { commit: base, version: lineOf(start, file), made: versions(file) }
    const own = counts(note) && !has(note.commit, base)
    if (own) took = { ...note, made: madeSince(note.head) }
    if (counts(offered) && !has(offered.commit, took.commit)) {
      const since = madeSince(offered.head)
      const taken = since.findIndex((made) => made.version === offered.version)
      if (taken !== -1) took = { ...offered, made: since.slice(0, taken) }
    }
    // This branch's own work can also land another way, as a squashed pull request does. The newest version that did is the one somebody may have undone.
    const { made } = took
    const there = changesIn(took.commit, onto)(file)
    for (const mine of made) {
      const arrival = there.find((each) => each.version === mine.version)
      if (arrival === undefined && mine.version === took.version) break
      if (arrival === undefined || !current(mine)) continue
      took = arrival
      break
    }
    if (took.version === version) return false
    const ours = made.some((each) => each.version === version && current(each))
    if (version === lineOf(held, file)) return own && !ours
    // A version from before `took` is somebody's undo. A deletion has no text to tell whose it is, so it counts as one.
    return !ours || version === undefined || stoodBefore(version, took.commit)
  })
  if (unread) return null
  writeRecords(gitDir, pushed.map((file) => [file, { ...records.get(file), offered: { version: now(file), commit: onto, head, branch, merging: [], local: true } }]))
  return { files: pushed, unseen: pushed.filter((file) => now(file) === lineOf(held, file)) }
}

const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]]

/** The Git command that is under way in this checkout, if any: a file can't be committed on its own until it is finished. */
export const gitUnderWay = (gitDir) => OPERATIONS.find(([name]) => existsSync(path.join(gitDir, name)))?.[1]
