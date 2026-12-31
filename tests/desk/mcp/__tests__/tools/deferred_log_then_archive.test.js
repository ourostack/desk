// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), and only the entries it recorded: anyone else's text in the file stays there.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { moveTask, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { exists } from "./_helpers.js"
import { deferredEnv, git, fixture, update, archive, seed, rename, draftLog, TRACK_CARD, stoppedArchive, renameStopped, commitOutside, stageDraft } from "./_deferred_log_helpers.js"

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
