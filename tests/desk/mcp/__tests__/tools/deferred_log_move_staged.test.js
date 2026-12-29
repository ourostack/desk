// Moving a task whose log has staged text. Why the entries wait: see deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { moveTask, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { CARD, deferredEnv, git, fixture, update, seed, rename, ordinaryEnv, worktree, draftLog, mergeInto } from "./_deferred_log_helpers.js"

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
