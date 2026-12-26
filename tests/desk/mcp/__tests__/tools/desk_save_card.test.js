// desk_save is Desk's commit path, so the desk's pre-commit hook trusts it; a save that changes a task card says so, and says when the card now claims done without evidence.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTreeSync } from "../_remove_tree.js"

function initGit(root) {
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) {
    assert.equal(spawnSync("git", args, { cwd: root, encoding: "utf8" }).status, 0)
  }
}

const CARD = (status) => `---\nschema_version: 1\ntitle: T\nstatus: ${status}\n---\n\nbody\n`
const git = (root, ...args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function desk(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-save-card-")))
  t.after(() => removeTreeSync(root))
  initGit(root)
  mkdirSync(path.join(root, "t", "s"), { recursive: true })
  writeFileSync(path.join(root, "t", "s", "task.md"), CARD("processing"))
  writeFileSync(path.join(root, "t", "s", "notes.md"), "seed\n")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "seed")
  const save = (input) => desk_save({ deskRoot: root, input: { message: "m", ...input }, schedulePush: () => {} })
  return { root, card: path.join(root, "t", "s", "task.md"), save }
}

test("a saved task card is committed, and the answer points at task_update", async (t) => {
  const { root, card, save } = desk(t)
  writeFileSync(card, `${CARD("processing")}more\n`)
  const saved = await save({ paths: ["t/s/task.md"] })
  assert.equal(saved.status, "committed")
  assert.match(saved.card_note, /^Use task_update for the next change to a task card.*t\/s\/task\.md as written\.$/u)
  assert.match(git(root, "show", "HEAD:t/s/task.md"), /more/u)
  writeFileSync(path.join(root, "t", "s", "notes.md"), "updated\n")
  assert.equal((await save({ paths: ["t/s"] })).card_note, undefined, "a save that changes no card says nothing about cards")
})

for (const paths of [["t/s/task.md"], ["."], ["t/s/*"], ["t"]]) test(`a card marked done by hand and saved through ${paths[0]} is named once, with the call that adds evidence (#2680)`, async (t) => {
  const { root, card, save } = desk(t)
  writeFileSync(card, CARD("done"))
  if (paths[0] === "t") git(root, "add", "t/s/task.md")
  const saved = await save({ paths })
  assert.equal(saved.status, "committed")
  assert.match(saved.card_note, /t\/s\/task\.md now says done without evidence/u)
  assert.match(git(root, "show", "HEAD:t/s/task.md"), /status: done/u)
  writeFileSync(card, `${CARD("done")}more\n`)
  assert.doesNotMatch((await save({ paths })).card_note, /without evidence/u)
  const call = JSON.parse(/task_update (\{.*?\}+);/u.exec(saved.card_note)[1])
  call.frontmatter.evidence.ref = "https://github.com/o/r/pull/1"
  const updated = await task_update({ deskRoot: root, input: call, schedulePush: () => {} })
  assert.equal(updated.status, "updated")
  assert.match(git(root, "show", "HEAD:t/s/task.md"), /pull\/1/u)
})

test("`files` can write a card, but not over changes nobody has committed", async (t) => {
  const { root, card, save } = desk(t)
  const files = [{ path: "t/s/task.md", content: CARD("validating") }]
  assert.match((await save({ files })).card_note, /t\/s\/task\.md/u)
  assert.match(git(root, "show", "HEAD:t/s/task.md"), /validating/u)
  writeFileSync(card, `${CARD("processing")}another session's words\n`)
  for (const staged of [false, true]) {
    if (staged) git(root, "add", "t/s/task.md")
    await assert.rejects(save({ files }), { code: "desk_save_card_uncommitted" }, `staged: ${staged}`)
    assert.match(readFileSync(card, "utf8"), /another session's words/u)
  }
})

test("a card Desk can't read is saved and named; one Git holds in conflict isn't staged", async (t) => {
  const { root, card, save } = desk(t)
  writeFileSync(card, "---\nstatus: [broken\n---\n")
  assert.match((await save({ paths: ["t/s/task.md"] })).card_note, /can't read the front matter of t\/s\/task\.md/u)
  git(root, "checkout", "-q", "-b", "other", "HEAD^")
  writeFileSync(card, CARD("validating"))
  git(root, "commit", "-qam", "other")
  spawnSync("git", ["-C", root, "merge", "-q", "main"], { encoding: "utf8" })
  await assert.rejects(save({ paths: ["t"] }), { code: "desk_save_card_in_conflict" })
  assert.notEqual(git(root, "ls-files", "-u"), "")
})

test("a deleted card is committed without a note", async (t) => {
  const { root, save } = desk(t)
  git(root, "rm", "-q", "--", "t/s/task.md")
  const saved = await save({ paths: ["t/s"] })
  assert.equal(saved.status, "committed")
  assert.equal(saved.card_note, undefined)
})

test("a save stops when Git can't list what it staged", async (t) => {
  const { root, card } = desk(t)
  writeFileSync(card, `${CARD("processing")}mine\n`)
  const spawnGit = (command, args, options) => args.includes("--cached") && args.at(-1) === "t/s/task.md"
    ? { status: 1, stdout: "", stderr: "broken" }
    : spawnSync(command, args, options)
  const answer = await desk_save({ deskRoot: root, input: { paths: ["t/s/task.md"], message: "m" }, schedulePush: () => {}, spawnGit })
  assert.equal(answer.status, "nothing_to_commit", JSON.stringify(answer))
  assert.match(answer.commit.reason, /could not list the staged changes/u)
  assert.doesNotMatch(git(root, "show", "HEAD:t/s/task.md"), /mine/u)
})
