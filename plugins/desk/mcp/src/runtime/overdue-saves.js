// How old the oldest save is that still has a change only on this machine (#3551).
//
// A commit with no match on the remote is not proof of a missing change: text replaced before it could be pushed never
// lands, and nothing is lost. So the push worker compares content. A save counts when the checkout still has a change
// from it that the remote lacks. The worker keeps the answer in a file of its own, because comparing takes Git several
// reads and the tools that show the age answer in milliseconds.
//
// The functions that need Git are generators: they yield Git's arguments and are given its output, or `null` when it
// failed. The worker and write tools run those reads at once, and desk_status awaits them.

import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { updateFileSync } from "../util/update-file.js"
import { readUpstreamRefs } from "./fast-refs.js"
import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"
import { runner } from "./deliver.js"

const OVERDUE_MS = 30 * 60_000
const COMPARE_TIMEOUT_MS = 60_000
// Windows refuses a command line over 32,767 characters.
const ARGS_PER_CALL_CHARS = 8000
/** For a tool's reads: an object a partial clone lacks is not fetched, so the answer is "unknown" instead of a network call. */
export const NO_NETWORK = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" }
const PATCH = ["-U0", "--inter-hunk-context=0", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"]
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u
// A rule or a blank line is everywhere, so it can't show which save is missing.
const TELLING = /[\p{L}\p{N}]/u

// `-U0` patches, per file: how often each line was added and removed, and whether anything but lines changed (a binary
// file, a mode, an empty file). Added and removed are kept apart: the same words added under one heading and removed
// under another are two changes. Hunks are read by their counts, so a line that looks like a header is still a line.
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
    } else if (row.startsWith("diff --git ")) files.set(row, file = { "+": new Map(), "-": new Map(), other: false })
    else if (/^(?:old mode|new file mode|deleted file mode|Binary files) /u.test(row)) file.other = true
    else {
      const hunk = HUNK.exec(row)
      if (hunk === null) continue
      let left = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1)
      while (left > 0) {
        i += 1
        const sign = rows[i]?.[0]
        if (sign === "\\") continue
        if (sign !== "+" && sign !== "-") return null
        left -= 1
        const line = rows[i].slice(1)
        if (TELLING.test(line)) file[sign].set(line, (file[sign].get(line) ?? 0) + 1)
      }
    }
  }
  return files
}

function batched(values) {
  const batches = []
  let size = Infinity
  for (const value of values) {
    size += value.length + 3
    if (size > ARGS_PER_CALL_CHARS) {
      batches.push([])
      size = value.length + 3
    }
    batches.at(-1).push(value)
  }
  return batches
}

/**
 * The saves in `commits` (undelivered, oldest first) with a change that `head` still has and `upstream` lacks, as
 * `{ id, at }`, oldest first. `null` when Git can't answer.
 */
export function* missingSaves({ commits, head, upstream }) {
  const paths = new Set()
  for (const ids of batched(commits)) {
    const names = yield ["log", "--no-walk=unsorted", "--format=", "--name-only", "--no-renames", "--no-relative", "-z", ...ids, "--"]
    if (names === null) return null
    for (const name of names.split("\0")) if (name) paths.add(`:(top,literal)${name}`)
  }
  const missing = new Map()
  for (const batch of batched(paths)) {
    const diff = yield ["diff", ...PATCH, upstream, head, "--", ...batch]
    const files = diff === null ? null : readPatches(diff)
    if (files === null) return null
    for (const [name, file] of files) missing.set(name, file)
  }
  if (missing.size === 0) return []
  const saves = []
  for (const ids of batched(commits)) {
    const patches = yield ["log", "--no-walk=unsorted", "--format=%x00%H %at", "-p", ...PATCH, ...ids, "--"]
    const read = patches === null ? null : readPatches(patches, (heading, files) => {
      const [id, at] = heading.split(" ")
      saves.push({ id, at: Number(at) * 1000, files })
    })
    if (read === null) return null
  }
  if (saves.length !== commits.length || saves.some(({ at }) => !(at > 0))) return null
  // Newest first: when the same line was saved twice and one copy landed, the later copy is the one still waiting.
  const waiting = saves.reverse().filter(({ files }) => {
    let found = false
    for (const [name, saved] of files) {
      const left = missing.get(name)
      if (left === undefined) continue
      for (const sign of ["+", "-"]) {
        for (const [line, count] of saved[sign]) {
          const wanted = left[sign].get(line) ?? 0
          if (wanted === 0) continue
          found = true
          left[sign].set(line, Math.max(0, wanted - count))
        }
      }
      if (saved.other && left.other) {
        found = true
        left.other = false
      }
    }
    return found
  })
  return waiting.map(({ id, at }) => ({ id, at })).sort((a, b) => a.at - b.at)
}

/** Runs a generator's Git reads one after another. `git` takes the arguments and answers `{ status, stdout }`. */
export function runReads(steps, git) {
  let step = steps.next()
  while (!step.done) {
    const { status, stdout } = git(step.value)
    step = steps.next(status === 0 ? stdout : null)
  }
  return step.value
}

/** `runReads` for a `git` that answers later. */
export async function awaitReads(steps, git) {
  let step = steps.next()
  while (!step.done) {
    const { status, stdout } = await git(step.value)
    step = steps.next(status === 0 ? stdout : null)
  }
  return step.value
}

const recordPath = ({ root, env }) => path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.oldest-save.json`)

function parsed(text) {
  try {
    const value = JSON.parse(text)
    return Number.isFinite(value?.read_at) && Array.isArray(value.waiting) ? value : null
  } catch {
    return null
  }
}

/**
 * Compares and records the answer for the tools to show. `commits` is what the worker just listed, `null` when it could
 * not; `head` is the tip it read before listing, so a save made meanwhile still counts as not compared; `branch` is the
 * branch both belong to. Never throws: a comparison that fails is recorded as unknown, never as nothing waiting.
 */
export function recordWaitingSaves({ root, env, spawnGit = spawnSync, commits, head, branch, upstream, now = Date.now() }) {
  try {
    const run = runner(spawnGit, root)
    const git = (args) => run(args, COMPARE_TIMEOUT_MS)
    const target = git(["rev-parse", upstream ?? "@{u}"]).stdout.trim()
    const waiting = commits === null || target === "" ? null : runReads(missingSaves({ commits, head, upstream: target }), git)
    const record = { read_at: now, branch, head, upstream: target, waiting: waiting ?? [], ...(waiting === null ? { unknown: true } : {}) }
    const file = recordPath({ root, env })
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    // Several workers can compare at once. The one that started last saw the most.
    updateFileSync(file, (text) => ((parsed(text)?.read_at ?? 0) > record.read_at ? text : `${JSON.stringify(record)}\n`), { newestWins: true })
  } catch { /* the push matters more than its age */ }
}

/**
 * What a reply says about the oldest unpublished save: `{ saved_at, age_minutes }` once it is over 30 minutes old,
 * `{ unknown: true }` when a save that old was never compared, or `null`. It asks Git only when a recorded age may be
 * out of date because the remote has moved, or when saves over 30 minutes old may have been missed.
 */
export function* overdueSave({ root, env, now = Date.now() }) {
  const refs = readUpstreamRefs(root)
  // No remote branch to compare with, or nothing here that it lacks.
  if (refs === null || refs.head === refs.target) return null
  let text = null
  try {
    text = readFileSync(recordPath({ root, env }), "utf8")
  } catch { /* no comparison yet */ }
  const last = parsed(text)
  const record = last?.branch === refs.branch ? last : null
  // A branch that publishes through its own pull request has no push worker to compare for it.
  if (record === null && refs.merge !== `refs/heads/${refs.branch}`) return null
  const overdue = (at) => now - at > OVERDUE_MS
  const compared = record !== null && record.unknown !== true
  let waiting = compared ? record.waiting : []
  if (record?.upstream !== refs.target && waiting.some(({ at }) => overdue(at))) {
    // Some may have landed since. Newer saves are compared too, or a line one of them repeats would be put down to an older save.
    const unmerged = ["log", "--reverse", "--no-merges", "--format=%H", refs.head, "--not", refs.target]
    const all = yield [...unmerged, "--"]
    const newer = all === null ? null : (yield [...unmerged, record.head, "--"])
    if (all === null || newer === null) return { unknown: true }
    const wanted = new Set([...waiting.map(({ id }) => id), ...newer.split("\n")])
    waiting = yield* missingSaves({ commits: all.split("\n").filter((id) => id !== "" && wanted.has(id)), head: refs.head, upstream: refs.target })
    if (waiting === null) return { unknown: true }
    if (!waiting.some(({ at }) => overdue(at))) return null
  }
  const oldest = waiting[0]
  if (oldest && overdue(oldest.at)) return { saved_at: new Date(oldest.at).toISOString(), age_minutes: Math.floor((now - oldest.at) / 60_000) }
  if (compared && (record.head === refs.head || !overdue(record.read_at))) return null
  const dates = yield ["log", "--no-merges", "--format=%at", refs.head, "--not", refs.target, ...(compared ? [record.head] : []), "--"]
  return dates === null || dates.split("\n").some((date) => date !== "" && overdue(Number(date) * 1000)) ? { unknown: true } : null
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
    : `The oldest save still only on this machine is ${ageWords(overdue.age_minutes)} old (saved ${overdue.saved_at.slice(0, 16)}Z), so nobody elsewhere can see that change yet.`
}
