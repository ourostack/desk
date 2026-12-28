// Desk's log worker commits its own entries while a cut-off save of the same log still waits, and adds later entries to the version that
// save staged (`runtime/append-lane.js`). HEAD and the index then hold something other than the save recorded, though its text still waits (#3731).

import { detailsAndPath, treeLines } from "./cas-commit.js"
import { indexEntries } from "./git-stage.js"
import { logGit } from "../runtime/log-entries.js"

const LOG = /(?:^|\/)log\.md$/u

// Whether `all` has every line of `part`, in that order.
function keepsLines(all, part) {
  const lines = part.split("\n")
  let at = 0
  for (const line of all.split("\n")) if (line === lines[at]) at += 1
  return at >= lines.length
}

// The lines `all` has beyond those of `part`, blank ones left out.
function gainedLines(all, part) {
  const lines = part.split("\n")
  let at = 0
  return all.split("\n").filter((line) => (line === lines[at] ? (at += 1, false) : line !== ""))
}

// Whether `added` is nothing, or text HEAD gained since the save: the worker commits an entry before it adds it to a staged log.
// The same words in an older entry, or in one the save already held, prove nothing, because somebody may have staged them again. So `staged` may not
// hold `added` more often than HEAD does.
function committedSince(added, { staged, there, was }) {
  if (added === "") return true
  const lines = added.split("\n").filter((line) => line !== "")
  const gained = gainedLines(there, was)
  const times = (text) => text.split(added).length
  return lines.length > 0 && there.includes(added) && times(staged) <= times(there) && gained.some((_, at) => lines.every((line, i) => gained[at + i] === line))
}

/**
 * The logs of a recorded change that have gained text in HEAD or the index since, as `[{ file, staged, head }]`, both `mode sha\tpath`. `staged` is
 * the index's version, which starts with the one the save staged. `head` is HEAD's, and is there only when `staged` may be committed on top of it:
 * nobody changed the file's mode since, HEAD still has every line it had when the save was made, and `staged` keeps every line HEAD has now and adds only what the save staged. Null when Git cannot say.
 */
export function grownLogs({ root, expected, before }, spawnGit) {
  const saved = expected.map((line) => ({ line, file: detailsAndPath(line)[1] })).filter(({ file }) => LOG.test(file))
  if (saved.length === 0 || before === "") return []
  const git = logGit(root, spawnGit)
  const files = saved.map(({ file }) => file)
  const commit = git(["rev-parse", "--verify", "HEAD"])?.trim()
  const index = indexEntries(root, files, spawnGit)
  const now = commit === undefined ? null : treeLines(spawnGit, root, commit, files)
  const old = treeLines(spawnGit, root, before, files)
  if (index === null || now === null || old === null) return null
  const text = (line) => git(["cat-file", "blob", detailsAndPath(line)[0].split(" ")[1]])
  const mode = (line) => line.split(" ")[0]
  const grown = []
  for (const { file, line } of saved) {
    const entry = index.find((each) => each.path === file && each.stage === "0")
    const head = now.find((each) => detailsAndPath(each)[1] === file)
    if (entry === undefined || head === undefined) continue
    const staged = `${entry.mode} ${entry.sha}\t${file}`
    const [mine, both, there] = [line, staged, head].map(text)
    if ([mine, both, there].includes(null)) return null
    if (!both.startsWith(mine)) continue
    const first = old.find((each) => detailsAndPath(each)[1] === file)
    const was = first === undefined ? "" : text(first)
    if (was === null) return null
    // Desk's entries never change a file's mode, so a mode that differs is somebody else's change.
    const sameModes = entry.mode === mode(line) && mode(head) === mode(first ?? line)
    const mayLand = sameModes && keepsLines(there, was) && keepsLines(both, there) && committedSince(both.slice(mine.length), { staged: both, there, was })
    if (mayLand || staged !== line) grown.push({ file, staged, ...(mayLand ? { head } : {}) })
  }
  return grown
}
