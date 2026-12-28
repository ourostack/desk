// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), but only when it owns the file's current bytes.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { logAlreadyDirty, commitDeskLogLocally, commitLogForArchive } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { logsMayBePending } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { mkTempDeskRoot, exists } from "./_helpers.js"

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
// A completed task archives with neither `outcome` nor `evidence`; a dirty companion makes archive throw.
const archive = (root, slug = "existing", env = deferredEnv) => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env })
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

test("a log changed before Desk's entry is not committed, so archive still refuses and nothing is lost", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // untracked, not Desk's bytes
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "Desk did not commit a file it did not fully own")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the log is left in the working tree")
  await assert.rejects(archive(shared.root), "archive refuses a log it cannot prove is clean")
  assert.equal(await exists(path.join(shared.root, "track/existing/task.md")), true, "the task was not moved")
  assert.match(await fs.readFile(log, "utf8"), /hand-written draft/u, "the operator's bytes are intact")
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

test("without deferral, today's batching is kept (the log is queued, not committed in-session)", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "Batched note." }, { ...process.env, DESK_PUBLICATION: "" })
  assert.equal(logged.commit, "queued", "a non-deferred session still batches the commit")
  assert.notEqual(logged.committer, "this_session")
})

// #3877: with publication on, the entry waits for the push worker, and the archive that followed at once refused Desk's own log.
const ordinaryEnv = { ...process.env, DESK_PUBLICATION: "" }
const queue = async (root, log) => {
  const logged = await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log }, env: ordinaryEnv, schedulePush: () => "pending" })
  assert.equal(logged.commit, "queued")
}
const seedLog = (root, text) => {
  writeFileSync(path.join(root, "track/existing/log.md"), text)
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-qm", "Earlier log"])
}

for (const [when, seed] of [["a new log", null], ["a tracked log", "Earlier entry\n"], ["a log checked out with CRLF", "Earlier\r\nentry\r\n"]])
  test(`the first archive after queued entries in ${when} takes them along, with no worker running`, async () => {
    const shared = await fixture()
    if (seed?.includes("\r")) git(shared.root, ["config", "core.autocrlf", "true"])
    if (seed) seedLog(shared.root, seed)
    await queue(shared.root, "One entry.")
    await queue(shared.root, "Another entry.")
    assert.equal((await archive(shared.root, "existing", ordinaryEnv)).status, "archived")
    assert.match(git(shared.root, ["show", "HEAD:track/_archive/existing/log.md"]), /One entry\.[\s\S]*Another entry\./u)
    assert.equal(git(shared.root, ["status", "--porcelain"]), "")
  })

test("entries the worker committed in between do not stop the later one from going along", async () => {
  const shared = await fixture()
  await queue(shared.root, "One entry.")
  assert.equal(commitWaitingLogs(shared.root), "committed")
  await queue(shared.root, "Another entry.")
  assert.equal((await archive(shared.root, "existing", ordinaryEnv)).status, "archived")
})

test("a log the worker has staged and not committed yet goes along too", async () => {
  const shared = await fixture()
  await queue(shared.root, "Queued entry.")
  git(shared.root, ["add", "track/existing/log.md"])
  assert.equal((await archive(shared.root, "existing", ordinaryEnv)).status, "archived")
  assert.match(git(shared.root, ["show", "HEAD:track/_archive/existing/log.md"]), /Queued entry\./u)
})

test("text that arrives while the archive stages the log is not committed", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  await queue(shared.root, "Queued entry.")
  const head = git(shared.root, ["rev-parse", "HEAD"])
  commitLogForArchive(shared.root, path.dirname(log), (command, args, options) => {
    if (args.includes("add")) appendFileSync(log, "Their draft\n")
    return spawnSync(command, args, options)
  })
  assert.equal(git(shared.root, ["rev-parse", "HEAD"]), head)
  assert.match(dirty(shared.root, "track/existing/log.md"), /^\?\?/u, "nothing of it is left staged")
  assert.match(await fs.readFile(log, "utf8"), /Their draft/u)
})

test("text that arrives once the staged log is checked is not committed with it", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  await queue(shared.root, "Queued entry.")
  let staged = false
  let added = false
  commitLogForArchive(shared.root, path.dirname(log), (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (args.includes("add")) staged = true
    else if (staged && !added && args.includes("cat-file")) { added = true; appendFileSync(log, "Their draft\n") }
    return result
  })
  assert.equal(added, true)
  const committed = git(shared.root, ["show", "HEAD:track/existing/log.md"])
  assert.match(committed, /Queued entry\./u)
  assert.doesNotMatch(committed, /Their draft/u)
  await assert.rejects(archive(shared.root, "existing", ordinaryEnv), (error) => error.message.includes('"track/existing/log.md"'))
  assert.match(await fs.readFile(log, "utf8"), /Their draft/u)
})

test("text someone commits once the staged log is checked stays committed", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  await queue(shared.root, "Queued entry.")
  let staged = false
  let theirs = null
  commitLogForArchive(shared.root, path.dirname(log), (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (args.includes("add")) staged = true
    else if (staged && theirs === null && args.includes("cat-file")) {
      appendFileSync(log, "Their text\n")
      git(shared.root, ["commit", "-qm", "Their commit", "--", "track/existing/log.md"])
      theirs = git(shared.root, ["rev-parse", "HEAD"])
    }
    return result
  })
  assert.notEqual(theirs, null)
  assert.equal(git(shared.root, ["rev-parse", "HEAD"]), theirs)
})

test("text that arrives while Desk writes its entry is not taken for Desk's", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  seedLog(shared.root, "Earlier entry\n")
  let added = false
  await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk entry." }, env: ordinaryEnv, schedulePush: () => "pending",
    spawnGit: (command, args, options) => {
      if (!added && args.some((arg) => String(arg).includes("log.md"))) { added = true; appendFileSync(log, "Their draft\n") }
      return spawnSync(command, args, options)
    } })
  assert.equal(added, true)
  const head = git(shared.root, ["rev-parse", "HEAD"])
  await assert.rejects(archive(shared.root, "existing", ordinaryEnv), (error) => error.message.includes('"track/existing/log.md"'))
  assert.equal(git(shared.root, ["rev-parse", "HEAD"]), head)
})

test("a worktree branch with its own commits archives right after a log entry", async () => {
  const shared = await fixture()
  const root = path.join(path.dirname(shared.root), "worktree")
  git(shared.root, ["worktree", "add", "-q", "-b", "feature", root])
  writeFileSync(path.join(root, "own.txt"), "Own work\n")
  git(root, ["add", "own.txt"])
  git(root, ["commit", "-qm", "Own work"])
  await queue(root, "Queued entry.")
  const archived = await archive(root, "existing", ordinaryEnv)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.match(git(root, ["show", "HEAD:track/_archive/existing/log.md"]), /Queued entry\./u)
  assert.match(git(shared.origin, ["show", "main:track/_archive/existing/log.md"]), /Queued entry\./u)
})

test("the real push worker and an archive that follows at once both finish", async () => {
  const shared = await fixture()
  await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Queued entry." }, env: ordinaryEnv })
  assert.equal((await archive(shared.root, "existing", ordinaryEnv)).status, "archived")
  assert.match(git(shared.root, ["show", "HEAD:track/_archive/existing/log.md"]), /Queued entry\./u)
  for (let waited = 0; logsMayBePending({ root: shared.root, env: ordinaryEnv }) && waited < 60_000; waited += 100)
    await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(logsMayBePending({ root: shared.root, env: ordinaryEnv }), false)
})

test("someone else's untracked file still stops the archive, which names it", async () => {
  const shared = await fixture()
  await queue(shared.root, "Queued entry.")
  const theirs = path.join(shared.root, "track/existing/someone-elses.txt")
  writeFileSync(theirs, "Their draft\n")
  await assert.rejects(archive(shared.root, "existing", ordinaryEnv),
    (error) => error.code === "task_archive_an_untracked_companion_is_not" && error.message.includes('"track/existing/someone-elses.txt"'))
  assert.equal(await fs.readFile(theirs, "utf8"), "Their draft\n")
  assert.match(dirty(shared.root, "track/existing/someone-elses.txt"), /^\?\?/u)
})

for (const tracked of [false, true]) for (const timing of ["before", "between", "after"])
  test(`another writer's text added ${timing} Desk's entries in ${tracked ? "a tracked" : "a new"} log still stops the archive and stays uncommitted`, async () => {
    const shared = await fixture()
    const log = path.join(shared.root, "track/existing/log.md")
    if (tracked) seedLog(shared.root, "Earlier entry\n")
    const head = git(shared.root, ["rev-parse", "HEAD"])
    if (timing === "before") appendFileSync(log, "Their draft\n")
    await queue(shared.root, "One entry.")
    if (timing === "between") appendFileSync(log, "Their draft\n")
    await queue(shared.root, "Another entry.")
    if (timing === "after") appendFileSync(log, "Their draft\n")
    await assert.rejects(archive(shared.root, "existing", ordinaryEnv), (error) => error.message.includes('"track/existing/log.md"'))
    assert.match(await fs.readFile(log, "utf8"), /Their draft/u)
    assert.equal(git(shared.root, ["rev-parse", "HEAD"]), head)
  })

test("logAlreadyDirty: a failed status read, or any porcelain output, is dirty; a clean read is not", () => {
  const status = (out) => () => ({ status: 0, stdout: out })
  assert.equal(logAlreadyDirty("/r", "x", () => ({ status: 1, stdout: "" })), true, "a failed read is treated as dirty")
  assert.equal(logAlreadyDirty("/r", "x", status(" M x\n")), true, "porcelain output means changed")
  assert.equal(logAlreadyDirty("/r", "x", status("")), false, "no output means clean")
})

test("commitDeskLogLocally commits only the one log locally; an active deferred store runs it directly", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nentry\n")
  // publicationDeferred() reads the live store with no argument, so set it: this takes the direct run() branch.
  // Omit env so the `env = process.env` default is exercised (the run() branch ignores env anyway).
  const ok = withPublicationMode(deferredEnv, () => commitDeskLogLocally(shared.root, "track/existing/log.md", spawnSync))
  assert.equal(ok, true)
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "the log is committed")
  assert.equal(git(shared.root, ["rev-parse", "HEAD:track/existing/log.md"]).length, 40, "the log blob is at HEAD")
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

test("commitDeskLogLocally returns false when staging is refused, committing nothing", async () => {
  const shared = await fixture()
  git(shared.root, ["checkout", "-q", "--detach", "HEAD"])
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nentry\n")
  // A detached HEAD refuses staging through stagePaths, so the commit is never attempted and the entry stays uncommitted.
  assert.equal(commitDeskLogLocally(shared.root, "track/existing/log.md", spawnSync, deferredEnv), false)
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the entry is left for a later session, not committed")
})
