// Keeps out of every desk's Git what Desk writes but never commits: the `.state/` folder (the search index, readiness fences),
// the folders a half-made write leaves, and the screenshots and recordings agents save in `evidence/` folders, which made most of a desk's size. A card links to
// that media on the machine that captured it. Desk adds the patterns to the repository's own `info/exclude`, which every
// worktree shares and nothing commits, so no desk file changes, an older or hand-made desk is covered too, and media
// already in Git stays tracked.

import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

const EVIDENCE_NOTE = "# Desk: screenshots and recordings in evidence/ folders stay on this machine, out of Git; link them from the card."
// `.MOV` and `.PNG` from a phone too: Git matches case-sensitively where the file system is.
function anyCase(ext) { return [...ext].map((c) => `[${c}${c.toUpperCase()}]`).join("") }
// Each pattern with a path it covers, so a desk that already ignores it (its `.gitignore`, a global ignore) is left alone.
const HEX = "[0-9a-f]"
const RULES = [[".state/", ".state/desk-index.sqlite"],
  // What a writer killed halfway through leaves beside the file (`update-file.js`).
  [`*.after-${HEX.repeat(32)}/`, `friction.md.after-${"0".repeat(32)}/x`],
  [`*.${[8, 4, 4, 4, 12].map((n) => HEX.repeat(n)).join("-")}.tmp/`, "friction.md.00000000-0000-0000-0000-000000000000.tmp/x"],
  ...["png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "webm"].map((ext) => [`**/evidence/**/*.${anyCase(ext)}`, `t/evidence/x.${ext}`])]
const handled = new Set()

/**
 * Adds to `<root>`'s `info/exclude` each pattern its Git does not already ignore. Does nothing when the desk is not a git
 * repository. Returns whether it added any. Never throws: a failure leaves things as they were. Asks git once per desk per process.
 */
export function ensureDeskIgnores(root, { spawnGit = spawnSync } = {}) {
  if (handled.has(root)) return false
  try {
    const exclude = spawnGit("git", ["-C", root, "rev-parse", "--git-path", "info/exclude"], { windowsHide: true, encoding: "utf8", timeout: 5000 })
    if (exclude.status !== 0) return false
    const checked = spawnGit("git", ["-C", root, "check-ignore", "--no-index", "--", ...RULES.map(([, probe]) => probe)], { windowsHide: true, encoding: "utf8", timeout: 5000 })
    if (checked.status !== 0 && checked.status !== 1) return false
    handled.add(root)
    const ignored = new Set(checked.stdout.split("\n"))
    const missing = RULES.filter(([, probe]) => !ignored.has(probe)).map(([pattern]) => pattern)
    if (missing.length === 0) return false
    const file = path.resolve(root, exclude.stdout.trim())
    mkdirSync(path.dirname(file), { recursive: true })
    const existing = existsSync(file) ? readFileSync(file, "utf8") : ""
    const firstMedia = missing.find((pattern) => pattern.startsWith("**/evidence/"))
    const lines = missing.flatMap((pattern) => (pattern === firstMedia ? [EVIDENCE_NOTE, pattern] : [pattern]))
    appendFileSync(file, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${lines.join("\n")}\n`)
    return true
  } catch {
    return false
  }
}
