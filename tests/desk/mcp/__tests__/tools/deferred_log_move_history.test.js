// Moving a task whose log has staged removals, conflicts, or an earlier step's changes. Why the entries wait: see deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { exists } from "./_helpers.js"
import { CARD, deferredEnv, git, dirty, fixture, update, seed, rename, ordinaryEnv, draftLog, DATED } from "./_deferred_log_helpers.js"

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
