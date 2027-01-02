// Which text in a task's `log.md` Desk wrote and has not committed yet (#3644).
//
// Git says that a log changed, not who changed it, so a worker that commits every changed log publishes other writers' drafts. Desk
// therefore records each entry in the checkout's own Git folder just before it appends it, and the commit (`runtime/append-lane.js`)
// takes HEAD's log plus the recorded entries still in the file. Everything else in the file stays where it is, uncommitted.
// The record sits in the Git folder because the commit needs that folder to be writable anyway, whatever state folder a process has.

import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, promises as fs, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { ensurePlace, logEntryId } from "../desk/record-place.js"
import { detailsAndPath } from "../util/cas-commit.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { textMadeFrom } from "../util/newer-text.js"
import { rewriteForMove } from "../util/archive-links.js"
import { archiveWrites } from "../util/capture-record.js"
import { fastLookup } from "./fast-refs.js"
import { resolveDeskStateDir } from "./last-start.js"
import { updateFileSync } from "../util/update-file.js"

const FOLDER = "desk-log-entries"
const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_OUTPUT = 64 * 1024 * 1024
// A record is written just before its entry is, so one this young may still be waiting for its text to reach the file.
const SETTLED_MS = 60_000
// An entry somebody took out of the file before its commit is not put back. Its record goes after this long.
const FORGET_MS = 24 * 60 * 60_000

/** Git at `root`, with bytes kept as they are (`latin1`), so a log is never re-encoded. Its answer's stdout, or null when it did not succeed. */
export function logGit(root, spawnGit) {
  return (args, input) => {
    const result = fastLookup(root, args, spawnGit) ?? spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "latin1", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT, input })
    return !result.error && result.status === 0 ? result.stdout : null
  }
}

// The nearest folder at or above `dir` (a real path) that holds a `.git` entry, which is the checkout its files belong to, or null.
function repositoryAt(dir) {
  let at = dir
  while (!existsSync(path.join(at, ".git"))) {
    if (path.dirname(at) === at) return null
    at = path.dirname(at)
  }
  return at
}

/** `{ top, dir }`: the top folder of the checkout `root` is in (`root` itself as it was given, when it is the top) and that checkout's Git folder. Null outside Git. */
export function checkoutOf(root) {
  const real = realpathSync.native(root)
  const top = repositoryAt(real)
  if (top === null) return null
  const link = path.join(top, ".git")
  // A linked worktree's or submodule's `.git` is a file that names its Git folder.
  const dir = statSync(link).isDirectory() ? link : path.resolve(top, readFileSync(link, "utf8").replace(/^gitdir: /u, "").trim())
  return { top: top === real ? root : top, dir }
}

/**
 * Where `rel` (relative to `root`) really is in the checkout, from its top and with `/`, once links in its folder are followed. Null when that is in
 * no checkout or another one, such as a repository inside the desk: its logs are not the desk's to commit.
 */
function placeInCheckout({ top }, root, rel) {
  const folder = realpathSync.native(path.dirname(path.join(root, rel)))
  const real = realpathSync.native(top)
  return repositoryAt(folder) === real ? path.relative(real, path.join(folder, path.basename(rel))).split(path.sep).join("/") : null
}

// Whether a recorded log is still where it was recorded: no folder above it has become a link or a repository of its own.
function stillInPlace({ top }, file) {
  let at = top
  return file.split("/").slice(0, -1).every((name) => {
    at = path.join(at, name)
    return lstatSync(at, { throwIfNoEntry: false })?.isDirectory() === true && !existsSync(path.join(at, ".git"))
  })
}

/**
 * Where an archived task's log was before the move, or null when `file` is no archived log or its old folder is still on disk. Until an archive
 * that stopped is finished, commits hold the log only there, and an entry added since belongs after that text (#4143).
 */
export function archivedFrom(top, file) {
  const [, track, task] = /^(.+)\/_archive\/([^/]+\/log\.md)$/u.exec(file) ?? []
  return track !== undefined && !existsSync(path.join(top, track, path.dirname(task))) ? `${track}/${task}` : null
}

/** The name of a ref that keeps something in this checkout about the unfinished archive of the folder `source`, a Git path. "base" is the commit it began at. */
export const archiveRef = (source, name) => `refs/worktree/desk-archive-took/${createHash("sha1").update(source).digest("hex")}/${name}`

/** The default branch as last fetched, when this checkout is on another branch and publishes there. Null when it commits to its own branch. */
function publishesTo(top, spawnGit) {
  const target = defaultBranchForPublication(top, spawnGit)
  return target === null ? null : `refs/remotes/origin/${target}`
}

/**
 * The versions of a log its text here can have come from, as a checkout would write them, or "" for one that isn't there: HEAD's, and on a
 * branch that publishes to the default branch also the version of that branch it was made from and the newest one. `sure` throws when Git could not read one, instead of taking it for one that isn't there.
 */
function knownVersions(top, file, spawnGit, { sure = false } = {}) {
  const onto = publishesTo(top, spawnGit)
  const commits = onto === null ? ["HEAD"] : ["HEAD", textMadeFrom({ top, file, onto, spawnGit }), onto]
  const read = (commit, at) => textIn(top, commit, at, spawnGit, { sure })
  const before = archivedFrom(top, file)
  return commits.map((commit) => read(commit, file) ?? (before === null ? null : read(commit, before)))
}

// The text of `file` in `commit`, or in Git's index when `commit` is "", as a checkout would write it. Null when it isn't there.
function textIn(top, commit, file, spawnGit, { sure }) {
  return logGit(top, spawnGit)(["cat-file", "--filters", `${commit}:${file}`]) ?? (sure ? missingFrom(top, commit, file, spawnGit) : null)
}

// Thrown when Git gave no answer. It has no text, because `otherTextState` turns it into null and nobody reads it.
class Unanswered extends Error {}

// Null when `commit` has no `file`. Throws when Git doesn't say so: the text it holds could then not be read.
function missingFrom(top, commit, file, spawnGit) {
  const found = spawnGit("git", ["-C", top, "rev-parse", "--verify", "--quiet", `${commit}:${file}`], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  if (found.status !== 1) throw new Unanswered()
  return null
}

const utf8Paths = (listed) => listed.split("\0").filter(Boolean).map((file) => Buffer.from(file, "latin1").toString("utf8"))
const fold = (file) => file.normalize("NFC").toLowerCase()

function samePlace(top, a, b) {
  try {
    return realpathSync.native(path.join(top, a)) === realpathSync.native(path.join(top, b))
  } catch {
    return false
  }
}

/**
 * How Git spells each of `paths`, as a function, or null when Git cannot list its files. A file system that ignores case, or how an accent is encoded, finds one file under
 * several spellings, and Git would commit each as a file of its own.
 */
function gitSpelling(top, paths, spawnGit) {
  const git = logGit(top, spawnGit)
  // Nearly every log is already in the index under this name, so a large desk is listed whole only for the others.
  const exact = git(["--literal-pathspecs", "ls-files", "-z", "--", ...paths])
  const known = new Set(utf8Paths(exact ?? ""))
  if (paths.every((file) => known.has(file))) return (file) => file
  const tracked = git(["ls-files", "-z"])
  if (tracked === null) return null
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"])
  if (untracked === null) return null
  // HEAD still has a file whose removal is only staged. An unborn branch has none.
  const files = utf8Paths(tracked).concat(utf8Paths(git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]) ?? ""), utf8Paths(untracked))
  const spellings = new Map()
  for (const file of files) {
    for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
      const part = file.slice(0, end)
      if (!spellings.has(fold(part))) spellings.set(fold(part), part)
    }
  }
  return (file) => {
    if (known.has(file)) return file
    // The longest part Git knows under another spelling: the log itself, or a folder above a new one.
    for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
      const part = file.slice(0, end)
      const hit = spellings.get(fold(part))
      if (hit !== undefined && (hit === part || samePlace(top, hit, part))) return `${hit}${file.slice(end)}`
    }
    return file
  }
}

/** The checkout's records with each `path` as Git spells it, or null when Git cannot list its files. */
function spelledRecords(checkout, spawnGit) {
  const records = readLogRecords(checkout)
  if (records.length === 0) return records
  const spell = gitSpelling(checkout.top, records.map((record) => record.path), spawnGit)
  return spell === null ? null : records.map((record) => ({ ...record, path: spell(record.path) }))
}

/** The first lines of a new task log. */
export const logHeader = (track, slug) => `# Log: ${track}/${slug}\n\nAppend-only record for this task, oldest first: rulings, decisions and where the evidence is. Write entries with task_update's \`log\`.\n`

const queued = new AsyncLocalStorage()

/** Track only the records this call created, never a later entry at the same path. */
export const withQueuedLogs = (ids, run) => queued.run(ids, run)

/**
 * Records `texts`, about to be appended to `rel` (relative to `root`, with `/`), as Desk's own. `place`, `{ name, text }`, is the file beside the log that says which chat wrote the entry, and `occurrence` which copy of that text it is.
 * Returns `finished`, which says whether Desk has finished with that record (right after a commit, that the commit holds the texts and their place), and `takeBack`, which removes it. Null when it could not be recorded. A log in another repository needs no record.
 */
export function recordLogEntry(root, rel, texts, { place, occurrence } = {}) {
  try {
    const checkout = checkoutOf(root)
    const log = placeInCheckout(checkout, root, rel)
    const folder = path.join(checkout.dir, FOLDER)
    const name = path.join(folder, `${Date.now()}-${randomBytes(8).toString("hex")}`)
    const record = { finished: () => !existsSync(`${name}.json`), takeBack: () => rmSync(`${name}.json`, { force: true }), placed: () => markLogPlaceWritten(`${name}.json`) }
    if (log === null) return record
    mkdirSync(folder, { recursive: true })
    // An identical entry can be withdrawn and replaced within one minute. Timestamps alone cannot identify its writer.
    const offset = lstatSync(path.join(checkout.top, log), { throwIfNoEntry: false })?.size ?? 0
    writeFileSync(`${name}.new`, JSON.stringify({ path: log, at: Date.now(), offset, texts, place, occurrence }))
    renameSync(`${name}.new`, `${name}.json`)
    queued.getStore()?.add(path.basename(`${name}.json`))
    return record
  } catch {
    return null
  }
}

// Entries this process wrote that have no record, by checkout. They only tell whose text a log holds: the worker never commits them.
const unrecorded = new Map()

/** Remembers `texts`, about to be appended to `rel` without a record, as Desk's own for `otherTextState`, for as long as this process runs. */
export function rememberLogEntry(root, rel, texts) {
  try {
    const checkout = checkoutOf(root)
    const log = placeInCheckout(checkout, root, rel)
    if (log === null) return
    unrecorded.set(checkout.dir, [...(unrecorded.get(checkout.dir) ?? []), { path: log, texts: texts.map(asBytes) }])
  } catch {
    // Outside Git nothing asks whose text it is.
  }
}

const asBytes = (text) => Buffer.from(text, "utf8").toString("latin1")

function parseRecord(file, data) {
  const { path: log, at, offset, texts, place, occurrence, placeWritten } = JSON.parse(data)
  return { file, path: log, at, offset, texts: texts.map(asBytes), place, occurrence, placeWritten }
}

/** Remember a successful place write, so a later deletion is not mistaken for a writer killed before that write. */
export function markLogPlaceWritten(file) {
  updateFileSync(file, current => {
    if (current === null) return null
    const record = JSON.parse(current)
    return record.placeWritten ? null : JSON.stringify({ ...record, placeWritten: true })
  }, { newestWins: true })
}

/**
 * The records in this checkout: `[{ file, path, at, offset, texts, place, occurrence }]`, `texts` as `logGit` reads bytes.
 * The publisher can skip records it cannot read. A refresh that attributes copies to writers requires a complete listing.
 */
export function readLogRecords({ dir }, { strict = false } = {}) {
  const folder = path.join(dir, FOLDER)
  let names
  try {
    names = readdirSync(folder)
  } catch (error) {
    if (strict) throw error
    return []
  }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const file = path.join(folder, name)
    try {
      return [parseRecord(file, readFileSync(file, "utf8"))]
    } catch (error) {
      if (strict) throw error
      // Another process finished with it between the listing and the read.
      return []
    }
  })
}

/** The files of the records for the log at `rel` (relative to `root`). A record names its log as this function finds it, before Git's spelling is applied. */
export function recordsOf(checkout, root, rel) {
  const log = placeInCheckout(checkout, root, rel)
  return new Set(readLogRecords(checkout).filter((record) => record.path === log).map((record) => record.file))
}

// Git may store or check out a log with other line endings than Desk wrote.
const lf = (text) => text.replaceAll("\r\n", "\n")

/** The log on disk as `logGit` reads bytes, or null when there is no plain file there. */
function logOnDisk(top, rel) {
  const file = path.join(top, rel)
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "latin1") : null
}

// Only the optional reply check has a work limit. The publisher still reads every entry, whatever its size.
export const LOG_CHECK_BYTES = 4 * 1024 * 1024

const versionOf = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
export const logVersion = file => versionOf(lstatSync(file, { bigint: true }))

async function readForNotice(file, limit, signal) {
  signal?.throwIfAborted()
  const info = await fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error
    return null
  })
  if (!info?.isFile()) return null
  if (info.size > limit) return undefined
  const handle = await fs.open(file, "r")
  try {
    const opened = await handle.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) return undefined
    signal?.throwIfAborted()
    const buffer = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return bytesRead === info.size ? buffer.subarray(0, bytesRead) : undefined
  } finally {
    await handle.close()
  }
}

// A replacement can leave every byte and timestamp of the log unchanged. When the queue changes,
// check whether another receipt names this log. Keep only names for one small queue, never entry text.
const QUEUE_CHECK_LIMIT = 32
let lastQueue
async function queueSnapshot(folder, version, signal) {
  if (lastQueue?.folder === folder && lastQueue.version === version) return lastQueue
  const paths = new Map()
  let remaining = 64 * 1024, count = 0
  try {
    for await (const { name } of await fs.opendir(folder)) {
      if (++count > QUEUE_CHECK_LIMIT) break
      if (!name.endsWith(".json")) continue
      const bytes = await readForNotice(path.join(folder, name), remaining, signal)
      if (!bytes) return { version }
      remaining -= bytes.length
      paths.set(name, fold(JSON.parse(bytes.toString("utf8")).path))
    }
  } catch {
    // Share a failed inspection across this reply's holds only. Access may recover without a directory change.
    return { version }
  }
  lastQueue = { folder, version, paths: count > QUEUE_CHECK_LIMIT ? null : paths }
  return lastQueue
}

async function possibleReplacement(queue, hold, receipts, signal) {
  if (!hold.queueVersion) return false
  const { folder } = queue
  const version = versionOf(await fs.lstat(folder, { bigint: true }))
  if (version === hold.queueVersion) return false
  queue.snapshot ??= await queueSnapshot(folder, version, signal)
  const { paths } = queue.snapshot
  if (!paths || versionOf(await fs.lstat(folder, { bigint: true })) !== queue.snapshot.version) return true
  const file = fold(hold.gitPath)
  return [...paths].some(([name, log]) => log === file && !receipts.has(name))
}

/** Only receipts named by the notice can identify a writer. Never settle a record on the reply path. */
export async function heldLogEntries(root, holds, signal) {
  const checkout = checkoutOf(root)
  if (!checkout) return []
  const top = realpathSync.native(checkout.top)
  const desk = realpathSync.native(root)
  const queue = { folder: path.join(checkout.dir, FOLDER) }
  const held = []
  for (const hold of holds) {
    signal?.throwIfAborted()
    try {
      const file = path.resolve(top, hold.gitPath)
      if (path.relative(desk, file).split(path.sep).join("/") !== hold.path || !stillInPlace(checkout, hold.gitPath)) continue
      const candidates = []
      const places = []
      let budget = LOG_CHECK_BYTES
      const receipts = new Set(hold.ids)
      if (hold.headerId) receipts.add(hold.headerId)
      // An entry that is already committed holds the log back too while its place can't go out.
      const known = new Set([...receipts, ...hold.placeIds ?? []])
      for (const id of known) {
        const receipt = path.join(checkout.dir, FOLDER, id)
        const bytes = await readForNotice(receipt, budget, signal)
        if (bytes === null) continue
        if (!bytes) { budget = 0; break }
        budget -= bytes.length
        const record = parseRecord(receipt, bytes.toString("utf8"))
        if (record.path !== hold.gitPath && !samePlace(top, record.path, hold.gitPath)) continue
        if (record.place) places.push({ id, made: record.place, texts: record.texts })
        for (const [index, text] of record.texts.entries()) {
          const copy = hold.copies?.[`${id}:${index}`]
          if (text && (hold.ids.includes(id) || (id === hold.headerId && HEADER.test(lf(text))))) candidates.push({ id, text, copy })
        }
      }
      if (budget && !candidates.length && !places.length) continue
      // Bound the matching work as well as the read: each recorded entry can cost one pass over the log.
      const bytes = budget ? await readForNotice(file, budget / Math.max(1, candidates.length), signal) : undefined
      if (bytes === null) continue
      if (!bytes) {
        held.push({ ...hold, unavailable: true, limited: true })
        continue
      }
      signal?.throwIfAborted()
      const disk = bytes.toString("latin1")
      const normalized = lf(disk)
      const entries = candidates.filter(entry => normalized.includes(lf(entry.text)))
      // The generated header counts when comparing staged text, but never identifies a waiting writer on its own.
      const ids = entries.filter(entry => !HEADER.test(lf(entry.text))).map(entry => entry.id)
      // An entry somebody took out of the log again needs no place. Its heading can change without that.
      const written = places.filter(({ texts }) => normalized.includes(lf(texts.at(-1))))
      if (!ids.length && !written.length) continue
      const changed = await possibleReplacement(queue, hold, known, signal)
      held.push({ ...hold, ids, entries, disk, changed, places: written, file })
    } catch {
      held.push({ ...hold, unavailable: true })
    }
  }
  return held
}

// The publication batch predates the index check. Even a single entry can have a new writer by then.
export function logHoldReceipts(checkout, { path: file, bases }) {
  const log = path.join(checkout.top, file)
  const queue = path.join(checkout.dir, FOLDER)
  for (let attempt = 0; ; attempt++) {
    if (!stillInPlace(checkout, file)) return { ids: [] }
    const version = logVersion(log)
    const queueVersion = logVersion(queue)
    const disk = logOnDisk(checkout.top, file)
    if (!disk) return { ids: [] }
    const records = readLogRecords(checkout, { strict: true }).filter(record => record.path === file || samePlace(checkout.top, record.path, file))
    if (version === logVersion(log) && queueVersion === logVersion(queue)) {
      const { occurrences } = compareLog(bases, disk, records.flatMap(record => record.texts))
      return { ...observedCopies(records, disk, occurrences), version, queueVersion }
    }
    // Retry the observation once, never the publication. A moving target cannot confirm a writer.
    if (attempt) return { ids: records.map(record => path.basename(record.file)) }
  }
}

// Keep the ordinal of each copy the worker saw, not its text. A later identical append belongs to a different writer.
function observedCopies(records, disk, occurrences) {
  const writers = records.flatMap(record => {
    let offset = record.offset
    return record.texts.map((text, index) => {
      const at = Number.isSafeInteger(offset) && disk.startsWith(text, offset) ? lf(disk.slice(0, offset)).length : null
      offset += text.length
      return { id: path.basename(record.file), key: lf(text), index, at }
    })
  })
  const byText = Map.groupBy(writers, writer => writer.key)
  const ids = new Set()
  const copies = {}
  let headerId
  for (const { key, copy, total, at } of occurrences) {
    const matches = byText.get(key)
    const exact = matches.filter(writer => writer.at === at)
    // Two receipts at the same offset are ambiguous. Retain the hold, but confirm neither writer.
    const candidates = exact.length ? exact : matches
    for (const { id, index } of candidates) {
      copies[`${id}:${index}`] = candidates.length === 1 && (exact.length || total === 1) ? copy : null
      if (HEADER.test(key)) headerId = id
      else ids.add(id)
    }
  }
  return { ids: [...ids], headerId, copies }
}

export function missingLogIds({ entries, changed }, compared) {
  const ids = [], uncertain = []
  for (const { id, text, copy } of entries) {
    if (HEADER.test(lf(text))) continue
    const waiting = compared.stillMissing(text, copy)
    if (waiting === null || (waiting && changed)) uncertain.push(id)
    else if (waiting) ids.push(id)
  }
  return { ids, uncertain }
}

function placesOf(text, part) {
  const places = []
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) places.push(at)
  return places
}

const placePath = (record) => path.posix.join(path.posix.dirname(record.path), record.place.name)

function entryCopies(text, record) {
  const entry = lf(record.texts.at(-1))
  const id = logEntryId(entry)
  return id === null ? 0 : placesOf(lf(text), id === undefined ? entry : `\n<!-- desk-log-id: ${id} -->\n`).length
}

/**
 * The records of one log whose entry is on `disk` as their writer left it, so its place can be saved with it. A writer that stopped before its
 * entry was in the file leaves a record that a later identical entry would fit. Of two records of the same copy, only one whose writer got as far
 * as its place counts, which `placed(record)` tells.
 */
function recordsWithPlace(records, disk, placed) {
  const copy = (record) => JSON.stringify([record.occurrence, lf(record.texts.at(-1))])
  return records.filter((record) => record.place && (!record.placeWritten || placed(record)) && entryCopies(disk, record) >= record.occurrence &&
    (placed(record) || records.filter((other) => copy(other) === copy(record)).length === 1))
}

/** The place files that belong in a commit of the whole log at `rel`, relative to `root` as `rel` is. Null when Git ignores one, or may, when one is not as Desk wrote it, or outside Git. */
export function logPlaces(root, rel, spawnGit) {
  const checkout = checkoutOf(root)
  if (checkout === null) return null
  const log = placeInCheckout(checkout, root, rel)
  const file = path.join(root, rel)
  const own = recordsWithPlace(readLogRecords(checkout).filter((record) => record.path === log), readFileSync(file, "latin1"),
    (record) => existsSync(path.join(path.dirname(file), record.place.name)))
  const inCheckout = own.map((record) => path.posix.join(path.posix.dirname(log), record.place.name))
  // Asked before anything is staged: `git add` of the log with an ignored file fails, and still stages the log.
  const ignored = inCheckout.length === 0 ? new Set() : ignoredLogs(checkout.top, inCheckout, spawnGit)
  if (ignored === null || inCheckout.some((place) => ignored.has(place))) return null
  let complete = true
  for (const record of own) {
    if (ensurePlace(file, record.place)) markLogPlaceWritten(record.file)
    else complete = false
  }
  if (!complete) return null
  return own.map((record) => path.posix.join(path.posix.dirname(rel), record.place.name))
}

/**
 * Compares the recorded `texts` with a log `base` (a committed or staged version, or several that each count) and the file on `disk`:
 * - `missing`: the texts the file holds and every `base` lacks, in the file's order. A text that is no longer in the file is not among them;
 * - `occurrences`: the same entries with their copy numbers, for `stillMissing(text, copy)` to check after another write;
 * - `rest`: the file with those texts taken out, which is `base` itself unless somebody else changed the log;
 * - `settled(text)`: `base` holds the text, and the file has no further copy of it;
 * - `whole(text)`: every record of the text is among the missing ones.
 * Longer texts are matched first, so an entry that starts another one is not found inside it.
 */
export function compareLog(base, disk, texts) {
  const all = texts.map((text) => ({ text, key: lf(text) })).sort((a, b) => b.key.length - a.key.length)
  let [inBases, onDisk] = [[base].flat().map(lf), lf(disk)]
  const found = []
  const held = new Map()
  for (const key of new Set(all.map((entry) => entry.key))) {
    const same = all.filter((entry) => entry.key === key)
    const before = Math.max(...inBases.map((text) => placesOf(text, key).length))
    const now = placesOf(onDisk, key)
    const missing = now.slice(Math.max(before, now.length - same.length))
    found.push(...missing.map((at, i) => ({ at, key, text: same[0].text, total: now.length, copy: now.length - missing.length + i + 1 })))
    held.set(key, { before, total: now.length, settled: before > 0 && missing.length === 0, whole: missing.length === same.length })
    // Blanked rather than cut, so every other place stays where it was.
    const blank = "\0".repeat(key.length)
    inBases = inBases.map((text) => text.replaceAll(key, () => blank))
    onDisk = onDisk.replaceAll(key, () => blank)
  }
  found.sort((a, b) => a.at - b.at)
  let rest = lf(disk)
  for (const { at, key } of found.toReversed()) rest = rest.slice(0, at) + rest.slice(at + key.length)
  const stillMissing = (text, copy) => {
    const { before, total } = held.get(lf(text))
    if (before >= total) return false
    // A log can still be blocked without proof that this particular writer's copy is the one waiting.
    if (!Number.isSafeInteger(copy) || copy < 1 || copy > total) return null
    return before < copy
  }
  return { missing: found.map(({ text }) => text), occurrences: found, stillMissing, rest, settled: (text) => held.get(lf(text)).settled, whole: (text) => held.get(lf(text)).whole }
}

// Which of `files` Git keeps out: an ignore rule covers them (never a file the index holds), or they are where Git takes no file, such as inside a
// submodule. Git refuses the whole question for one of those, so it is then asked file by file. Null when Git could not say.
function ignoredLogs(top, files, spawnGit) {
  const result = spawnGit("git", ["-C", top, "check-ignore", "-z", "--stdin"], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, input: files.join("\0") })
  if (result.error) return null
  if (result.status === 0 || result.status === 1) return new Set(result.stdout.split("\0"))
  if (files.length === 1) return new Set(files)
  const each = files.map((file) => ignoredLogs(top, [file], spawnGit))
  return each.includes(null) ? null : new Set(each.flatMap((found) => [...found]))
}

/** Whether the log at `rel` (relative to `root`) holds uncommitted text or edits that are not Desk's waiting entries: in the file, or with `staged` in the version Git's index holds, which can differ. Null when that cannot be told. */
export function otherTextState(root, rel, spawnGit, { staged = false } = {}) {
  // Text looks like somebody else's when Git can't say where it came from, so that answer counts only when no call was cut off.
  let cutOff = false
  const asked = (command, args, options) => {
    const answer = spawnGit(command, args, { ...options, windowsHide: true })
    if (answer.error || answer.status === null) cutOff = true
    return answer
  }
  asked.real = spawnGit?.real ?? spawnGit
  try {
    const checkout = checkoutOf(root)
    const place = placeInCheckout(checkout, root, rel)
    const other = place !== null && otherTextIn(checkout, place, asked, staged)
    return other === true && cutOff ? null : other
  } catch {
    return null
  }
}

/**
 * Whether Git's index holds a change to the log at `rel` that isn't Desk's and that the file doesn't show, so that staging the file would drop it: text,
 * a removal, another order, or the whole log taken out. "conflict" when Git still has the log as a merge conflict, and null when none of that can be told.
 * An index left at a version already committed holds nobody's change.
 */
export function stagedOnlyState(root, rel, spawnGit) {
  try {
    const checkout = checkoutOf(root)
    const { top } = checkout
    const records = knownEntries(checkout)
    const spell = gitSpelling(top, [placeInCheckout(checkout, root, rel), ...records.map((record) => record.path)], spawnGit)
    const file = spell(placeInCheckout(checkout, root, rel))
    const read = (commit, place) => textIn(top, commit, place, spawnGit, { sure: true })
    const [staged, disk] = [read("", file), logOnDisk(top, file)]
    let [was, head] = [file, read("HEAD", file)]
    const git = logGit(top, spawnGit)
    if (staged === null) {
      const unmerged = git(["--literal-pathspecs", "ls-files", "--unmerged", "-z", "--", file])
      if (unmerged === null) return null
      if (unmerged !== "") return "conflict"
      // Somebody took the log out of Git only when the file here still has all of it. Else the old one was moved or deleted, and this is a new task's.
      // Two logs can say the same words, or have an entry from the same minute, so a line counts with the heading it stands under.
      const [was, here] = [head, disk].map((text) => {
        let heading = ""
        return lf(text ?? "").split("\n").flatMap((line) => {
          if (line.startsWith("#")) heading = line
          return line === "" || line.startsWith("#") || line.startsWith("Append-only") ? [] : [`${heading}\n${line}`]
        })
      })
      return was.length > 0 && was.every((line) => here.includes(line))
    }
    const other = otherTextState(root, rel, spawnGit, { staged: true })
    if (other !== true) return other
    // An earlier step may have moved the log without committing it.
    if (head === null) {
      was = movedFrom(top, file, records.map((record) => spell(record.path)), spawnGit)[0] ?? file
      head = read("HEAD", was)
    }
    // Desk's own entries are left out, so a line somebody staged isn't taken for the same line in one of them.
    const own = records.filter((record) => [file, was].includes(spell(record.path))).flatMap((record) => record.texts)
    const [before, now, here] = [head, staged, disk].map((text) => compareLog("", text ?? "", own).rest.split("\n").filter((line) => line !== ""))
    if (inOrder(now, here) && !putsBack(before, now, here)) return false
    const committed = git(["log", "-1", "--format=%H", `--find-object=${git(["rev-parse", "--verify", `:${file}`])?.trim()}`, "HEAD", "--", file, was])
    return committed === null ? null : committed.trim() === ""
  } catch {
    return null
  }
}

// Whether `there` has all of `lines` in their order, whatever it has between them.
function inOrder(lines, there) {
  let at = 0
  for (const line of there) if (line === lines[at]) at += 1
  return at === lines.length
}

// Whether `here` has back a line of `before` that `now` took out.
function putsBack(before, now, here) {
  const count = (lines, line) => lines.filter((other) => other === line).length
  return [...new Set(before)].some((line) => count(now, line) < Math.min(count(before, line), count(here, line)))
}

// Every entry of Desk's that has a record, on disk or in this process.
const knownEntries = (checkout) => [...readLogRecords(checkout), ...(unrecorded.get(checkout.dir) ?? [])]

function otherTextIn(checkout, place, spawnGit, staged) {
  const records = knownEntries(checkout)
  const spell = gitSpelling(checkout.top, [place, ...records.map((record) => record.path)], spawnGit)
  if (spell === null) return null
  const file = spell(place)
  const text = staged ? textIn(checkout.top, "", file, spawnGit, { sure: true }) : logOnDisk(checkout.top, file)
  if (text === null) return false
  const versions = knownVersions(checkout.top, file, spawnGit, { sure: true })
  const own = (...places) => records.filter((record) => places.includes(spell(record.path))).flatMap((record) => record.texts)
  if (versions[0] === null && ignoredLogs(checkout.top, [file], spawnGit)?.has(file)) return false
  // Until a stopped archive is finished, an entry from before the move is still recorded where the log was.
  if (!addsOtherText(versions, text, own(file, archivedFrom(checkout.top, file)))) return false
  if (archivedLogs(checkout.top, file, textIn(checkout.top, "HEAD", file, spawnGit, { sure: true }) !== null, spawnGit).some(({ was, wrote }) => !addsOtherText([wrote], text, own(file, was)))) return false
  // A log an earlier step moved without committing is compared with the one it was.
  const from = versions[0] === null ? movedFrom(checkout.top, file, records.map((record) => spell(record.path)), spawnGit) : []
  return from.every((was) => addsOtherText(knownVersions(checkout.top, was, spawnGit, { sure: true }), text, own(file, was)))
}

// The log at `file` as an archive that stopped before its commit recorded writing it, with its links updated (#4178): the archived task's log, which HEAD has only at its
// old place, or another task's, which HEAD has where it is. An archive changes only a committed log, so that text holds nobody's draft. It counts only while HEAD's log is still the one the archive read: otherwise a line committed since would be lost.
function archivedLogs(top, file, inHead, spawnGit) {
  const git = logGit(top, spawnGit)
  // With no answer from Git this throws, which the caller reads as "can't tell".
  const root = Buffer.from(git(["rev-parse", "--show-toplevel"]), "latin1").toString("utf8").trim()
  return archiveWrites({ stateDir: resolveDeskStateDir(), root, file }).filter(({ was }) => (was === file) === inHead).flatMap(({ was, before, sha }) => {
    const [then, now] = (git(["rev-parse", `${before}:${was}`, `HEAD:${was}`]) ?? "").split("\n")
    const wrote = then && then === now ? logText(git, file, { sha }) : null
    return wrote === null ? [] : [{ was, wrote }]
  })
}

// Where the staged file at `file` may have been in HEAD. The whole index is compared, because Git sees a move only with both places. A wrong match hides nothing: the text would still differ from it.
function movedFrom(top, file, recorded, spawnGit) {
  const git = logGit(top, spawnGit)
  const renames = git(["diff", "--cached", "-M10%", "--diff-filter=R", "--name-status", "-z"])
  const fields = utf8Paths(renames ?? "")
  for (let at = 0; at + 2 < fields.length; at += 3) if (fields[at + 2] === file) return [fields[at + 1]]
  // Git sees no move when Desk's entry is much longer than the log was. Desk's record of the entry still names the old place.
  const removed = git(["diff", "--cached", "--no-renames", "--diff-filter=D", "--name-only", "-z"])
  if (removed === null) throw new Unanswered()
  const gone = new Set(utf8Paths(removed))
  const from = [...new Set(recorded)].filter((was) => gone.has(was))
  if (renames === null && from.length === 0) throw new Unanswered()
  return from
}

function addsOtherText(versions, disk, texts) {
  const { rest } = compareLog("", disk, versions.length === 1 ? [] : texts)
  if (versions.length === 1) return compareLog(versions[0] ?? "", disk, texts).rest !== lf(versions[0] ?? "")
  // The file on a branch may hold what it committed there and what the default branch has, in no single version.
  const lines = (text) => new Set(lf(text ?? "").split("\n"))
  const known = new Set(versions.flatMap((text) => [...lines(text)]))
  if (rest.split("\n").some((line) => !known.has(line))) return true
  // A committed line that is gone was taken out by somebody.
  const here = lines(disk)
  return [...lines(versions[0])].some((line) => !here.has(line))
}

/**
 * The recorded entries and what the commit `head` (`""` for an unborn branch) holds of them, one item per log:
 * `[{ path, before, disk, entry, inHead, base, records, missing, whole, places }]`. `before` is where `archivedFrom` finds an archived log that no commit has there yet, else null. `inHead` is the `{ mode, sha }` in HEAD or null, `entry` that of the version the entries go on top of
 * (HEAD's, or the default branch's when this checkout publishes there), and `base` its text as a
 * checkout would write it. Null when Git could not read them. Drops the records that are finished with: that version holds the entry, or
 * somebody took it out of the file a day ago. A log Git keeps out, or one whose folder is now a link or
 * another repository, has nothing missing: Desk never publishes it. Neither has one whose entries the default branch has already had: what is gone from there now was taken out. An entry somebody has committed on another branch goes to the default branch with that branch: published on its own too, it could come back there after someone took it out. `landed` names records this process has just committed, which need no settling time.
 * `places` are the place files that go in the same commit as the entries, `[{ path, place, ignored, id }]` with the name of the entry's record as `id`, also for an entry somebody committed without its place.
 */
export function readWaitingLogs(checkout, head, spawnGit, landed = new Set()) {
  const git = logGit(checkout.top, spawnGit)
  const records = spelledRecords(checkout, spawnGit)
  if (records === null) return null
  const paths = [...new Set(records.map((record) => record.path))]
  const before = new Map(paths.map((file) => [file, archivedFrom(checkout.top, file)]))
  const beside = records.filter((record) => record.place).map(placePath)
  const all = [...new Set([...paths, ...[...before.values()].filter((file) => file !== null), ...beside])]
  const entries = entriesAt(git, head, all)
  const ignored = entries === null ? null : ignoredLogs(checkout.top, [...paths, ...beside], spawnGit)
  if (ignored === null) return null
  const logs = []
  const onto = publishesTo(checkout.top, spawnGit)
  const published = onto === null ? entries : entriesAt(git, onto, all)
  if (published === null) return null
  for (const file of paths) {
    const at = (known) => known.get(file) ?? known.get(before.get(file)) ?? null
    const inHead = at(entries)
    const entry = at(published)
    const base = logText(git, file, entry)
    const committed = onto === null ? "" : logText(git, file, inHead)
    if ([base, committed].includes(null)) return null
    const own = records.filter((record) => record.path === file)
    const disk = ignored.has(file) || !stillInPlace(checkout, file) ? "" : logOnDisk(checkout.top, file) ?? ""
    // Whoever published an entry, the version this file was made from then holds it, even when a later one doesn't.
    const from = onto === null ? "HEAD" : textMadeFrom({ top: checkout.top, file, onto, spawnGit })
    const had = from === "HEAD" ? "" : git(["cat-file", "--filters", `${from}:${file}`]) ?? ""
    const bases = [base, had, committed]
    const compared = compareLog(bases, disk, own.flatMap((record) => record.texts))
    const unsaved = recordsWithPlace(own, disk, (record) => existsSync(path.join(checkout.top, placePath(record)))).filter((record) => !published.has(placePath(record)))
    // The entry's identity survives hand-edited headings and links.
    const places = unsaved.filter((record) => compared.missing.includes(record.texts.at(-1)) || entryCopies(base, record) >= record.occurrence)
      .map((record) => ({ path: placePath(record), place: record.place, ignored: ignored.has(placePath(record)), id: path.basename(record.file), record: record.file }))
    for (const record of own) {
      const age = Date.now() - record.at
      // A present entry keeps its place's record until that place is committed, however long publication takes.
      const waits = unsaved.includes(record)
      const done = record.texts.every(compared.settled) && (landed.has(record.file) || age > SETTLED_MS)
      const gone = age > FORGET_MS && !record.texts.some((text) => compared.missing.includes(text))
      if (!waits && (done || gone)) rmSync(record.file, { force: true })
    }
    logs.push({ path: file, before: entries.has(file) ? null : before.get(file), disk, entry, inHead, base, bases, records: own, missing: compared.missing, whole: compared.whole, places })
  }
  return logs
}

/** The text of `entry` (`{ mode, sha }`, or null for no log) as a checkout would write it at `file`, or null when Git could not read it. */
export function logText(git, file, entry) {
  return entry === null ? "" : git(["cat-file", "--filters", `--path=${file}`, entry.sha])
}

/**
 * The version `from` of an archived log at its old place, whose text is `base`, with its links as the archive updated them, as `{ from, base }`. The same
 * version when the file here still has an old one. With the old links the log would come back from the default branch with its text in it twice (#4143).
 */
export function relinkedLog(git, { path: file, before, disk, records }, from, base) {
  const text = rewriteForMove({ text: Buffer.from(base, "latin1").toString("utf8"), filePath: file, sourcePrefix: path.posix.dirname(before), destinationPrefix: path.posix.dirname(file) }).text
  const moved = Buffer.from(text, "utf8").toString("latin1"), here = new Set(compareLog("", disk, records.flatMap((record) => record.texts)).rest.split("\n"))
  const after = new Set(lf(moved).split("\n"))
  if (moved === base || lf(base).split("\n").some((line) => !after.has(line) && here.has(line))) return { from, base }
  const sha = git(["hash-object", "-w", "--stdin", "--path", file], moved)?.trim()
  return { from: { ...from, sha }, base: sha ? moved : null }
}

/** The files at `paths` in the commit `head` (`""` for an unborn branch), as a map of path to `{ mode, sha }`. Null when Git could not say. */
export function entriesAt(git, head, paths) {
  if (head === "" || paths.length === 0) return new Map()
  const listed = git(["ls-tree", "-z", head, "--", ...paths])
  return listed === null ? null : new Map(listed.split("\0").filter(Boolean).map((record) => {
    const [meta, file] = detailsAndPath(record)
    const [mode, , sha] = meta.split(" ")
    return [Buffer.from(file, "latin1").toString("utf8"), { mode, sha }]
  }))
}

/**
 * Writes the blob that is `entry` (`{ mode, sha }`, or null for no log yet) with `texts` added at its end, and returns its id. Git's filters
 * (line endings, encryption) apply as `git add` would apply them, but only when they give back the stored bytes of the earlier text; a log
 * stored with other line endings than they would write keeps its bytes. Null when neither holds, or Git failed: then nothing may be committed.
 */
export function writeLogBlob(git, file, entry, base, texts) {
  // Somebody else began this log too. It keeps one heading, at the top: Desk's, with whatever else they wrote under theirs.
  const heading = entry === null ? undefined : texts.find((text) => HEADER.test(text))
  const added = texts.filter((text) => text !== heading).join("")
  const headed = (text) => {
    if (heading === undefined) return text
    const [first] = text.split(/\r?\n/u, 1)
    return `${heading}\n${text.slice(heading.startsWith(`${first}\n`) ? first.length : 0).replace(/^[\r\n]+/u, "")}`
  }
  const write = (content, ...options) => git(["hash-object", ...options, "--stdin"], content)?.trim() ?? null
  if (entry === null) return write(added, "-w", "--path", file)
  if (write(base, "--path", file) === entry.sha) return write(headed(base) + added, "-w", "--path", file)
  const stored = git(["cat-file", "blob", entry.sha])
  return stored !== null && lf(stored) === lf(base) ? write(headed(stored) + added, "-w") : null
}

const HEADER = /^# Log: .+\n\nAppend-only record for this task, oldest first: .+\n/u
const ENTRY_START = /\n(?=\n## \d{4}-\d\d-\d\d \d\d:\d\d\n\n)/u

/**
 * Records the entries an older Desk server wrote, which kept no record of them. That server starts the newest release's worker, so without this its
 * entries would never be committed. Only text added at a log's end from Desk's dated heading on is taken; what somebody else
 * wrote under such a heading cannot be told apart. False when Git could not list the changed logs. Can go once no running server predates the record (`markLogsPending` says when it is needed).
 */
export function adoptOlderEntries(root, spawnGit) {
  const checkout = checkoutOf(root)
  if (checkout === null) return false
  const git = logGit(checkout.top, spawnGit)
  const changed = git(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ":(glob)**/log.md"])
  if (changed === null) return false
  const files = utf8Paths(changed).map((entry) => entry.slice(3))
  const records = spelledRecords(checkout, spawnGit)
  if (records === null) return false
  for (const file of files) {
    const disk = logOnDisk(checkout.top, file)
    if (disk === null || logOnDisk(checkout.top, path.posix.join(path.posix.dirname(file), "task.md")) === null) continue
    const versions = knownVersions(checkout.top, file, spawnGit).map((text) => lf(text ?? ""))
    const own = records.filter((record) => record.path === file).flatMap((record) => record.texts)
    // The longest version the file starts with is the one it was made from.
    const [base, rest] = versions.map((text) => [text, compareLog(text, disk, own).rest]).filter(([text, all]) => all.startsWith(text)).sort((a, b) => b[0].length - a[0].length)[0] ?? []
    if (base === undefined) continue
    const added = rest.slice(base.length)
    const header = base === "" ? HEADER.exec(added)?.[0] ?? "" : ""
    const entries = `\n${added.slice(header.length)}`.split(ENTRY_START).slice(1)
    if (entries.length === 0) continue
    // `split` dropped the newline that ends each entry but the last.
    const texts = [header, ...entries.map((text, i) => i === entries.length - 1 ? text : `${text}\n`)].filter((text) => text !== "" && !versions.some((version) => version.includes(text)))
    if (texts.length > 0) recordLogEntry(checkout.top, file, texts.map((text) => Buffer.from(text, "latin1").toString("utf8")))
  }
  return true
}
