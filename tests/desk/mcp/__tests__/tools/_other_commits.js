// Shared by the desk_save_other_commits tests: desks, another session's commits, and saves they land in the middle of (#4310).
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import childProcess, { spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { mkTempDeskRoot } from "./_helpers.js"

export const THEIRS = "base\ntheir line\n"

export const realSpawn = childProcess.spawnSync

export function git(root, args, options = {}) {
  const result = realSpawn("git", ["-C", root, ...args], { encoding: "utf8", ...options })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

export async function makeDesk() {
  const root = await mkTempDeskRoot()
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  await fs.mkdir(path.join(root, "notes"), { recursive: true })
  for (const name of ["a.md", "b.md"]) await fs.writeFile(path.join(root, "notes", name), "base\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "seed"])
  return root
}

// Commits `text` at `file` without touching this checkout's own index or files, as a commit made from another checkout does.
export function commitElsewhere(root, file, text) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: text })
  git(root, ["read-tree", "HEAD"], { env })
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], { env })
  const commit = git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "theirs"])
  git(root, ["update-ref", "refs/heads/" + git(root, ["symbolic-ref", "--short", "HEAD"]), commit])
  return commit
}

export const listsStaged = (args) => args.includes("--cached") && args.includes("--raw")

// The same commit, made in this checkout by another session.
export const commitHere = (root, ...steps) => [...steps, ["commit", "-q", "-m", "theirs"]].every((args) => realSpawn("git", ["-C", root, ...args], { encoding: "utf8" }).status === 0)

export const buildsCommit = (args) => args.includes("read-tree")

// Real Git, with one commit made elsewhere right after the `nth` call that `when` picks.
export function raceAfter(when, nth, act) {
  let seen = 0
  const spawn = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (when(args) && (seen += 1) === nth) act()
    return result
  }
  return { spawn, raced: () => seen >= nth }
}

export const stepSaying = (steps, words) => steps.find(({ step }) => words.test(step))

// Every module's own `spawnSync` runs `act` right after the `nth` Git process of `save` (or after each of several), so the save still takes the path it takes with real Git.
export async function saveWhile(nth, act, save) {
  let seen = 0
  childProcess.spawnSync = (command, args, options) => {
    const result = realSpawn(command, args, options)
    if (command === "git" && [nth].flat().includes(seen += 1)) act(seen)
    return result
  }
  syncBuiltinESMExports()
  try {
    return { answer: await save(), raced: seen >= Math.max(...[nth].flat()) }
  } finally {
    childProcess.spawnSync = realSpawn
    syncBuiltinESMExports()
  }
}

export const save = (root, input) => desk_save({ deskRoot: root, input: { message: "ours", ...input }, schedulePush: () => {} })

export const CASES = {
  "an ordinary edit": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n") },
  "a staged deletion": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => git(root, ["rm", "-q", "notes/a.md"]) },
  "a staged move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
  "a tidy's move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], tidy: true, change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
}

export const FULL = {
  "an edit": { ...CASES["an ordinary edit"] },
  "`files`": { file: "notes/a.md", files: [{ path: "notes/a.md", content: "base\nour line\n" }], change: () => {} },
  "an unstaged deletion": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => fs.rm(path.join(root, "notes/a.md")) },
  "a move": CASES["a staged move"],
  "a folder": { file: "notes/a.md", paths: ["notes"], change: CASES["an ordinary edit"].change },
  "a tidy": CASES["a tidy's move"],
  "a file name Git reads as a pattern": { file: "notes/[x].md", paths: ["notes/[x].md"], change: (root) => fs.writeFile(path.join(root, "notes/[x].md"), "base\nour line\n") },
}

export const inputOf = ({ paths, files, tidy }) => ({ ...(paths ? { paths } : {}), ...(files ? { files } : {}), ...(tidy ? { tidy } : {}) })

export const SEED = { "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/[x].md": "base\n" }

// Starting Git is slow on Windows, so every fourth place is tried there.
export const STRIDE = process.platform === "win32" ? 4 : 1

export async function deskHolding(files) {
  const root = await mkTempDeskRoot()
  git(root, ["init", "-q"])
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"]]) git(root, ["config", key, value])
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "seed"])
  return root
}

// A desk and the commit another session is about to land on it, ready as an object so that landing it is one Git call.
export async function withTheirs(file, files = SEED) {
  const root = await deskHolding(files)
  const seed = git(root, ["rev-parse", "HEAD"])
  const theirs = commitElsewhere(root, file, THEIRS)
  git(root, ["update-ref", "HEAD", seed, theirs])
  return { root, seed, theirs, land: () => realSpawn("git", ["-C", root, "update-ref", "HEAD", theirs, seed], { encoding: "utf8" }).status === 0 }
}

// Lands the other commit in the middle of a save, on whichever path the save takes.
export async function beatenSave(root, input, act) {
  const { answer } = await saveWhile(3, act, () => save(root, input))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  return answer.commit.route_around.steps
}

// Lands one commit made elsewhere that writes `files` (null deletes one).
export function landElsewhere(root, files) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  git(root, ["read-tree", "HEAD"], { env })
  for (const [file, text] of Object.entries(files)) {
    if (text === null) git(root, ["update-index", "--force-remove", file], { env })
    else git(root, ["update-index", "--add", "--replace", "--cacheinfo", `100644,${git(root, ["hash-object", "-w", "--stdin"], { input: text })},${file}`], { env })
  }
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "theirs"])])
}

export const runStep = (root, step) => step?.argv && git(root, step.argv.slice(3))

export const TWO = { paths: ["notes/a.md", "notes/b.md"] }

export const write = (root, files) => { for (const [file, text] of Object.entries(files)) writeFileSync(path.join(root, file), text) }

export const onDisk = (root, file) => fs.readFile(path.join(root, file), "utf8").catch(() => null)

export const stepsOf = (answer) => answer.commit?.route_around?.steps ?? []

export const names = (answer, file) => JSON.stringify([answer.desk_note, answer.commit?.reason]).includes(file)

// Tries `act` after each Git call of the save once Desk has read HEAD, each time on a new desk, and hands `check` what came of it.
export async function sweep({ prepare, act, input, check, from = 3 }) {
  let places = 0
  for (let nth = from; nth < 80; nth += STRIDE) {
    const root = await prepare()
    const before = git(root, ["rev-parse", "HEAD"])
    let landed = false
    const { answer, raced } = await saveWhile(nth, () => { landed = git(root, ["rev-parse", "HEAD"]) === before && act(root) !== false }, () => save(root, input))
    if (!raced || !landed) break
    places += 1
    await check(root, answer, `after Git call ${nth}: ${JSON.stringify(answer)}`)
  }
  assert.ok(places > 1, `only ${places} places were tried`)
}

export const FAILED = { status: 128, signal: null, stdout: "", stderr: "fatal: this call was made to fail\n" }

// Real Git, except that `land` runs once around the first call `when` picks (before it, or `after` it), and the `nth` call from then on fails. With no `when`, calls are counted from the start.
export function failing({ when, after = false, land = () => {}, nth }) {
  let [landed, seen] = [when === undefined, 0]
  const spawn = (command, args, options) => {
    if (command !== "git") return realSpawn(command, args, options)
    const here = !landed && when(args)
    if (here && !after) {
      land()
      landed = true
    }
    if (landed && (seen += 1) === nth) return FAILED
    const result = realSpawn(command, args, options)
    if (here && after) {
      land()
      landed = true
    }
    return result
  }
  return { spawn, landed: () => landed, failed: () => seen >= nth }
}

// Runs `act` with every module's own `spawnSync` replaced by `spawn`.
export async function withSpawn(spawn, act) {
  childProcess.spawnSync = spawn
  syncBuiltinESMExports()
  try {
    return await act()
  } finally {
    childProcess.spawnSync = realSpawn
    syncBuiltinESMExports()
  }
}

// 2,700 names too long to pass to one Git command.
export const manyNames = () => Array.from({ length: 2700 }, (_, i) => `many/${"long-".repeat(30)}${i}.md`)

// Lands a commit made elsewhere that adds `files`, all holding `text`, in a few Git calls.
export function landMany(root, files, text, message = "theirs") {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: text })
  git(root, ["read-tree", "HEAD"], { env })
  git(root, ["update-index", "--add", "--index-info"], { env, input: files.map((file) => `100644 ${blob}\t${file}\n`).join("") })
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", message])])
}

// Leaves `file` in conflict in this checkout's index, as an unfinished merge does.
export function putInConflict(root, file) {
  const [ours, theirs] = ["ours\n", "theirs\n"].map((text) => git(root, ["hash-object", "-w", "--stdin"], { input: text }))
  git(root, ["update-index", "--index-info"], { input: `0 ${"0".repeat(ours.length)}\t${file}\n100644 ${ours} 2\t${file}\n100644 ${theirs} 3\t${file}\n` })
}
