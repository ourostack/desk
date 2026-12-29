// Shared by the deferred_log_*.test.js files, which are separate so that each stays well inside the time Windows gives one test file.

import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot } from "./_helpers.js"

export const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"

export const deferredEnv = { ...process.env, DESK_PUBLICATION: "deferred" }

export function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

export const dirty = (root, rel) => spawnSync("git", ["-C", root, "status", "--porcelain", "--", rel], { encoding: "utf8" }).stdout.trim()

export async function fixture(extraTasks = [], sub = "") {
  const outer = await mkTempDeskRoot()
  const top = path.join(outer, "desk")
  const root = path.join(top, sub)
  const origin = path.join(outer, "origin.git")
  await fs.mkdir(root, { recursive: true })
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(top, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  for (const slug of ["existing", ...extraTasks]) {
    await fs.mkdir(path.join(root, "track", slug), { recursive: true })
    await fs.writeFile(path.join(root, "track", slug, "task.md"), CARD)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "Published context"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  return { root, origin, originHead: git(origin, ["rev-parse", "HEAD"]) }
}

export const update = (root, input, env = deferredEnv) => task_update({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env })

// A completed task archives with neither `outcome` nor `evidence`; a dirty companion makes archive throw.
export const archive = (root, slug = "existing", env = deferredEnv) => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env })

export function seed(root, text) {
  writeFileSync(path.join(root, "track/existing/log.md"), text)
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-q", "-m", "seed log"])
}

export const rename = (root, env = deferredEnv) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env })

export const ARCHIVED = new Set(["archived", "already_archived", "archive_pending"])

// #3877: with publication on, the entry waits for the push worker, and the archive that followed at once refused Desk's own log.
export const ordinaryEnv = { ...process.env, DESK_PUBLICATION: "" }

export const queue = async (root, log) => {
  const logged = await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log }, env: ordinaryEnv, schedulePush: () => "pending" })
  assert.equal(logged.commit, "queued")
}

export const seedLog = (root, text) => {
  writeFileSync(path.join(root, "track/existing/log.md"), text)
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-qm", "Earlier log"])
}

export const worktree = async () => {
  const shared = await fixture()
  const root = path.join(path.dirname(shared.root), "worktree")
  git(shared.root, ["worktree", "add", "-q", "-b", "feature", root])
  writeFileSync(path.join(root, "own.txt"), "Own work\n")
  git(root, ["add", "own.txt"])
  git(root, ["commit", "-qm", "Own work"])
  return { ...shared, root }
}

// Taking the entry along brings main's newer files into the checkout, which must happen before the archive reads them.
export const mainGains = (shared, rel, text) => {
  const clone = path.join(path.dirname(shared.root), "clone")
  git(path.dirname(shared.origin), ["clone", "-q", shared.origin, clone])
  writeFileSync(path.join(clone, rel), text)
  git(clone, ["add", "."])
  git(clone, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit", "-qm", "From another session"])
  git(clone, ["push", "-q", "origin", "main"])
}

export const CHAT = "22222222-2222-4222-8222-222222222222"

export const placeFiles = async (root) => (await fs.readdir(path.join(root, "track/existing"))).filter((name) => name.startsWith(".desk-place-log-"))

export const draftLog = async (root) => {
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "seed log"])
  return { log, draft: () => appendFileSync(log, "\nA person's draft.\n") }
}

export const mergeInto = async (root) => {
  await fs.mkdir(path.join(root, "track/keeper"))
  await fs.writeFile(path.join(root, "track/keeper/task.md"), CARD)
  git(root, ["add", "track/keeper"])
  git(root, ["commit", "-qm", "Keeper"])
}

export const DATED = "# Log: track/existing\n\nAppend-only record.\n\n## 2026-01-01 09:00\n\nStarted.\n"

export const TRACK_CARD = "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n"

// An archive that updated a link in the task's log and in its peer's, and then could not move the branch, so its move is staged and not committed (#4178).
export async function stoppedArchive(prepare = async () => {}) {
  const { root } = await fixture(["peer"])
  writeFileSync(path.join(root, "track/track.md"), TRACK_CARD)
  writeFileSync(path.join(root, "track/existing/log.md"), "# Log\n\n[Peer](../peer/task.md)\n")
  writeFileSync(path.join(root, "track/peer/log.md"), "# Log\n\n[Existing](../existing/task.md)\n")
  await prepare(root)
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Log with a link"])
  const lock = path.join(root, ".git/refs/heads/main.lock")
  writeFileSync(lock, "", { flag: "wx" })
  try {
    assert.equal((await archive(root)).status, "archive_pending")
  } finally {
    rmSync(lock)
  }
  const log = "track/_archive/existing/log.md"
  assert.match(git(root, ["show", `:${log}`]), /\(\.\.\/\.\.\/peer\/task\.md\)/u)
  assert.match(git(root, ["show", ":track/peer/log.md"]), /\(\.\.\/_archive\/existing\/task\.md\)/u)
  return { root, log }
}

export const renameStopped = (root) => renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {} })

// Another session's commit of one index change, made through an index of its own, so this checkout's index and files don't have it.
export const commitOutside = (root, ...change) => {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "outside-index") }
  const run = (...args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  run("read-tree", "HEAD")
  run("update-index", ...change)
  run("update-ref", "HEAD", run("commit-tree", run("write-tree"), "-p", "HEAD", "-m", "Someone else's change"))
}

export const stageDraft = (root, log) => {
  appendFileSync(path.join(root, log), "\nA person's draft.\n")
  git(root, ["add", log])
}
