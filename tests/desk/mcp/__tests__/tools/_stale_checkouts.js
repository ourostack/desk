import { strict as assert } from "node:assert"
import * as path from "node:path"
import nodeFs, { promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { mkTempDeskRoot } from "./_helpers.js"

// Two checkouts of one desk: `mine` on a branch, and main moved on by another session. Shared by the `stale_*` tests.

export const git = (root, ...args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}
export const push = () => {}
export const TRACK = "track/track.md"
export const LOG = "track/outcome/log.md"
export const CARD = "---\nschema_version: 1\ntitle: Outcome\nstatus: processing\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# Outcome\n"
export const TABLE = "---\nschema_version: 1\ntitle: Track\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\nscope: garden work; not house work\n---\n\n# Track\n\nWhy it exists.\n\n| Task | Status |\n|---|---|\n| [a](a/task.md) | processing |\n| [b](b/task.md) | processing |\n\n## Notes\n\nFirst note.\n"
export const HEADER = "# Log: track/outcome\n\nAppend-only.\n"
export const entry = (at, text) => `\n## 2026-01-0${at} 09:00\n\n${text}\n`

export async function fixture({ diverged = false, log = HEADER + entry(1, "Seed entry"), track = TABLE, folder = "mine" } = {}) {
  const base = await mkTempDeskRoot()
  const [other, origin, mine] = ["other", "origin.git", folder].map((name) => path.join(base, name))
  await fs.mkdir(path.join(other, "track/outcome"), { recursive: true })
  git(base, "init", "-q", "--bare", "-b", "main", origin)
  git(other, "init", "-q", "-b", "main")
  git(other, "config", "user.email", "test@example.com")
  git(other, "config", "user.name", "Test")
  await fs.writeFile(path.join(other, "track/outcome/task.md"), CARD)
  await fs.writeFile(path.join(other, TRACK), track)
  if (log !== null) await fs.writeFile(path.join(other, LOG), log)
  git(other, "add", ".")
  git(other, "commit", "-qm", "Seed")
  git(other, "remote", "add", "origin", origin)
  git(other, "push", "-q", "-u", "origin", "main")
  git(other, "remote", "set-head", "origin", "main")
  git(other, "worktree", "add", "-q", "-b", "mine", mine, "origin/main")
  if (diverged) {
    await fs.writeFile(path.join(mine, "own.md"), "Own work\n")
    git(mine, "add", "own.md")
    git(mine, "commit", "-qm", "Own work")
  }
  // What the other session does on main.
  const theirs = async (file, change) => {
    git(other, "pull", "-q", "--ff-only", "origin", "main")
    const at = path.join(other, file)
    const text = await fs.readFile(at, "utf8").catch(() => "")
    await fs.writeFile(at, change(text))
    git(other, "add", ".")
    git(other, "commit", "-qm", "Another session")
    git(other, "push", "-q", "origin", "main")
  }
  return { mine, other, origin, theirs, main: (file) => git(origin, "show", `main:${file}`) }
}

export const updateTrack = (deskRoot, input) => track_update({ deskRoot, input: { slug: "track", ...input }, schedulePush: push })
export const log = (deskRoot, text) => task_update({ deskRoot, input: { track: "track", slug: "outcome", log: text }, schedulePush: push })
export const saveFile = (deskRoot, files, extra = {}) => desk_save({ deskRoot, input: { files: Object.entries(files).map(([file, content]) => ({ path: file, content })), message: "Save" }, schedulePush: push, ...extra })
export const count = (text, part) => text.split(part).length - 1
export const clean = (root) => assert.equal(git(root, "status", "--porcelain"), "")

// Two sessions' own words, each on a line of its own block.
export const FENCE = "```"

export const behind = (other, mine) => {
  const second = path.join(path.dirname(mine), "second")
  git(other, "worktree", "add", "-q", "-b", "second", second, "origin/main")
  return second
}

export const refusing = (command, args, options) => (args.includes("push") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))

// Puts one function in Node's `fs` in place of the real one while `run` runs.
export async function withFs(replace, run) {
  const real = Object.fromEntries(Object.keys(replace).map((name) => [name, nodeFs[name]]))
  Object.assign(nodeFs, replace)
  syncBuiltinESMExports()
  try {
    return await run(real)
  } finally {
    Object.assign(nodeFs, real)
    syncBuiltinESMExports()
  }
}

export const refuse = (message) => () => {
  throw new Error(message)
}

export const squash = ({ other }) => {
  // `-X theirs` settles lines both sides changed the way a person would: with the branch's text.
  git(other, "merge", "-q", "--squash", "-X", "theirs", "mine")
  git(other, "commit", "-qm", "Squashed")
  git(other, "push", "-q", "origin", "main")
}
export const PRIVATE = "\nMy private line.\n"
export const saveTrack = async (mine, change, spawnGit) => {
  const file = path.join(mine, TRACK)
  await fs.writeFile(file, change(await fs.readFile(file, "utf8")))
  return desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "Save" }, schedulePush: push, ...(spawnGit ? { spawnGit } : {}) })
}
