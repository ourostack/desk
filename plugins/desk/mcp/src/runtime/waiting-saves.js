// Saves and log entries that are written but not committed, usually because a busy machine cut Git off (#3731). One of them stops the
// whole checkout from catching up as soon as the remote changes the same file, so the push worker tries each again until it lands,
// and desk_status names the ones still waiting. A save is finished from Desk's own record of it (`util/capture-record.js`): exactly the
// change the call meant to commit, file by file, and only while the file on disk is still what was captured: nobody watches this commit, so text that was
// taken back after the save failed must never go out.

import { spawnSync } from "node:child_process"
import { existsSync, lstatSync } from "node:fs"
import * as path from "node:path"

import { grownLogs, isLog } from "../util/log-growth.js"
import { settleCapture, waitingCaptures } from "../util/capture-record.js"
import { headOf, indexEntries } from "../util/git-stage.js"
import { resolveDeskStateDir } from "./last-start.js"
import { waitingLogs } from "./append-lane.js"
import { checkoutOf, readLogRecords } from "./log-entries.js"

// How long the worker gives one Git call, and one whole commit. A commit that takes under a second on an idle machine is some fifteen Git calls.
const SLOW_GIT_MS = 60_000
export const SLOW_COMMIT_MS = 300_000
// The worker commits an entry within a minute when nothing is wrong, so a younger one is not named.
const LOG_DUE_MS = 60_000
const STATUS_GIT_MS = 3000

/** `spawnGit` with at least a minute for every call. `real` says it is still the real Git. */
export function patientGit(spawnGit) {
  const patient = (command, args, options) => spawnGit(command, args, { ...options, windowsHide: true, timeout: Math.max(options.timeout, SLOW_GIT_MS) })
  patient.real = spawnGit.real ?? spawnGit
  return patient
}

const recordsFor = (root, env) => waitingCaptures({ stateDir: resolveDeskStateDir({ env }), deskRoot: root })

/** Whether a save on this desk still waits for its commit, from Desk's records alone. */
export function hasWaitingSaves({ root, env = process.env }) {
  return recordsFor(root, env).length > 0
}

/**
 * The part of a recorded change that still waits: `{ root, paths, expected }` with only the files where Git has exactly what Desk staged and HEAD
 * does not, or a log that starts with it. A file that was committed, saved again, moved or unstaged since is not in it. `unsafe` are the logs among them
 * that gained text since and can't be committed as they are now. Null when Git cannot say.
 */
function stillWaiting(record, spawnGit) {
  // The folder goes when its card is archived.
  let folder = record.root
  while (!existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder)
  const under = path.relative(folder, record.root).split(path.sep).join("/")
  const paths = record.paths.map((file) => path.posix.join(under, file))
  const diff = spawnGit("git", ["--no-optional-locks", "--literal-pathspecs", "-C", folder, "diff-index", "--cached", "--raw", "--no-abbrev", "--no-renames", "--relative", "-z", "HEAD", "--", ...paths], { windowsHide: true, encoding: "utf8", timeout: STATUS_GIT_MS, maxBuffer: 64 * 1024 * 1024 })
  if (diff.error || diff.status !== 0) return null
  const captured = new Map(record.expected.map((line) => [line.slice(line.indexOf("\t") + 1), line]))
  // An entry Desk added to a staged log leaves the save's own text in it, still waiting.
  const grown = diff.stdout === "" || folder !== record.root ? [] : grownLogs(record, spawnGit)
  if (grown === null) return null
  const kept = new Set(grown.map((log) => log.staged))
  const found = [...diff.stdout.matchAll(/:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) \w\0([^\0]+)\0/gu)]
    .map(([, mode, sha, file]) => ({ staged: `${mode} ${sha}`, file: path.posix.relative(under, file) }))
    // A captured deletion has no entry, and Git lists it with mode 000000.
    .filter(({ staged, file }) => (captured.has(file) ? captured.get(file) === `${staged}\t${file}` || kept.has(`${staged}\t${file}`) : staged.startsWith("000000 ")))
    .map(({ file }) => file)
  return { root: record.root, paths: found, expected: found.filter((file) => captured.has(file)).map((file) => captured.get(file)), unsafe: grown.filter((log) => log.head === undefined).map((log) => log.file) }
}

/**
 * `left` without its deletions, unless every file the same save wrote is about to be committed or was: HEAD and the index then hold the save's
 * version of it, or one that came after the save. The two may be one move, and publishing only the deletion would take the text off the branch
 * altogether. So where the save put a deleted file's text over another file, a later version proves nothing: another machine may have written it without that text.
 */
function withoutHalfMoves(record, left, spawnGit) {
  const nameIn = (line) => line.slice(line.indexOf("\t") + 1)
  const shaIn = (line) => line.slice(0, line.indexOf("\t")).split(" ").at(-1)
  const saved = new Map(record.expected.map((line) => [nameIn(line), line]))
  const elsewhere = [...saved.keys()].filter((file) => !left.paths.includes(file))
  const kept = left.paths.filter((file) => saved.has(file))
  const deleted = left.paths.filter((file) => !saved.has(file))
  if (elsewhere.length === 0 || deleted.length === 0) return left
  const asked = (files, ...args) => {
    const answer = spawnGit("git", ["--no-optional-locks", "--literal-pathspecs", "-C", record.root, ...args, "--", ...files], { windowsHide: true, encoding: "utf8", timeout: STATUS_GIT_MS, maxBuffer: 64 * 1024 * 1024 })
    return answer.error || answer.status !== 0 ? null : answer.stdout.split("\0").filter(Boolean)
  }
  const now = asked(elsewhere, "ls-tree", "-r", "-z", "HEAD")
  const before = asked([...elsewhere, ...deleted], "ls-tree", "-r", "-z", record.before)
  const staged = asked(elsewhere, "diff-index", "--cached", "--name-only", "-z", "HEAD")
  const hasLanded = (line) => {
    const mine = saved.get(nameIn(line))
    if (mine === line.replace(" blob ", " ")) return true
    const movedOver = before.some((old) => nameIn(old) === nameIn(line)) && before.some((old) => deleted.includes(nameIn(old)) && shaIn(old) === shaIn(mine))
    return !movedOver && !before.includes(line)
  }
  const landed = now?.length === elsewhere.length && before !== null && staged?.length === 0 && now.every(hasLanded)
  return landed ? left : { ...left, paths: kept }
}

function settle(record, env) {
  try {
    settleCapture({ stateDir: resolveDeskStateDir({ env }), record })
  } catch {
    // The next look finds nothing waiting in it and tries again. A state folder that can't be written must not stop the push.
  }
}

function exactEntry(entries, line) {
  return line !== "" && entries?.length === 1 && entries[0].stage === "0" && `${entries[0].mode} ${entries[0].sha}\t${entries[0].path}` === line
}

function treeEntry(record, spawnGit) {
  const relative = record.expected[0].slice(record.expected[0].indexOf("\t") + 1)
  const tree = spawnGit("git", ["--no-optional-locks", "--literal-pathspecs", "-C", record.root, "ls-tree", "-z", "HEAD", "--", relative], { windowsHide: true, encoding: "utf8", timeout: STATUS_GIT_MS })
  if (tree.error || tree.status !== 0) return null
  const [entry] = String(tree.stdout).split("\0").filter(Boolean)
  if (entry === undefined) return ""
  const [meta, file] = entry.split("\t")
  const [mode, type, sha] = meta.split(" ")
  return type === "blob" && file === relative ? `${mode} ${sha}\t${file}` : null
}

function diskEntry(record, spawnGit) {
  const relative = record.paths[0]
  const file = path.join(record.root, relative)
  let stat
  try {
    stat = lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!stat?.isFile()) return null
  const prefix = record.expected[0].slice(record.expected[0].indexOf("\t") + 1)
  const hashed = spawnGit("git", ["--no-optional-locks", "-C", record.root, "hash-object", `--path=${prefix}`, "--", relative], { windowsHide: true, encoding: "utf8", timeout: STATUS_GIT_MS })
  if (hashed.error || hashed.status !== 0) return null
  const mode = (stat.mode & 0o111) !== 0 ? "100755" : "100644"
  return `${mode} ${String(hashed.stdout).trim()}\t${prefix}`
}

/** A pre-write receipt may stage only the exact card bytes it recorded, never a later edit. */
function checkPreparedCard(record, spawnGit) {
  const expected = record.expected[0]
  const prior = record.prior[0]
  const head = headOf(record.root, spawnGit)
  if (head === null) return "held"
  const inHead = treeEntry(record, spawnGit)
  if (inHead === null) return "held"
  if (inHead === expected) return "settled"

  const index = indexEntries(record.root, record.paths, spawnGit)
  if (index === null) return "held"
  const disk = diskEntry(record, spawnGit)
  if (disk === null) return "held"
  if (inHead === prior && disk === prior && exactEntry(index, prior)) return "settled"
  return disk === expected && (exactEntry(index, expected) || exactEntry(index, prior)) ? "ready" : "held"
}

/** Commits what every recorded save still waits for, if it is on disk as it was captured. True when one is worth trying again soon: it can still be committed, or Git could not say. */
export async function finishWaitingSaves({ root, env, spawnGit, only = null }) {
  const records = recordsFor(root, env).filter((record) => only === null || record.root === only.root && only.paths.some((file) => record.paths.includes(file)))
  if (records.length === 0) return false
  const { finishCommit } = await import("../util/finish-commit.js")
  const tried = (record) => {
    let waiting
    if (record.prepared === true) {
      const prepared = checkPreparedCard(record, spawnGit)
      if (prepared === "settled") {
        settle(record, env)
        return false
      }
      if (prepared !== "ready") return true
      waiting = record
    }
    // Before a repository's first commit there is no HEAD to compare with, and nothing that could have been deleted.
    waiting ??= stillWaiting(record, spawnGit) ?? (record.before === "" ? record : null)
    if (waiting === null) return true
    const { unsafe = [] } = waiting
    const all = waiting.paths.filter(isLog)
    const finishWithout = (logs) => {
      const paths = waiting.paths.filter((file) => !logs.includes(file))
      const expected = waiting.expected.filter((line) => !logs.includes(line.slice(line.indexOf("\t") + 1)))
      const left = withoutHalfMoves(record, { root: waiting.root, paths, expected }, spawnGit)
      const finish = (commit) => finishCommit({ ...record, ...left, commit, recorded: true, asOnDisk: true, spawnGit, env })
      const answer = left.paths.length === 0 ? { state: "committed" } : finish(true)
      if (["committed", "finished"].includes(answer.state)) {
        if (left.paths.length === waiting.paths.length) settle(record, env)
        return false
      }
      // A hook that said no is asked again only when the worker next looks at the waiting saves.
      if (answer.refused || !existsSync(record.root)) return false
      // `held` covers both a Git call cut off before the branch moved and files somebody else has changed since. Only the first still reads as ready.
      const { state } = finish(false)
      if (state === "ready") return true
      // A log that can't go now, or not surely, for example because it has a later draft on disk, doesn't keep the save's other files waiting.
      const others = logs.length < all.length && finishWithout(all)
      return others || state === "unknown"
    }
    return finishWithout(unsafe)
  }
  let again = false
  for (const record of records) {
    try {
      again = tried(record) || again
    } catch {
      // One save that can't be looked at stops neither the others nor the push. It stays named by desk_status.
      again = true
    }
  }
  return again
}

/** The files Desk wrote and has not committed, as `[{ path, since }]`, oldest first and relative to the desk. Asks Git only when a record says something may wait, for at most `budgetMs` in all: a save it could not be asked about counts as waiting. Never throws. */
export function savesStillWaiting({ root, env, spawnGit = spawnSync, now = Date.now(), budgetMs = Infinity }) {
  const started = performance.now()
  const quick = (command, args, options) => {
    const left = Math.min(STATUS_GIT_MS, Math.floor(budgetMs - (performance.now() - started)))
    // To `spawnSync` a timeout of 0 is no timeout at all. The answer has an `error`, as a Git cut off has: without one it reads as Git's own.
    return left < 1 ? { status: null, stdout: "", error: { code: "ETIMEDOUT" } } : spawnGit(command, args, { ...options, windowsHide: true, timeout: left })
  }
  try {
    const found = recordsFor(root, env)
      .flatMap((record) => (stillWaiting(record, quick) ?? record).paths.map((file) => ({ file: path.join(record.root, file), at: Date.parse(record.created) })))
    const checkout = checkoutOf(root)
    const due = checkout === null ? [] : readLogRecords(checkout).filter((record) => now - record.at > LOG_DUE_MS)
    const logs = due.length === 0 ? [] : waitingLogs(root, quick, { entriesOnly: true })
    found.push(...due.filter((record) => logs.includes(record.path)).map((record) => ({ file: path.join(checkout.top, record.path), at: record.at })))
    const since = new Map()
    for (const { file, at } of found.sort((a, b) => a.at - b.at)) if (!since.has(file)) since.set(file, at)
    return [...since].map(([file, at]) => ({ path: path.relative(root, file).split(path.sep).join("/"), since: new Date(at).toISOString() }))
  } catch {
    // Only a report: a folder that cannot be read has its own status line.
    return []
  }
}
