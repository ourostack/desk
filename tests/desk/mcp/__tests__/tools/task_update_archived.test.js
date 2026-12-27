// An edit to an archived card goes ahead where the card is; only live work asks for `unarchive: true`.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { mkTempDeskRoot, readFront } from "./_helpers.js"
import { git } from "./_archive_state_helpers.js"

const TRACK = "---\nschema_version: 1\ntitle: T\nstatus: active\n---\n\n## Tasks\n\n| Slug | State | Repos | Tracker link | Doing doc |\n|------|-------|-------|--------------|-----------|\n| `old` | drafting | | | |\n"
const target = { track: "t", slug: "old" }

async function archived({ onGit = false } = {}) {
  const root = await mkTempDeskRoot()
  await fs.mkdir(path.join(root, "t"), { recursive: true })
  await fs.writeFile(path.join(root, "t", "track.md"), TRACK)
  if (onGit) {
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.email", "t@example.com")
    git(root, "config", "user.name", "T")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "seed")
  }
  const schedulePush = () => {}
  await task_create({ deskRoot: root, input: { ...target, title: "Old" }, schedulePush })
  await task_archive({ deskRoot: root, input: { ...target, outcome: "cancelled" }, schedulePush })
  const asked = []
  return {
    root, asked, file: path.join(root, "t", "_archive", "old", "task.md"),
    update: (input) => task_update({ deskRoot: root, input: { ...target, ...input }, schedulePush, finalize: () => asked.push(input) }),
  }
}

test("a note, a next step and a log entry are saved in the archive, and the answer says the card is still there and how to bring it back", async () => {
  const { root, file, update, asked } = await archived({ onGit: true })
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
  assert.deepEqual(asked, [])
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
  const { root, file, update } = await archived()
  const before = await fs.readFile(file, "utf8")
  for (const input of [{ status: "processing", note: "More." }, { frontmatter: { status: "blocked" } }]) {
    await assert.rejects(update(input), (error) => error.code === "task_update_task_is_archived" && /^task_update: Make the same call with `unarchive: true` to bring the task back and carry it on: t\/_archive\/old\/task\.md is in the archive/u.test(error.message))
  }
  assert.equal(await fs.readFile(file, "utf8"), before)
  const back = await callTool({ deskRoot: root, name: "task_update", input: { ...target, status: "processing", note: "More.", unarchive: true, return_reason: "changed_ask" } })
  assert.equal(JSON.parse(back.content[0].text).update.path, "t/old/task.md")
  assert.equal((await readFront(path.join(root, "t", "old", "task.md"))).data.status, "processing")
})
