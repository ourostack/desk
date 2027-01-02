// An edit to an archived card goes ahead where the card is; only live work asks for `unarchive: true`.

import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { mkTempDeskRoot, readFront } from "./_helpers.js"
import { git } from "./_archive_state_helpers.js"
import { interruptCard } from "./_interrupt_card.js"

const TRACK = "---\nschema_version: 1\ntitle: T\nstatus: active\n---\n\n## Tasks\n\n| Slug | State | Repos | Tracker link | Doing doc |\n|------|-------|-------|--------------|-----------|\n| `old` | drafting | | | |\n"
const target = { track: "t", slug: "old" }

async function archived({ onGit = false, person = null, env = process.env } = {}) {
  const root = await mkTempDeskRoot()
  const base = person === null ? root : path.join(root, "desks", person)
  await fs.mkdir(path.join(base, "t"), { recursive: true })
  await fs.writeFile(path.join(base, "t", "track.md"), TRACK)
  if (onGit) {
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.email", "t@example.com")
    git(root, "config", "user.name", "T")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "seed")
  }
  const schedulePush = () => {}
  await task_create({ deskRoot: root, person, env, input: { ...target, title: "Old" }, schedulePush })
  await task_archive({ deskRoot: root, person, env, input: { ...target, outcome: "cancelled" }, schedulePush })
  return {
    root, base, file: path.join(base, "t", "_archive", "old", "task.md"),
    update: (input) => task_update({ deskRoot: root, person, env, input: { ...target, ...input }, schedulePush }),
    call: async (input) => JSON.parse((await callTool({ deskRoot: root, person, env, name: "task_update", input: { ...target, ...input } })).content[0].text),
  }
}

test("a note, a next step and a log entry are saved in the archive, and the answer says the card is still there and how to bring it back", async () => {
  const { root, file, update } = await archived({ onGit: true })
  const answer = await update({ note: "Superseded by new-one.", next_step: "Nothing.", log: "Ruling: closed for good." })
  assert.equal(answer.status, "updated")
  assert.equal(answer.path, "t/_archive/old/task.md")
  assert.equal(answer.log.path, "t/_archive/old/log.md")
  assert.equal(answer.archived_note, 'The task is archived and stays there; this change is saved in the archive. To bring it back, call task_update {"track":"t","slug":"old","unarchive":true}.')
  const card = await fs.readFile(file, "utf8")
  assert.match(card, /Superseded by new-one\./u)
  assert.match(card, /\*\*Next step:\*\* Nothing\./u)
  assert.equal((await readFront(file)).data.status, "cancelled")
  assert.equal("archive_due" in answer, false)
  await assert.rejects(fs.access(path.join(root, "t", "old")))
  assert.match(git(root, "show", "HEAD", "--name-only", "--format="), /^t\/_archive\/old\/task\.md$/mu)

  const logged = await update({ log: "Ruling: still closed." })
  assert.deepEqual([logged.status, logged.path, logged.archived_note], ["logged", "t/_archive/old/log.md", answer.archived_note])
  assert.match(await fs.readFile(path.join(root, "t", "_archive", "old", "log.md"), "utf8"), /closed for good\.[\s\S]*still closed\./u)
})

test("an archived card can change to another finished status, with its row in the track, and what its proof lacks is said for an archived card", async () => {
  const { root, file, update } = await archived({ onGit: true })
  const answer = await update({ status: "done" })
  assert.equal(answer.path, "t/_archive/old/task.md")
  assert.equal((await readFront(file)).data.status, "done")
  assert.match(answer.done_gaps_note, /To add it, call task_update again with `evidence`\. To carry the work on, bring the task back with task_update \{"track":"t","slug":"old","unarchive":true\}\./u)
  assert.equal("archive_due" in answer, false)
  assert.match(await fs.readFile(path.join(root, "t", "track.md"), "utf8"), /\| done \|/u)
  assert.deepEqual(git(root, "show", "HEAD", "--name-only", "--format=").trim().split("\n").sort(), ["t/_archive/old/task.md", "t/track.md"])
  assert.equal(git(root, "status", "--porcelain").trim(), "")
})

test("a status for live work asks for `unarchive: true` and changes nothing; the same call with it brings the task back", async () => {
  const { root, file, update, call } = await archived()
  const before = await fs.readFile(file, "utf8")
  for (const input of [{ status: "processing", note: "More." }, { frontmatter: { status: "blocked" } }]) {
    await assert.rejects(update(input), (error) => error.code === "task_update_task_is_archived" && /^task_update: Make the same call with `unarchive: true` to bring the task back and carry it on: the task is in the archive, and \w+ is a status for live work\. Nothing was changed\.$/u.test(error.message))
  }
  assert.equal(await fs.readFile(file, "utf8"), before)
  const back = await call({ status: "processing", note: "More.", unarchive: true, return_reason: "changed_ask" })
  assert.equal(back.update.path, "t/old/task.md")
  assert.equal("archived_note" in back.update, false)
  assert.equal((await readFront(path.join(root, "t", "old", "task.md"))).data.status, "processing")
})

test("a rename with a live status, or with frontmatter that can't be read, is refused before the card moves", async () => {
  const { file, call } = await archived()
  for (const [input, code] of [
    [{ status: "processing" }, "task_update_move_archived_with_update"],
    [{ frontmatter: '{"status":"processing"}' }, "task_update_move_archived_with_update"],
    [{ status: "done", frontmatter: { status: "processing" } }, "task_update_status_and_frontmatter_status_disagree"],
    [{ status: "doing" }, "task_update_set_in_status_or_frontmatter"],
    [{ frontmatter: "{status" }, "object_input_pass_as_a_json_object"],
  ]) {
    assert.equal((await call({ to_slug: "new", ...input })).code, code)
    await fs.access(file)
  }
  const moved = await call({ to_slug: "new", frontmatter: '{"owner":"kim"}', note: "Renamed." })
  assert.equal(moved.update.path, "t/_archive/new/task.md")
})

test("the call that brings a task back works straight after a log entry", async () => {
  const { root, update, call } = await archived({ onGit: true })
  await update({ log: "Ruling: reopen." })
  assert.equal((await call({ unarchive: true })).to, "t/old")
  assert.match(await fs.readFile(path.join(root, "t", "old", "log.md"), "utf8"), /Ruling: reopen\./u)
})

test("the call that brings a task back leaves a line someone else is still writing in its log, also after another log entry, unless allow_dirty is passed", async () => {
  const { root, file, update, call } = await archived({ onGit: true })
  const log = path.join(path.dirname(file), "log.md")
  await update({ log: "Ruling: reopen." })
  await fs.appendFile(log, "\nA line from another session.\n")
  assert.equal((await call({ unarchive: true })).code, "move_commit_or_finish_that_work")
  await update({ log: "Ruling: reopen it now." })
  assert.equal((await call({ unarchive: true })).code, "move_commit_or_finish_that_work")
  assert.match(await fs.readFile(log, "utf8"), /A line from another session\.[\s\S]*reopen it now/u)
  assert.doesNotMatch(git(root, "log", "-p", "--format="), /A line from another session/u)
  assert.equal((await call({ unarchive: true, allow_dirty: true })).to, "t/old")
  assert.match(await fs.readFile(path.join(root, "t", "old", "log.md"), "utf8"), /A line from another session\.[\s\S]*reopen it now/u)
})

test("a move after a log entry that is already committed makes no commit of its own for the log", async () => {
  const { root, update, call } = await archived({ onGit: true })
  await update({ log: "Ruling: kept." })
  git(root, "add", "-A")
  git(root, "commit", "-qm", "the worker's commit")
  const committed = git(root, "rev-parse", "HEAD")
  assert.equal((await call({ unarchive: true })).to, "t/old")
  assert.doesNotMatch(git(root, "log", "--format=%s", `${committed}..HEAD`), /task_update: log/u)
})

test("a task whose whole track is archived is changed there, and the answer names the command that brings the track or the task back", async () => {
  const { root, update } = await archived()
  await fs.mkdir(path.join(root, "_archive"))
  await fs.rename(path.join(root, "t"), path.join(root, "_archive", "t"))
  const answer = await update({ note: "Kept for the record.", log: "Ruling: kept.", status: "done" })
  assert.equal(answer.path, "_archive/t/_archive/old/task.md")
  assert.equal(answer.log.path, "_archive/t/_archive/old/log.md")
  assert.match(answer.archived_note, /Its track is archived too\. From the desk root, bring the track back with `mv _archive\/t t`\.$/u)
  assert.match(await fs.readFile(path.join(root, "_archive", "t", "track.md"), "utf8"), /\| done \|/u)
  await assert.rejects(update({ status: "processing" }), /make the same call with `unarchive: true`: .*bring the track back with `mv _archive\/t t`\.$/u)
  await fs.mkdir(path.join(root, "t"))
  await assert.rejects(update({ status: "processing" }), /Bring the task back, then make the same call.*move the task into it with `mv _archive\/t\/_archive\/old t\/old`\.$/u)
})

test("in a shared desk the edit stays in the member's own archive", async () => {
  const { base, update } = await archived({ person: "kim" })
  const answer = await update({ status: "done", note: "Closed.", log: "Ruling: closed." })
  assert.equal(answer.path, "desks/kim/t/_archive/old/task.md")
  assert.equal(answer.log.path, "desks/kim/t/_archive/old/log.md")
  assert.match(await fs.readFile(path.join(base, "t", "track.md"), "utf8"), /\| done \|/u)
  await assert.rejects(update({ slug: "none", note: "x" }), /task does not exist at desks\/kim\/t\/none\/task\.md$/u)
})

test("merging an archived task with a note doesn't say the task stays where it was", async () => {
  const { root, call } = await archived()
  await task_create({ deskRoot: root, input: { track: "t", slug: "keep", title: "Keep" }, schedulePush: () => {} })
  const merged = await call({ into_task: "keep", note: "Same work." })
  assert.equal(merged.update.status, "updated")
  assert.equal("archived_note" in merged.update, false)
})

test("an archived task is never renamed with an update to a name a live task has, which the update would reach instead", async () => {
  const { root, file, call } = await archived()
  await task_create({ deskRoot: root, input: { track: "t", slug: "new", title: "New" }, schedulePush: () => {} })
  const live = path.join(root, "t", "new", "task.md")
  const before = await fs.readFile(live, "utf8")
  const refused = await call({ to_slug: "new", status: "done", note: "Not for the live one." })
  assert.equal(refused.code, "task_update_move_live_task_has_that_name")
  assert.equal(await fs.readFile(live, "utf8"), before)
  await fs.access(file)
  await fs.mkdir(path.join(root, "other"))
  await fs.writeFile(path.join(root, "other", "track.md"), TRACK)
  await task_create({ deskRoot: root, input: { track: "other", slug: "old", title: "Other" }, schedulePush: () => {} })
  assert.equal((await call({ to_track: "other", note: "Not for the live one." })).code, "task_update_move_live_task_has_that_name")
  await fs.access(file)
})

test("an interrupted archive disposition keeps its receipt when retried unchanged", { skip: process.platform === "win32" }, async t => {
  const { root, update } = await archived({ onGit: true })
  const identity = "branch:org/repo#fix"
  await update({ resource: { identity, intended: "Merge it" } })
  const resource = { identity, disposition: "removed-and-absent" }
  await interruptCard(t, root, process.env, { ...target, resource })
  const result = await update({ resource })
  assert.equal(result.status, "unchanged")
  assert.match(git(root, "show", `${result.recovered_save.commit}:t/_archive/old/task.md`), /removed-and-absent/u)
  assert.equal(git(root, "status", "--porcelain").trim(), "")
})

test("a resource disposition leaves a non-UTF-8 archived task untouched", async () => {
  const { file, update } = await archived()
  const identity = "branch:org/repo#fix"
  await update({ resource: { identity, intended: "Merge it" } })
  await fs.appendFile(file, Buffer.from([0xe9]))
  const before = await fs.readFile(file)
  await assert.rejects(update({ resource: { identity, disposition: "removed-and-absent" } }), /task\.md.*UTF-8/u)
  assert.deepEqual(await fs.readFile(file), before)
})

test("a call that only records what became of a listed resource changes nothing else, whichever revision it was guarded with", async () => {
  const { root, file, update } = await archived()
  const noted = []
  const identity = "branch:org/repo#fix"
  await update({ resource: { identity, intended: "Merge it" } })
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^updated: .*$/mu, "updated: 2026-01-02T03:04:05Z"))
  for (const [guard, disposition] of [["expected_mtime", "retained-with-trigger"], ["expected_hash", "removed-and-absent"]]) {
    const before = await fs.readFile(file, "utf8")
    const value = guard === "expected_mtime" ? (await fs.stat(file)).mtimeMs : createHash("sha256").update(before).digest("hex")
    await task_update({ deskRoot: root, input: { ...target, resource: { identity, disposition }, [guard]: value }, search: { noteChange: (rel) => noted.push(rel) }, schedulePush: () => {} })
    const kept = (text) => text.split("\n").filter((line) => !line.includes(identity)).join("\n")
    const after = await fs.readFile(file, "utf8")
    assert.match(after, new RegExp(disposition, "u"))
    assert.equal(kept(after), kept(before))
  }
  assert.deepEqual(noted, ["t/_archive/old/task.md", "t/_archive/old/task.md"], "search hears of each edit")
})

test("merging an archived task with a status for live work says to leave the status out, and that call works", async () => {
  const { root, call } = await archived()
  await task_create({ deskRoot: root, input: { track: "t", slug: "keep", title: "Keep" }, schedulePush: () => {} })
  assert.match((await call({ into_task: "keep", status: "processing" })).message, /Leave out the status.*Nothing was changed/u)
  assert.equal((await call({ into_task: "keep", status: "done", note: "Same work." })).update.status, "updated")
})

test("a task in an archived track can't be renamed or brought back alone, and the answer gives the command, for a desk on Git too", async () => {
  for (const [onGit, command] of [[false, /with `mv _archive\/t t`\.$/u], [true, /with `git mv _archive\/t t` and commit that\.$/u]]) {
    const { root, call } = await archived({ onGit })
    await fs.mkdir(path.join(root, "_archive"))
    await fs.rename(path.join(root, "t"), path.join(root, "_archive", "t"))
    for (const input of [{ to_slug: "new", note: "x" }, { unarchive: true }]) {
      const refused = await call(input)
      assert.equal(refused.code, "task_update_move_track_is_archived")
      assert.match(refused.message, command)
    }
  }
})

test("an archived card that still has a status for live work keeps it when a call repeats it", async () => {
  const { file, update } = await archived()
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^status: .*$/mu, "status: processing"))
  assert.equal((await update({ status: "processing", note: "Kept." })).status, "updated")
  await assert.rejects(update({ status: "validating" }), /unarchive: true/u)
})
