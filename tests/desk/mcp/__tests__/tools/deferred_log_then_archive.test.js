// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), and only the entries it recorded: anyone else's text in the file stays there.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitDeskLogLocally } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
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
function seed(root, text) {
  writeFileSync(path.join(root, "track/existing/log.md"), text)
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-q", "-m", "seed log"])
}
const rename = (root, env = deferredEnv) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env })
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
  assert.match(git(root, ["show", "HEAD:track/existing/log.md"]), /^seed\n\n## [^\n]+\n\n<!-- desk-log-id: [0-9a-f-]{36} -->\n\nDesk note\.$/u)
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

const CHAT = "22222222-2222-4222-8222-222222222222"
const placeFiles = async (root) => (await fs.readdir(path.join(root, "track/existing"))).filter((name) => name.startsWith(".desk-place-log-"))

test("a deferred entry's commit holds the file that says which chat wrote it, so the session can archive", async () => {
  const { root } = await fixture(["other"])
  await update(root, { slug: "other", log: "Waits." }, { ...ordinaryEnv, COPILOT_AGENT_SESSION_ID: CHAT })
  assert.equal((await update(root, { log: "Desk note." }, { ...deferredEnv, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "committed")
  const [place] = await placeFiles(root)
  assert.deepEqual(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort(), [`track/existing/${place}`, "track/existing/log.md"].sort())
  assert.ok(ARCHIVED.has((await archive(root)).status))
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} commits nothing when somebody changed the file that says which chat wrote Desk's entry`, async () => {
  const { root } = await fixture()
  assert.equal((await update(root, { log: "Desk note." }, { ...ordinaryEnv, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "queued")
  const [place] = await placeFiles(root)
  await fs.writeFile(path.join(root, "track/existing", place), "somebody's text\n")
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.equal(readFileSync(path.join(root, "track/existing", place), "utf8"), "somebody's text\n")
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} commits nothing while Git ignores the file that says which chat wrote Desk's entry`, async () => {
  const { root } = await fixture()
  await fs.appendFile(path.join(root, ".git/info/exclude"), ".desk-place-log-*\n")
  assert.equal((await update(root, { log: "Desk note." }, { ...env, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "queued")
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  // Once the rule is gone, both go along.
  await fs.writeFile(path.join(root, ".git/info/exclude"), "")
  await rename(root, env)
  const [place] = (await fs.readdir(path.join(root, "track/renamed"))).filter((name) => name.startsWith(".desk-place-log-"))
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /Desk note\./u)
  assert.ok(git(root, ["show", `HEAD:track/renamed/${place}`]))
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} refuses a staged log too while Git ignores the file that says which chat wrote it`, async () => {
  const { root } = await fixture()
  await fs.appendFile(path.join(root, ".git/info/exclude"), ".desk-place-log-*\n")
  await update(root, { log: "Desk note." }, { ...env, COPILOT_AGENT_SESSION_ID: CHAT })
  git(root, ["add", "track/existing/log.md"])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), (error) => error.code === "move_commit_or_finish_that_work" && /let Git track `\.desk-place-log-\*` files there/u.test(error.message))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  await moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env })
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /Desk note\./u)
})

test("a deferred entry on a detached checkout stays queued, committing nothing", async () => {
  const { root } = await fixture()
  git(root, ["checkout", "-q", "--detach", "HEAD"])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal((await update(root, { log: "Desk note." })).commit, "queued")
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.notEqual(dirty(root, "track/existing/log.md"), "", "the entry is left for a later session")
})

for (const env of [deferredEnv, process.env]) for (const [draft, staged] of [["a staged", true], ["an unstaged", false]]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} never commits ${draft} draft that was in the log before Desk's entry`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "seed log"])
  await fs.appendFile(log, "\nA person's draft.\n")
  if (staged) git(root, ["add", "."])
  // With publication deferred, Desk's entry is committed at once, on its own.
  assert.equal((await update(root, { log: "Desk entry." }, env)).commit, env === deferredEnv ? "committed" : "queued")
  assert.doesNotMatch(git(root, ["show", "HEAD:track/existing/log.md"]), /person's draft/u)
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft[\s\S]*Desk entry/u)
})

const draftLog = async (root) => {
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "seed log"])
  return { log, draft: () => appendFileSync(log, "\nA person's draft.\n") }
}
for (const [when, prepare] of [
  ["Desk's entry and the draft are both staged", async (root, draft) => { draft(); await update(root, { log: "Desk entry." }, process.env) }],
  ["the draft was staged after Desk's entry was committed", async (root, draft) => { await update(root, { log: "Desk entry." }, deferredEnv); draft() }],
  ["Desk wrote no entry", async (root, draft) => draft()],
]) test(`a move never commits a staged draft when ${when}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  await prepare(root, draft)
  git(root, ["add", "."])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, deferredEnv), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft/u)
})

for (const [when, between] of [["still waiting", () => {}], ["already committed by the worker", (root) => assert.equal(commitWaitingLogs(root), "committed")]]) test(`a move keeps a draft that is only staged, with Desk's entry ${when}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  assert.equal((await update(root, { log: "Desk entry." }, ordinaryEnv)).commit, "queued")
  between(root)
  const [head, staged, file] = [git(root, ["rev-parse", "HEAD"]), git(root, ["show", ":track/existing/log.md"]), readFileSync(log, "utf8")]
  assert.match(staged, /person's draft/u)
  assert.doesNotMatch(file, /person's draft/u)
  await assert.rejects(rename(root, ordinaryEnv), (error) => error.code === "move_commit_or_finish_that_work" && /Add the staged change in track\/existing\/log\.md to the file, or unstage it/u.test(error.message))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.equal(git(root, ["show", ":track/existing/log.md"]), staged)
  assert.equal(readFileSync(log, "utf8"), file)
})

for (const [what, block] of [["Desk recorded", () => {}], ["Desk couldn't record", (root) => writeFileSync(path.join(root, ".git/desk-log-entries"), "")]]) test(`a move with publication deferred keeps a draft that is only staged, after an entry ${what}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  block(root)
  await update(root, { log: "Desk entry." }, deferredEnv)
  await assert.rejects(rename(root, deferredEnv), { code: "move_commit_or_finish_that_work" })
  assert.match(git(root, ["show", ":track/existing/log.md"]), /person's draft/u)
  assert.doesNotMatch(git(root, ["show", "HEAD:track/existing/log.md"]), /person's draft/u)
  assert.match(readFileSync(log, "utf8"), /Desk entry/u)
})

const mergeInto = async (root) => {
  await fs.mkdir(path.join(root, "track/keeper"))
  await fs.writeFile(path.join(root, "track/keeper/task.md"), CARD)
  git(root, ["add", "track/keeper"])
  git(root, ["commit", "-qm", "Keeper"])
}
for (const [what, move] of [
  ["renaming the task", (root, dirty_) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", ...dirty_ }, schedulePush() {}, env: ordinaryEnv })],
  ["merging it", (root, dirty_) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", into_task: "keeper", ...dirty_ }, schedulePush() {}, env: ordinaryEnv })],
  ["renaming its track", (root, dirty_) => renameTrack({ deskRoot: root, input: { track: "track", to: "garden", ...dirty_ }, schedulePush() {}, env: ordinaryEnv })],
]) test(`${what} with allow_dirty keeps a draft that is only staged, and moves other unsaved work`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  await fs.writeFile(path.join(root, "track/track.md"), "---\ntitle: Track\n---\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Track"])
  await mergeInto(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  const staged = git(root, ["show", ":track/existing/log.md"])
  for (const allowed of [{}, { allow_dirty: true }]) await assert.rejects(move(root, allowed), /Add the staged change in track\/existing\/log\.md to the file/u)
  assert.equal(git(root, ["show", ":track/existing/log.md"]), staged)
  git(root, ["checkout", "-q", "--", "track/existing/log.md"])
  appendFileSync(log, "\nMore, not staged.\n")
  await assert.rejects(move(root, {}), { code: "move_commit_or_finish_that_work" })
  assert.equal((await move(root, { allow_dirty: true })).commit, undefined)
  assert.match(git(root, ["grep", "-h", "-e", "A person's draft", "-e", "More, not staged", "HEAD"]), /A person's draft[\s\S]*More, not staged/u)
})

test("a move goes ahead when the staged log is only behind an entry Desk committed", async () => {
  const { root } = await fixture()
  await draftLog(root)
  await update(root, { log: "First entry." }, deferredEnv)
  git(root, ["reset", "-q", "HEAD~1", "--", "track/existing/log.md"])
  assert.equal((await rename(root, deferredEnv)).commit, undefined)
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /seed[\s\S]*First entry/u)
})

test("a move keeps a staged removal that the file doesn't show", async () => {
  const { root } = await fixture()
  const { log } = await draftLog(root)
  await fs.writeFile(log, "# Log\n")
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  await update(root, { log: "Desk entry." }, ordinaryEnv)
  await assert.rejects(rename(root, ordinaryEnv), /holds a change to that log that the file doesn't show/u)
  assert.equal(git(root, ["show", ":track/existing/log.md"]), "# Log")
})

test("a move never commits a staged draft in a log Git is told to skip on disk", async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["update-index", "--skip-worktree", "track/existing/log.md"])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, ordinaryEnv), /has staged text that Desk did not write/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

for (const [what, call] of [["whose text is staged", "--find-object"], ["what the staged log says", ":track/existing/log.md"], ["which logs changed", "--modified"]]) for (const allowed of !what.startsWith("which") ? [{}, { allow_dirty: true }] : [{ allow_dirty: true }]) test(`a move${allowed.allow_dirty ? " with allow_dirty" : ""} waits when Git can't say ${what}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  const spawnGit = (command, args, options) => args.some((arg) => String(arg).startsWith(call)) ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", ...allowed }, schedulePush() {}, env: ordinaryEnv, spawnGit }), { code: "move_commit_or_finish_that_work" })
  assert.match(git(root, ["show", ":track/existing/log.md"]), /person's draft/u)
})

for (const [what, staged] of [["text that Desk's entry repeats", "# Log\n\nseed\n\nDesk entry.\n"], ["another order of the same lines", "# Log\n\nsecond\n\nseed\n"], ["the log taken out of Git", null]]) {
  test(`a move keeps a staged change that the file doesn't show: ${what}`, async () => {
    const { root } = await fixture()
    const { log } = await draftLog(root)
    const committed = "# Log\n\nseed\n\nsecond\n"
    await fs.writeFile(log, committed)
    git(root, ["commit", "-qam", "Second"])
    if (staged === null) git(root, ["rm", "-q", "--cached", "track/existing/log.md"])
    else {
      await fs.writeFile(log, staged)
      git(root, ["add", "."])
    }
    await fs.writeFile(log, committed)
    const index = git(root, ["ls-files", "-s", "track/existing/log.md"])
    await update(root, { log: "Desk entry." }, ordinaryEnv)
    const head = git(root, ["rev-parse", "HEAD"])
    for (const allowed of [{}, { allow_dirty: true }]) {
      await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", ...allowed }, schedulePush() {}, env: ordinaryEnv }), /Add the staged change in track\/existing\/log\.md to the file, or unstage it/u)
    }
    assert.equal(git(root, ["ls-files", "-s", "track/existing/log.md"]), index)
    assert.equal(git(root, ["rev-parse", "HEAD"]), head)
    assert.match(readFileSync(log, "utf8"), /seed\n\nsecond[\s\S]*Desk entry/u)
  })
}

for (const [what, change] of [
  ["", (text) => text],
  [", also when the moved log grew", (text) => `${text}\n${Array.from({ length: 60 }, (_, i) => `Line ${i} of what came later.`).join("\n")}\n`],
  [", also when a line of the moved log was corrected", (text) => text.replace("second", "corrected")],
  [", also when the moved log says nothing", () => "# Log\n"],
  [", also when the moved log went where another one was", (text) => text],
]) test(`a new task that takes a moved task's name can be moved, and both logs are kept${what}`, async () => {
  const { root } = await fixture(["half"])
  const { log } = await draftLog(root)
  const empty = what.endsWith("says nothing")
  await fs.writeFile(log, empty ? "# Log\n" : "# Log\n\nseed\n\nsecond\n")
  if (what.endsWith("another one was")) await fs.writeFile(path.join(root, "track/half/log.md"), "# Log\n\nhalf\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Logs"])
  git(root, ["mv", "track/half", "track/third"])
  git(root, ["mv", "track/existing", "track/half"])
  const moved = path.join(root, "track/half/log.md")
  await fs.writeFile(moved, change(readFileSync(moved, "utf8")))
  await fs.mkdir(path.join(root, "track/existing"))
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("# Existing work", "# New work"))
  git(root, ["add", "."])
  await update(root, { log: "New task's entry." }, ordinaryEnv)
  await moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env: ordinaryEnv })
  assert.match(readFileSync(path.join(root, "track/renamed/log.md"), "utf8"), /New task's entry/u)
  assert.match(git(root, ["show", ":track/half/log.md"]), empty ? /^# Log$/u : /seed/u)
})

const DATED = "# Log: track/existing\n\nAppend-only record.\n\n## 2026-01-01 09:00\n\nStarted.\n"
for (const [what, old, fresh] of [
  ["", "# Log\n\nseed\n", null],
  [" and both logs say the same at different times", DATED, DATED.replace("09:00", "10:00")],
  [" and both logs have an entry from the same minute", DATED, DATED.replace("Started.", "Other work.")],
  [" and the logs share an undated line", "# Log\n\n- Started.\n- Old words.\n", "# Log\n\n- Started.\n- New words.\n"],
  [" and the logs have Windows line endings", DATED, DATED.replace("09:00", "10:00").replace("Started.", "Other work.").replaceAll("\n", "\r\n")],
]) test(`a new task that takes a deleted task's name can be moved before the deletion is committed${what}`, async () => {
  const { root } = await fixture()
  const { log } = await draftLog(root)
  await fs.writeFile(log, old)
  git(root, ["commit", "-q", "--allow-empty", "-am", "Old log"])
  if (what.endsWith("line endings")) git(root, ["config", "core.autocrlf", "true"])
  git(root, ["rm", "-qr", "track/existing"])
  await fs.mkdir(path.join(root, "track/existing"), { recursive: true })
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("# Existing work", "# New work"))
  git(root, ["add", "."])
  if (fresh === null) await update(root, { log: "New task's entry." }, ordinaryEnv)
  else await fs.writeFile(log, fresh)
  const kept = readFileSync(log, "utf8")
  await moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env: ordinaryEnv })
  assert.equal(readFileSync(path.join(root, "track/renamed/log.md"), "utf8").includes(kept.trimEnd().split("\n").at(-1)), true)
  assert.equal(await exists(path.join(root, "track/existing")), false)
})

test("a move keeps a log out of Git when a similar new log is staged", async () => {
  const { root } = await fixture(["another"])
  await draftLog(root)
  git(root, ["rm", "-q", "--cached", "track/existing/log.md"])
  await fs.writeFile(path.join(root, "track/another/log.md"), "# Log\n\nseeds\n")
  git(root, ["add", "track/another/log.md"])
  await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env: ordinaryEnv }), /Add the staged change in track\/existing\/log\.md to the file/u)
  assert.equal(git(root, ["ls-files", "track/existing/log.md"]), "")
})

test("a move names the conflict in a log", async () => {
  const { root } = await fixture()
  const { log } = await draftLog(root)
  git(root, ["checkout", "-q", "-b", "other"])
  await fs.writeFile(log, "# Log\n\nother words\n")
  git(root, ["commit", "-qam", "Other"])
  git(root, ["checkout", "-q", "main"])
  await fs.writeFile(log, "# Log\n\nmain's words\n")
  git(root, ["commit", "-qam", "Main"])
  spawnSync("git", ["-C", root, "merge", "-q", "other"], { encoding: "utf8" })
  assert.equal(dirty(root, "track/existing/log.md").slice(0, 2), "UU")
  const move = (allowed, spawnGit = spawnSync) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", ...allowed }, schedulePush() {}, env: ordinaryEnv, spawnGit })
  for (const allowed of [{}, { allow_dirty: true }]) await assert.rejects(move(allowed), /Fix the conflict in track\/existing\/log\.md and mark it resolved/u)
  await assert.rejects(move({ allow_dirty: true }, (command, args, options) => args.includes("--unmerged") ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(command, args, options)), /Run the move again/u)
  assert.equal(dirty(root, "track/existing/log.md").slice(0, 2), "UU")
})

test("a move keeps a draft staged in a log nobody has committed", async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nA person's draft.\n")
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n")
  await update(root, { log: "Desk entry." }, ordinaryEnv)
  for (const allowed of [{}, { allow_dirty: true }]) {
    await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", ...allowed }, schedulePush() {}, env: ordinaryEnv }), /Add the staged change in track\/existing\/log\.md to the file, or unstage it/u)
  }
  assert.match(git(root, ["show", ":track/existing/log.md"]), /person's draft/u)
})

test("a move keeps a staged removal after an earlier step staged the folder's move", async () => {
  const { root } = await fixture()
  const { log } = await draftLog(root)
  await fs.writeFile(log, "# Log\n")
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["mv", "track/existing", "track/half"])
  await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "half", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env: ordinaryEnv }), /Add the staged change in track\/half\/log\.md to the file/u)
  assert.equal(git(root, ["show", ":track/half/log.md"]), "# Log")
})

test("renaming a track never commits a staged draft in one of its logs", async () => {
  const { root } = await fixture()
  writeFileSync(path.join(root, "track/track.md"), "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n")
  const { draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  const head = git(root, ["rev-parse", "HEAD"])
  const cannotSay = (command, args, options) => args.includes("--cached") && args.includes("--name-only") ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(command, args, options)
  for (const spawnGit of [spawnSync, cannotSay]) {
    await assert.rejects(renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {}, spawnGit }), { code: "move_commit_or_finish_that_work" })
  }
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

test("a move never commits a person's log text whose commit was undone after Desk's entry", async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  git(root, ["push", "-q", "origin", "main"])
  draft()
  git(root, ["commit", "-qam", "Person's text"])
  await update(root, { log: "Desk entry." }, deferredEnv)
  git(root, ["reset", "-q", "--soft", "origin/main"])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, deferredEnv), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft/u)
})

for (const on of ["main", "the branch only"]) test(`on a branch that publishes to main, a move never commits the removal of a log line committed on ${on}`, async () => {
  const { root } = await fixture()
  const { log } = await draftLog(root)
  git(root, ["push", "-q", "origin", "main"])
  git(root, ["checkout", "-q", "-b", "work"])
  appendFileSync(log, "\nsecond ruling\n")
  git(root, ["commit", "-qam", "second ruling"])
  if (on === "main") git(root, ["push", "-q", "origin", "work:main"])
  writeFileSync(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  await assert.rejects(rename(root, process.env), { code: "move_commit_or_finish_that_work" })
  assert.match(git(root, ["show", "HEAD:track/existing/log.md"]), /second ruling/u)
  assert.doesNotMatch(readFileSync(log, "utf8"), /second ruling/u)
})

test("a move goes ahead when an earlier step only staged the log in its new place", async () => {
  const { root } = await fixture()
  await draftLog(root)
  git(root, ["mv", "track/existing", "track/halfway"])
  const moved = await moveTask({ deskRoot: root, input: { track: "track", slug: "halfway", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
  assert.equal(moved.commit, undefined, JSON.stringify(moved))
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /seed/u)
})

for (const order of ["before", "after"]) test(`a move goes ahead when Desk's entry was written ${order} an earlier step moved the log`, async () => {
  const { root } = await fixture()
  await draftLog(root)
  const write = (slug) => update(root, { slug, log: "Desk entry." }, process.env)
  if (order === "before") {
    await write("existing")
    git(root, ["add", "."])
  }
  git(root, ["mv", "track/existing", "track/halfway"])
  if (order === "after") await write("halfway")
  await moveTask({ deskRoot: root, input: { track: "track", slug: "halfway", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /seed[\s\S]*Desk entry/u)
})

for (const drafted of [false, true]) test(`on a branch that publishes to main, a merge with a log entry ${drafted ? "is refused before it writes when the log holds a staged draft" : "takes that entry along"}`, async () => {
  const { root } = await fixture(["keep"])
  const { log, draft } = await draftLog(root)
  git(root, ["push", "-q", "origin", "main"])
  git(root, ["checkout", "-q", "-b", "work"])
  if (drafted) {
    draft()
    git(root, ["add", "."])
  }
  const merge = moveTaskWith(task_update, { deskRoot: root, input: { track: "track", slug: "existing", into_task: "keep", log: "Desk entry." }, schedulePush() {}, env: process.env })
  if (drafted) {
    await assert.rejects(merge, { code: "move_commit_or_finish_that_work" })
    assert.doesNotMatch(readFileSync(log, "utf8"), /Desk entry/u)
  } else {
    const { to } = await merge
    assert.match(readFileSync(path.join(root, to, "log.md"), "utf8"), /seed[\s\S]*Desk entry/u)
  }
})

for (const drafted of [false, true]) test(`a move ${drafted ? "still refuses a draft" : "goes ahead"} when Desk's staged entry is much longer than the log was before an earlier step moved it`, async () => {
  const { root } = await fixture()
  const { draft } = await draftLog(root)
  await update(root, { log: Array.from({ length: 400 }, (_, i) => `Finding ${i}.`).join("\n") }, process.env)
  if (drafted) draft()
  git(root, ["add", "."])
  git(root, ["mv", "track/existing", "track/halfway"])
  const move = moveTask({ deskRoot: root, input: { track: "track", slug: "halfway", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
  if (drafted) return assert.rejects(move, { code: "move_commit_or_finish_that_work" })
  await move
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /seed[\s\S]*Finding 399/u)
})

test("on a branch that publishes to main, a merge that failed after its log entry can be sent again on its own", async () => {
  const { root } = await fixture(["keep"])
  await draftLog(root)
  git(root, ["push", "-q", "origin", "main"])
  git(root, ["checkout", "-q", "-b", "work"])
  const merge = (input, spawnGit = spawnSync) => moveTaskWith(task_update, { deskRoot: root, input: { track: "track", slug: "existing", into_task: "keep", ...input }, schedulePush() {}, env: process.env, spawnGit })
  const locked = (command, args, options) => args.includes("mv") ? { status: 128, stdout: "", stderr: "fatal: Unable to create index.lock: File exists." } : spawnSync(command, args, options)
  await assert.rejects(merge({ log: "Desk entry." }, locked), /Send only the merge again/u)
  const { to } = await merge({})
  assert.match(readFileSync(path.join(root, to, "log.md"), "utf8"), /seed[\s\S]*Desk entry/u)
})

test("on a branch that publishes to main, a merge never commits a draft saved between its check and Desk's entry", async () => {
  const { root } = await fixture(["keep"])
  const { log, draft } = await draftLog(root)
  git(root, ["push", "-q", "origin", "main"])
  git(root, ["checkout", "-q", "-b", "work"])
  const head = git(root, ["rev-parse", "HEAD"])
  let saved = false
  const spawnGit = (command, args, options) => {
    if (!saved && args.includes("HEAD^{commit}")) {
      saved = true
      draft()
    }
    return spawnSync(command, args, options)
  }
  await assert.rejects(moveTaskWith(task_update, { deskRoot: root, input: { track: "track", slug: "existing", into_task: "keep", log: "Desk entry." }, schedulePush() {}, env: process.env, spawnGit }))
  assert.ok(saved)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft/u)
})

test("a move leaves the log alone when Git can't say whose text it holds", async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  await update(root, { log: "Desk entry." }, process.env)
  const head = git(root, ["rev-parse", "HEAD"])
  const spawnGit = (command, args, options) => args.includes("ls-files") && args.includes("-z") ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  await assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv, spawnGit }), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft[\s\S]*Desk entry/u)
})

test("a move with publication deferred goes ahead after an entry Desk could not record", async () => {
  const { root } = await fixture()
  await draftLog(root)
  writeFileSync(path.join(root, ".git/desk-log-entries"), "in the way")
  const logged = await update(root, { log: "Desk entry." }, deferredEnv)
  assert.equal(logged.commit, "queued")
  assert.match(logged.uncommitted_text, /desk_save/u)
  await rename(root, deferredEnv)
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /seed[\s\S]*Desk entry/u)
})

test("a move commits Desk's own waiting entries first", async () => {
  const { root } = await fixture()
  for (const text of ["First entry.", "Second entry."]) assert.equal((await update(root, { log: text }, process.env)).commit, "queued")
  await rename(root, deferredEnv)
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /First entry[\s\S]*Second entry/u)
})

const TRACK_CARD = "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n"
for (const [step, args] of [["moved a task", ["mv", "track/existing", "track/halfway"]], ["removed a task", ["rm", "-rq", "track/existing"]]]) test(`renaming a track goes ahead when an earlier step ${step} in it and left that staged`, async () => {
  const { root } = await fixture(["keep"])
  writeFileSync(path.join(root, "track/track.md"), TRACK_CARD)
  await draftLog(root)
  git(root, args)
  await renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {} })
  assert.equal(await exists(path.join(root, "other/halfway/log.md")), step === "moved a task")
  assert.equal(await exists(path.join(root, "track")), false)
})

test("renaming a track is refused for a draft in a log an earlier step moved, and the refusal names that log", async () => {
  const { root } = await fixture()
  writeFileSync(path.join(root, "track/track.md"), TRACK_CARD)
  const { draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  git(root, ["mv", "track/existing", "track/halfway"])
  const refused = (message, spawnGit = spawnSync) => assert.rejects(renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {}, spawnGit }), { code: "move_commit_or_finish_that_work", message })
  await refused(/track\/halfway\/log\.md has staged text that Desk did not write/u)
  const cannotSay = (command, args, options) => args.includes("ls-files") && args.includes("-z") && !args.includes("--others") ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  await refused(/a check failed or was cut off, so Desk can't tell whose text is staged in track\/halfway\/log\.md/u, cannotSay)
})

test("a move refused for an unstaged draft names the log it is in, but no log when the other work is elsewhere or Git can't list it", async () => {
  const { root } = await fixture()
  const { draft } = await draftLog(root)
  const refused = (message, spawnGit = spawnSync) => assert.rejects(moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv, spawnGit }), { code: "move_commit_or_finish_that_work", message })
  writeFileSync(path.join(root, "track/existing/notes.md"), "Unsaved.\n")
  await refused(/untracked files, so another session/u)
  draft()
  await refused(/untracked files, in track\/existing\/log\.md, so another session/u)
  await refused(/untracked files, so another session/u, (command, args, options) => args.includes("--modified") ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(command, args, options))
})

test("in a shared desk, the log a move names can be passed to desk_save as it is", async () => {
  const { root } = await fixture()
  await fs.mkdir(path.join(root, "desks/kim"), { recursive: true })
  git(root, ["mv", "track", "desks/kim/track"])
  const log = path.join(root, "desks/kim/track/existing/log.md")
  writeFileSync(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Shared desk"])
  appendFileSync(log, "\nA person's draft.\n")
  git(root, ["add", "."])
  const move = () => moveTask({ deskRoot: root, person: "kim", input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
  const error = await move().then(() => assert.fail("the move went ahead"), (refusal) => refusal)
  const [, named] = /: (\S+) has staged text that Desk did not write/u.exec(error.message)
  const saved = await desk_save({ deskRoot: root, person: "kim", input: { paths: [named], message: "Save my note" }, schedulePush() {}, env: deferredEnv })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  await move()
  assert.match(git(root, ["show", "HEAD:desks/kim/track/renamed/log.md"]), /person's draft/u)
})

// An archive that updated a link in the task's log and in its peer's, and then could not move the branch, so its move is staged and not committed (#4178).
async function stoppedArchive(prepare = async () => {}) {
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
const renameStopped = (root) => renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {} })

test("renaming a track goes ahead when a stopped archive updated a link in the task's log and another task's", async () => {
  const { root } = await stoppedArchive()
  assert.equal((await renameStopped(root)).commit, undefined)
  assert.match(git(root, ["show", "HEAD:other/_archive/existing/log.md"]), /\(\.\.\/\.\.\/peer\/task\.md\)/u)
  assert.match(git(root, ["show", "HEAD:other/peer/log.md"]), /\(\.\.\/_archive\/existing\/task\.md\)/u)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("a log entry written after a stopped archive is not called somebody else's text, and doesn't stop the rename", async () => {
  const { root, log } = await stoppedArchive()
  const logged = await update(root, { log: "Desk entry." }, process.env)
  assert.doesNotMatch(JSON.stringify(logged), /text Desk did not write/u)
  git(root, ["add", log])
  await renameStopped(root)
  assert.match(git(root, ["show", "HEAD:other/_archive/existing/log.md"]), /Peer[\s\S]*Desk entry/u)
})

// Another session's commit of one index change, made through an index of its own, so this checkout's index and files don't have it.
const commitOutside = (root, ...change) => {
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

const stageDraft = (root, log) => {
  appendFileSync(path.join(root, log), "\nA person's draft.\n")
  git(root, ["add", log])
}
for (const [what, change, named = "track/_archive/existing/log.md"] of [
  ["somebody staged a draft in the log", ({ root, log }) => stageDraft(root, log)],
  ["somebody staged a draft in another task's log it updated", ({ root }) => stageDraft(root, "track/peer/log.md"), "track/peer/log.md"],
  ["somebody committed a line to the log at its old place", ({ root }) => {
    const blob = spawnSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { encoding: "utf8", input: "# Log\n\n[Peer](../peer/task.md)\n\nCommitted since.\n" }).stdout.trim()
    commitOutside(root, "--cacheinfo", `100644,${blob},track/existing/log.md`)
  }],
  ["somebody committed the log's removal at its old place", ({ root }) => commitOutside(root, "--force-remove", "track/existing/log.md")],
]) test(`after a stopped archive, renaming the track is still refused when ${what}`, async () => {
  const stopped = await stoppedArchive()
  change(stopped)
  const head = git(stopped.root, ["rev-parse", "HEAD"])
  await assert.rejects(renameStopped(stopped.root), { code: "move_commit_or_finish_that_work", message: new RegExp(`${named} has staged text that Desk did not write`, "u") })
  assert.equal(git(stopped.root, ["rev-parse", "HEAD"]), head)
  assert.equal(await exists(path.join(stopped.root, "other")), false)
})

// Windows allows no tab in a file name.
test("a stopped archive's record of one file doesn't vouch for a log whose path ends that file's name", { skip: process.platform === "win32" }, async () => {
  const odd = "nested\ttrack/_archive/existing/log.md"
  const { root, log } = await stoppedArchive(async (desk) => {
    await fs.mkdir(path.join(desk, "track/existing", path.dirname(odd)), { recursive: true })
    writeFileSync(path.join(desk, "track/existing", odd), "[Peer](../../../../peer/task.md) and a line of its own.\n")
  })
  writeFileSync(path.join(root, log), readFileSync(path.join(root, "track/_archive/existing", odd)))
  git(root, ["add", log])
  await assert.rejects(renameStopped(root), { code: "move_commit_or_finish_that_work", message: /track\/_archive\/existing\/log\.md has staged text that Desk did not write/u })
})
