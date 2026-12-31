// Shared JSON records under `_shared/` and `pages/` cite task folders by desk path ("track/slug/task.md"). A move changes that path, so these
// helpers find the citing records and rewrite the cited path; Markdown links are handled separately by archive-links.js.
import { promises as fs } from "node:fs"
import * as path from "node:path"

const SKIP_DIRS = new Set(["node_modules", ".git", ".state", "_cache", "_worktrees"])
const CITING_ROOTS = ["_shared", "pages"]
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

async function jsonFiles(dir, unlisted, out = []) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) unlisted(dir, error)
    return out
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await jsonFiles(file, unlisted, out)
    } else if (entry.isFile() && entry.name.endsWith(".json")) out.push(file)
  }
  return out
}

/** `text` with every whole-path citation of `sourcePrefix` (or a file under it) changed to `destinationPrefix`, and how many. */
export function rewriteCitations(text, sourcePrefix, destinationPrefix) {
  let count = 0
  const after = text.replace(new RegExp(`(^|[^A-Za-z0-9_./-])${escape(sourcePrefix)}(?=$|[^A-Za-z0-9_.-])`, "g"), (_, lead) => {
    count += 1
    return `${lead}${destinationPrefix}`
  })
  return { text: after, count }
}

/** The JSON records under `_shared/` and `pages/` that cite a path of `pairs` (`[from, to]`, applied in order), as `[{ file, rel, before, after, rewritten }]`; `before` is a Buffer.
 * A record that can't be read, or that cites one and isn't UTF-8 text, goes to `unread(rel, reason, error)`, and so does a folder that can't be listed; `error` is only there when reading failed. */
export async function planCitationRewrites({ root, pairs, unread }) {
  const planned = [], relOf = (file) => path.relative(root, file).split(path.sep).join("/")
  const unlisted = (dir, error) => unread(relOf(dir), `this folder couldn't be listed (${error.code}), so the records in it were not checked`, error)
  for (const top of CITING_ROOTS) {
    for (const file of await jsonFiles(path.join(root, top), unlisted)) {
      const rel = relOf(file)
      let before
      try {
        before = await fs.readFile(file)
      } catch (error) {
        unread(rel, error.message, error)
        continue
      }
      let text = before.toString("utf8")
      if (!Buffer.from(text, "utf8").equals(before)) {
        if (pairs.some(([from, to]) => rewriteCitations(text, from, to).count > 0)) unread(rel, "the record is not UTF-8 text, so the task paths in it were left as they were")
        continue
      }
      let rewritten = 0
      for (const [from, to] of pairs) {
        const linked = rewriteCitations(text, from, to)
        text = linked.text
        rewritten += linked.count
      }
      if (rewritten > 0) planned.push({ file, rel, before, after: text, rewritten })
    }
  }
  return planned
}
