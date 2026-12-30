// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is the newest commit on the default branch whose
// version of the file this branch took in: by history or a merge under way, by publishing it from here, by the steps of a refused save, or because
// a version this branch made landed there another way. While the default branch still has that version, nobody's push is in the way.

import { createHash } from "node:crypto"
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
// Forgetting an older note can only refuse a save after a reset to before it.
const REMEMBERED = 100
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

// Three notes for each file, in this worktree only: `published`, what Desk published from here, newest first, `sent`, what it has tried to publish
// since, which may have landed without an answer, and `offered`, what a refused save said to take in.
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

/** Remembers, before a push, that the `wanted` version of `files` is about to go on top of `onto`. `merging` is what a merge under way brings into it. */
export function rememberSent({ gitDir, files, wanted, onto, head, branch, merging }) {
  writeRecords(gitDir, files.map((file) => {
    const [record, version] = [recordOf(gitDir, file), lineOf(wanted, file)]
    const sent = (record.sent ?? []).filter((note) => note.version !== version)
    return [file, { ...record, sent: [{ version, commit: onto, head, branch, merging, local: false }, ...sent] }]
  }))
}

// An earlier Desk kept only the last one, not in a list.
const publishedIn = (record) => [record.published ?? []].flat()

/**
 * Remembers that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own history can't be relied on
 * for that, even when it followed the publication, because an amend drops it: `local` is false when the commit on this branch failed, and then only `branch` tells whose version it is.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, branch, merging, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const head = spawnGit("git", ["-C", top, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).stdout?.trim()
  const [landed, held] = [read(commit), read("HEAD")]
  if (!head || landed === null || held === null) return
  writeRecords(gitDir, files.filter((file) => lineOf(landed, file) === lineOf(wanted, file)).map((file) => {
    const version = lineOf(wanted, file)
    return [file, { published: [{ version, commit, head, branch, merging, local: lineOf(held, file) === version }, ...publishedIn(recordOf(gitDir, file))].slice(0, REMEMBERED) }]
  }))
}

// What HEAD's reflog says replaced one commit with another, newest first: `from` became `to`. `kept` says an amend or a finished rebase did it, which
// carries the work over. A reset may have dropped it. Resets in a row act as one, so `to` lists each place they went to from there, and `next` is the
// commit made right after the last.
function replacedIn(log) {
  const lines = log.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)])
  const before = (i) => lines[i + 1]?.[0]
  return lines.flatMap(([to, how], i) => {
    if (how.startsWith("commit (amend)")) return [{ to: [to], from: before(i), kept: true }]
    if (how.startsWith("reset:")) {
      const last = lines.slice(0, i).findLastIndex(([, other]) => !other.startsWith("reset:"))
      return [{ to: [...new Set(lines.slice(last + 1, i + 1).map(([at]) => at))], from: before(i), kept: false, next: lines[last]?.[1].startsWith("commit") ? lines[last][0] : to }]
    }
    if (/^(?:rebase|pull)\b.*\(finish\)/u.test(how)) return [{ to: [to], from: before(lines.findIndex(([, start], at) => at > i && start.includes("(start)"))), kept: true }]
    return []
  }).filter(({ from }) => from !== undefined).slice(0, REMEMBERED)
}

// The versions a `git log --format=%x01%H%x02 --raw -z` names for each file, each with its commit. A deletion is undefined. With `-c`, a merge names
// the mode and the blob of every parent before its own.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commit, changes] = part.split("\u0002")
    for (const [, mode, sha, file] of changes.matchAll(/:(?:\d{6} )+(\d{6}) (?:[0-9a-f]{40,} )+([0-9a-f]{40,}) [A-Z]+\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, version: mode === "000000" ? undefined : `${mode} ${sha}\t${file}` }])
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
 * push. `merging` are the commits a merge under way here brings in, and `before` what was staged when the save began (`stagedEntries`). `unseen` names those among them that HEAD already has in that version, so taking them in changes nothing there. Null when Git gave no answer.
 */
export function pushedMeanwhile({ git, spawnGit, top, gitDir, head, merging, branch, held, onto, previous, wanted, before, files, full }) {
  if (held === null) return null
  const below = previous.map((line) => detailsAndPath(line)[1]).filter((file) => !full.includes(file))
  const now = (file) => lineOf(previous, file)
  const records = new Map()
  const apart = [...files, ...below].filter((file) => {
    if (now(file) === lineOf(wanted, file)) return false
    const record = recordOf(gitDir, file)
    if (now(file) === lineOf(held, file) && record.sent === undefined && (publishedIn(record)[0] ?? { version: now(file) }).version === now(file)) return false
    records.set(file, record)
    return true
  })
  if (apart.length === 0) return { files: [], unseen: [] }

  const known = new Map()
  const has = (commit, tip) => {
    const pair = `${commit} ${tip}`
    if (!known.has(pair)) known.set(pair, tip !== "" && git(["merge-base", "--is-ancestor", commit, tip]).status === 0)
    return known.get(pair)
  }
  const shared = [head, ...merging].map((tip) => git(["merge-base", tip, onto]))
  if (shared.some(({ status }) => status !== 0 && status !== 1)) return null
  const bases = shared.map(({ stdout }) => stdout.trim())
  const base = bases.reduce((newest, other) => other !== "" && !has(other, newest) ? other : newest)
  const start = base === "" ? [] : treeLines(spawnGit, top, base, apart)
  let unread = start === null
  // What each file became in the commits of `tip` that `from` doesn't have, newest first. `--sparse` keeps a merge that left the file as this branch had it.
  const logs = new Map()
  const changesIn = (from, tip, how = ["--full-history", "--sparse", "-m"], paths = apart) => {
    const range = JSON.stringify([from, tip, how, paths])
    if (!logs.has(range)) {
      const log = git(["--literal-pathspecs", "log", "--topo-order", ...how, "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H%x02", "-z", from === "" ? tip : `${from}..${tip}`, "--", ...paths])
      if (log.status !== 0) unread = true
      logs.set(range, versionsIn(log.stdout))
    }
    return logs.get(range)
  }
  const versions = changesIn(bases[0], head)
  if (unread) return null
  let replaced

  const pushed = apart.filter((file) => {
    const version = now(file)
    const madeSince = (at) => {
      const newer = new Set(git(["rev-list", `${at}..${head}`]).stdout.split("\n"))
      return versions(file).filter(({ commit }) => newer.has(commit))
    }
    // How the file came to be what it is at `to`. With `-c`, Git leaves out an edit that a merge dropped, because it never became part of that.
    const changedThere = (from, to) => changesIn(from, to, ["-c"], [file])(file)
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
    const record = records.get(file)
    const { sent = [], offered } = record
    const at = (commit) => lineOf(treeLines(spawnGit, top, commit, [file]), file)
    const linesIn = (line) => line === undefined ? [] : git(["cat-file", "blob", line.split(/[ \t]/u)[1]]).stdout.split("\n").filter(Boolean)
    const staged = before.filter((change) => change.path === file).map(({ entry }) => entry === "" ? undefined : `${entry}\t${file}`)
    // Does one of `texts` still have everything that changed between the versions `older` and `newer`?
    const keeps = (older, newer, texts) => {
      if (older === newer || texts.includes(newer)) return true
      const [was, became] = [linesIn(older), linesIn(newer)]
      const [added, removed] = [became.filter((line) => !was.includes(line)), was.filter((line) => !became.includes(line))]
      return added.length + removed.length > 0 && texts.map(linesIn).some((text) => added.every((line) => text.includes(line)) && !removed.some((line) => text.includes(line)))
    }
    // The commits whose work this branch still has though its history may not: those an amend or a rebase replaced, and those a reset left while
    // their text stayed, staged, in what is saved now or in a commit made since. A reset that dropped the text dropped what they had taken in.
    let carried
    const carries = (commit) => {
      if (carried === undefined) {
        carried = [head]
        replaced ??= replacedIn(git(["log", "--walk-reflogs", "--format=%H %gs", "HEAD"]).stdout)
        for (const { to, from, kept, next } of replaced) {
          const stays = (there) => carried.some((tip) => has(there, tip)) && (kept || keeps(at(there), at(from), [...staged, lineOf(wanted, file), at(next), ...madeSince(there).map((made) => made.version)]))
          if (to.some(stays)) carried.push(from)
        }
      }
      return carried.some((tip) => has(commit, tip))
    }
    // A note counts for the branch that made it and for one that grew from it, for as long as the branch has the work the note was made with. An amend
    // or a rebase that put the file back as it was dropped it. A note made during a merge counts only while that merge is under way or once it is
    // finished: after an abort, the merged text is gone from here.
    const counts = (note) => note !== undefined && has(note.commit, onto) && note.merging.every((commit) => merging.includes(commit) || has(commit, head)) && (note.local || note.branch === branch)
      && (has(note.head, head) || (carries(note.head) && (lineOf(held, file) !== lineOf(start, file) || keeps(lineOf(start, file), note.version, [...staged, lineOf(wanted, file)]))))
    const arrived = (note) => has(note.commit, onto) ? changesIn(note.commit, onto)(file).filter((each) => each.version === note.version).slice(0, 1).map(({ commit }) => ({ ...note, commit })) : []
    const note = [...sent.flatMap(arrived), ...publishedIn(record)].find(counts)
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
