// How old the oldest save is that still has a change only on this machine (#3551).
//
// A commit with no match on the remote is not proof of a missing change: text replaced before it could be pushed never
// lands, and nothing is lost. So the push worker compares content. A save counts when the checkout still has a change
// from it that the remote lacks. The worker keeps the answer in a file of its own, because comparing takes Git several
// reads and the tools that show the age answer in milliseconds.

import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { updateFileSync } from "../util/update-file.js"
import { readUpstreamRefs } from "./fast-refs.js"
import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"
import { runner } from "./deliver.js"

export const OVERDUE_MS = 30 * 60_000
const COMPARE_TIMEOUT_MS = 60_000
// Windows refuses a command line over 32,767 characters.
const PATHS_PER_CALL_CHARS = 8000
const PATCH = ["-U0", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"]
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u
// A rule or a blank line is everywhere, so it can't show which save is missing.
const TELLING = /[\p{L}\p{N}]/u

function change(files, name) {
  if (!files.has(name)) files.set(name, { lines: new Map(), other: false })
  return files.get(name)
}

// `-U0` patches, per file: how many more times the new side has each line, and whether anything but lines changed (a
// binary file, a mode, an empty file). Hunks are read by their counts, so a line that looks like a header is still a line.
// `null` when a patch is cut short.
function readPatches(text, onCommit) {
  let files = new Map()
  let file = null
  const rows = text.split("\n")
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row.startsWith("\0")) {
      files = new Map()
      onCommit?.(row.slice(1), files)
    } else if (row.startsWith("diff --git ")) file = change(files, row)
    else if (/^(?:old mode|new file mode|deleted file mode|Binary files) /u.test(row)) file.other = true
    else {
      const hunk = HUNK.exec(row)
      if (hunk === null) continue
      let left = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1)
      while (left > 0) {
        i += 1
        if (i >= rows.length) return null
        const sign = rows[i][0]
        if (sign === "\\") continue
        left -= 1
        const line = rows[i].slice(1)
        if (TELLING.test(line)) file.lines.set(line, (file.lines.get(line) ?? 0) + (sign === "+" ? 1 : -1))
      }
    }
  }
  return files
}

function gitReader(root, spawnGit) {
  const git = runner(spawnGit, root)
  return (args, input) => {
    const result = git(args, COMPARE_TIMEOUT_MS, {}, input)
    return result.status !== 0 || result.error || result.signal ? null : result.stdout
  }
}

function pathBatches(paths) {
  const batches = []
  let size = Infinity
  for (const file of paths) {
    size += file.length + 3
    if (size > PATHS_PER_CALL_CHARS) {
      batches.push([])
      size = file.length + 3
    }
    batches.at(-1).push(file)
  }
  return batches
}

/**
 * When the oldest of `commits` (undelivered, oldest first) was saved whose change `head` still has and `upstream` lacks,
 * in milliseconds; `null` when none has one, `undefined` when Git can't answer.
 */
export function oldestMissingSave({ root, spawnGit = spawnSync, commits, head, upstream }) {
  if (commits.length === 0) return null
  const read = gitReader(root, spawnGit)
  const input = `${commits.join("\n")}\n`
  const log = (args) => read(["log", "--no-walk=unsorted", "--stdin", ...args], input)
  const names = log(["--format=", "--name-only", "--no-renames", "-z"])
  if (names === null) return undefined
  const missing = new Map()
  for (const batch of pathBatches(new Set(names.split("\0").filter(Boolean)))) {
    const diff = read(["--literal-pathspecs", "diff", ...PATCH, upstream, head, "--", ...batch])
    const files = diff === null ? null : readPatches(diff)
    if (files === null) return undefined
    for (const [name, file] of files) missing.set(name, file)
  }
  if (missing.size === 0) return null
  const saves = []
  const patches = log(["--format=%x00%at", "-p", ...PATCH])
  if (patches === null || readPatches(patches, (at, files) => saves.push({ at: Number(at) * 1000, files })) === null) return undefined
  if (saves.length !== commits.length || saves.some(({ at }) => !(at > 0))) return undefined
  let oldest = null
  // Newest first: when the same line was saved twice and one copy landed, the later copy is the one still waiting.
  for (const { at, files } of saves.reverse()) {
    let waiting = false
    for (const [name, saved] of files) {
      const left = missing.get(name)
      if (left === undefined) continue
      for (const [line, count] of saved.lines) {
        const wanted = left.lines.get(line) ?? 0
        if (count * wanted <= 0) continue
        waiting = true
        left.lines.set(line, wanted - Math.sign(wanted) * Math.min(Math.abs(wanted), Math.abs(count)))
      }
      if (saved.other && left.other) {
        waiting = true
        left.other = false
      }
    }
    if (waiting) oldest = Math.min(oldest ?? at, at)
  }
  return oldest
}

const recordPath = ({ root, env }) => path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.oldest-save.json`)

function parsed(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === "object" && Number.isFinite(value.read_at) ? value : null
  } catch {
    return null
  }
}

/**
 * Compares and records the answer for the tools to show. `commits` is what the worker just listed, `null` when it could
 * not; `head` is the tip it read before listing, so a save made meanwhile still counts as not compared.
 * Never throws: a comparison that fails is recorded as unknown, never as nothing waiting.
 */
export function recordOldestSave({ root, env, spawnGit = spawnSync, commits, head, upstream, now = Date.now() }) {
  const record = { read_at: now, head, at: null }
  try {
    const at = commits === null ? undefined : oldestMissingSave({ root, spawnGit, commits, head, upstream: upstream ?? readUpstreamRefs(root)?.tracking ?? "@{u}" })
    if (at === undefined) record.unknown = true
    else record.at = at
    const file = recordPath({ root, env })
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    // Several workers can compare at once. The one that started last saw the most.
    updateFileSync(file, (text) => ((parsed(text)?.read_at ?? 0) > record.read_at ? text : `${JSON.stringify(record)}\n`), { newestWins: true })
  } catch { /* the push matters more than its age */ }
}

/**
 * What the record says, and the one Git read (`ask`, or `null`) that it still needs. The read is only for saves the
 * worker has not compared, and only when some could already be overdue, so a tool call normally runs no Git for this.
 */
export function overdueQuestion({ root, env, now = Date.now() }) {
  const refs = readUpstreamRefs(root)
  // No remote branch to compare with, or nothing here that it lacks.
  if (refs === null || refs.head === refs.target) return { at: null, ask: null }
  let text = null
  try {
    text = readFileSync(recordPath({ root, env }), "utf8")
  } catch { /* no comparison yet */ }
  const record = parsed(text)
  // A branch that publishes through its own pull request has no push worker to compare for it.
  if (record === null && refs.merge !== `refs/heads/${refs.branch}`) return { at: null, ask: null }
  const compared = record !== null && record.unknown !== true
  const covered = compared && (record.head === refs.head || now - record.read_at <= OVERDUE_MS)
  return {
    at: compared && Number.isFinite(record.at) ? record.at : null,
    ask: covered ? null : ["log", "--no-merges", "--format=%at", refs.head, "--not", refs.target, ...(compared ? [record.head] : [])],
  }
}

/** The reply fields for `question`: `null` when nothing is overdue. `stdout` is the answer to `ask`, `null` when Git failed. */
export function overdueAnswer({ at, ask }, stdout, now = Date.now()) {
  if (at !== null && now - at > OVERDUE_MS) {
    const minutes = Math.floor((now - at) / 60_000)
    return { saved_at: new Date(at).toISOString(), age_minutes: minutes }
  }
  if (ask === null) return null
  if (stdout !== null && !stdout.split("\n").some((line) => line !== "" && now - Number(line) * 1000 > OVERDUE_MS)) return null
  return { unknown: true }
}

function ageWords(minutes) {
  if (minutes < 120) return `${minutes} minutes`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`
}

/** One sentence for a reply or a status note. */
export function overdueWords(overdue) {
  return overdue.unknown
    ? "Desk hasn't been able to check whether every save on this machine older than 30 minutes reached the remote, so don't call them pushed."
    : `The oldest save still only on this machine is ${ageWords(overdue.age_minutes)} old (saved ${overdue.saved_at.slice(0, 16)}Z), so nobody elsewhere can see that change yet. Desk keeps trying to publish it; keep working.`
}
