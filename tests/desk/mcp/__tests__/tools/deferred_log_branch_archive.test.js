// Archiving right after a log entry, mostly from a worktree branch. Why the entries wait: see deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitWaitingLogs, commitWaitingLogsForArchive } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { logsMayBePending } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { git, dirty, fixture, update, archive, seed, ARCHIVED, ordinaryEnv, queue, seedLog, worktree, mainGains } from "./_deferred_log_helpers.js"

test("the first archive on a diverged branch works when main's log has gained another session's entry", async () => {
  const shared = await worktree()
  await queue(shared.root, "Queued entry.")
  mainGains(shared, "track/existing/log.md", "Their published entry\n")
  const archived = await archive(shared.root, "existing", ordinaryEnv)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.match(git(shared.origin, ["show", "main:track/_archive/existing/log.md"]), /Their published entry[\s\S]*Queued entry\./u)
})

test("the first archive on a branch behind main works when main has changed the track's card", async () => {
  const shared = await fixture()
  const root = path.join(path.dirname(shared.root), "worktree")
  const card = "# Track\n\n| slug | state |\n| --- | --- |\n| existing | [done](existing/task.md) |\n"
  writeFileSync(path.join(shared.root, "track/track.md"), card)
  git(shared.root, ["add", "."])
  git(shared.root, ["commit", "-qm", "Track card"])
  git(shared.root, ["push", "-q", "origin", "main"])
  git(shared.root, ["worktree", "add", "-q", "-b", "feature", root])
  await queue(root, "Queued entry.")
  mainGains(shared, "track/track.md", `${card}\nNew notes.\n`)
  const archived = await archive(root, "existing", ordinaryEnv)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.match(git(shared.origin, ["show", "main:track/track.md"]), /_archive\/existing\/task\.md[\s\S]*New notes\./u)
})

test("with the remote out of reach, a branch's archive says the entry still waits and moves nothing", async () => {
  const { root } = await worktree()
  await queue(root, "Queued entry.")
  git(root, ["remote", "set-url", "origin", path.join(root, "nowhere.git")])
  await assert.rejects(archive(root, "existing", ordinaryEnv), (error) => error.code === "task_archive_own_log_still_waiting" && error.message.includes("could not fetch origin/main"))
  assert.match(await fs.readFile(path.join(root, "track/existing/log.md"), "utf8"), /Queued entry\./u)
})

test("during somebody's merge on main, the archive says the entry still waits", async () => {
  const { root } = await fixture()
  await queue(root, "Queued entry.")
  writeFileSync(path.join(root, ".git/MERGE_HEAD"), `${git(root, ["rev-parse", "HEAD"])}\n`)
  await assert.rejects(archive(root, "existing", ordinaryEnv), (error) => error.code === "task_archive_own_log_still_waiting" && error.message.includes("in progress in this checkout"))
})

test("a commit hook that refuses the entry is quoted by the archive", async () => {
  const { root } = await fixture()
  await queue(root, "Queued entry.")
  const hooks = path.join(root, ".git/own-hooks")
  await fs.mkdir(hooks)
  writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho 'No commits today' >&2\nexit 1\n", { mode: 0o755 })
  git(root, ["config", "core.hooksPath", hooks])
  await assert.rejects(archive(root, "existing", ordinaryEnv), (error) => error.code === "task_archive_own_log_still_waiting" && error.message.includes("No commits today"))
})

test("an entry whose pull request hasn't been confirmed is to be looked for, not sent again", async () => {
  const shared = await worktree()
  await fs.mkdir(path.join(shared.root, "../policy"))
  const clone = path.join(shared.root, "../policy/clone")
  git(shared.origin, ["clone", "-q", shared.origin, clone])
  await fs.mkdir(path.join(clone, ".desk"))
  writeFileSync(path.join(clone, ".desk/publication.json"), JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["check"] }))
  git(clone, ["add", "."])
  git(clone, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit", "-qm", "Publish through pull requests"])
  git(clone, ["push", "-q", "origin", "main"])
  await queue(shared.root, "Queued entry.")
  const noGitHub = (command, args, options) => command === "git" ? spawnSync(command, args, options) : { status: 1, stdout: "", stderr: "no GitHub here" }
  assert.throws(() => commitWaitingLogsForArchive(shared.root, path.join(shared.root, "track/existing"), noGitHub), (error) => {
    assert.equal(error.code, "task_archive_own_log_still_waiting")
    assert.match(error.message, /before you archive again[\s\S]*do not repeat the write/u)
    assert.doesNotMatch(error.message, /run it again/iu)
    return true
  })
})

test("an index Git refuses to change leaves the branch as it was", async () => {
  const { root } = await worktree()
  await queue(root, "Queued entry.")
  assert.equal(commitWaitingLogs(root), "committed")
  const head = git(root, ["rev-parse", "HEAD"])
  commitWaitingLogsForArchive(root, path.join(root, "track/existing"), (command, args, options) =>
    args.includes("update-index") ? { status: 1, stdout: "", stderr: "refused" } : spawnSync(command, args, options))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

test("when Git can't list the place files, a worktree branch's log is still committed for the archive", async () => {
  const { root } = await worktree()
  await queue(root, "Queued entry.")
  assert.equal(commitWaitingLogs(root), "committed")
  commitWaitingLogsForArchive(root, path.join(root, "track/existing"), (command, args, options) =>
    args.includes("ls-tree") && args.includes("--name-only") ? { status: 128, stdout: "", stderr: "failed" } : spawnSync(command, args, options))
  assert.match(git(root, ["show", "HEAD:track/existing/log.md"]), /Queued entry\./u)
})

test("another writer's text in a worktree branch's log still stops the archive and is committed nowhere", async () => {
  const { root, origin } = await worktree()
  const log = path.join(root, "track/existing/log.md")
  await queue(root, "Queued entry.")
  appendFileSync(log, "Their draft\n")
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(archive(root, "existing", ordinaryEnv), (error) => error.message.includes('"track/existing/log.md"'))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(await fs.readFile(log, "utf8"), /Their draft/u)
  assert.doesNotMatch(git(origin, ["show", "main:track/existing/log.md"]), /Their draft/u)
})

test("a version somebody staged in a worktree branch's log stays staged", async () => {
  const { root } = await worktree()
  await queue(root, "Queued entry.")
  assert.equal(commitWaitingLogs(root), "committed")
  const theirs = spawnSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: "Their version\n", encoding: "utf8" }).stdout.trim()
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${theirs},track/existing/log.md`])
  const head = git(root, ["rev-parse", "HEAD"])
  commitWaitingLogsForArchive(root, path.join(root, "track/existing"))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(git(root, ["ls-files", "-s", "--", "track/existing/log.md"]), new RegExp(theirs, "u"))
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
  test(`another writer's text added ${timing} Desk's entries in ${tracked ? "a tracked" : "a new"} log still stops the archive, and only Desk's entries are committed`, async () => {
    const shared = await fixture()
    const log = path.join(shared.root, "track/existing/log.md")
    if (tracked) seedLog(shared.root, "Earlier entry\n")
    if (timing === "before") appendFileSync(log, "Their draft\n")
    await queue(shared.root, "One entry.")
    if (timing === "between") appendFileSync(log, "Their draft\n")
    await queue(shared.root, "Another entry.")
    if (timing === "after") appendFileSync(log, "Their draft\n")
    await assert.rejects(archive(shared.root, "existing", ordinaryEnv), (error) => error.message.includes('"track/existing/log.md"'))
    assert.match(await fs.readFile(log, "utf8"), /Their draft/u)
    const committed = git(shared.root, ["show", "HEAD:track/existing/log.md"])
    assert.match(committed, /One entry\.[\s\S]*Another entry\./u)
    assert.doesNotMatch(committed, /Their draft/u)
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
