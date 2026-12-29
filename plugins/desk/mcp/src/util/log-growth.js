// Desk's log worker commits its own entries while a cut-off save of the same log still waits, and adds later entries to the version that
// save staged (`runtime/append-lane.js`). HEAD and the index then hold something other than the save recorded, though its text still waits (#3731).

import { detailsAndPath, treeLines } from "./cas-commit.js"
import { indexEntries } from "./git-stage.js"
import { logGit } from "../runtime/log-entries.js"

/** Whether `file` is a task's log, by its name. */
export const isLog = (file) => /(?:^|\/)log\.md$/u.test(file)
// More versions of one log than this since the save are not read, and the save is held.
const VERSIONS = 50
// Where one of Desk's dated entries starts, with the blank line before it.
const ENTRY = /(?<!\r)(?=\r?\n## \d{4}-\d\d-\d\d \d\d:\d\d\r?\n)/u

// Whether `all` has every line of `part`, in that order.
function keepsLines(all, part) {
  const lines = part.split("\n")
  let at = 0
  for (const line of all.split("\n")) if (line === lines[at]) at += 1
  return at >= lines.length
}

function counted(items) {
  const counts = new Map()
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
  return (item) => counts.get(item) ?? 0
}

// Whether what `staged` has after `mine`, the save's text, is nothing or whole dated entries that HEAD's text `there` holds too, each at least as
// often as `staged` does. The worker commits an entry before it adds it to a staged log; anything else there was staged by somebody.
function addsOnlyEntries(staged, mine, there) {
  const added = staged.slice(mine.length)
  if (added === "") return true
  const inHead = counted(there.split(ENTRY))
  const inStaged = counted(staged.split(ENTRY))
  return added.split(ENTRY).every((entry) => /^\r?\n## /u.test(entry) && inStaged(entry) <= inHead(entry))
}

// Whether `staged` would put back a line that one of `versions`, HEAD's texts from the save on, had and HEAD's text `there` no longer has.
function bringsBack(staged, there, versions) {
  const lines = (text) => text.split("\n").filter((line) => line.trim() !== "")
  const inHead = counted(lines(there))
  const inStaged = counted(lines(staged))
  return versions.some((version) => {
    const had = lines(version)
    const inVersion = counted(had)
    return had.some((line) => inVersion(line) > inHead(line) && inStaged(line) > inHead(line))
  })
}

/**
 * The logs of a recorded change that have gained text in HEAD or the index since, as `[{ file, staged, head }]`, both `mode sha\tpath`. `staged` is
 * the index's version, which starts with the one the save staged. `head` is HEAD's, and is there only when `staged` may be committed on top of it:
 * nobody changed the file's mode since, `staged` keeps every line HEAD has, adds nothing to the save's text but entries HEAD has, and puts back
 * nothing that was taken out of HEAD since the save. Null when Git cannot say.
 */
export function grownLogs({ root, expected, before }, spawnGit) {
  const saved = expected.map((line) => ({ line, file: detailsAndPath(line)[1] })).filter(({ file }) => isLog(file))
  if (saved.length === 0 || before === "") return []
  const git = logGit(root, spawnGit)
  const files = saved.map(({ file }) => file)
  const commit = git(["rev-parse", "--verify", "HEAD"])?.trim()
  const index = indexEntries(root, files, spawnGit)
  const now = commit === undefined ? null : treeLines(spawnGit, root, commit, files)
  const old = treeLines(spawnGit, root, before, files)
  if (index === null || now === null || old === null) return null
  const blob = (sha) => git(["cat-file", "blob", sha])
  const details = (line) => detailsAndPath(line)[0].split(" ")
  const grown = []
  for (const { file, line } of saved) {
    const entry = index.find((each) => each.path === file && each.stage === "0")
    if (entry === undefined) continue
    const staged = `${entry.mode} ${entry.sha}\t${file}`
    const head = now.find((each) => detailsAndPath(each)[1] === file)
    const [mode, sha] = details(line)
    const [mine, both] = [sha, entry.sha].map(blob)
    if (mine === null || both === null) return null
    if (!both.startsWith(mine)) continue
    // A new log that HEAD doesn't have yet waits until the entry Desk staged on top of the save is committed.
    let mayLand = false
    if (head !== undefined) {
      const first = old.find((each) => detailsAndPath(each)[1] === file)
      const [headMode, headSha] = details(head)
      const there = blob(headSha)
      if (there === null) return null
      // Checked first, because each earlier version is one more Git call and a held log is looked at again and again.
      const fits = entry.mode === mode && headMode === (first === undefined ? mode : details(first)[0]) && keepsLines(both, there) && addsOnlyEntries(both, mine, there)
      // A person's log settings can hide versions from `git log`, but not from these two.
      const commits = fits ? git(["rev-list", "--full-history", `${before}..${commit}`, "--", `:(literal)${file}`]) : ""
      const since = commits && git(["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "--no-abbrev", "--no-renames", "--no-commit-id", "--", `:(literal)${file}`], commits)
      if (since === null) return null
      const shas = new Set([...since.matchAll(/^:\d+ (?!000000)\d+ [0-9a-f]+ ([0-9a-f]+) /gmu)].map(([, each]) => each))
      if (first !== undefined) shas.add(details(first)[1])
      shas.delete(headSha)
      if (fits && shas.size <= VERSIONS) {
        const versions = [...shas].map(blob)
        if (versions.includes(null)) return null
        mayLand = !bringsBack(both, there, versions)
      }
    }
    if (mayLand || staged !== line) grown.push({ file, staged, ...(mayLand ? { head } : {}) })
  }
  return grown
}
