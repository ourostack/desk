// Which text in a task's `log.md` Desk wrote and has not committed yet (#3644).
//
// Git says that a log changed, not who changed it, so a worker that commits every changed log publishes other writers' drafts. Desk
// therefore records each entry in the checkout's own Git folder just before it appends it, and the commit (`runtime/append-lane.js`)
// takes HEAD's log plus the recorded entries still in the file. Everything else in the file stays where it is, uncommitted.
// The record sits in the Git folder because the commit needs that folder to be writable anyway, whatever state folder a process has.

import { randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"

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
    const result = spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "latin1", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT, input })
    return !result.error && result.status === 0 ? result.stdout : null
  }
}

/** `{ top, dir, prefix }`: the checkout's top folder, its Git folder and where `root` sits in it (`""` or `a/b/`). Null when Git cannot say. */
export function checkoutOf(root, spawnGit) {
  if (lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })?.isDirectory()) return { top: root, dir: path.join(root, ".git"), prefix: "" }
  const result = spawnGit("git", ["-C", root, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--show-prefix"], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  if (result.error || result.status !== 0) return null
  const [top, dir, prefix] = result.stdout.split("\n")
  return { top, dir, prefix }
}

/** The first lines of a new task log. */
export const logHeader = (track, slug) => `# Log: ${track}/${slug}\n\nAppend-only record for this task, oldest first: rulings, decisions and where the evidence is. Write entries with task_update's \`log\`.\n`

/** Records `texts`, about to be appended to `rel` (relative to `root`, with `/`), as Desk's own. False when it could not be recorded. */
export function recordLogEntry(root, rel, texts, spawnGit) {
  try {
    const { dir, prefix } = checkoutOf(root, spawnGit)
    const folder = path.join(dir, FOLDER)
    mkdirSync(folder, { recursive: true })
    const name = path.join(folder, `${Date.now()}-${randomBytes(8).toString("hex")}`)
    writeFileSync(`${name}.new`, JSON.stringify({ path: `${prefix}${rel}`, at: Date.now(), texts }))
    renameSync(`${name}.new`, `${name}.json`)
    return true
  } catch {
    return false
  }
}

/** The records in this checkout: `[{ file, path, at, texts }]`, `texts` as `logGit` reads bytes. */
export function readLogRecords({ dir }) {
  const folder = path.join(dir, FOLDER)
  let names
  try {
    names = readdirSync(folder)
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const file = path.join(folder, name)
    try {
      const { path: log, at, texts } = JSON.parse(readFileSync(file, "utf8"))
      return [{ file, path: log, at, texts: texts.map((text) => Buffer.from(text, "utf8").toString("latin1")) }]
    } catch {
      // Another process finished with it between the listing and the read.
      return []
    }
  })
}

// Git may store or check out a log with other line endings than Desk wrote.
const lf = (text) => text.replaceAll("\r\n", "\n")

/** The log on disk as `logGit` reads bytes, or null when there is no plain file there. */
export function logOnDisk(top, rel) {
  const file = path.join(top, rel)
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "latin1") : null
}

function placesOf(text, part) {
  const places = []
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) places.push(at)
  return places
}

/**
 * Compares the recorded `texts` with a log `base` (a committed or staged version) and the file on `disk`:
 * - `missing`: the texts the file holds and `base` lacks, in the file's order. A text that is no longer in the file is not among them;
 * - `rest`: the file with those texts taken out, which is `base` itself unless somebody else changed the log;
 * - `settled(text)`: `base` holds the text, and the file has no further copy of it;
 * - `whole(text)`: every record of the text is among the missing ones.
 * Longer texts are matched first, so an entry that starts another one is not found inside it.
 */
export function compareLog(base, disk, texts) {
  const all = texts.map((text) => ({ text, key: lf(text) })).sort((a, b) => b.key.length - a.key.length)
  let [inBase, onDisk] = [lf(base), lf(disk)]
  const found = []
  const held = new Map()
  for (const key of new Set(all.map((entry) => entry.key))) {
    const same = all.filter((entry) => entry.key === key)
    const [before, now] = [placesOf(inBase, key), placesOf(onDisk, key)]
    const missing = now.slice(Math.max(before.length, now.length - same.length))
    found.push(...missing.map((at) => ({ at, key, text: same[0].text })))
    held.set(key, { settled: before.length > 0 && missing.length === 0, whole: missing.length === same.length })
    // Blanked rather than cut, so every other place stays where it was.
    const blank = "\0".repeat(key.length)
    inBase = inBase.replaceAll(key, () => blank)
    onDisk = onDisk.replaceAll(key, () => blank)
  }
  found.sort((a, b) => a.at - b.at)
  let rest = lf(disk)
  for (const { at, key } of found.toReversed()) rest = rest.slice(0, at) + rest.slice(at + key.length)
  return { missing: found.map(({ text }) => text), rest, settled: (text) => held.get(lf(text)).settled, whole: (text) => held.get(lf(text)).whole }
}

// Which of `files` an ignore rule keeps out of Git (a tracked file never is), or null when Git cannot say.
function ignoredLogs(top, files, spawnGit) {
  if (files.length === 0) return new Set()
  const result = spawnGit("git", ["-C", top, "check-ignore", "-z", "--stdin"], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, input: files.join("\0") })
  return !result.error && [0, 1].includes(result.status) ? new Set(result.stdout.split("\0")) : null
}

/** True when the log at `rel` (relative to `root`) holds uncommitted text or edits that are not Desk's waiting entries. */
export function holdsOtherText(root, rel, spawnGit) {
  const checkout = checkoutOf(root, spawnGit)
  if (checkout === null) return false
  const file = `${checkout.prefix}${rel}`
  const disk = logOnDisk(checkout.top, file)
  if (disk === null) return false
  const head = logGit(checkout.top, spawnGit)(["cat-file", "--filters", `HEAD:${file}`])
  if (head === null && ignoredLogs(checkout.top, [file], spawnGit)?.has(file)) return false
  const texts = readLogRecords(checkout).filter((record) => record.path === file).flatMap((record) => record.texts)
  return compareLog(head ?? "", disk, texts).rest !== lf(head ?? "")
}

/**
 * The recorded entries and what the commit `head` (`""` for an unborn branch) holds of them, one item per log:
 * `[{ path, disk, entry, base, records, missing, whole }]`. `entry` is HEAD's `{ mode, sha }` for the log or null, `base` its text as a
 * checkout would write it. Null when Git could not read HEAD. Drops the records that are finished with: HEAD holds the entry, or
 * somebody took it out of the file a day ago. A log an ignore rule covers has nothing missing: Desk never publishes it. `landed` names records this process has just committed, which need no settling time.
 */
export function readWaitingLogs(checkout, head, spawnGit, landed = new Set()) {
  const git = logGit(checkout.top, spawnGit)
  const records = readLogRecords(checkout)
  const paths = [...new Set(records.map((record) => record.path))]
  const entries = headEntries(git, head, paths)
  const ignored = entries === null ? null : ignoredLogs(checkout.top, paths.filter((file) => !entries.has(file)), spawnGit)
  if (ignored === null) return null
  const logs = []
  for (const file of paths) {
    const entry = entries.get(file) ?? null
    const base = entry === null ? "" : git(["cat-file", "--filters", `--path=${file}`, entry.sha])
    if (base === null) return null
    const own = records.filter((record) => record.path === file)
    const disk = ignored.has(file) ? "" : logOnDisk(checkout.top, file) ?? ""
    const compared = compareLog(base, disk, own.flatMap((record) => record.texts))
    for (const record of own) {
      const age = Date.now() - record.at
      const done = record.texts.every(compared.settled) && (landed.has(record.file) || age > SETTLED_MS)
      const gone = age > FORGET_MS && !record.texts.some((text) => compared.missing.includes(text))
      if (done || gone) rmSync(record.file, { force: true })
    }
    logs.push({ path: file, disk, entry, base, records: own, missing: compared.missing, whole: compared.whole })
  }
  return logs
}

function headEntries(git, head, paths) {
  if (head === "" || paths.length === 0) return new Map()
  const listed = git(["ls-tree", "-z", head, "--", ...paths])
  return listed === null ? null : new Map(listed.split("\0").filter(Boolean).map((record) => {
    const [meta, file] = record.split("\t")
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
  const added = texts.join("")
  const write = (content, ...options) => git(["hash-object", ...options, "--stdin"], content)?.trim() ?? null
  if (entry === null) return write(added, "-w", "--path", file)
  if (write(base, "--path", file) === entry.sha) return write(base + added, "-w", "--path", file)
  const stored = git(["cat-file", "blob", entry.sha])
  return stored !== null && lf(stored) === lf(base) ? write(stored + added, "-w") : null
}

const HEADER = /^# Log: .+\n\nAppend-only record for this task, oldest first: .+\n/u
const ENTRY_START = /\n(?=\n## \d{4}-\d\d-\d\d \d\d:\d\d\n\n)/u

/**
 * Records the entries an older Desk server wrote, which kept no record of them. That server starts the newest release's worker, so without this its
 * entries would never be committed. Only text added at a log's end from Desk's dated heading on is taken; what somebody else
 * wrote under such a heading cannot be told apart. False when Git could not list the changed logs. Can go once no running server predates the record (`markLogsPending` says when it is needed).
 */
export function adoptOlderEntries(root, spawnGit) {
  const checkout = checkoutOf(root, spawnGit)
  if (checkout === null) return false
  const git = logGit(checkout.top, spawnGit)
  const changed = git(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ":(glob)**/log.md"])
  if (changed === null) return false
  const files = changed.split("\0").filter(Boolean).map((entry) => Buffer.from(entry.slice(3), "latin1").toString("utf8"))
  const records = readLogRecords(checkout)
  for (const file of files) {
    const disk = logOnDisk(checkout.top, file)
    if (disk === null || logOnDisk(checkout.top, path.posix.join(path.posix.dirname(file), "task.md")) === null) continue
    const base = lf(git(["cat-file", "--filters", `HEAD:${file}`]) ?? "")
    const { rest } = compareLog(base, disk, records.filter((record) => record.path === file).flatMap((record) => record.texts))
    if (!rest.startsWith(base)) continue
    const added = rest.slice(base.length)
    const header = base === "" ? HEADER.exec(added)?.[0] ?? "" : ""
    const entries = `\n${added.slice(header.length)}`.split(ENTRY_START).slice(1)
    if (entries.length === 0) continue
    // `split` dropped the newline that ends each entry but the last.
    const texts = [header, ...entries.map((text, i) => i === entries.length - 1 ? text : `${text}\n`)].filter(Boolean)
    recordLogEntry(checkout.top, file, texts.map((text) => Buffer.from(text, "latin1").toString("utf8")), spawnGit)
  }
  return true
}
