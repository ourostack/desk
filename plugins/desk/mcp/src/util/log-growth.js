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

/**
 * The logs of a recorded change that have gained text in HEAD or the index since, as `[{ file, staged, head }]`, both `mode sha\tpath`. `staged` is
 * the index's version, which starts with the one the save staged. `head` is HEAD's, and is there only when `staged` may be committed on top of it:
 * it keeps every line HEAD has, and holds nothing but that and what the save staged. Null when Git cannot say.
 */
export function grownLogs({ root, expected, before }, spawnGit) {
  const saved = expected.map((line) => ({ line, file: detailsAndPath(line)[1] })).filter(({ file }) => LOG.test(file))
  if (saved.length === 0 || before === "") return []
  const git = logGit(root, spawnGit)
  const files = saved.map(({ file }) => file)
  const commit = git(["rev-parse", "--verify", "HEAD"])?.trim()
  const index = indexEntries(root, files, spawnGit)
  const now = commit === undefined ? null : treeLines(spawnGit, root, commit, files)
  if (index === null || now === null) return null
  const text = (line) => git(["cat-file", "blob", detailsAndPath(line)[0].split(" ")[1]])
  const grown = []
  for (const { file, line } of saved) {
    const entry = index.find((each) => each.path === file && each.stage === "0")
    const head = now.find((each) => detailsAndPath(each)[1] === file)
    if (entry === undefined || head === undefined) continue
    const staged = `${entry.mode} ${entry.sha}\t${file}`
    const [mine, both, there] = [line, staged, head].map(text)
    if ([mine, both, there].includes(null)) return null
    if (!both.startsWith(mine)) continue
    const mayLand = there.includes(both.slice(mine.length)) && keepsLines(both, there)
    if (mayLand || staged !== line) grown.push({ file, staged, ...(mayLand ? { head } : {}) })
  }
  return grown
}
