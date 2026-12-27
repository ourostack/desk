// A checkout on another branch publishes whole files to the default branch (main-publish.js). When main's `track.md` or
// `log.md` changed since this checkout took it in, publishing the file as it is here would drop that newer text (#3479).
// `takeNewerText` puts both in the staged file and the file on disk BEFORE anything is published, so every later step (the
// push, a rejected push, a retry, bringing the checkout up to date) handles one ordinary save. If the call ends halfway,
// the file here holds main's text as well as this session's, and the next save finds nothing left to add.
//
// Two sessions' separate changes are joined. Where both changed the same lines, nothing is published: main keeps the
// other session's text, this file keeps this session's, and the answer shows both.
//
// Text is read and written as latin1, so bytes that aren't valid UTF-8 come back exactly as they were.

import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { gitEnv } from "../runtime/deliver.js"
import { treeLines } from "./cas-commit.js"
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

/**
 * The version of `file` this checkout last took in or published: HEAD's, or the newest one Desk published from here that
 * HEAD doesn't have yet (a branch with its own commits stays behind what it publishes). Null when there is none.
 */
function takenIn({ git, spawnGit, top, onto, file, head }) {
  const known = readToolCommits(top)
  const newer = git(["--literal-pathspecs", "log", "--format=%H", `HEAD..${onto}`, "--", file]).out.split("\n").find((commit) => known.has(commit))
  return (newer ? filesAt(spawnGit, top, newer, [file])?.get(file) : head) ?? null
}

/** True when `file` (absolute) holds exactly what this checkout last published, so nobody's unsaved text is in it. */
export function asPublished(file, spawnGit = spawnSync) {
  const dir = path.dirname(file)
  const text = (run) => Buffer.from(run.out, "latin1").toString("utf8")
  const [top, prefix] = text(gitIn(spawnGit, dir)(["rev-parse", "--show-toplevel", "--show-prefix"])).split("\n")
  const git = gitIn(spawnGit, top)
  const onto = git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]).out.trim()
  const rel = `${prefix}${path.basename(file)}`
  const held = onto === "" ? null : takenIn({ git, spawnGit, top, onto, file: rel, head: null })
  return held !== null && git(["hash-object", "--", rel]).out.trim() === held.sha
}

const withNewline = (text) => (text === "" || text.endsWith("\n") ? text : `${text}\n`)
const linesOf = (text) => (text === "" ? [] : text.replace(/\n$/u, "").split("\n"))

// Joins one place both sides changed, or null when they changed the same lines. A line only one side changed is that
// side's; lines added after the old ones are kept from both, main's first.
function joinPlace(base, main, mine) {
  const [o, t] = [[...main], [...mine]]
  const same = []
  while (o.length > 0 && t.length > 0 && o[0] === t[0]) {
    same.push(o.shift())
    t.shift()
    if (base[0] === same.at(-1)) base = base.slice(1)
  }
  if (o.length < base.length || t.length < base.length) return null
  const joined = []
  for (const [i, line] of base.entries()) {
    if (o[i] !== line && t[i] !== line && o[i] !== t[i]) return null
    joined.push(o[i] === line ? t[i] : o[i])
  }
  return [...same, ...joined, ...o.slice(base.length), ...t.slice(base.length)]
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

/** Joins two edits of one text, or says where they clash: `{ text }` or `{ clash: { main, mine } }`. */
function joinEdits({ base, main, mine, git, scratch }) {
  const texts = sameStamp([base, main, mine]).map(withNewline)
  const files = ["base", "main", "mine"].map((name) => path.join(scratch, name))
  files.forEach((file, i) => writeFileSync(file, texts[i], "latin1"))
  // Marks this long can't be mistaken for a line of the text.
  const mark = (sign) => sign.repeat(60)
  const run = git(["merge-file", "-p", "--diff3", "--marker-size=60", files[1], files[0], files[2]])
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

const entriesOf = (text) => text.split(/^(?=## )/mu).filter((part) => part.trim() !== "")

/** A log only grows: this session's new entries go after main's. An edit to an earlier entry is joined like any text. */
function joinLog(sides) {
  const { base, main, mine } = sides
  if (!mine.startsWith(base)) return joinEdits(sides)
  const there = new Set(entriesOf(main).map((part) => part.trim()))
  const added = entriesOf(mine.slice(base.length)).filter((part) => !there.has(part.trim()))
  return { text: added.reduce((text, part) => `${withNewline(text).trimEnd()}\n\n${withNewline(part.trimStart())}`, main) }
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
 * Puts what `onto` has and this checkout doesn't into the `track.md` and `log.md` files about to be published.
 *
 * `entries` is the staged capture (path to `{ mode, sha }`) and `full` the paths asked for, both from the repository's top
 * folder. Returns `{ entries, joined }`, with `joined` naming the files that now hold both sessions' text; or
 * `{ clash: { file, main, mine } }` when both changed the same lines; or `{ failed }` with the reason. Neither of those
 * changes a file.
 */
export function takeNewerText({ top, gitDir, entries, full, onto, spawnGit }) {
  if (full.every((file) => entries.has(file) && !NEWER_TEXT_FILE.test(file))) return { entries, joined: [] }
  const git = gitIn(spawnGit, top)
  const [theirs, held] = [onto, "HEAD"].map((commit) => filesAt(spawnGit, top, commit, full))
  if (theirs === null || held === null) return { failed: "Git could not list the files on the default branch or in this checkout" }
  const next = new Map(entries)
  const added = [...entries.keys()].filter((file) => NEWER_TEXT_FILE.test(file) && !held.has(file) && !theirs.has(file))
  const scratch = mkdtempSync(path.join(gitDir, "desk-newer-text-"))
  const joined = []
  try {
    for (const [file, main] of theirs) {
      const head = held.get(file)
      if (!NEWER_TEXT_FILE.test(file) || main.sha === head?.sha || main.sha === entries.get(file)?.sha) continue
      const base = takenIn({ git, spawnGit, top, onto, file, head })
      if (main.sha === base?.sha) continue
      const folder = `${path.posix.dirname(file)}/`
      // A folder saved whole: the file is new on main, and this checkout never had it to remove.
      if (!entries.has(file) && !head && [...entries.keys()].some((name) => name.startsWith(folder))) {
        next.set(file, main)
        continue
      }
      const target = entries.has(file) ? file : movedTo(file, added)
      const mine = entries.get(target)
      const clash = { file, target }
      if (!mine) return { clash: { ...clash, main: "", mine: "" } }
      if (![main, mine, ...(base ? [base] : [])].every((version) => REGULAR.test(version.mode))) return { clash: { ...clash, main: "", mine: "" } }
      const texts = [base, main, mine].map((version) => (version ? git(["cat-file", "blob", version.sha]) : { status: 0, out: "" }))
      if (texts.some((text) => text.status !== 0)) return { failed: `Git could not read ${file}` }
      const sides = { base: texts[0].out, main: texts[1].out, mine: texts[2].out, git, scratch }
      const answer = path.posix.basename(file) === "log.md" ? joinLog(sides) : joinEdits(sides)
      if (answer.clash) return { clash: { ...clash, ...answer.clash } }
      const sha = git(["hash-object", "-w", "--stdin"], Buffer.from(answer.text, "latin1")).out.trim()
      if (sha === "") return { failed: `Git could not store ${target}` }
      next.set(target, { mode: mine.mode, sha })
      if (sha !== mine.sha) joined.push(target)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const changed = [...next].filter(([file, entry]) => entry.sha !== entries.get(file)?.sha)
  if (changed.length === 0) return { entries: next, joined }
  // The file on disk must still be the one that was staged: later text there may be another session's.
  const moved = changed.find(([file]) => entries.has(file) && git(["hash-object", "--", file]).out.trim() !== entries.get(file).sha)
  if (moved) return { failed: `${moved[0]} changed while Desk was saving it` }
  const input = changed.map(([file, { mode, sha }]) => `${mode} ${sha}\t${file}\0`).join("")
  const files = `${changed.map(([file]) => file).join("\0")}\0`
  if (git(["update-index", "--add", "-z", "--index-info"], Buffer.from(input)).status !== 0) return { failed: "Git could not stage the text from the default branch" }
  if (git(["checkout-index", "-f", "-u", "-z", "--stdin"], Buffer.from(files)).status !== 0) return { failed: "Git could not write the text from the default branch to disk" }
  return { entries: next, joined }
}
