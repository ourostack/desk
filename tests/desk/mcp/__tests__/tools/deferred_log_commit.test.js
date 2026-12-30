// Desk commits its own waiting log entries, so an archive that follows at once works. Why the entries wait: see deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { exists } from "./_helpers.js"
import { git, dirty, fixture, update, archive, seed, ARCHIVED, ordinaryEnv, queue, seedLog, worktree } from "./_deferred_log_helpers.js"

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

test("a worktree branch with its own commits archives right after a log entry", async () => {
  const { root, origin } = await worktree()
  await queue(root, "Queued entry.")
  const archived = await archive(root, "existing", ordinaryEnv)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.match(git(root, ["show", "HEAD:track/_archive/existing/log.md"]), /Queued entry\./u)
  assert.match(git(origin, ["show", "main:track/_archive/existing/log.md"]), /Queued entry\./u)
})

// With a session id, each entry has a place file beside the log, which goes to main with it.
for (const workerFirst of [false, true])
  test(`a worktree branch with its own commits archives with the entry's place file${workerFirst ? " after the worker has published both" : ""}`, async (t) => {
    const prior = process.env.COPILOT_AGENT_SESSION_ID
    process.env.COPILOT_AGENT_SESSION_ID = "11111111-1111-4111-8111-111111111111"
    t.after(() => {
      if (prior === undefined) delete process.env.COPILOT_AGENT_SESSION_ID
      else process.env.COPILOT_AGENT_SESSION_ID = prior
    })
    const env = { ...process.env, DESK_PUBLICATION: "" }
    const { root, origin } = await worktree()
    await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log: "Queued entry." }, env, schedulePush: () => "pending" })
    const place = (await fs.readdir(path.join(root, "track/existing"))).find((name) => name.startsWith(".desk-place-log-"))
    assert.ok(place)
    if (workerFirst) {
      assert.equal(commitWaitingLogs(root), "committed")
      git(root, ["checkout", "-q", "origin/main", "--", "track/existing/log.md"])
      git(root, ["commit", "-qm", "The log alone"])
    }
    const archived = await archive(root, "existing", env)
    assert.equal(archived.status, "archived", JSON.stringify(archived))
    for (const [where, ref] of [[root, "HEAD"], [origin, "main"]]) assert.ok(git(where, ["ls-tree", "-r", "--name-only", ref]).includes(`track/_archive/existing/${place}`))
    assert.equal(dirty(root, "track"), "")
  })
