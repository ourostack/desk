// A checkout on another branch publishes whole files to the default branch (main-publish.js). When main's `track.md`,
// `log.md` or `LESSONS.md` changed since this checkout took it in, publishing the file as it is here would drop that newer text.
// `takeNewerText` puts both in the staged file and the file on disk BEFORE anything is published, so every later step (the
// push, a rejected push, a retry, bringing the checkout up to date) handles one ordinary save. `MADE_FROM` remembers which
// version the file here was made from, so a refused save can be tried again and a removed line stays removed.
//
// Two sessions' separate changes are joined. Where both changed the same lines, nothing is published: main keeps the
// other session's text, this file keeps this session's, and the answer shows both.
//
// Text is read and written as latin1, so bytes that aren't valid UTF-8 come back exactly as they were.

import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { gitEnv } from "../runtime/deliver.js"
import { fastLookup } from "../runtime/fast-refs.js"
import { detailsAndPath, treeLines } from "./cas-commit.js"
import { renameWithRetry } from "./rename-retry.js"
import { lessonEntries, withLesson, withoutLesson } from "../runtime/lesson-section.js"
import { SHELF_FILE, SHELF_HEADER } from "../runtime/lessons-shelf.js"

export const NEWER_TEXT_FILE = /(?:^|\/)(?:(?:track|log)\.md|LESSONS\.md)$/u
const REGULAR = /^100(?:644|755)$/u
const TIMEOUT_MS = 10_000

function gitIn(spawnGit, top) {
  return (args, input) => {
    const run = fastLookup(top, args, spawnGit, gitEnv()) ?? spawnGit("git", ["-C", top, ...args], { windowsHide: true, encoding: "latin1", timeout: TIMEOUT_MS, env: gitEnv(), input, maxBuffer: 64 * 1024 * 1024 })
    return { status: run.error ? null : run.status, out: String(run.stdout ?? ""), said: String(run.stderr ?? "").trim() || run.error?.message || "Git gave no reason" }
  }
}

/** The files at `paths` in `commit`, as a map of path to `{ mode, sha }`; null when Git can't say. */
function filesAt(spawnGit, top, commit, paths) {
  const lines = treeLines(spawnGit, top, commit, paths)
  return lines && new Map(lines.map((line) => {
    const [meta, file] = detailsAndPath(line)
    const [mode, sha] = meta.split(" ")
    return [file, { mode, sha }]
  }))
}

// One private ref per file, for this checkout only: the commit whose version of the file the text here was made from. A branch
// with its own commits stays behind what it publishes, so HEAD can't say that. HEAD's version counts when there is no ref, or
// HEAD has its commit.
const MADE_FROM = "refs/worktree/desk-made-from/"
const refFor = (file, kind = MADE_FROM) => `${kind}${createHash("sha1").update(file).digest("hex")}`
// Set beside it when the text here also holds lines only this branch's own commits have, so a save still shows them before it publishes.
const OWN_TEXT = "refs/worktree/desk-own-text/"

const holdsOwnText = (git, file) => git(["rev-parse", "--verify", "--quiet", refFor(file, OWN_TEXT)]).status === 0

const forgetOwnText = (git, file) => {
  if (holdsOwnText(git, file)) git(["update-ref", "-d", refFor(file, OWN_TEXT)])
}

/** Remembers that the text in `files` here is, or was made from, the version in `commit`. */
export function rememberVersion({ top, files, commit, own = false, spawnGit }) {
  const git = gitIn(spawnGit, top)
  for (const file of files) {
    if (own) git(["update-ref", refFor(file, OWN_TEXT), commit])
    git(["update-ref", refFor(file), commit])
    if (!own) forgetOwnText(git, file)
  }
}

/** The remembered commit for `file` when HEAD doesn't have it, else "". */
function remembered(git, file) {
  const commit = git(["rev-parse", "--verify", "--quiet", refFor(file)]).out.trim()
  return commit === "" || git(["merge-base", "--is-ancestor", commit, "HEAD"]).status === 0 ? "" : commit
}

/**
 * The commit whose version of `file` the text here was made from: the remembered one, or else the last commit this branch shares with the
 * default branch at `onto`. Never plainly HEAD unless they share none: what this branch committed in the file itself is not on the default branch, and is not missing there.
 */
export function textMadeFrom({ top, file, onto, head = "HEAD", spawnGit }) {
  const git = gitIn(spawnGit, top)
  return remembered(git, file) || git(["merge-base", head, onto]).out.trim() || head
}

// Where `file` (absolute) is in its repository, with its remembered commit and the text it holds now ("" when it isn't there).
function located(file, spawnGit) {
  // The file's folder may be gone too, or not made yet.
  let folder = path.dirname(file)
  while (!existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder)
  const run = gitIn(spawnGit, folder)(["rev-parse", "--show-toplevel", "--show-prefix"])
  if (run.status !== 0) return null
  const [top, prefix] = Buffer.from(run.out, "latin1").toString("utf8").split("\n")
  const git = gitIn(spawnGit, top)
  const rel = `${prefix}${path.relative(folder, file).split(path.sep).join("/")}`
  const commit = remembered(git, rel)
  const blob = (from) => git(["rev-parse", "--verify", "--quiet", `${from}:${rel}`]).out.trim()
  return { git, top, rel, commit, blob, now: existsSync(file) ? git(["hash-object", "--", rel]).out.trim() : "", made: commit === "" ? "" : blob(commit) }
}

/** True when `file` (absolute) holds exactly the version it was made from on the default branch, so nobody's unsaved text is in it. */
export function asPublished(file, spawnGit) {
  return matchesPublication(file, spawnGit) === true
}

/** Without a separate publication, the checkout's own HEAD is the source of truth. */
export function matchesPublication(file, spawnGit) {
  const at = located(file, spawnGit)
  return at?.commit ? at.now !== "" && at.now === at.made : null
}

// Files that held a known version just before this process rewrote them, so what the new text lacks was removed on purpose.
const rewritten = new Set()
const keyOf = (top, file) => `${top}\0${file}`

/** Call it when a save of `files` ends, published or not: later text in them may come from anyone. */
export function saveEnded(top, files) {
  for (const file of files) rewritten.delete(keyOf(top, file))
}

export function writeEnded(file, spawnGit = spawnSync) {
  const at = located(file, spawnGit)
  if (at !== null) saveEnded(at.top, [at.rel])
}

/**
 * Call it just before a tool writes a `track.md`, `log.md` or `LESSONS.md`. The file may have been put back to an older version
 * (`git restore`, `git stash`), taken from the default branch, or deleted. That only shows until the write: without this,
 * everything newer would look removed by this session. `rewrite` says the tool replaces the text instead of adding to it.
 * True when the file is one of those in a Git checkout.
 */
export function beforeWrite(file, { spawnGit = spawnSync, rewrite = false }) {
  if (!NEWER_TEXT_FILE.test(file.split(path.sep).join("/"))) return false
  const at = located(file, spawnGit)
  if (at === null) return false
  const { git, top, rel, commit, now } = at
  const remember = (from) => git(["update-ref", refFor(rel), from])
  if (now === "") {
    // Nothing is there, so the new text is made from no version: the ref names an empty folder.
    if (commit !== "") {
      remember(git(["hash-object", "-t", "tree", "-w", "--stdin"], "").out.trim())
      forgetOwnText(git, rel)
    }
    return true
  }
  if (now !== at.made) {
    if (now === at.blob("HEAD")) {
      if (commit !== "") remember("HEAD")
      return true
    }
    const versions = ["refs/remotes/origin/HEAD", commit].filter(Boolean)
      .flatMap((tip) => git(["--literal-pathspecs", "log", "--raw", "--no-abbrev", "--no-renames", "--format=%H", `HEAD..${tip}`, "--", rel]).out.split(/\n(?=[0-9a-f]{40,64}\n)/u))
    const same = versions.find((version) => new RegExp(` ${now} [A-Z]`, "u").test(version))
    if (same) remember(same.trim().split("\n")[0])
    else {
      // The default branch's version can be older than this branch, as when its file is taken over text committed here. Its folder is
      // remembered, because a commit HEAD already has would count as HEAD's version.
      const published = "refs/remotes/origin/HEAD"
      if (now !== at.blob(published)) return true
      remember(`${published}^{tree}`)
    }
  }
  // The file is a published version, so the branch's own text is out of it: what is written now was chosen.
  forgetOwnText(git, rel)
  if (rewrite) rewritten.add(keyOf(top, rel))
  return true
}

const linesIn = (text) => new Set(text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("updated:")))

/**
 * True when none of what changed between HEAD's version and `made` is in `mine` any more. A file edited by hand after
 * `git restore` looks like that, and so does one whose session took those changes out, so nobody can tell which it was.
 */
function wasPutBack({ git, head, made, mine }) {
  const [now, before, here] = [made, head, mine].map((blob) => linesIn(blob ? git(["cat-file", "blob", blob.sha]).out : ""))
  const added = [...now].filter((line) => !before.has(line))
  const removed = [...before].filter((line) => !now.has(line))
  return added.length + removed.length > 0 && !added.some((line) => here.has(line)) && removed.every((line) => here.has(line))
}

// How often each line of a text is in it.
function lineCounts(text) {
  const counts = new Map()
  for (const line of text.split(/\r?\n/u)) if (line.trim() !== "" && !line.startsWith("updated:")) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
}

// Each line of a text, also as `at`, under the heading it stands under: a dated entry can repeat an earlier one's words.
// `telling` leaves out the headings and what every log or track card has, so two files about different things share few telling lines. The text is read as latin1, so any byte of another script counts as a letter.
function linesUnder(text) {
  let heading = ""
  return text.split(/\r?\n/u).filter((line) => line.trim() !== "" && !line.startsWith("updated:")).map((line) => {
    if (isHeading(line)) heading = line
    const telling = !isHeading(line) && /[\p{L}\p{N}\x80-\xff]/u.test(line) && !/^(?:Append-only|Child session: |schema_version: |status: |created: |\| Task \|)/u.test(line)
    return { line, at: `${heading}\n${line}`, telling }
  })
}
const tellingLines = (text) => linesUnder(text).filter(({ telling }) => telling)
const keysOf = (lines) => new Set(lines.flatMap(({ line, at }) => [line, at]))

// The lines of `head` that are in `text` and that `published` doesn't have, or has only under another heading. `among` picks the lines that count, and with
// `placed` one counts only under its own heading.
function ownLines(head, published, text, { among = linesUnder, placed = false }) {
  const [there, here] = [published, text].map((side) => keysOf(among(side)))
  const own = among(head).filter(({ line, at }) => (placed ? [at] : [line, at]).some((key) => !there.has(key) && here.has(key)))
  return [...new Set(own.map(({ line }) => line))]
}

/**
 * Whether a save that takes `file` out would still publish what this branch did in it. `{ kept }` says that `pair`, the file Git takes for the moved one, holds any of
 * `file`, so the two are compared as one file. `{ target, own, cut }` names another file that does, and `{ failed }` says Git can't tell. Git sees no move once much
 * was added or cut, and a log can be split, so every file the save publishes is looked at, whatever its name. One line in common is enough: a needless question costs
 * less than text published unseen.
 */
function ownTextElsewhere({ git, scratch, file, head, main, entries, theirs, full, moved }) {
  const pair = moved.get(file)
  const read = (...versions) => versions.map((version) => (version ? git(["cat-file", "blob", version.sha]) : { status: 0, out: "" }))
  const unread = (answers) => answers.find((answer) => answer.status !== 0)
  const failed = (answer) => ({ failed: `Git could not read ${file}: ${answer.said}` })
  const both = read(head, main, entries.get(pair))
  if (unread(both)) return failed(unread(both))
  const [mine, published, paired] = both.map((answer) => answer.out)
  const { lines, removed } = changeIn({ git, scratch }, published, mine)
  // Only blank lines or the `updated` date differ, so there is nothing to show.
  if (lines.length + removed.length === 0) return { kept: true }
  const said = tellingLines(mine).map(({ line }) => line)
  const holds = (text) => {
    const here = keysOf(linesUnder(text))
    return said.some((line) => here.has(line))
  }
  // Git also pairs two short logs that share only Desk's header, as when one is deleted and another task's is new. A log is the same one when its task's card went along, or
  // with a line in common, or when it says nothing.
  const card = moved.get(`${path.posix.dirname(file)}/task.md`)
  const beside = card && `${path.posix.dirname(card)}/log.md`
  const kept = pair !== undefined && (path.posix.basename(file) !== "log.md" || said.length === 0 || holds(paired) || beside === pair || ownLines(mine, published, paired, { placed: true }).length > 0)
  // Git sees no move once much was added to a log, but its task's card says where it went. That is enough to ask, never to join the two.
  if (!kept && path.posix.basename(file) === "log.md" && entries.has(beside) && !theirs.has(beside)) return { target: beside, own: lines, cut: removed }
  if (said.length === 0) return { kept }
  // Git searches what is staged, so nothing but a file with one of the lines is read here. `-a`, because `.gitattributes` can call a log binary.
  const found = git(["--literal-pathspecs", "grep", "--cached", "--no-color", "-a", "-l", "-z", "-F", "--full-name", "-f", "-", "--", ...full], Buffer.from(said.map((line) => `${line}\n`).join(""), "latin1"))
  if (found.status !== 0 && found.status !== 1) return failed(found)
  for (const target of Buffer.from(found.out, "latin1").toString("utf8").split("\0")) {
    const entry = entries.get(target)
    if (target === pair || !entry || entry.sha === theirs.get(target)?.sha) continue
    const texts = read(entry, theirs.get(target))
    if (unread(texts)) return failed(unread(texts))
    const [text, there] = texts.map((answer) => answer.out)
    if (kept) {
      // Another log can say the same words in an entry of its own.
      const own = ownLines(mine, `${published}\n${there}\n${paired}`, text, { placed: path.posix.basename(target) === "log.md" })
      if (own.length > 0) return { target, own, cut: [] }
    } else if (holds(text)) return { target, own: lines, cut: removed }
  }
  return { kept }
}

const isHeading = (line) => /^#{1,6} /u.test(line)
const indentOf = (line) => [.../^\s*/u.exec(line)[0]].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, 0)
const placeLevel = (line) => {
  if (isHeading(line)) return -1
  if (/^\s*(?:\*\*[^*]+\*\*|__[^_]+__)\s*:?\s*$/u.test(line)) return indentOf(line)
  return /^\s*(?:[-+*]|\d+[.)])\s+/u.test(line) ? indentOf(line) + 1 : null
}

// Joins one place as `joinPlace` does, but only when `main` already has this side's change there: every line it added and none it took
// out, in its order, and none under a heading, label or list item only `main` has. Where that change only takes lines out, a line of
// `main`'s own may be a new wording of one, so that isn't the same change.
function heldPlace(base, main, mine) {
  const [old, there, here] = [base, main, mine].map((side) => side.filter((line) => line.trim() !== ""))
  const [added, removed] = [here.filter((line) => !old.includes(line)), old.filter((line) => !here.includes(line))]
  const needed = added.length > 0 ? added : here
  if (!needed.every((line) => there.includes(line)) || removed.some((line) => there.includes(line))) return null
  if (added.length === 0 && removed.length > 0 && !there.every((line) => old.includes(line))) return null
  const wanted = here.filter((line) => there.includes(line))
  let [at, passed, gap] = [0, null, false]
  for (const line of main) {
    if (line.trim() === "") {
      gap = true
      continue
    }
    const level = placeLevel(line)
    // After a blank line, a paragraph no further in than a list item is outside that list.
    if (gap && level === null && passed > indentOf(line)) passed = null
    gap = false
    if (line === wanted[at] && (passed === null || (level !== null && level <= passed))) [at, passed] = [at + 1, null]
    else if (level !== null) passed = Math.min(passed ?? Infinity, level)
  }
  return at === wanted.length ? main : null
}

// The texts `file` had in the commits `range` gives, oldest first, each with when it was last committed.
function versionsOf(git, file, range) {
  const log = git(["--literal-pathspecs", "log", "--reverse", "-m", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=d", "--format=%ct", ...range, "--", file]).out
  const times = new Map()
  let at = 0
  for (const [, time, sha] of log.matchAll(/^(?:(\d+)$|:\S+ \S+ \S+ (\S+))/gmu)) {
    if (time) at = Number(time)
    else times.set(sha, at)
  }
  const shas = [...times.keys()]
  let { out } = git(["cat-file", "--batch"], shas.map((sha) => `${sha}\n`).join(""))
  return shas.map((sha) => {
    const start = out.indexOf("\n") + 1
    const end = start + Number(out.slice(0, start).split(" ")[2])
    const text = out.slice(start, end)
    out = out.slice(end + 1)
    return { text: text.replaceAll("\r\n", "\n"), at: times.get(sha) }
  })
}

// A join drops a blank line at the end, and every save restamps `updated`.
const sameText = (...texts) => new Set(texts.map((text) => text.replace(/\n+$/u, "").replace(UPDATED, ""))).size === 1

// Whether `main`, a version on the default branch, has everything that changed from `held` to `next` on this branch: that change is all
// that made `main` out of `earlier`, the version before it, or `main` has each part in its own place. `isLater` says this branch made
// that change after `main` was committed, so `main` made the same one by itself. When `newest`, the default branch's text now, undoes
// any of it, the branch's was never published.
function hasChange({ git, scratch }, { held, earlier, main, next, newest, isLater }) {
  const [old, there, now, last] = [held, main, next, newest].map(lineCounts)
  const [added, removed] = [[now, old], [old, now]].map(([more, less]) => [...more].filter(([line, times]) => times > (less.get(line) ?? 0)).map(([line]) => line))
  // Counting is quick, and rules out most versions before Git joins anything.
  if (!added.every((line) => there.has(line)) || (removed.length > 0 && !removed.some((line) => (there.get(line) ?? 0) < old.get(line)))) return false
  if (isLater && (removed.some((line) => (last.get(line) ?? 0) >= old.get(line)) || added.some((line) => (last.get(line) ?? 0) < now.get(line)))) return false
  const gives = (sides) => {
    const { text } = joinEdits({ base: held, mine: next, git, scratch, ...sides })
    return text !== undefined && sameText(text, main)
  }
  if (isLater && added.length > 0) {
    const { text } = joinEdits({ base: held, main: newest, mine: next, git, scratch, join: heldPlace })
    if (text === undefined || !sameText(text, newest)) return false
  }
  return (!sameText(earlier, main) && gives({ main: earlier })) || gives({ main, join: heldPlace })
}

// The last of this branch's versions of `file` that the default branch took in: `before`, where the branch left it, when it took none. A
// branch can be published in parts, and then change or undo what was published.
function lastPublished({ git, file, onto, fork, scratch }, before, newest) {
  let held = before
  let earlier = before
  let later = versionsOf(git, file, ["--ancestry-path", `${fork}..HEAD`])
  // After a merge commit, `--first-parent` alone also gives versions from before the merge, which never had this branch's text.
  for (const { text: main, at } of versionsOf(git, file, ["--first-parent", "--ancestry-path", `${fork}..${onto}`])) {
    const left = later
    for (const [i, { text: next, at: made }] of left.entries()) {
      if (sameText(held, next) || !hasChange({ git, scratch }, { held, earlier, main, next, newest, isLater: made > at })) continue
      held = next
      later = left.slice(i + 1)
    }
    earlier = main
  }
  return held
}

// Each place where `head` differs from `before`: the lines it added and those it took out, after the heading they are under, and `without`,
// which is `head` with only that place as it was.
function placesIn({ git, scratch }, before, head) {
  const files = ["before", "head"].map((name) => path.join(scratch, name))
  for (const [i, text] of [before, head].entries()) writeFileSync(files[i], text, "latin1")
  const parts = git(["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-U0", "--", ...files]).out.split(/^(?=@@ )/mu).slice(1)
  const linesAt = (part, sign) => part.split("\n").filter((line) => line.startsWith(sign)).map((line) => line.slice(1))
  const side = (part, sign, text) => {
    const lines = linesAt(part, sign).filter((line) => line.trim() !== "" && !line.startsWith("updated:"))
    const start = Number(new RegExp(`^@@.*? [${sign}](\\d+)`, "u").exec(part)[1])
    const under = text.split("\n").slice(0, start - 1).filter(isHeading).slice(-1)
    return lines.length === 0 || isHeading(lines[0]) ? lines : [...under, ...lines]
  }
  return parts.map((part) => {
    const without = head.split("\n")
    const added = linesAt(part, "+").length
    without.splice(Number(/ \+(\d+)/u.exec(part)[1]) - (added > 0 ? 1 : 0), added, ...linesAt(part, "-"))
    return { lines: side(part, "+", head), removed: side(part, "-", before), without: without.join("\n") }
  })
}

// What `head` added to `before` and what it took out.
function changeIn(tools, before, head) {
  const places = placesIn(tools, before, head)
  return { lines: places.flatMap(({ lines }) => lines), removed: places.flatMap(({ removed }) => removed) }
}

const NOTHING_UNDONE = { lines: [], removed: [], over: null }

// What this branch committed to `file` after the default branch last took its changes in, when a save would undo any of that. Else
// `over`: the branch's changes that `main` reads differently from, or null. Git's history can't say whether `main` took that change
// in and moved on or never had it (#4196), so the save goes through and its answer names them.
function undoneChange({ git, gitDir, file, onto, fork }, texts) {
  const [before, head, main, mine] = texts.map((text) => text.replaceAll("\r\n", "\n"))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  try {
    const held = lastPublished({ git, file, onto, fork, scratch }, before, main)
    const versions = [before, ...versionsOf(git, file, ["--ancestry-path", `${fork}..HEAD`]).map(({ text }) => text)].filter((version) => !sameText(version, head))
    if (versions.length === 0) return NOTHING_UNDONE
    // The order of a log's entries says nothing.
    const said = (text) => (path.posix.basename(file) === "log.md" ? entriesOf(text).map(bare).sort().join("\n") : text)
    const save = (base) => joinEdits({ base, main, mine, git, scratch }).text
    const started = save(head)
    // Whether the save is the same when what changed from `base` to HEAD is this branch's edit as when it is where the save started.
    const keeps = (base) => {
      const edited = save(base)
      return edited !== undefined && started !== undefined && said(edited) === said(started)
    }
    if (!sameText(held, head) && !keeps(held)) return { ...changeIn({ git, scratch }, held, head), over: null }
    if (sameText(main, head)) return NOTHING_UNDONE
    const now = lineCounts(head)
    // Whether the branch only added to `version`, and `main` has all of that in its place. After a line was taken out, one of `main`'s own
    // there may be a new wording of it.
    const has = (version) => {
      if ([...lineCounts(version)].some(([line, times]) => times > (now.get(line) ?? 0))) return false
      const { text } = joinEdits({ base: version, main, mine: head, git, scratch, join: heldPlace })
      return text !== undefined && sameText(text, main)
    }
    const answers = new Map()
    const undoes = (version) => {
      if (!answers.has(version)) answers.set(version, !keeps(version) && !has(version))
      return answers.get(version)
    }
    // One save can undo what several commits did, so each place is asked about by itself. When only all of them together clash, all are named.
    const over = { lines: [], removed: [] }
    for (const version of versions.filter(undoes)) {
      const places = placesIn({ git, scratch }, version, head)
      const undone = places.filter(({ without }) => undoes(without))
      for (const { lines, removed } of undone.length > 0 ? undone : places) {
        if (lines.every((line) => over.lines.includes(line)) && removed.every((line) => over.removed.includes(line))) continue
        over.lines.push(...lines)
        over.removed.push(...removed)
      }
    }
    return over.lines.length + over.removed.length === 0 ? NOTHING_UNDONE : { ...NOTHING_UNDONE, over }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The lines this branch's own commits added to `file`, still in `mine` and not in `main`, which is `onto`'s text; `head` is HEAD's.
 * Such a line was never published, or was published and taken out again, and Git can't say which. So
 * HEAD's version can't stand for what the default branch had, or those lines would read as removed there (#3961).
 * When the text here was made from `commit`, a published version, the lines are this session's additions to it, unless one was
 * published since then and taken out, or the file is marked as holding the branch's own text. `lines` is empty for additions.
 * A count can't see a line `main` has only somewhere else, or one the branch took out or moved (#4051). So when the save would undo
 * any change of the branch's that `main` never took in, that whole change is in `lines` and `removed` too. `over` is a change that
 * may be one of those, which the save doesn't stop for.
 */
function onlyOnBranch({ git, gitDir, spawnGit, top, file, onto, commit, head, main, mine }) {
  const fork = git(["merge-base", "HEAD", onto]).out.trim()
  const left = filesAt(spawnGit, top, fork, [file])?.get(file)
  const texts = [left ? git(["cat-file", "blob", left.sha]).out : "", head, main, mine]
  const [before, , published, here] = texts.map(lineCounts)
  const lines = [...lineCounts(head)].filter(([line, times]) => times > (before.get(line) ?? 0) && (published.get(line) ?? 0) < Math.min(times, here.get(line) ?? 0)).map(([line]) => line)
  if (commit !== "" && !holdsOwnText(git, file)) return { left, lines: lines.length > 0 && publishedSince({ git, file, commit, onto }, lines) ? lines : [], removed: [], over: null }
  const undone = undoneChange({ git, gitDir, file, onto, fork }, texts)
  return { left, lines: [...lines.filter((line) => !undone.lines.includes(line)), ...undone.lines], removed: undone.removed, over: undone.over }
}

// Whether the default branch gained one of `lines` in `file` at any point after `commit`.
function publishedSince({ git, file, commit, onto }, lines) {
  const log = git(["--literal-pathspecs", "log", "--first-parent", "-m", "-p", "-U0", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--format=", `${commit}..${onto}`, "--", file])
  const added = new Set(log.out.split(/\r?\n/u).filter((line) => line.startsWith("+")).map((line) => line.slice(1)))
  return lines.some((line) => added.has(line))
}

const withNewline = (text) => (text === "" || text.endsWith("\n") ? text : `${text}\n`)
const linesOf = (text) => text.replace(/\n$/u, "").split("\n")

// Joins one place both sides changed, or null when they changed or removed the same lines. A line only one side changed is
// that side's; lines added after the old ones are kept from both, main's first and each side's in one piece.
function joinPlace(base, main, mine) {
  const keeps = (side) => base.every((line, i) => side[i] === line)
  if (main.length < base.length || mine.length < base.length) {
    // One side removed lines: that stands when the other left them as they were and only added after them.
    return keeps(mine) ? [...main, ...mine.slice(base.length)] : keeps(main) ? [...mine, ...main.slice(base.length)] : null
  }
  const joined = []
  for (const [i, line] of base.entries()) {
    if (main[i] !== line && mine[i] !== line && main[i] !== mine[i]) return null
    joined.push(main[i] === line ? mine[i] : main[i])
  }
  const [theirs, own] = [main, mine].map((side) => side.slice(base.length))
  const holds = (all, part) => part.every((line, i) => all[i] === line)
  return [...joined, ...(holds(own, theirs) ? [] : theirs), ...(holds(theirs, own) && !holds(own, theirs) ? [] : own)]
}

const HEADER = /^---\r?\n[\s\S]*?\n---\r?$/mu
const UPDATED = /^updated:.*$/mu

// Every save restamps `updated`, so it would always clash. The later stamp goes in all three versions first.
function sameStamp(texts) {
  const stamps = texts.map((text) => (text.startsWith("---") ? UPDATED.exec(HEADER.exec(text)?.[0] ?? "")?.[0] : undefined))
  const [, main, mine] = stamps
  if (main === undefined || mine === undefined) return texts
  const at = (stamp) => Date.parse(stamp.replace(/^updated:|['"]/gu, "").trim())
  const later = at(main) > at(mine) ? main : mine
  return texts.map((text, i) => (stamps[i] === undefined ? text : text.replace(stamps[i], () => later)))
}

// Two sessions adding the same new field would leave a header no tool can read.
function repeatsField(text) {
  const header = text.startsWith("---") ? HEADER.exec(text)?.[0] ?? "" : ""
  const names = [...header.matchAll(/^([\w-]+):/gmu)].map((match) => match[1])
  return new Set(names).size !== names.length
}

const holdsAll = (text, part) => {
  const lines = linesIn(text)
  return [...linesIn(part)].every((line) => lines.has(line))
}

/** Joins two edits of one text, or says where they clash: `{ text }` or `{ clash: { main, mine } }`. A null base is two new files: the one here must have all of main's. */
function joinEdits({ base, main, mine, git, scratch, join = joinPlace }) {
  if (base === null) return holdsAll(mine, main) ? { text: mine } : { clash: { main, mine } }
  const texts = sameStamp([base, main, mine]).map(withNewline)
  const files = ["base", "main", "mine"].map((name) => path.join(scratch, name))
  files.forEach((file, i) => writeFileSync(file, texts[i], "latin1"))
  // Marks longer than any such run in the text can't be mistaken for a line of it.
  let size = 8
  for (const [run] of texts.join("\n").matchAll(/<+|=+|>+|\|+/gu)) size = Math.max(size, run.length + 1)
  const mark = (sign) => sign.repeat(size)
  const run = git(["merge-file", "-p", "--diff3", `--marker-size=${size}`, files[1], files[0], files[2]])
  if (run.status === null || run.status > 127) return { clash: { main, mine } }
  const joined = []
  let place = null
  for (const line of linesOf(run.out)) {
    if (line.startsWith(mark("<"))) place = { main: [], base: [], mine: [], side: "main" }
    else if (place === null) joined.push(line)
    else if (line.startsWith(mark("|"))) place.side = "base"
    else if (line.startsWith(mark("="))) place.side = "mine"
    else if (line.startsWith(mark(">"))) {
      const both = join(place.base, place.main, place.mine)
      if (both === null) return { clash: { main: place.main.join("\n"), mine: place.mine.join("\n") } }
      for (const each of both) joined.push(each)
      place = null
    } else place[place.side].push(line)
  }
  const text = withNewline(joined.join("\n"))
  return repeatsField(text) && !repeatsField(mine) ? { clash: { main, mine } } : { text }
}

// Desk dates every entry, so a `## ` line quoted inside one doesn't start another.
const entriesOf = (text) => text.split(/^(?=## \d{4}-\d\d-\d\d)/mu).filter((part) => part.trim() !== "")
// Only these: in latin1, `trim` would also take the last byte of a letter such as "à".
const bare = (text) => text.replace(/^[\r\n]+|[\r\n]+$/gu, "")

// A log's entries, with each heading apart: a log joined to another before has its heading under the other's last entry. Anything else that follows
// a title belongs to the entry.
const TITLE = /^(?:([^]*[^\n])\n\n+)?(# Log: .*(?:\n\nAppend-only.*)?)$/u
const apart = (part) => {
  const [, before, title] = TITLE.exec(part) ?? []
  return before === undefined ? [part] : [...apart(before), title]
}
const piecesOf = (text) => entriesOf(text).map(bare).flatMap(apart)

/** A log's `base` with the entries both sides have added to it: those are no change of either, wherever each of them put it. */
function withShared(base, main, mine) {
  const times = (text, part) => `\n${text}`.replaceAll("\n", "\n\n").split(part.replaceAll("\n", "\n\n")).length - 1
  const met = new Map()
  const shared = entriesOf(main).flatMap((part) => part.split(/^(?=# Log: )/mu)).map((part) => `\n${bare(part)}\n`).filter((part) => {
    met.set(part, (met.get(part) ?? 0) + 1)
    return met.get(part) > times(base, part) && met.get(part) <= times(mine, part)
  })
  return base === "" ? shared.join("").slice(1) : base + shared.join("")
}

/** A log only grows: this session's new entries go after main's. An edit to an earlier entry is joined like any text. */
function joinLog(sides) {
  const base = sides.base ?? ""
  const { main, mine } = sides
  if (!mine.startsWith(base)) return joinEdits({ ...sides, base: withShared(base, main, mine) })
  const rest = mine.slice(base.length), gained = piecesOf(main), names = gained.map((piece) => piece.split("\n", 1)[0])
  // Where main has a heading with other words under it, the entry above only quotes it, and stays whole.
  const added = entriesOf(rest).map(bare).flatMap((part) => {
    const pieces = apart(part)
    return pieces.slice(1).some((title) => !gained.includes(title) && names.includes(title.split("\n", 1)[0])) ? [part] : pieces
  })
  let text = main
  const isEntry = (part) => part.startsWith("## "), titles = [mine, main].map((side) => /^# Log: .*/u.exec(side)?.[0])
  // Logs of two tasks, such as a renamed one's and another at its new place, each keep their heading.
  if (base === "" && added.length > 0 && !isEntry(added[0]) && (titles.includes(undefined) || titles[0] === titles[1])) {
    // Both sides began the log, so it gets one heading: main's, with the lines only this one has.
    const theirs = entriesOf(main), here = added.shift(), heading = theirs.length > 0 && !isEntry(theirs[0]) ? theirs.shift() : ""
    const held = linesIn(heading), whole = holdsAll(here, heading) ? here : `${bare(heading)}\n${linesOf(here).filter((line) => !held.has(line)).join("\n")}`
    text = `${bare(whole)}\n\n${theirs.join("")}`
  }
  if (base !== "" && added.length > 0 && !isEntry(added[0]) && !TITLE.test(added[0])) {
    // Words added under the last entry belong to that entry, not to the one main has after it.
    if (!main.startsWith(base)) return joinEdits(sides)
    const under = (base + /^[\r\n]*/u.exec(rest)[0] + added.shift()).replace(/[\r\n]+$/u, "")
    // Main has them already only when its line ends there too.
    if (!main.startsWith(under) || /^[^\r\n]/u.test(main.slice(under.length))) text = `${under}\n${main.slice(base.length)}`
  }
  // What main has gained from here already, as often as it has it, isn't added again.
  const isNew = (piece) => {
    const at = gained.indexOf(piece)
    if (at !== -1) gained.splice(at, 1)
    return at === -1
  }
  piecesOf(base).forEach(isNew)
  return { text: added.filter(isNew).reduce((all, piece) => `${bare(all)}\n\n${piece}\n`, text) }
}

// Replay only this checkout's changed topics on the published shelf. Moving the others changes which lessons session start shows first.
function joinLessons({ base, main, mine }) {
  const clash = { clash: { main, mine } }
  const parts = [base ?? "", main, mine].map(lessonEntries)
  const maps = parts.map((entries) => new Map(entries.map(({ topic, line }) => [topic, line])))
  if (maps.some((map, i) => map.size !== parts[i].length)) return clash
  const [old, theirs, ours] = maps
  let text = main
  let replay = base?.trim() ? base : SHELF_HEADER
  for (const topic of new Set([...old.keys(), ...ours.keys()])) {
    const before = old.get(topic), published = theirs.get(topic), local = ours.get(topic)
    if (local === before) continue
    if (published !== before && published !== local) return { clash: { main: published ?? "", mine: local ?? "" } }
    const apply = (to) => local === undefined ? withoutLesson(to, before) : withLesson(to, local, topic).text
    replay = apply(replay)
    if (published !== local) text = apply(text)
  }
  // A manual edit outside the lesson lines must not silently disappear.
  return replay === mine ? { text } : clash
}

const joinFile = (name, sides) => name === "log.md" ? joinLog(sides) : name === SHELF_FILE ? joinLessons(sides) : joinEdits(sides)

/** Joins two edits of the file `name`, as UTF-8: `{ text }`, or `{ clash }` when both changed the same lines. A null `base` is two new files. */
export function joinTexts({ name, base, main, mine, top, gitDir, spawnGit }) {
  const [inside, outside] = [["utf8", "latin1"], ["latin1", "utf8"]].map(([from, to]) => (text) => text === null ? null : Buffer.from(text, from).toString(to))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  try {
    const sides = { base: inside(base), main: inside(main), mine: inside(mine), git: gitIn(spawnGit, top), scratch }
    const { text, clash } = joinFile(name, sides)
    return clash ? { clash } : { text: outside(text) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Where the staged change moves files, as Git pairs them by their text: a map of old path to new path. */
function moves(git, full) {
  const parts = git(["--literal-pathspecs", "diff", "--cached", "-M", "--diff-filter=R", "--name-status", "-z", "HEAD", "--", ...full]).out.split("\0")
  const found = new Map()
  for (let i = 0; i + 2 < parts.length; i += 3) found.set(...parts.slice(i + 1, i + 3).map((name) => Buffer.from(name, "latin1").toString("utf8")))
  return found
}

/**
 * Puts the text of `sha` in `file` on disk. `was` is what the file held when it was staged, or null for a file that isn't
 * there. `text`, when given, is what to write instead. An entry added to the file meanwhile stays at its end, for the next save. Returns null, or why the text isn't there.
 */
function writeOver({ git, gitDir, live, file, sha, was, modeChange, text: given }) {
  const text = given !== undefined ? { status: 0, out: given } : git(["cat-file", "--filters", `--path=${file}`, sha])
  if (text.status !== 0) return text.said
  const folder = path.dirname(live)
  mkdirSync(folder, { recursive: true })
  // Out of the desk when the disk is the same, so a call that is killed leaves nothing a folder save would pick up.
  const near = statSync(gitDir).dev === statSync(folder).dev ? gitDir : folder
  const [fresh, old] = ["new", "old"].map((name) => path.join(near, `desk-newer-text-${process.pid}-${randomBytes(4).toString("hex")}-${name}`))
  let why = null
  try {
    writeFileSync(fresh, text.out, "latin1")
    if (was !== null) {
      const mode = statSync(live).mode
      // Git tracks only the executable bit. Keep the local read/write permissions.
      chmodSync(fresh, modeChange ? (mode & ~0o111) | (Number.parseInt(modeChange, 8) & 0o111 & (mode >> 2)) : mode)
      // A second name for the old file: words added to it up to the swap are still there to read after it.
      try {
        linkSync(live, old)
      } catch {
        copyFileSync(live, old)
      }
    }
    renameWithRetry(fresh, live)
    const now = was === null ? "" : readFileSync(old, "latin1")
    if (was !== null && !now.startsWith(was)) {
      renameWithRetry(old, live)
      why = "the file changed while Desk was saving it"
    } else if (was !== null && now !== was) appendFileSync(live, now.slice(was.length), "latin1")
  } catch (error) {
    why = error.message
  }
  for (const file of [fresh, old]) rmSync(file, { force: true })
  return why
}

/** What the staged `sha` reads as on disk, when the file on disk is that or that with more added after it; else undefined. */
function stagedText({ git, live, file, sha }) {
  const now = existsSync(live) ? readFileSync(live, "latin1") : ""
  if (git(["hash-object", "--", file]).out.trim() === sha) return now
  // With line-ending conversion on, the file may hold either form.
  return [["--filters", `--path=${file}`], ["blob"]].map((how) => git(["cat-file", ...how, sha]))
    .find((staged) => staged.status === 0 && staged.out !== "" && now.startsWith(staged.out))?.out
}

/**
 * Puts what `onto` has and this checkout doesn't into the `track.md`, `log.md` and `LESSONS.md` files about to be published.
 *
 * `entries` is the staged capture (path to `{ mode, sha }`) and `full` the paths asked for, both from the repository's top
 * folder. Returns `{ entries, joined, brought, over }`, with `joined` naming the files that now hold both sessions' text, and `over` the changes this
 * branch committed that the default branch's text replaced in them, each `{ file, commit, lines, removed }`; or
 * `{ clash: { file, target, known, lost, own, main, mine } }` when both changed the same lines (with no texts when they can't be
 * joined for another reason, `lost` when the file here may have been put back to HEAD's version, and `own` when `mine` is text
 * this branch committed that the default branch doesn't have, and `main` text it took out that is still there); or `{ failed }` with the reason. Neither of those publishes anything.
 * `folders` are more places a file may be put, and `found` the files in `full` that only `onto` has. `brought` is each log here that now also holds one
 * from the place its task moved from: `{ home, file, committed }`, with `committed` when text this branch had committed here itself is in it.
 */
export function takeNewerText({ top, gitDir, entries, full, folders = [], found, onto, spawnGit, manualSave }) {
  if (full.every((file) => entries.has(file) && !NEWER_TEXT_FILE.test(file))) return { entries, joined: [], brought: [], over: [] }
  const git = gitIn(spawnGit, top)
  const theirs = filesAt(spawnGit, top, onto, full)
  let held = filesAt(spawnGit, top, "HEAD", full)
  // A branch with no commit yet holds nothing.
  const unborn = held === null && git(["rev-parse", "--verify", "--quiet", "HEAD"]).status === 1
  if (unborn) held = new Map()
  if (theirs === null || held === null) return { failed: "git ls-tree gave no list of the files on the default branch or in this checkout" }
  const next = new Map(entries)
  // What each file was here before this: staged, or only committed.
  const here = new Map(entries)
  const moved = moves(git, full)
  // Only a path this save was asked to publish may be added to it.
  const asked = (file) => [...full, ...folders].some((name) => name === "." || file === name || file.startsWith(`${name}/`))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  const joined = []
  const over = []
  // What each file here will have been made from once it is written: its own path, and the old one when it moved.
  const taken = new Map()
  const brought = []
  // The files this save takes out of their place here, and those as the default branch had them when this branch last took it in.
  const gone = [...theirs.keys()].filter((file) => NEWER_TEXT_FILE.test(file) && held.has(file) && !entries.has(file) && !found.includes(file))
  const shared = gone.length === 0 ? null : filesAt(spawnGit, top, git(["merge-base", "HEAD", onto]).out.trim(), gone)
  // Logs that follow their task's card. They wait until the log at the new place holds what the default branch has there.
  const waiting = new Set()
  const queue = [...theirs]
  try {
    for (const [file, main] of queue) {
      // A lesson changes only text. Each retry takes the latest mode, even if another push restored HEAD's mode.
      const local = here.get(file)
      if (path.posix.basename(file) === SHELF_FILE && REGULAR.test(local?.mode) && REGULAR.test(main.mode) && (!manualSave || main.mode !== held.get(file)?.mode)) {
        next.set(file, { ...local, mode: main.mode })
      }
      if (!NEWER_TEXT_FILE.test(file) || main.sha === here.get(file)?.sha) continue
      // Removing what this branch had of it removes nobody's newer text, whatever the branch then committed to it.
      const head = held.get(file)
      if (gone.includes(file) && shared?.get(file)?.sha === main.sha) {
        const elsewhere = head.sha === main.sha ? {} : ownTextElsewhere({ git, scratch, file, head, main, entries, theirs, full, moved })
        if (elsewhere.failed) return elsewhere
        const { target, own, cut, kept } = elsewhere
        if (target) return { clash: { file, target, known: true, own: true, main: cut.join("\n"), mine: own.join("\n") } }
        // Git takes two short logs for one that moved when they share a few lines. When the new one has nothing of the old one, that was only deleted.
        if (!moved.has(file) || (head.sha !== main.sha && !kept)) continue
      }
      let target = here.has(file) ? file : moved.get(file)
      // Two files can go to one place, so each is joined with what the one before it left there.
      let mine = next.get(target) ?? here.get(target)
      let bring = null
      const from = remembered(git, file)
      // This save never listed a `found` file, so its absence here isn't a removal, whatever this checkout held before.
      const base = found.includes(file) ? null : (from === "" ? head : filesAt(spawnGit, top, from, [file])?.get(file)) ?? null
      const lost = from !== "" && mine && !rewritten.has(keyOf(top, file)) && wasPutBack({ git, head, made: base, mine: here.get(target) })
      if (main.sha === base?.sha && !lost && !holdsOwnText(git, file)) continue
      if (!mine && (!base || from !== "")) {
        // New on main, and never here to remove: it stays with its folder, or goes where its task's card goes. With a `base`, Desk took it in
        // from here before: when the log at the new place has all of that, what the default branch has added since is joined there.
        const folder = `${path.posix.dirname(file)}/`
        const cardLeft = full.includes(`${folder}task.md`) && !entries.has(`${folder}task.md`)
        const stays = [...entries.keys()].some((name) => name.startsWith(folder)) || (found.includes(file) && !cardLeft)
        const card = moved.get(`${folder}task.md`)
        const home = stays ? file : card && path.posix.join(path.posix.dirname(card), path.posix.basename(file))
        if (home && asked(home) && !(base && home === file)) {
          const had = filesAt(spawnGit, top, "HEAD", [home])?.get(home)
          if (home !== file && !waiting.has(file)) {
            waiting.add(file)
            // `entries` has every file staged under `full`, so one that is there and not in `entries` was taken out.
            if (!full.some((name) => name === "." || home === name || home.startsWith(`${name}/`))) {
              const there = filesAt(spawnGit, top, onto, [home])
              if (there === null) return { failed: `git ls-tree did not say whether ${home} is on the default branch` }
              if (had) {
                here.set(home, had)
                held.set(home, had)
              }
              queue.push(...there)
            }
            queue.push([file, main])
            continue
          }
          mine = next.get(home) ?? here.get(home)
          if (!mine && !base) {
            next.set(home, main)
            continue
          }
          // There is a log at the new place too, so the two are joined.
          target = mine && home
          bring = mine && { home, file, had }
        }
      }
      const clash = { file, target: target ?? file, known: Boolean(head), main: "", mine: "" }
      if (!mine || ![main, mine, ...(base ? [base] : [])].every((version) => REGULAR.test(version.mode))) return { clash }
      if (lost) return { clash: { ...clash, lost: true } }
      const texts = [base, main, mine].map((version) => (version ? git(["cat-file", "blob", version.sha]) : { status: 0, out: null }))
      const unread = texts.find((text) => text.status !== 0)
      if (unread) return { failed: `Git could not read ${file}: ${unread.said}` }
      // The entries Desk took in from the old log must be in the one at the new place. Without them, or when it had none, nothing shows that this
      // is that log's next version: the session took them out, or the card only looks like the one that moved.
      const before = bring && base ? entriesOf(texts[0].out) : null
      if (before && !(before.some((part) => part.startsWith("## ")) && before.every((part) => `\n${texts[2].out}`.includes(`\n${bare(part)}`)))) return { clash: { ...clash, target: file } }
      let replaced = null
      if (head) {
        const { lines, removed, over: named } = onlyOnBranch({ git, gitDir, spawnGit, top, file, onto, commit: from, head: base === head ? texts[0].out : git(["cat-file", "blob", head.sha]).out, main: texts[1].out, mine: texts[2].out })
        if (lines.length + removed.length > 0) return { clash: { ...clash, own: true, main: removed.join("\n"), mine: lines.join("\n") } }
        replaced = named
      }
      const sides = { base: texts[0].out, main: texts[1].out, mine: texts[2].out, git, scratch }
      const answer = joinFile(path.posix.basename(file), sides)
      if (answer.clash) return { clash: { ...clash, ...answer.clash } }
      const stored = git(["hash-object", "-w", "--stdin"], Buffer.from(answer.text, "latin1"))
      const sha = stored.out.trim()
      if (sha === "") return { failed: `Git could not store ${target}: ${stored.said}` }
      next.set(target, { mode: mine.mode, sha })
      taken.set(target, [...(taken.get(target) ?? [target]), file])
      // Whether something this branch had committed at the new place is published here for the first time. What it took in from the default branch isn't.
      const textIn = (commit) => git(["cat-file", "blob", `${commit}:${bring.home}`]).out
      const known = bring?.had && [texts[1].out, textIn(onto), textIn(git(["merge-base", "HEAD", onto]).out.trim())].join("\n")
      const committed = Boolean(bring?.had) && ownLines(textIn("HEAD"), known, texts[2].out, { among: tellingLines }).length > 0
      if (replaced !== null && sha !== mine.sha) over.push({ file, commit: git(["rev-parse", "HEAD"]).out.trim(), ...replaced })
      if (bring && (sha !== mine.sha || committed)) brought.push({ home: bring.home, file, committed })
      else if (sha !== mine.sha) joined.push(target)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const changed = [...next].filter(([file, entry]) => entry.sha !== here.get(file)?.sha || entry.mode !== here.get(file).mode)
    .map(([file, entry]) => ({ file, ...entry, old: here.get(file), live: path.join(top, file) }))
  // The file on disk must still be the one that was staged: other text there may be another session's.
  for (const change of changed) {
    change.was = change.old ? stagedText({ git, live: change.live, file: change.file, sha: change.old.sha }) : existsSync(change.live) ? undefined : null
    if (change.was === undefined) return { failed: `${change.file} changed while Desk was saving it` }
  }
  const stage = (lines) => git(["update-index", "--add", "-z", "--index-info"], Buffer.from(lines.join("")))
  if (changed.length > 0) {
    const staged = stage(changed.map(({ mode, sha, file }) => `${mode} ${sha}\t${file}\0`))
    if (staged.status !== 0) return { failed: `Git could not stage the text from the default branch: ${staged.said}` }
  }
  const remember = (file) => rememberVersion({ top, files: taken.get(file) ?? [], commit: onto, spawnGit })
  for (const [i, { file, sha, live, was, mode, old }] of changed.entries()) {
    const why = writeOver({ git, gitDir, live, file, sha, was, modeChange: old?.mode !== mode && mode })
    if (why === null) {
      remember(file)
      taken.delete(file)
      continue
    }
    stage(changed.slice(i).map((change) => (change.old ? `${change.old.mode} ${change.old.sha}\t${change.file}\0` : `0 ${"0".repeat(sha.length)}\t${change.file}\0`)))
    return { failed: `${file} does not have the text from the default branch: ${why}` }
  }
  for (const file of taken.keys()) remember(file)
  // Lets a plain `git diff` see that the files match what is staged.
  if (changed.length > 0) git(["update-index", "-q", "--refresh"])
  return { entries: next, joined, brought, over }
}

/**
 * Brings the log `file` on disk up to the version in `onto`, which Desk has just published with this checkout's entries in it. Text nobody has
 * saved stays in the file around it. A file that can't be joined with it, because both changed the
 * same lines, is left as it is and keeps the version it was made from. The index follows only when the file is then exactly `onto`'s and nobody has staged another
 * version, so that the checkout can move to `onto`. The answer, `{ path, sha, was }`, then says what is staged now and what was before. Otherwise it is null.
 */
export function takeInLog({ top, gitDir, file, onto, before = "", spawnGit }) {
  const git = gitIn(spawnGit, top)
  const live = path.join(top, file)
  const entryIn = (commit) => filesAt(spawnGit, top, commit, [file])?.get(file)
  const read = (entry) => git(["cat-file", "--filters", `--path=${file}`, entry.sha])
  const inHead = entryIn("HEAD")
  const version = entryIn(onto)
  const commit = remembered(git, file)
  const from = commit === "" ? inHead : entryIn(commit)
  const [there, made, held] = [version, from, inHead].map((entry) => (entry ? read(entry) : { status: 0, out: "" }))
  if (!REGULAR.test(version?.mode) || [there, made, held].some((text) => text.status !== 0) || !lstatSync(live, { throwIfNoEntry: false })?.isFile()) return null
  // Where Git writes every line with a carriage return, Desk's own lines have none until the next checkout.
  const converts = there.out.includes("\r\n") && !/(?:^|[^\r])\n/u.test(there.out)
  const plain = (text) => (converts ? text.replaceAll("\r\n", "\n") : text)
  const now = readFileSync(live, "latin1")
  const [main, mine] = [there.out, now].map(plain)
  const { left, lines, removed } = onlyOnBranch({ git, gitDir, spawnGit, top, file, onto, commit, head: plain(held.out), main, mine })
  const own = lines.length + removed.length > 0
  // What the branch committed is then an edit here, and stays.
  const start = commit === "" && own ? (left ? read(left) : { status: 0, out: "" }) : made
  if (start.status !== 0) return null
  const old = plain(start.out) || plain(before)
  const base = withShared(old, main, mine)
  let text = mine
  if (mine !== main && base !== main) {
    const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
    const joined = joinEdits({ base, main, mine, git, scratch })
    rmSync(scratch, { recursive: true, force: true })
    if (joined.clash) return null
    text = joined.text
  }
  const same = text === main
  const out = same ? there.out : converts ? text.replaceAll("\n", "\r\n") : text
  if (text !== mine && writeOver({ git, gitDir, live, file, was: now, text: out }) !== null) return null
  rememberVersion({ top, files: [file], commit: onto, own, spawnGit })
  // The log may also be missing from the index: its removal is staged, or the index was lost. The file is here, so it goes back in.
  const staged = git(["ls-files", "-s", "-z", "--", file]).out
  if (!same || !["", inHead && `${inHead.mode} ${inHead.sha} 0\t${Buffer.from(file, "utf8").toString("latin1")}\0`].includes(staged)) return null
  git(["update-index", "--add", "-z", "--index-info"], Buffer.from(`${version.mode} ${version.sha}\t${file}\0`))
  git(["update-index", "-q", "--refresh"])
  return { path: file, sha: version.sha, was: staged === "" ? { mode: "0", sha: "0".repeat(onto.length) } : inHead }
}
