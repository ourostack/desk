// Would a save from a worktree publish over somebody else's push (#4345)? A worktree's branch often stays behind what Desk publishes from it, so
// neither HEAD nor matching text can say: a push can put an older version back. What decides is the newest commit on the default branch whose
// version of the file this branch took in: by history or a merge under way, by publishing it from here, by the steps of a refused save, or because
// a version this branch made landed there another way. While the default branch still has that version, nobody's push is in the way.
// A commit that a reset, an amend or a rebase dropped takes nothing in, but what it landed there may have been undone since (#4521).
// A reset, an amend or a rebase can drop that commit from the history. Then the save goes on only if every newer change there was published from here.
// A save that has every line of a version somebody undid there since is refused too, unless this branch took that undo in. All this is only looked at
// when HEAD's version differs from the default branch's, when this desk's newest note for the file does, or when a reflog names work left behind.

import { createHash } from "node:crypto"
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { detailsAndPath, treeLines } from "./cas-commit.js"

const FOLDER = "desk-published"
const REMEMBERED = 100
const recordPath = (gitDir, file) => path.join(gitDir, FOLDER, `${createHash("sha1").update(file).digest("hex")}.json`)

export const lineOf = (lines, file) => [lines].flat().find((line) => String(line).endsWith(`\t${file}`))

// A move deletes the old name even when the remote deleted it too. The ordinary save check would
// see agreement there and miss the resurrection at the new name. Keep the commit with each path so
// the answer can name an archive even if another push followed it.
export function movedMeanwhile(git, folders, base, onto) {
  const log = (...how) => git(["--literal-pathspecs", "log", ...how, "--no-show-signature", "--format=%H", "--name-status",
    "--no-renames", "--no-relative", "--ignore-submodules=none", "-z", `${base}..${onto}`, "--", ...folders])
  // Attribute removals to the default branch, not a side branch whose changes a merge discarded.
  // Still check the side history for an edit that was undone before it merged.
  const changes = new Map()
  for (const read of [log("--first-parent", "--diff-merges=first-parent"), log("--full-history", "--sparse", "--no-merges")]) {
    if (read.status !== 0) return null
    const parts = read.stdout.split("\0")
    let commit
    // With renames disabled each one-letter status is followed by exactly one literal path.
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].length === onto.length) commit = parts[i]
      else {
        const file = parts[++i]
        if (!changes.has(file)) changes.set(file, commit)
      }
    }
  }
  return changes
}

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

// The commits on the default branch that a note's save made there. An earlier Desk noted only the tip, which can be somebody else's push of the same
// text, so its notes name none: the save after an amend or a reset may then be refused, but nothing is lost.
const madeBy = (note) => note.made ?? []
const sentAs = (record, version) => (record.sent ?? []).filter((note) => note.version === version).flatMap(madeBy)

/** Remembers, before a push, that `commit`, with the `wanted` version of `files`, is about to go on top of `onto`. `merging` is what a merge under way brings into it. */
export function rememberSent({ gitDir, files, wanted, onto, commit, head, branch, merging }) {
  writeRecords(gitDir, files.map((file) => {
    const [record, version] = [recordOf(gitDir, file), lineOf(wanted, file)]
    const sent = (record.sent ?? []).filter((note) => note.version !== version)
    return [file, { ...record, sent: [{ version, commit: onto, made: [commit, ...sentAs(record, version)], head, branch, merging, local: false }, ...sent] }]
  }))
}

// When a commit was first made and by whom, which an amend and a rebase leave as it was. A script can make several in the same second, so a note
// also keeps which older commits had the save's stamp: `twins`.
const STAMP = "%H %at %ae"
const stampsIn = (log) => log.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)])

// An earlier Desk kept only the last one, not in a list.
const publishedIn = (record) => [record.published ?? []].flat()

/**
 * Remembers that `commit` on the default branch has the `wanted` version of `files`, published from here. The branch's own history can't be relied on
 * for that, even when it followed the publication, because an amend drops it: `local` is false when the commit on this branch failed, and then only `branch` tells whose version it is.
 * `made` are the commits this save made there: none when the default branch had that version already, which may be somebody else's push or an earlier try of this save.
 */
export function rememberPublished({ gitDir, top, files, wanted, commit, made, branch, merging, spawnGit }) {
  const read = (at) => treeLines(spawnGit, top, at, files)
  const last = spawnGit("git", ["-C", top, "log", "-20", `--format=${STAMP}`], { encoding: "utf8", windowsHide: true, timeout: 10_000 })
  const [landed, held] = [read(commit), read("HEAD")]
  if (last.status !== 0 || landed === null || held === null) return
  const [[head, stamp], ...older] = stampsIn(last.stdout)
  const twins = older.filter(([, other]) => other === stamp).map(([twin]) => twin)
  writeRecords(gitDir, files.filter((file) => lineOf(landed, file) === lineOf(wanted, file)).map((file) => {
    const [record, version] = [recordOf(gitDir, file), lineOf(wanted, file)]
    return [file, { published: [{ version, commit, made: [...made, ...sentAs(record, version)], head, stamp, twins, branch, merging, local: lineOf(held, file) === version }, ...publishedIn(record)].slice(0, REMEMBERED) }]
  }))
}

// The versions a `git log --format=%x01%H%x02 --raw -z` names for each file, each with its commit and the version it replaced. A deletion is undefined.
// With `-c`, a merge names the mode and the blob of every parent before its own.
function versionsIn(log) {
  const all = new Map()
  for (const part of log.split("\u0001").slice(1)) {
    const [commit, changes] = part.split("\u0002")
    const line = (mode, sha, file) => mode === "000000" ? undefined : `${mode} ${sha}\t${file}`
    for (const [, modeWas, mode, shaWas, sha, file] of changes.matchAll(/:(?:\d{6} )*(\d{6}) (\d{6}) (?:[0-9a-f]{40,} )*([0-9a-f]{40,}) ([0-9a-f]{40,}) [A-Z]+\0([^\0]+)/gu)) all.set(file, [...(all.get(file) ?? []), { commit, version: line(mode, sha, file), was: line(modeWas, shaWas, file) }])
  }
  return (file) => all.get(file) ?? []
}

// The reflog subjects of moves that keep what the branch had. After any other move, the commit it was on may have been left behind.
const FORWARD = /^(commit(?! \(amend\))|checkout:|branch: Created|clone:|desk:|cherry-pick|revert|(merge|pull)\b.*(Fast-forward|Merge made))/u

// The commits this branch, or HEAD in this worktree, moved away from by a reset, an amend or a rebase. Only the reflog is read, not the history.
function leftBehind(git, branch) {
  const tips = new Set()
  for (const ref of ["HEAD", `refs/heads/${branch}`]) {
    const reflog = git(["log", "--walk-reflogs", "--no-show-signature", "--format=%H %gs", ref, "--"])
    if (reflog.status !== 0) return null
    const moves = reflog.stdout.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)])
    for (let i = 0; i + 1 < moves.length; i += 1) if (moves[i][0] !== moves[i + 1][0] && !FORWARD.test(moves[i][1])) tips.add(moves[i + 1][0])
  }
  return [...tips]
}

// `--full-history` with `--sparse` keeps a merge that left the file as this branch had it.
const LOG = ["--literal-pathspecs", "log", "--topo-order", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--format=%x01%H%x02", "-z"]
const EVERY = ["--full-history", "--sparse", "-m"]

const timesMade = (made, version) => new Set(made.filter((each) => each.version === version).map(({ commit }) => commit)).size

/** The commits a merge under way in this checkout brings in. */
export function mergingIn(gitDir) {
  const file = path.join(gitDir, "MERGE_HEAD")
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

/**
 * The files among `files`, and those `onto` has below one of them, whose version there this branch never took in: publishing would drop somebody's
 * push. `merging` are the commits a merge under way here brings in, and `before` what was staged when the save began (`stagedEntries`).
 * `unseen` names those among them that HEAD already has in that version, so taking them in changes nothing there.
 * `ownOnly` says that nothing newer is there than what this worktree saved from this branch. Null when Git gave no answer.
 */
export function pushedMeanwhile({ git, spawnGit, top, gitDir, head, merging, branch, held, onto, previous, wanted, before, files, full }) {
  if (held === null) return null
  const below = previous.map((line) => detailsAndPath(line)[1]).filter((file) => !full.includes(file))
  const now = (file) => lineOf(previous, file)
  // What the commits left behind made of these files. None of it counts as taken in: it can only add a refusal.
  const tips = leftBehind(git, branch)
  if (tips === null) return null
  let dropped = ""
  // In parts, so a long reflog still fits on a command line.
  for (let i = 0; i < tips.length; i += 500) {
    const log = git([...LOG, "-c", "--ignore-missing", ...tips.slice(i, i + 500), "--not", head, ...merging, "--", ...files, ...below])
    if (log.status !== 0) return null
    dropped += log.stdout
  }
  const gone = versionsIn(dropped)
  const records = new Map()
  const apart = [...files, ...below].filter((file) => {
    if (now(file) === lineOf(wanted, file)) return false
    const record = recordOf(gitDir, file)
    if (gone(file).length === 0 && now(file) === lineOf(held, file) && record.sent === undefined && (publishedIn(record)[0] ?? { version: now(file) }).version === now(file)) return false
    records.set(file, record)
    return true
  })
  if (apart.length === 0) return { files: [], unseen: [], ownOnly: false }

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
  // What each file became in the commits of `tip` that `from` doesn't have, newest first.
  const logs = new Map()
  const changesIn = (from, tip, how = EVERY, paths = apart) => {
    const range = JSON.stringify([from, tip, how, paths])
    if (!logs.has(range)) {
      const log = git([...LOG, ...how, from === "" ? tip : `${from}..${tip}`, "--", ...paths])
      if (log.status !== 0) unread = true
      logs.set(range, versionsIn(log.stdout))
    }
    return logs.get(range)
  }
  const versions = changesIn(bases[0], head)
  if (unread) return null
  // Which of `commits` are in the history of `tip`, in two Git calls however many there are. Git may have dropped some that no branch has any more.
  const within = (tip, commits) => {
    const list = (args, lines) => {
      const { status, stdout } = spawnGit("git", ["-C", top, "rev-list", "--ignore-missing", ...args, "--stdin"], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024 * 1024, input: `${lines.join("\n")}\n` })
      if (status === 0) return new Set(stdout.split("\n"))
      unread = true
      return new Set()
    }
    if (commits.length === 0) return new Set()
    const [there, outside] = [list(["--no-walk"], commits), list([], [`^${tip}`, ...commits])]
    return new Set(commits.filter((commit) => there.has(commit) && !outside.has(commit)))
  }
  const notes = [...records.values()].flatMap((record) => [...publishedIn(record), ...(record.sent ?? []), ...(record.offered ? [record.offered] : [])])
  const here = within(head, notes.flatMap((note) => [note.head, ...note.merging]))
  const landed = within(onto, notes.map((note) => note.commit))
  const sentLanded = within(onto, notes.flatMap(madeBy))
  if (unread) return null
  let stamps
  // The lines of each version, without the blank ones, read in one Git call for all that are asked for together. A submodule has none.
  const texts = new Map([[undefined, undefined]])
  const read = (versions) => {
    const missing = [...new Set(versions)].filter((line) => !texts.has(line))
    if (missing.length === 0) return
    const { status, stdout } = spawnGit("git", ["-C", top, "cat-file", "--batch"], { encoding: "latin1", windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024 * 1024, input: missing.map((line) => `${line.split(/[ \t]/u)[1]}\n`).join("") })
    if (status !== 0) unread = true
    let at = 0
    for (const line of missing) {
      const end = unread ? -1 : stdout.indexOf("\n", at)
      const size = / blob (\d+)$/u.exec(stdout?.slice(at, end) ?? "")
      texts.set(line, size ? stdout.slice(end + 1, end + 1 + Number(size[1])).split(/\r?\n/u).filter((text) => text.trim() !== "") : undefined)
      at = end + 1 + (size ? Number(size[1]) + 1 : 0)
    }
  }
  // Whether `line`, a version of a file, has every line of `part`, another one, in the same order.
  const holds = (line, part) => {
    read([line, part])
    const [all, some] = [texts.get(line), texts.get(part)]
    if (all === undefined || some === undefined) return false
    let found = 0
    for (const text of all) if (text === some[found]) found += 1
    return found >= some.length
  }

  const pushed = apart.filter((file) => {
    const version = now(file)
    const madeSince = (at) => {
      const newer = new Set(git(["rev-list", `${at}..${head}`]).stdout.split("\n"))
      return versions(file).filter(({ commit }) => newer.has(commit))
    }
    // How the file came to be what it is on the default branch. Without `--full-history`, Git leaves out an edit that a merge dropped.
    const changedThere = (from, to) => changesIn(from, to, ["-c"], [file])(file)
    // A merge that left the file as it was there is no change to it, though its other side had an older version.
    const real = (changes) => changes.filter((each, i) => i + 1 === changes.length || each.version !== changes[i + 1].version)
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
    // A note says what this branch took in only while the commit it was made with is in this branch's history. One made during a merge counts only
    // while that merge is under way or once it is finished: after an abort, the merged text is gone from here.
    const counts = (note) => landed.has(note.commit) && here.has(note.head) && note.merging.every((commit) => merging.includes(commit) || here.has(commit)) && (note.local || note.branch === branch)
    // Matching text may be somebody else's push; only the exact commit sent proves that a cut-off save landed.
    const arrived = (note) => landed.has(note.commit) ? changesIn(note.commit, onto)(file).filter((each) => each.version === note.version && madeBy(note).includes(each.commit) && sentLanded.has(each.commit)).slice(0, 1).map(({ commit }) => ({ ...note, commit })) : []
    const publications = [...sent.flatMap(arrived), ...publishedIn(record)]
    const note = publications.find(counts)
    // The note of the save that published this commit, if it was made on this branch or on one it grew from. A reset, an amend or a rebase may have
    // replaced the save's own commit here. When that commit failed, only the branch's name tells.
    const fromHere = ({ commit }) => publications.find((each) => {
      if (!madeBy(each).includes(commit)) return false
      if (each.branch === branch) return true
      if (!each.local) return false
      stamps ??= stampsIn(git(["log", `--format=${STAMP}`, head, ...bases.filter(Boolean).map((shared) => `^${shared}`)]).stdout)
      return here.has(each.head) || stamps.some(([made, stamp]) => stamp === each.stamp && !each.twins.includes(made))
    })
    // The same whichever branch of this worktree it was: enough where the text itself shows that nothing is lost.
    const fromWorktree = ({ commit }) => publications.some((each) => madeBy(each).includes(commit))
    // Text this branch already had when it published something newer is an undo when it comes back.
    const putBack = (version, older) => {
      const last = older.map(fromHere).find(Boolean)
      return last !== undefined && stoodBefore(version, last.head)
    }
    let took = { commit: base, version: lineOf(start, file), made: versions(file) }
    const own = note !== undefined && !has(note.commit, base)
    if (own) took = { ...note, made: madeSince(note.head) }
    // The steps of a refusal were followed once this branch has one more commit with the version it offered than it had then.
    // One that was already there then, on another branch or before a reset, doesn't show that.
    if (offered && landed.has(offered.commit) && (offered.branch === branch || here.has(offered.head)) && !has(offered.commit, took.commit)) {
      const taken = versions(file).findIndex((made) => made.version === offered.version && !offered.old?.includes(made.commit))
      if (taken !== -1 && timesMade(versions(file), offered.version) > (offered.had ?? 0)) took = { ...offered, made: versions(file).slice(0, taken) }
    }
    // This branch's own work can also land another way, as a squashed pull request does. The newest version that did is the one somebody may have undone.
    const floor = took
    const { made } = took
    const there = changesIn(took.commit, onto)(file)
    for (const mine of made) {
      const arrival = there.find((each, i) => each.version === mine.version && (fromHere(each) || !putBack(each.version, there.slice(i + 1))))
      if (arrival === undefined && mine.version === took.version) break
      if (arrival === undefined || !current(mine)) continue
      took = arrival
      break
    }
    const ours = made.some((each) => each.version === version && current(each))
    const staged = before.filter((change) => change.path === file).map(({ entry }) => entry === "" ? undefined : `${entry}\t${file}`)
    if (staged.includes(version)) return false
    // What a dropped commit landed there, and somebody has changed since, stays changed until the branch takes that in.
    const left = gone(file).length === 0 ? undefined : changesIn(floor.commit, onto)(file).find(among(gone(file)))
    if (left !== undefined && left.version !== version && !(ours && !stoodBefore(version, left.commit))) {
      // A new commit can take the undo in; the older commit a reset reveals cannot.
      const tookUndo = made.some((mine) => mine.version === version && current(mine) && tips.every((tip) => {
        const { status } = git(["merge-base", "--is-ancestor", mine.commit, tip])
        if (status !== 0 && status !== 1) unread = true
        return status === 1
      }))
      if (!tookUndo) return true
    }
    const next = lineOf(wanted, file)
    // What is saved has every line of a version that somebody has undone since, and this branch has no later version of its own without them.
    const bringsBack = () => {
      const changes = real(there)
      const last = changes.findIndex((each) => !fromWorktree(each))
      const undone = last === -1 ? [] : changes.slice(last + 1).map((each) => each.version).filter((each) => each !== version)
      if (undone.length === 0) return false
      const since = made.findIndex((each) => each.version === version)
      const earlier = since === -1 ? [] : made.slice(since + 1).map((each) => each.version)
      read([version, next, ...undone, ...earlier])
      return undone.some((each) => holds(next, each) && !holds(version, each) && !earlier.some((had) => holds(had, each)))
    }
    if (bringsBack()) return true
    // Somebody's undo can bring back the very version this branch started from.
    if (took.version === version) return real(changesIn(took.commit, onto)(file)).findIndex(fromHere) > 0
    if (version === lineOf(held, file) && (!own || ours)) return false
    // Only this branch's own saves may lie between `took` and what is there now. Then nobody else's work can be lost, and what is left to tell is whether
    // this branch still has its own: a commit that changes the file, what was staged, or a file that still has every line. After a hard reset, none of them does.
    const kept = [...staged, next].some((line) => holds(line, version))
    const unbroken = (since) => since[0]?.version === version && since.every((each, i) => (kept ? fromWorktree(each) : fromHere(each)) && each.was === (i + 1 < since.length ? since[i + 1].version : took.version))
    if (!unbroken(changesIn(took.commit, onto)(file)) && !unbroken(changedThere(took.commit, onto))) return true
    return !kept && lineOf(held, file) === took.version
  })
  const ownOnly = pushed.length > 0 && pushed.every((file) => {
    const there = changesIn(base, onto, ["-c"], [file])(file)
    const notes = [...publishedIn(records.get(file)), ...(records.get(file).sent ?? [])]
    return there.length > 0 && there.every(({ commit }) => notes.some((each) => each.branch === branch && madeBy(each).includes(commit)))
  })
  if (unread) return null
  if (pushed.length > 0) {
    // Every commit that has the offered version already and isn't on the default branch, also those only a reflog still names.
    const old = versionsIn(git([...LOG, ...EVERY, "--all", "--reflog", "--not", onto, "--", ...pushed]).stdout)
    const oldOf = (file) => old(file).filter((each) => each.version === now(file)).map(({ commit }) => commit)
    writeRecords(gitDir, pushed.map((file) => [file, { ...records.get(file), offered: { version: now(file), commit: onto, head, branch, merging: [], had: timesMade(versions(file), now(file)), old: oldOf(file) } }]))
  }
  return { files: pushed, unseen: pushed.filter((file) => now(file) === lineOf(held, file)), ownOnly }
}

const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"]]

/** The Git command that is under way in this checkout, if any: a file can't be committed on its own until it is finished. */
export const gitUnderWay = (gitDir) => OPERATIONS.find(([name]) => existsSync(path.join(gitDir, name)))?.[1]
