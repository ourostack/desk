// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), and only the entries it recorded: anyone else's text in the file stays there.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitDeskLogLocally } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { mkTempDeskRoot, exists } from "./_helpers.js"

const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
const deferredEnv = { ...process.env, DESK_PUBLICATION: "deferred" }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const dirty = (root, rel) => spawnSync("git", ["-C", root, "status", "--porcelain", "--", rel], { encoding: "utf8" }).stdout.trim()

async function fixture(extraTasks = [], sub = "") {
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

const update = (root, input, env = deferredEnv) => task_update({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env })
// A completed task archives with neither `outcome` nor `evidence`; a dirty companion makes archive throw.
const archive = (root, slug = "existing", env = deferredEnv) => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env })
const rename = (root) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
function seed(root, text) {
  writeFileSync(path.join(root, "track/existing/log.md"), text)
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-q", "-m", "seed log"])
}
const ARCHIVED = new Set(["archived", "already_archived", "archive_pending"])

test("a deferred new-log entry is committed locally, so the same session can archive, and nothing is pushed", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "First note." })
  assert.equal(logged.status, "logged")
  assert.equal(logged.committer, "this_session", "the log was committed in this session")
  assert.equal(logged.desk_push, "deferred")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "the log is committed, not waiting")
  const archived = await archive(shared.root)
  assert.ok(ARCHIVED.has(archived.status), `archive proceeds past the once-blocking log: ${JSON.stringify(archived)}`)
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

test("a deferred entry on an already-tracked log is committed and lets the session archive", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  const logged = await update(shared.root, { log: "Second note." })
  assert.equal(logged.committer, "this_session")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "")
  assert.ok(ARCHIVED.has((await archive(shared.root)).status))
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

for (const hidden of [false, true]) for (const tracked of [true, false]) test(`a draft already in ${tracked ? "a tracked" : "a new"} log${hidden ? " Git is told not to list" : ""} stays out of Desk's commit, and archive still refuses`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  if (hidden) git(root, ["config", "status.showUntrackedFiles", "no"])
  if (tracked) seed(root, "seed\n")
  appendFileSync(log, "hand-written draft\n")
  const logged = await update(root, { log: "Desk note." })
  assert.equal(logged.committer, "this_session")
  assert.match(logged.uncommitted_text, /text Desk did not write/u)
  const committed = git(root, ["show", "HEAD:track/existing/log.md"])
  assert.match(committed, /Desk note\./u)
  assert.doesNotMatch(committed, /draft/u)
  await assert.rejects(archive(root), "archive refuses a log that holds somebody's draft")
  assert.equal(await exists(path.join(root, "track/existing/task.md")), true, "the task was not moved")
  assert.match(readFileSync(log, "utf8"), /hand-written draft[\s\S]*Desk note\./u)
})

test("a log changed after Desk's committed entry is refused by archive", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "Desk note." })
  assert.equal(logged.committer, "this_session")
  appendFileSync(path.join(shared.root, "track/existing/log.md"), "\nlater hand edit\n")
  await assert.rejects(archive(shared.root), "a later edit makes the working tree dirty again")
  assert.equal(await exists(path.join(shared.root, "track/existing/task.md")), true, "the task was not moved")
})

test("only this task's log is committed; another task's waiting log is left alone", async () => {
  const shared = await fixture(["other"])
  writeFileSync(path.join(shared.root, "track/other/log.md"), "# Log: track/other\n\nother waiting\n") // a second task's uncommitted log
  const logged = await update(shared.root, { log: "Desk note." })
  assert.equal(logged.committer, "this_session")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "this task's log is committed")
  assert.notEqual(dirty(shared.root, "track/other/log.md"), "", "the other task's waiting log is untouched")
})

test("a draft in a sibling's log doesn't hold back the entry of a task with a bracketed name", async () => {
  const { root } = await fixture(["[ab]", "a"])
  writeFileSync(path.join(root, "track/a/log.md"), "somebody's draft\n")
  assert.equal((await update(root, { slug: "[ab]", log: "Bracket note." })).commit, "committed")
  assert.equal(git(root, ["show", "--name-only", "--format=", "HEAD"]), "track/[ab]/log.md")
})

test("without deferral, today's batching is kept (the log is queued, not committed in-session)", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "Batched note." }, { ...process.env, DESK_PUBLICATION: "" })
  assert.equal(logged.commit, "queued", "a non-deferred session still batches the commit")
  assert.notEqual(logged.committer, "this_session")
})

test("an ordinary move is refused, and commits nothing, when Git can't stage the log entry waiting there", async () => {
  const { root } = await fixture()
  const env = { ...process.env, DESK_PUBLICATION: "" }
  // Tracked, so a commit of the file would succeed without the staging that failed.
  seed(root, "seed\n")
  await update(root, { log: "Waiting note." }, env)
  const head = git(root, ["rev-parse", "HEAD"])
  const spawnGit = (cmd, args, opts) => args.includes("add") ? { status: 1, stdout: "", stderr: "fatal: unable to write new index file" } : spawnSync(cmd, args, opts)
  await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env, spawnGit }), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(path.join(root, "track/existing/log.md"), "utf8"), /Waiting note\./u)
})

test("an edit that lands between Desk's append and its commit stays out of the commit", async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  seed(root, "seed\n")
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    if (!injected && readFileSync(log, "utf8").includes("Desk note.")) {
      injected = true
      appendFileSync(log, "\nconcurrent writer line\n")
    }
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit })
  assert.equal(logged.committer, "this_session")
  assert.match(git(root, ["show", "HEAD:track/existing/log.md"]), /^seed\n\n## [^\n]+\n\nDesk note\.$/u)
  assert.match(readFileSync(log, "utf8"), /concurrent writer line/u)
  await assert.rejects(archive(root), "archive refuses the other writer's line")
})

test("an entry another writer wipes out before Desk's commit is not reported committed when an earlier one is", async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  await update(root, { log: "First note." }, { ...process.env, DESK_PUBLICATION: "" })
  const older = readFileSync(log)
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    if (!injected && readFileSync(log, "utf8").includes("Second note.")) {
      injected = true
      writeFileSync(log, older)
    }
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log: "Second note." }, schedulePush() {}, env: deferredEnv, spawnGit })
  const committed = git(root, ["show", "HEAD:track/existing/log.md"])
  assert.match(committed, /First note\./u)
  assert.doesNotMatch(committed, /Second note\./u)
  assert.equal(logged.commit, "queued")
})

test("a deferred entry is committed when the desk is a subfolder of its repository, and its log keeps bytes that are not UTF-8", async () => {
  const { root } = await fixture([], "desk")
  const old = Buffer.from([0x93, 0x41, 0x94, 0x0a])
  seed(root, old)
  assert.equal((await update(root, { log: "Desk note." })).commit, "committed")
  assert.equal(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]), "desk/track/existing/log.md")
  assert.deepEqual(spawnSync("git", ["-C", root, "show", "HEAD:./track/existing/log.md"]).stdout.subarray(0, old.length), old)
  assert.ok(ARCHIVED.has((await archive(root)).status))
})

for (const draft of [true, false]) test(`a deferred move first commits Desk's waiting entries, ${draft ? "and refuses while a draft is there" : "and only those"}`, async () => {
  const { root } = await fixture(["other"])
  const log = path.join(root, "track/existing/log.md")
  seed(root, "seed\n")
  if (draft) appendFileSync(log, "hand-written draft\n")
  // Entries that wait: logged while publication was not deferred.
  for (const [i, slug] of ["other", "existing", "existing"].entries()) {
    assert.equal((await update(root, { slug, log: `Note for ${slug}.` }, { ...process.env, DESK_PUBLICATION: "" })).commit, "queued")
    // One entry staged and the next not, as an interrupted save leaves them.
    if (i === 1 && !draft) git(root, ["add", "track/existing/log.md"])
  }
  if (draft) await assert.rejects(rename(root), { code: "move_commit_or_finish_that_work" })
  else await rename(root)
  const committed = git(root, ["show", `HEAD:track/${draft ? "existing" : "renamed"}/log.md`])
  assert.equal(committed.match(/Note for existing\./gu).length, 2)
  assert.doesNotMatch(committed, /draft/u)
  assert.notEqual(dirty(root, "track/other/log.md"), "", "the other task's entry still waits")
})

for (const inStore of [true, false]) test(`commitDeskLogLocally commits only the one log's recorded entries, with deferral ${inStore ? "already in force" : "passed in"}`, async () => {
  const { root, origin, originHead } = await fixture(["other"])
  for (const slug of ["existing", "other"]) {
    recordLogEntry(root, `track/${slug}/log.md`, ["entry\n"])
    writeFileSync(path.join(root, `track/${slug}/log.md`), "entry\n")
  }
  const commit = (...env) => commitDeskLogLocally(root, "track/existing/log.md", spawnSync, ...env)
  // The first form leaves `env` out, as a caller inside a deferred call may.
  assert.equal(inStore ? withPublicationMode(deferredEnv, () => commit()) : commit(deferredEnv), true)
  assert.equal(git(root, ["show", "HEAD:track/existing/log.md"]), "entry")
  assert.notEqual(dirty(root, "track/other/log.md"), "", "the other log still waits")
  assert.equal(git(origin, ["rev-parse", "HEAD"]), originHead, "nothing was pushed")
})

test("a deferred entry on a detached checkout stays queued, committing nothing", async () => {
  const { root } = await fixture()
  git(root, ["checkout", "-q", "--detach", "HEAD"])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal((await update(root, { log: "Desk note." })).commit, "queued")
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.notEqual(dirty(root, "track/existing/log.md"), "", "the entry is left for a later session")
})
