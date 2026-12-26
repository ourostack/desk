// #3460 DEMO (red on main): the three deferred-log faults the drain identified, as behavioral tests that use only
// task_update and logAlreadyDirty (which exist on main unchanged). On main's src these fail; on the fix branch the same
// four assertions pass. This file lives only on the demo branch; the real tests ship in deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { logAlreadyDirty } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { mkTempDeskRoot } from "./_helpers.js"

const cutOffUpdateRef = (cmd, args, opts) =>
  args.includes("update-ref") ? { status: null, signal: "SIGTERM", stdout: "", stderr: "" } : spawnSync(cmd, args, opts)

const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
const deferredEnv = { ...process.env, DESK_PUBLICATION: "deferred" }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}
const dirty = (root, rel) => spawnSync("git", ["-C", root, "status", "--porcelain", "--", rel], { encoding: "utf8" }).stdout.trim()

async function fixture(extraTasks = []) {
  const outer = await mkTempDeskRoot()
  const root = path.join(outer, "desk")
  const origin = path.join(outer, "origin.git")
  await fs.mkdir(root)
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(root, ["init", "-q", "-b", "main"])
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
const update = (root, input, env = deferredEnv) => task_update({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env })
const archive = (root, slug = "existing", env = deferredEnv) => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env })

// Fault 2: an untracked log hidden by status.showUntrackedFiles=no is adopted on main.
test("fault 2: an untracked log hidden by status.showUntrackedFiles=no is still read as dirty, not adopted", async () => {
  const shared = await fixture()
  git(shared.root, ["config", "status.showUntrackedFiles", "no"])
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n")
  assert.equal(logAlreadyDirty(shared.root, "track/existing/log.md", spawnSync), true, "the untracked draft reads as dirty")
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "Desk did not adopt the hidden draft into a commit")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the draft is left in the working tree")
  await assert.rejects(archive(shared.root), "archive refuses a log it cannot prove is clean")
  assert.match(await fs.readFile(log, "utf8"), /hand-written draft/u, "the operator's bytes are intact")
})

// Fault 1: a concurrent edit between Desk's append and its `git add` rides into Desk's commit on main.
test("fault 1: a concurrent edit landing between Desk's append and its commit never enters Desk's commit", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  const log = path.join(shared.root, "track/existing/log.md")
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    if (!injected && (args.includes("add") || args.includes("hash-object"))) {
      injected = true
      appendFileSync(log, "\nconcurrent writer line\n")
    }
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit })
  assert.equal(logged.committer, "this_session", "Desk committed its own entry")
  const committed = git(shared.root, ["show", "HEAD:track/existing/log.md"])
  assert.doesNotMatch(committed, /concurrent writer line/u, "the other writer's line never entered Desk's commit")
  assert.match(committed, /Desk note\./u, "Desk's own entry is committed")
  assert.match(await fs.readFile(log, "utf8"), /concurrent writer line/u, "the other writer's line stays on disk")
  await assert.rejects(archive(shared.root), "the on-disk edit now shows as its own change, so archive refuses it")
})

// Fault 3: an uncertain commit outcome is reported as "queued" on main instead of "unknown".
test("fault 3: an uncertain commit outcome is reported as commit:unknown on a log alone, never a false 'queued'", async () => {
  const shared = await fixture()
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: cutOffUpdateRef })
  assert.equal(logged.commit, "unknown", "an uncertain outcome is surfaced as unknown")
  assert.notEqual(logged.commit, "queued", "it is not reported as cleanly queued")
})

test("fault 3: an uncertain commit outcome is reported as commit:unknown on a log with a card update too", async () => {
  const shared = await fixture()
  const result = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note.", next_step: "Carry on." }, schedulePush() {}, env: deferredEnv, spawnGit: cutOffUpdateRef })
  assert.equal(result.log.commit, "unknown", "the log's uncertain outcome rides out as unknown on a combined update")
  assert.notEqual(result.log.commit, "queued", "it is not reported as cleanly queued")
})
