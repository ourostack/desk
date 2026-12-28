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
import { commitWaitingLogs, commitWaitingLogsForArchive } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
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

const worktree = async () => {
  const shared = await fixture()
  const root = path.join(path.dirname(shared.root), "worktree")
  git(shared.root, ["worktree", "add", "-q", "-b", "feature", root])
  writeFileSync(path.join(root, "own.txt"), "Own work\n")
  git(root, ["add", "own.txt"])
  git(root, ["commit", "-qm", "Own work"])
  return { ...shared, root }
}

test("a worktree branch with its own commits archives right after a log entry", async () => {
  const { root, origin } = await worktree()
  await queue(root, "Queued entry.")
  const archived = await archive(root, "existing", ordinaryEnv)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.match(git(root, ["show", "HEAD:track/_archive/existing/log.md"]), /Queued entry\./u)
  assert.match(git(origin, ["show", "main:track/_archive/existing/log.md"]), /Queued entry\./u)
})

// Taking the entry along brings main's newer files into the checkout, which must happen before the archive reads them.
const mainGains = (shared, rel, text) => {
  const clone = path.join(path.dirname(shared.root), "clone")
  git(path.dirname(shared.origin), ["clone", "-q", shared.origin, clone])
  writeFileSync(path.join(clone, rel), text)
  git(clone, ["add", "."])
  git(clone, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit", "-qm", "From another session"])
  git(clone, ["push", "-q", "origin", "main"])
}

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
