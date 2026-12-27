// A checkout on another branch publishes whole files to the default branch (main-publish.js). When main's `track.md` or
// `log.md` changed since this checkout took it in, publishing the file as it is here would drop that newer text (#3479).
// `takeNewerText` puts both in the staged file and the file on disk BEFORE anything is published, so every later step (the
// push, a rejected push, a retry, bringing the checkout up to date) handles one ordinary save. What was taken in is
// remembered (`TAKEN_IN`), so a save that is refused after that can be tried again.
//
// Two sessions' separate changes are joined. Where both changed the same lines, nothing is published: main keeps the
// other session's text, this file keeps this session's, and the answer shows both.
//
// Text is read and written as latin1, so bytes that aren't valid UTF-8 come back exactly as they were.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { gitEnv } from "../runtime/deliver.js"
import { treeLines } from "./cas-commit.js"
import { renameWithRetry } from "./rename-retry.js"
import { readToolCommits } from "./tool-commits.js"

export const NEWER_TEXT_FILE = /(?:^|\/)(?:track|log)\.md$/u
const REGULAR = /^100(?:644|755)$/u
const TIMEOUT_MS = 10_000

function gitIn(spawnGit, top) {
  return (args, input) => {
    const run = spawnGit("git", ["-C", top, ...args], { windowsHide: true, encoding: "latin1", timeout: TIMEOUT_MS, env: gitEnv(), input, maxBuffer: 64 * 1024 * 1024 })
    return { status: run.error ? null : run.status, out: String(run.stdout ?? "") }
  }
}

/** The files at `paths` in `commit`, as a map of path to `{ mode, sha }`; null when Git can't say. */
function filesAt(spawnGit, top, commit, paths) {
  const lines = treeLines(spawnGit, top, commit, paths)
  return lines && new Map(lines.map((line) => {
    const [meta, file] = line.split("\t")
    const [mode, sha] = meta.split(" ")
    return [file, { mode, sha }]
  }))
}

// One private ref per file, for this checkout only: the last commit on the default branch whose text was put into the file here.
const TAKEN_IN = "refs/worktree/desk-taken-in/"
const refFor = (file) => `${TAKEN_IN}${createHash("sha1").update(file).digest("hex")}`

/**
 * The newest commit HEAD doesn't have yet whose text this checkout put in `file` or published from here (a branch with its
 * own commits stays behind what it publishes). `published` says which. Undefined when there is none.
 */
function lastKnown({ git, top, onto, file, range = `HEAD..${onto}` }) {
  const own = readToolCommits(top)
  const taken = git(["rev-parse", "--verify", "--quiet", refFor(file)]).out.trim()
  const commit = git(["--literal-pathspecs", "log", "--format=%H", range, "--", file]).out.split("\n").find((id) => id !== "" && (own.has(id) || id === taken))
  return commit && { commit, published: commit !== taken }
}

const linesIn = (text) => text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("updated:"))

/**
 * The version of `file` that this session's text was made from: `{ mode, sha }`, or null when there is none. It is the last
 * known one, unless the file here was put back to HEAD's since (`git restore`, `git stash`): then most of what that version
 * added is missing here, and taking it as the base would read as this session removing it.
 */
function madeFrom({ git, spawnGit, top, onto, file, head, mine, range }) {
  const known = lastKnown({ git, top, onto, file, range })
  if (!known) return head ?? null
  const version = filesAt(spawnGit, top, known.commit, [file])?.get(file) ?? null
  if (version === null || !mine) return version
  const read = (blob) => (blob ? git(["cat-file", "blob", blob.sha]).out : "")
  // A log only grows, so all of the last version counts. In a track this session may undo its own edit, so only others' text does.
  const added = known.published && path.posix.basename(file) === "track.md" ? filesAt(spawnGit, top, `${known.commit}^`, [file])?.get(file) : version
  const before = new Set(linesIn(read(head)))
  const here = new Set(linesIn(read(mine)))
  const lines = linesIn(read(added)).filter((line) => !before.has(line))
  return lines.filter((line) => here.has(line)).length * 2 >= lines.length ? version : head ?? null
}

/** True when `file` (absolute) holds exactly what this checkout last published, so nobody's unsaved text is in it. */
export function asPublished(file, spawnGit = spawnSync) {
  const dir = path.dirname(file)
  const text = (run) => Buffer.from(run.out, "latin1").toString("utf8")
  const [top, prefix] = text(gitIn(spawnGit, dir)(["rev-parse", "--show-toplevel", "--show-prefix"])).split("\n")
  const git = gitIn(spawnGit, top)
  const onto = git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]).out.trim()
  const rel = `${prefix}${path.basename(file)}`
  const known = onto === "" ? undefined : lastKnown({ git, top, onto, file: rel })
  const held = known?.published ? filesAt(spawnGit, top, known.commit, [rel])?.get(rel) : undefined
  return held !== undefined && git(["hash-object", "--", rel]).out.trim() === held.sha
}

const withNewline = (text) => (text === "" || text.endsWith("\n") ? text : `${text}\n`)
const linesOf = (text) => (text === "" ? [] : text.replace(/\n$/u, "").split("\n"))

// Joins one place both sides changed, or null when they changed the same lines. A line only one side changed is that
// side's; lines added after the old ones are kept from both, main's first and each side's in one piece.
function joinPlace(base, main, mine) {
  const holds = (all, part) => part.every((line, i) => all[i] === line)
  if (holds(mine, main)) return mine
  if (holds(main, mine)) return main
  if (main.length < base.length || mine.length < base.length) return null
  const joined = []
  for (const [i, line] of base.entries()) {
    if (main[i] !== line && mine[i] !== line && main[i] !== mine[i]) return null
    joined.push(main[i] === line ? mine[i] : main[i])
  }
  return [...joined, ...main.slice(base.length), ...mine.slice(base.length)]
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

/** Joins two edits of one text, or says where they clash: `{ text }` or `{ clash: { main, mine } }`. A null base is two new files. */
function joinEdits({ base, main, mine, git, scratch }) {
  if (base === null) return main === mine ? { text: main } : { clash: { main, mine } }
  const texts = sameStamp([base, main, mine]).map(withNewline)
  const files = ["base", "main", "mine"].map((name) => path.join(scratch, name))
  files.forEach((file, i) => writeFileSync(file, texts[i], "latin1"))
  // Marks longer than any such run in the text can't be mistaken for a line of it.
  const size = 1 + Math.max(7, ...texts.flatMap((text) => (text.match(/<+|=+|>+|\|+/gu) ?? []).map((run) => run.length)))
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
      joined.push(...both)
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
  // What main already has from here comes first.
  const there = new Set(entriesOf(main).map(bare))
  while (added.length > 0 && there.has(bare(added[0]))) added.shift()
  return { text: added.reduce((all, part) => `${bare(all)}\n\n${withNewline(part.replace(/^[\r\n]+/u, ""))}`, text) }
}

// Where a file that this change moves away goes: the new file whose path ends most like it, so each log of a renamed
// track finds its own task's folder.
function movedTo(file, added) {
  const from = file.split("/").reverse()
  const alike = (to) => {
    const at = to.split("/").reverse().findIndex((part, i) => part !== from[i])
    return at === -1 ? to.length : at
  }
  return added.filter((to) => alike(to) > 0).sort((a, b) => alike(b) - alike(a))[0]
}

/**
 * Puts the text of `sha` in `file` on disk. `was` is what the file held when it was staged, or null for a file that isn't
 * there. An entry added to the file meanwhile stays at its end, for the next save. False when anything else changed it.
 */
function writeOver({ git, live, file, sha, was }) {
  const [fresh, old] = ["new", "old"].map((name) => `${live}.desk-${process.pid}-${name}`)
  const text = git(["cat-file", "--filters", `--path=${file}`, sha])
  if (text.status !== 0) return false
  try {
    mkdirSync(path.dirname(live), { recursive: true })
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
    if (was === null) return true
    const now = readFileSync(old, "latin1")
    if (now.startsWith(was)) {
      if (now !== was) appendFileSync(live, now.slice(was.length), "latin1")
      return true
    }
    renameWithRetry(old, live)
    return false
  } catch {
    return false
  } finally {
    for (const file of [fresh, old]) rmSync(file, { force: true })
  }
}

/** What the staged `sha` reads as on disk, when the file on disk is that or that with more added after it; else undefined. */
function stagedText({ git, live, file, sha }) {
  const now = existsSync(live) ? readFileSync(live, "latin1") : ""
  if (git(["hash-object", "--", file]).out.trim() === sha) return now
  const staged = git(["cat-file", "--filters", `--path=${file}`, sha])
  return staged.status === 0 && staged.out !== "" && now.startsWith(staged.out) ? staged.out : undefined
}

/**
 * Puts what `onto` has and this checkout doesn't into the `track.md` and `log.md` files about to be published.
 *
 * `entries` is the staged capture (path to `{ mode, sha }`) and `full` the paths asked for, both from the repository's top
 * folder. Returns `{ entries, joined }`, with `joined` naming the files that now hold both sessions' text; or
 * `{ clash: { file, target, known, main, mine } }` when both changed the same lines (with no texts when they can't be joined for
 * another reason); or `{ failed }` with the reason. Neither of those publishes anything.
 */
export function takeNewerText({ top, gitDir, entries, full, onto, spawnGit }) {
  if (full.every((file) => entries.has(file) && !NEWER_TEXT_FILE.test(file))) return { entries, joined: [] }
  const git = gitIn(spawnGit, top)
  const theirs = filesAt(spawnGit, top, onto, full)
  let held = filesAt(spawnGit, top, "HEAD", full)
  // A branch with no commit yet holds nothing.
  const unborn = held === null && git(["rev-parse", "--verify", "--quiet", "HEAD"]).status === 1
  if (unborn) held = new Map()
  if (theirs === null || held === null) return { failed: "Git could not list the files on the default branch or in this checkout" }
  const range = unborn ? onto : `HEAD..${onto}`
  const next = new Map(entries)
  const fresh = [...entries.keys()].filter((file) => !held.has(file) && !theirs.has(file))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  const joined = []
  const taken = []
  try {
    for (const [file, main] of theirs) {
      if (!NEWER_TEXT_FILE.test(file) || main.sha === entries.get(file)?.sha) continue
      const head = held.get(file)
      const target = entries.has(file) ? file : movedTo(file, fresh.filter((to) => NEWER_TEXT_FILE.test(to)))
      const mine = entries.get(target)
      const base = madeFrom({ git, spawnGit, top, onto, file, head, mine, range })
      if (main.sha === base?.sha) continue
      if (!mine && !base) {
        // New on main, and never here to remove: it stays with its folder, or goes where its task's card goes.
        const folder = `${path.posix.dirname(file)}/`
        const card = movedTo(`${folder}task.md`, fresh.filter((to) => path.posix.basename(to) === "task.md"))
        const home = [...entries.keys()].some((name) => name.startsWith(folder)) ? file : card && path.posix.join(path.posix.dirname(card), path.posix.basename(file))
        if (home) {
          next.set(home, main)
          continue
        }
      }
      const clash = { file, target: target ?? file, known: Boolean(head), main: "", mine: "" }
      if (!mine || ![main, mine, ...(base ? [base] : [])].every((version) => REGULAR.test(version.mode))) return { clash }
      const texts = [base, main, mine].map((version) => (version ? git(["cat-file", "blob", version.sha]) : { status: 0, out: null }))
      if (texts.some((text) => text.status !== 0)) return { failed: `Git could not read ${file}` }
      const sides = { base: texts[0].out, main: texts[1].out, mine: texts[2].out, git, scratch }
      const answer = path.posix.basename(file) === "log.md" ? joinLog(sides) : joinEdits(sides)
      if (answer.clash) return { clash: { ...clash, ...answer.clash } }
      const sha = git(["hash-object", "-w", "--stdin"], Buffer.from(answer.text, "latin1")).out.trim()
      if (sha === "") return { failed: `Git could not store ${target}` }
      next.set(target, { mode: mine.mode, sha })
      taken.push(file)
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
  const stage = (lines) => lines.length === 0 || git(["update-index", "--add", "-z", "--index-info"], Buffer.from(lines.join(""))).status === 0
  if (!stage(changed.map(({ mode, sha, file }) => `${mode} ${sha}\t${file}\0`))) return { failed: "Git could not stage the text from the default branch" }
  for (const file of taken) git(["update-ref", refFor(file), git(["--literal-pathspecs", "log", "-1", "--format=%H", onto, "--", file]).out.trim()])
  for (const [i, { file, sha, live, was }] of changed.entries()) {
    if (writeOver({ git, live, file, sha, was })) continue
    stage(changed.slice(i).map((change) => (change.old ? `${change.old.mode} ${change.old.sha}\t${change.file}\0` : `0 ${"0".repeat(sha.length)}\t${change.file}\0`)))
    return { failed: `Desk could not write the text from the default branch to ${file}` }
  }
  // Lets a plain `git diff` see that the files match what is staged.
  if (changed.length > 0) git(["update-index", "-q", "--refresh"])
  return { entries: next, joined }
}
