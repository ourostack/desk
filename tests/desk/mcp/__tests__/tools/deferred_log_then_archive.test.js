// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), but only when it owns the file's current bytes.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { logAlreadyDirty, commitDeskLogLocally } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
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

const rename = (root, env) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env })
for (const env of [deferredEnv, process.env]) for (const [draft, staged] of [["a staged", true], ["an unstaged", false]]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} never commits ${draft} draft that was in the log before Desk's entry`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "seed log"])
  await fs.appendFile(log, "\nA person's draft.\n")
  if (staged) git(root, ["add", "."])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal((await update(root, { log: "Desk entry." }, env)).commit, "queued")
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
  const cannotSay = (command, args, options) => args.includes("ls-files") && args.includes("-z") && args.includes("--literal-pathspecs") || args.includes("ls-files") && !args.includes("--others") && args.at(-1) === "-z" ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  await refused(/Git could not say whose text is staged in track\/halfway\/log\.md/u, cannotSay)
})
