// A checkout on another branch publishes whole files to the default branch (main-publish.js). When main's `track.md` or
// `log.md` changed since this checkout took it in, publishing the file as it is here would drop that newer text (#3479).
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
import { detailsAndPath, treeLines } from "./cas-commit.js"
import { renameWithRetry } from "./rename-retry.js"

export const NEWER_TEXT_FILE = /(?:^|\/)(?:track|log)\.md$/u
const REGULAR = /^100(?:644|755)$/u
const TIMEOUT_MS = 10_000

function gitIn(spawnGit, top) {
  return (args, input) => {
    const run = spawnGit("git", ["-C", top, ...args], { windowsHide: true, encoding: "latin1", timeout: TIMEOUT_MS, env: gitEnv(), input, maxBuffer: 64 * 1024 * 1024 })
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
const refFor = (file) => `${MADE_FROM}${createHash("sha1").update(file).digest("hex")}`

/** Remembers that the text in `files` here is, or was made from, the version in `commit`. */
export function rememberVersion({ top, files, commit, spawnGit }) {
  const git = gitIn(spawnGit, top)
  for (const file of files) git(["update-ref", refFor(file), commit])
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
export function textMadeFrom({ top, file, onto, spawnGit }) {
  const git = gitIn(spawnGit, top)
  return remembered(git, file) || git(["merge-base", "HEAD", onto]).out.trim() || "HEAD"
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
  const at = located(file, spawnGit)
  return at !== null && at.now !== "" && at.now === at.made
}

// Files that held a known version just before this process rewrote them, so what the new text lacks was removed on purpose.
const rewritten = new Set()
const keyOf = (top, file) => `${top}\0${file}`

/** Call it when a save of `files` ends, published or not: later text in them may come from anyone. */
export function saveEnded(top, files) {
  for (const file of files) rewritten.delete(keyOf(top, file))
}

/**
 * Call it just before a tool writes a `track.md` or `log.md`. The file may have been put back to an older version
 * (`git restore`, `git stash`), taken from the default branch, or deleted. That only shows until the write: without this,
 * everything newer would look removed by this session. `rewrite` says the tool replaces the text instead of adding to it.
 * True when the file is a `track.md` or `log.md` in a Git checkout.
 */
export function beforeWrite(file, { spawnGit = spawnSync, rewrite = false }) {
  if (!NEWER_TEXT_FILE.test(file.split(path.sep).join("/"))) return false
  const at = located(file, spawnGit)
  if (at === null) return false
  const { git, top, rel, commit, now } = at
  const remember = (from) => git(["update-ref", refFor(rel), from])
  if (now === "") {
    // Nothing is there, so the new text is made from no version: the ref names an empty folder.
    if (commit !== "") remember(git(["hash-object", "-t", "tree", "-w", "--stdin"], "").out.trim())
    return true
  }
  if (now !== at.made) {
    if (now === at.blob("HEAD")) {
      // A log committed on this branch still holds the version it was made from. One put back to HEAD's version lacks what came after it.
      const holdsMade = path.basename(file) === "log.md" && holdsAll(...["HEAD", commit].map((from) => git(["cat-file", "blob", `${from}:${rel}`]).out))
      if (commit !== "" && !holdsMade) remember("HEAD")
      return true
    }
    const versions = ["refs/remotes/origin/HEAD", commit].filter(Boolean)
      .flatMap((tip) => git(["--literal-pathspecs", "log", "--raw", "--no-abbrev", "--no-renames", "--format=%H", `HEAD..${tip}`, "--", rel]).out.split(/\n(?=[0-9a-f]{40,64}\n)/u))
    const same = versions.find((version) => new RegExp(` ${now} [A-Z]`, "u").test(version))
    if (!same) return true
    remember(same.trim().split("\n")[0])
  }
  if (rewrite) rewritten.add(keyOf(top, rel))
  return true
}

const linesIn = (text) => new Set(text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("updated:")))

const changes = (before, after) => ({ added: [...after].filter((line) => !before.has(line)), removed: [...before].filter((line) => !after.has(line)) })

/**
 * True when none of what changed between HEAD's version and `made` is in `mine` any more. A file edited by hand after
 * `git restore` looks like that, and so does one whose session took those changes out, so nobody can tell which it was.
 */
function wasPutBack({ git, head, made, mine }) {
  const [now, before, here] = [made, head, mine].map((blob) => linesIn(blob ? git(["cat-file", "blob", blob.sha]).out : ""))
  const { added, removed } = changes(before, now)
  return added.length + removed.length > 0 && !added.some((line) => here.has(line)) && removed.every((line) => here.has(line))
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
function joinEdits({ base, main, mine, git, scratch }) {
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
      const both = joinPlace(place.base, place.main, place.mine)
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

// How often each line of `texts` is there. Blank lines and `updated`, which every save restamps, don't count.
function countLines(texts) {
  const counts = new Map()
  for (const line of texts.join("\n").split(/\r?\n/u)) if (line.trim() !== "" && !line.startsWith("updated:")) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
}

// The lines `after` has more often than `before`, with how much more.
const extraLines = (before, after) => new Map([...after].map(([line, times]) => [line, times - (before.get(line) ?? 0)]).filter(([, times]) => times > 0))
const inBoth = (one, other) => new Map([...one].map(([line, times]) => [line, Math.min(times, other.get(line) ?? 0)]))

/** Where the lists `before` and `after` differ: `{ same }` for an item in both, in `after`'s form, or `{ removed, added }`. */
function places(before, after) {
  const [was, is] = [before, after].map((items) => items.map(bare))
  // Most of a long file is the same, and only the rest is worth comparing item by item.
  const first = was.findIndex((item, i) => item !== is[i])
  const begin = first < 0 ? was.length : first
  const [high, wide] = [was.length - begin + 1, is.length - begin + 1]
  const longest = new Uint32Array(high * wide)
  const at = (i, j) => longest[(i - begin) * wide + j - begin]
  for (let i = was.length - 1; i >= begin; i--) {
    for (let j = is.length - 1; j >= begin; j--) longest[(i - begin) * wide + j - begin] = was[i] === is[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
  }
  const found = after.slice(0, begin).map((same) => ({ same }))
  let [i, j] = [begin, begin]
  while (i < was.length || j < is.length) {
    if (i < was.length && was[i] === is[j]) {
      found.push({ same: after[j++] })
      i++
      continue
    }
    if (found.at(-1)?.removed === undefined) found.push({ removed: [], added: [] })
    if (j === is.length || (i < was.length && at(i + 1, j) >= at(i, j + 1))) found.at(-1).removed.push(before[i++])
    else found.at(-1).added.push(after[j++])
  }
  return found
}

// `lines` one by one, each with the blank lines before it.
const singly = (lines) => lines.reduce((parts, line) => {
  if (parts.length === 0 || parts.at(-1).some((each) => each.trim() !== "")) parts.push([])
  parts.at(-1).push(line)
  return parts
}, [])

// The ways to see one place as separate changes: all of it, line by line from its start, or line by line from its end.
function readings({ removed, added }, isLog) {
  const whole = [{ removed, added }]
  const gone = (lines) => singly(lines).map((part) => ({ removed: part, added: [] }))
  const come = (lines) => singly(lines).map((part) => ({ removed: [], added: part }))
  const pairs = Math.min(removed.length, added.length)
  const pair = (from, to) => ({ removed: [removed[from]], added: [added[to]] })
  const [r, a] = [removed.length - pairs, added.length - pairs]
  const steps = [...Array(pairs).keys()]
  return [
    whole,
    [...steps.map((i) => pair(i, i)), ...gone(removed.slice(pairs)), ...come(added.slice(pairs))],
    [...gone(removed.slice(0, r)), ...come(added.slice(0, a)), ...steps.map((i) => pair(r + i, a + i))],
    // Entries of a log don't replace each other.
    ...(isLog ? [[...gone(removed), ...come(added)]] : []),
  ]
}

/**
 * `text` with those of its differences from `next` that `left` accounts for: the lines the default branch has gained and lost, with how often.
 * What is used is taken off `left`. A change that isn't in there stays out, wherever it is in the file.
 */
function settle(text, next, left, isLog) {
  if (text === next) return text
  const parts = isLog ? entriesOf : (whole) => whole.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const kept = []
  let used = false
  for (const place of places(parts(text), parts(next))) {
    if (place.same !== undefined) {
      kept.push(place.same)
      continue
    }
    let best = { size: 0, kept: place.removed, left }
    // A track that is new here is taken whole or not at all: two sessions' tracks share lines from their template.
    for (const reading of readings(place, isLog).slice(0, text === "" && !isLog ? 1 : undefined)) {
      const answer = { size: 0, kept: [], left }
      for (const { removed, added } of reading) {
        const [before, after] = [removed, added].map(countLines)
        const change = { gained: extraLines(before, after), lost: extraLines(after, before) }
        const sides = Object.keys(change)
        const size = sides.reduce((sum, side) => [...change[side].values()].reduce((all, times) => all + times, sum), 0)
        const taken = size > 0 && sides.every((side) => [...change[side]].every(([line, times]) => (answer.left[side].get(line) ?? 0) >= times))
        answer.kept.push(...(taken ? added : removed))
        if (!taken) continue
        answer.size += size
        answer.left = Object.fromEntries(sides.map((side) => [side, new Map([...answer.left[side]].map(([line, times]) => [line, times - (change[side].get(line) ?? 0)]))]))
      }
      if (answer.size > best.size) best = answer
    }
    if (best.size > 0) used = true
    Object.assign(left, best.left)
    kept.push(...best.kept)
  }
  return used ? kept.map((part, i) => (i < kept.length - 1 ? withNewline(part) : part)).join("") : text
}

/**
 * Follows this branch's texts of a file, `versions` from oldest to newest, from the text they began with, and takes from each what the default branch has
 * had by its `history`. Each change there answers one change here, so text that is added, removed and added again here is new the second time.
 * Returns the text both have had, and `last`, the position after the last version that something was taken from.
 */
function follow([start, ...versions], history, isLog) {
  const [gained, lost] = ["+", "-"].map((sign) => countLines(history.split("\n").filter((line) => line.startsWith(sign)).map((line) => line.slice(1))))
  const left = { gained, lost }
  let [text, last] = [start, 0]
  for (const [i, version] of versions.entries()) {
    const next = settle(text, version, left, isLog)
    if (next !== text) last = i + 1
    text = next
  }
  return { text, last }
}

/** The file's text in each of `commits`, "" where it isn't there, read in one call. */
function textsIn(git, commits, file) {
  const run = git(["cat-file", "--batch"], Buffer.from(commits.map((commit) => `${commit}:${file}\n`).join("")))
  if (run.status !== 0) return { said: run.said }
  let at = 0
  return { texts: commits.map(() => {
    const end = run.out.indexOf("\n", at)
    const size = / blob (\d+)$/u.exec(run.out.slice(at, end))?.[1]
    const text = size === undefined ? "" : run.out.slice(end + 1, end + 1 + Number(size))
    at = end + 1 + (size === undefined ? 0 : text.length + 1)
    return text
  }) }
}

/**
 * `made`, the text a file here was made from, with what this branch has committed in it and the default branch has already had. A squash merge takes
 * a branch's text without its commits, so Git still counts that text as new here, and a save would put back what was removed there since (#3794).
 * `onto`'s own history says what it has had. A remembered version already holds what was settled up to then, so only what was taken after it is added,
 * where `mine`, the text here now, has it. Returns `{ text }`, or `{ said }` with Git's reason when it could not say.
 */
function withTaken({ git, file, onto, made, mine }) {
  if (git(["merge-base", "HEAD", onto]).out.trim() === "") return { text: made }
  const listed = git(["--literal-pathspecs", "rev-list", "--topo-order", "--reverse", `${onto}..HEAD`, "--", file])
  if (listed.status !== 0) return { said: listed.said }
  const commits = listed.out.split("\n").filter(Boolean)
  if (commits.length === 0) return { text: made }
  // Where this branch's first change began, which a later merge of the default branch into this one doesn't move.
  const start = git(["merge-base", commits[0], onto]).out.trim()
  // Only the default branch's own steps: a merge would otherwise count its lines twice.
  const historyTo = (tip) => git(["--literal-pathspecs", "log", "--first-parent", "-m", "-p", "-U0", "--text", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", `${start}..${tip}`, "--", file])
  const from = remembered(git, file)
  const [since, until] = [from === "" ? { status: 0, out: "" } : historyTo(from), historyTo(onto)]
  const stored = textsIn(git, [start, ...commits], file)
  const said = [since, until].find((answer) => answer.status !== 0)?.said ?? stored.said
  if (said) return { said }
  const isLog = path.posix.basename(file) === "log.md"
  const [settled, taken] = [since, until].map((history) => follow(stored.texts, history.out, isLog))
  if (taken.last < settled.last) return { text: made }
  const [then, now, held] = [settled.text, taken.text, made ?? ""].map((text) => countLines([text]))
  const left = { gained: inBoth(extraLines(then, now), extraLines(held, now)), lost: inBoth(extraLines(now, then), extraLines(now, held)) }
  // What the text here no longer has is taken as the branch had it.
  const text = [mine, taken.text].reduce((base, next) => settle(base, next, left, isLog), made ?? "")
  return { text: text === "" ? made : text }
}

/** A log only grows: this session's new entries go after main's. An edit to an earlier entry is joined like any text. */
function joinLog(sides) {
  const base = sides.base ?? ""
  const { main, mine } = sides
  if (!mine.startsWith(base)) return joinEdits({ ...sides, base })
  const added = entriesOf(mine.slice(base.length))
  let text = main
  if (base !== "" && added.length > 0 && !added[0].startsWith("## ")) {
    // Words added under the last entry belong to that entry, not to the one main has after it.
    if (!main.startsWith(base)) return joinEdits(sides)
    const under = base + added.shift()
    if (!main.startsWith(under)) text = `${under.replace(/[\r\n]+$/u, "")}\n${main.slice(base.length)}`
  }
  // What main has gained from here already, as often as it has it, isn't added again.
  const gained = entriesOf(main).map(bare)
  const take = (part) => gained.includes(bare(part)) && gained.splice(gained.indexOf(bare(part)), 1)
  entriesOf(base).forEach(take)
  return { text: added.filter((part) => !take(part)).reduce((all, part) => `${bare(all)}\n\n${withNewline(part.replace(/^[\r\n]+/u, ""))}`, text) }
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
function writeOver({ git, gitDir, live, file, sha, was, text: given }) {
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
      chmodSync(fresh, statSync(live).mode)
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
 * Puts what `onto` has and this checkout doesn't into the `track.md` and `log.md` files about to be published.
 *
 * `entries` is the staged capture (path to `{ mode, sha }`) and `full` the paths asked for, both from the repository's top
 * folder. Returns `{ entries, joined }`, with `joined` naming the files that now hold both sessions' text; or
 * `{ clash: { file, target, known, lost, main, mine } }` when both changed the same lines (with no texts when they can't be
 * joined for another reason, and `lost` when the file here may have been put back to HEAD's version); or `{ failed }` with the reason. Neither of those publishes anything.
 */
export function takeNewerText({ top, gitDir, entries, full, onto, spawnGit }) {
  if (full.every((file) => entries.has(file) && !NEWER_TEXT_FILE.test(file))) return { entries, joined: [] }
  const git = gitIn(spawnGit, top)
  const theirs = filesAt(spawnGit, top, onto, full)
  let held = filesAt(spawnGit, top, "HEAD", full)
  // A branch with no commit yet holds nothing.
  const unborn = held === null && git(["rev-parse", "--verify", "--quiet", "HEAD"]).status === 1
  if (unborn) held = new Map()
  if (theirs === null || held === null) return { failed: "git ls-tree gave no list of the files on the default branch or in this checkout" }
  const next = new Map(entries)
  const moved = moves(git, full)
  // The last commit this branch shares with the default branch: text it has committed since then is not published yet.
  const shared = git(["merge-base", "HEAD", onto]).out.trim() || "HEAD"
  // Only a path this save was asked to publish may be added to it.
  const asked = (file) => full.some((name) => name === "." || file === name || file.startsWith(`${name}/`))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  const joined = []
  // What each file here will have been made from once it is written: its own path, and the old one when it moved.
  const taken = new Map()
  try {
    for (const [file, main] of theirs) {
      if (!NEWER_TEXT_FILE.test(file) || main.sha === entries.get(file)?.sha) continue
      const head = held.get(file)
      const target = entries.has(file) ? file : moved.get(file)
      const mine = entries.get(target)
      const from = remembered(git, file)
      const base = (unborn ? undefined : filesAt(spawnGit, top, from || shared, [file])?.get(file)) ?? null
      const lost = from !== "" && mine && !rewritten.has(keyOf(top, file)) && wasPutBack({ git, head, made: base, mine })
      // Main may hold the same text again only because it removed what this branch had brought it.
      const same = main.sha === base?.sha && !lost
      if (same && ![main, mine].every((version) => REGULAR.test(version?.mode))) continue
      if (!mine && !base) {
        // New on main, and never here to remove: it stays with its folder, or goes where its task's card goes.
        const folder = `${path.posix.dirname(file)}/`
        const card = moved.get(`${folder}task.md`)
        const home = [...entries.keys()].some((name) => name.startsWith(folder)) ? file : card && path.posix.join(path.posix.dirname(card), path.posix.basename(file))
        if (home && asked(home)) {
          next.set(home, main)
          continue
        }
      }
      const clash = { file, target: target ?? file, known: Boolean(head), main: "", mine: "" }
      if (!mine || ![main, mine, ...(base ? [base] : [])].every((version) => REGULAR.test(version.mode))) return { clash }
      if (lost) return { clash: { ...clash, lost: true } }
      const texts = [base, main, mine].map((version) => (version ? git(["cat-file", "blob", version.sha]) : { status: 0, out: null }))
      const unread = texts.find((text) => text.status !== 0)
      if (unread) return { failed: `Git could not read ${file}: ${unread.said}` }
      // A file made from no version, because it was deleted here, starts from none.
      const started = from !== "" && base === null ? { text: null } : withTaken({ git, file, onto, made: texts[0].out, mine: texts[2].out })
      if (started.said) return { failed: `Git could not read the default branch's history of ${file}: ${started.said}` }
      const old = started.text
      if (same && old === texts[0].out) continue
      const sides = { base: old, main: texts[1].out, mine: texts[2].out, git, scratch }
      const answer = path.posix.basename(file) === "log.md" ? joinLog(sides) : joinEdits(sides)
      if (answer.clash) return { clash: { ...clash, ...answer.clash } }
      const stored = git(["hash-object", "-w", "--stdin"], Buffer.from(answer.text, "latin1"))
      const sha = stored.out.trim()
      if (sha === "") return { failed: `Git could not store ${target}: ${stored.said}` }
      next.set(target, { mode: mine.mode, sha })
      taken.set(target, [file, target])
      if (sha !== mine.sha) joined.push(target)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const changed = [...next].filter(([file, entry]) => entry.sha !== entries.get(file)?.sha)
    .map(([file, entry]) => ({ file, ...entry, old: entries.get(file), live: path.join(top, file) }))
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
  for (const [i, { file, sha, live, was }] of changed.entries()) {
    const why = writeOver({ git, gitDir, live, file, sha, was })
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
  return { entries: next, joined }
}

/**
 * Brings the log `file` on disk up to the version in `onto`, which Desk has just published with this checkout's entries in it. Text nobody has
 * saved, and text only this branch has, stays in the file around it. A file that can't be joined with it (both changed the same lines) is left as it is,
 * and keeps the version it was made from. The index follows only when the file is then exactly `onto`'s and nobody has staged another
 * version, so that the checkout can move to `onto`. The answer, `{ path, sha, was }`, then says what is staged now and what was before. Otherwise it is null.
 */
export function takeInLog({ top, gitDir, file, onto, spawnGit }) {
  const git = gitIn(spawnGit, top)
  const live = path.join(top, file)
  const entryIn = (commit) => filesAt(spawnGit, top, commit, [file])?.get(file)
  const read = (entry) => git(["cat-file", "--filters", `--path=${file}`, entry.sha])
  const inHead = entryIn("HEAD")
  const version = entryIn(onto)
  const from = entryIn(textMadeFrom({ top, file, onto, spawnGit }))
  const [there, made] = [version, from].map((entry) => (entry && REGULAR.test(entry.mode) ? read(entry) : { status: entry ? null : 0, out: "" }))
  if (!version || there.status !== 0 || made.status !== 0 || !lstatSync(live, { throwIfNoEntry: false })?.isFile()) return null
  // Where Git writes every line with a carriage return, Desk's own lines have none until the next checkout.
  const converts = there.out.includes("\r\n") && !/(?:^|[^\r])\n/u.test(there.out)
  const plain = (text) => (converts ? text.replaceAll("\r\n", "\n") : text)
  const now = readFileSync(live, "latin1")
  const [main, mine] = [there.out, now].map(plain)
  const taken = mine === main ? { text: "" } : withTaken({ git, file, onto, made: plain(made.out), mine })
  if (taken.said) return null
  const old = taken.text
  // What both sides have added is no change of either, wherever each of them put it.
  const times = (text, part) => `\n${text}`.replaceAll("\n", "\n\n").split(part.replaceAll("\n", "\n\n")).length - 1
  const met = new Map()
  const shared = entriesOf(main).flatMap((part) => part.split(/^(?=# Log: )/mu)).map((part) => `\n${bare(part)}\n`).filter((part) => {
    met.set(part, (met.get(part) ?? 0) + 1)
    return met.get(part) > times(old, part) && met.get(part) <= times(mine, part)
  })
  const base = old === "" ? shared.join("").slice(1) : old + shared.join("")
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
  rememberVersion({ top, files: [file], commit: onto, spawnGit })
  // The log may also be missing from the index: its removal is staged, or the index was lost. The file is here, so it goes back in.
  const staged = git(["ls-files", "-s", "-z", "--", file]).out
  if (!same || !["", inHead && `${inHead.mode} ${inHead.sha} 0\t${Buffer.from(file, "utf8").toString("latin1")}\0`].includes(staged)) return null
  git(["update-index", "--add", "-z", "--index-info"], Buffer.from(`${version.mode} ${version.sha}\t${file}\0`))
  git(["update-index", "-q", "--refresh"])
  return { path: file, sha: version.sha, was: staged === "" ? { mode: "0", sha: "0".repeat(onto.length) } : inHead }
}
