// What the same task_update sent again does about the save an earlier one left (#4405), with the real tool and Git and without a session. What a caller sees while a call is slow is in task_update_answers_in_time.test.js.

import { createHash } from "node:crypto"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { createSaveReceipt, fileHash } from "../../../../../plugins/desk/mcp/src/runtime/save-receipt.js"
import { sectionText } from "../../../../../plugins/desk/mcp/src/tools/task-body.js"
import { saveReceipt as queuedAnswer } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import lateAnswer from "../../../../../plugins/desk/mcp/src/runtime/late-answer.cjs"
import { applyResource } from "../../../../../plugins/desk/mcp/src/desk/resources.js"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitAll, gitStatus, initGit, mkTrack } from "../tools/_move_fixture.js"
import { git, makeGitDesk } from "./_admission_fixtures.js"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTreeSync } from "../_remove_tree.js"

const DAY = 24 * 60 * 60 * 1000
const GONE = 2 ** 30
const WORDS = { log: "Kept in the log.", note: "Kept as a note.", body_append: "Kept in the body." }
const count = (text, words) => text.split(words).length - 1

function helpers(root, base) {
  const stateDir = path.join(base, "late-saves")
  const pushes = []
  const receipt = (input, extra = {}) => createSaveReceipt({ stateDir, input, ...extra })
  /** Sends one call. `heard` says whether its caller read the answer. */
  async function send(input, { heard = true, ...args } = {}) {
    const saveReceipt = receipt(input)
    await saveReceipt.find({ deskRoot: root, person: null })
    try {
      return await server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: (push) => { pushes.push(push); return "deferred" }, ...args })
    } finally {
      saveReceipt.heard(heard)
    }
  }
  const records = () => existsSync(stateDir) ? readdirSync(stateDir).filter((name) => name.startsWith("save-")) : []
  /** Leaves the one record as a server that died would have, changed by `change`. */
  function crash(change = () => {}) {
    assert.equal(records().length, 1)
    const file = path.join(stateDir, records()[0])
    const record = JSON.parse(readFileSync(file, "utf8"))
    Object.assign(record, { pid: GONE, owner: "gone", ended: false, complete: false })
    delete record.result
    delete record.card
    change(record)
    writeFileSync(file, JSON.stringify(record))
  }
  const read = (...parts) => readFileSync(path.join(root, ...parts), "utf8")
  function once(track, slug, words = WORDS) {
    if (words.log) assert.equal(count(read(track, slug, "log.md"), words.log), 1)
    for (const text of [words.note, words.body_append].filter(Boolean)) assert.equal(count(read(track, slug, "task.md"), text), 1, text)
  }
  return { root, stateDir, pushes, receipt, send, records, crash, read, once }
}

function blockCommits(root) {
  const blocked = path.join(root, ".git", "blocked")
  const hook = path.join(root, ".git", "hooks", "pre-commit")
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, "#!/bin/sh\n[ -e \"$(git rev-parse --git-common-dir)/blocked\" ] && { echo 'the hook said no' >&2; exit 1; }\nexit 0\n")
  chmodSync(hook, 0o755)
  return { block: () => writeFileSync(blocked, ""), clear: () => rmSync(blocked, { force: true }) }
}

async function desk({ onGit = true, slugs = ["slow"] } = {}) {
  const base = await mkTempRoot("desk-receipt-")
  const root = path.join(base, "desk")
  mkdirSync(root)
  if (onGit) initGit(root)
  await mkTrack(root, "work", { rows: slugs })
  await mkTrack(root, "other")
  for (const slug of slugs) await task_create({ deskRoot: root, input: { track: "work", slug, title: slug }, schedulePush: () => "deferred" })
  if (onGit) commitAll(root)
  return { ...helpers(root, base), ...(onGit ? blockCommits(root) : {}) }
}

const SLOW = { track: "work", slug: "slow" }

test("a save whose commit failed is finished by the same call sent again, and nothing is written twice", async () => {
  for (const [name, words] of [["note", { note: WORDS.note }], ["body_append", { body_append: WORDS.body_append }], ["all three", WORDS]]) {
    const { root, send, block, clear, once, records } = await desk()
    block()
    const failed = await send({ ...SLOW, ...words })
    assert.equal(failed.commit.status, "failed", `${name}: ${JSON.stringify(failed)}`)
    const stuck = await send({ ...SLOW, ...words })
    assert.equal(stuck.status, "commit_failed", `${name}: ${JSON.stringify(stuck)}`)
    assert.match(stuck.commit.reason, /the hook said no/u)
    assert.equal(typeof stuck.next, "string")
    once("work", "slow", words)
    clear()
    const done = await send({ ...SLOW, ...words })
    assert.equal(done.status, "updated", `${name}: ${JSON.stringify(done)}`)
    assert.equal(done.path, "work/slow/task.md")
    assert.match(done.already_saved_note, /wrote nothing twice/u)
    once("work", "slow", words)
    assert.equal(git(root, "status", "--short", "--", "work/slow/task.md"), "")
    assert.deepEqual(records(), [], "once its complete answer is read, the save is over")
  }
})

test("a save that Desk's background retry commits while the same call is finishing it is reported as saved", async () => {
  const { root, send, block, clear, once } = await desk()
  const input = { ...SLOW, note: WORDS.note }
  block()
  assert.equal((await send(input)).commit.status, "failed")
  clear()
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (!raced && args.includes("status") && answer.stdout?.includes("task.md")) {
      raced = true
      commitAll(root)
    }
    return answer
  }
  const again = await send(input, { spawnGit })
  assert.equal(raced, true)
  assert.equal(again.status, "updated", JSON.stringify(again))
  once("work", "slow", { note: WORDS.note })
})

test("a log entry whose server died before queueing its commit is queued by the same call sent again", async () => {
  for (const landed of [true, false]) {
    const { send, crash, once, pushes } = await desk()
    const input = { ...SLOW, log: WORDS.log }
    assert.equal((await send(input, { heard: false })).status, "logged")
    // A server can die between the write and noting it, so the entry in the file counts too.
    crash((record) => { record.steps[0].done = landed })
    pushes.length = 0
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.equal(again.log.commit, "queued")
    assert.equal(pushes.some(({ logs }) => logs === true), true)
    once("work", "slow", { log: WORDS.log })
  }
})

test("a session that defers its pushes commits what it finishes itself, the log too", async () => {
  const { root, send, crash, once } = await desk()
  const env = { ...process.env, DESK_PUBLICATION: "deferred" }
  for (const change of [{ note: WORDS.note }, { to_track: "other" }, { track: "other", to_track: "work" }]) {
    await send({ ...SLOW, ...change }, { heard: false })
    crash()
    // As the server calls it, with Desk's own push.
    const again = await send({ ...SLOW, ...change }, { env, schedulePush: undefined })
    assert.deepEqual([again.status, again.desk_push], ["updated", "deferred"], JSON.stringify(again))
  }
  const input = { ...SLOW, log: WORDS.log }
  await send(input, { heard: false })
  crash()
  const again = await send(input, { env })
  assert.deepEqual([again.log.commit, again.log.desk_push], ["committed", "deferred"], JSON.stringify(again))
  assert.equal(git(root, "status", "--short", "--", "work/slow/log.md"), "")
  once("work", "slow", { log: WORDS.log })
})

test("a call that died between its writes writes only the rest", async () => {
  for (const onGit of [true, false]) {
    const { send, crash, once, root } = await desk({ onGit })
    const input = { ...SLOW, ...WORDS }
    const before = readFileSync(path.join(root, "work", "slow", "task.md"))
    await send(input, { heard: false })
    // As if it stopped after the log and before the card.
    writeFileSync(path.join(root, "work", "slow", "task.md"), before)
    if (onGit) commitAll(root)
    crash((record) => { record.steps.find(({ part }) => part === "card").done = false })
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.match(again.already_saved_note, /finished the rest/u)
    once("work", "slow")
  }
})

test("a call that died before its first write runs from the start", async () => {
  const { root, send, crash, once } = await desk({ onGit: false })
  const input = { ...SLOW, note: WORDS.note }
  const card = path.join(root, "work", "slow", "task.md")
  const before = readFileSync(card)
  await send(input, { heard: false })
  writeFileSync(card, before)
  crash((record) => { record.steps[0].done = false })
  const again = await send(input)
  assert.equal(again.already_saved_note, undefined, JSON.stringify(again))
  once("work", "slow", { note: WORDS.note })
})

test("a card that was written, and committed on Git, before the server died is not written or committed again", async () => {
  for (const [onGit, noted] of [[true, true], [true, false], [false, true], [false, false]]) {
    const { root, send, crash, once } = await desk({ onGit })
    const input = { ...SLOW, note: WORDS.note }
    await send(input, { heard: false })
    // The server can die between the write and noting it.
    crash((record) => { record.steps[0].done = noted })
    const head = onGit ? git(root, "rev-parse", "HEAD") : null
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    once("work", "slow", input)
    if (onGit) assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a status change finishes the track's row and commits it with the card", async () => {
  for (const row of [true, undefined]) {
    const { root, send, crash, block, clear, read } = await desk()
    const input = { ...SLOW, status: "processing" }
    block()
    const failed = await send(input, { heard: false })
    assert.equal(failed.commit.status, "failed", JSON.stringify(failed))
    clear()
    if (row === undefined) {
      // As if it stopped after the card and before the row.
      git(root, "checkout", "HEAD", "--", "work/track.md")
      crash((record) => { delete record.steps[0].row })
    }
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.match(read("work", "track.md"), /`slow` \| processing/u)
    assert.equal(gitStatus(root), "")
  }
})

test("a finished task still reaches its closing step when its save is completed later", async () => {
  const { root, send, block, clear } = await desk()
  const input = { ...SLOW, status: "cancelled" }
  block()
  const failed = await send(input, { heard: false })
  assert.equal(failed.commit.status, "failed", JSON.stringify(failed))
  clear()
  assert.equal((await send(input)).status, "updated")
  assert.equal(gitStatus(root), "")
})

test("a card with an unresolved Git conflict is not committed, and the answer says how to go on", async () => {
  const { root, send, crash } = await desk()
  const input = { ...SLOW, note: WORDS.note }
  await send(input, { heard: false })
  crash()
  const blob = git(root, "rev-parse", "HEAD:work/slow/task.md")
  const index = spawnSync("git", ["-C", root, "update-index", "--index-info"], { encoding: "utf8", input: `0 ${"0".repeat(40)}\twork/slow/task.md\n${[1, 2, 3].map((stage) => `100644 ${blob} ${stage}\twork/slow/task.md\n`).join("")}` })
  assert.equal(index.status, 0, index.stderr)
  const again = await send(input)
  assert.equal(again.status, "commit_failed", JSON.stringify(again))
  assert.match(again.commit.reason, /conflict/iu)
})

test("a commit Git can't confirm is said to be unknown, and the save stays open", async () => {
  const { send, block, clear, records } = await desk()
  const input = { ...SLOW, note: WORDS.note }
  block()
  await send(input)
  clear()
  let cut = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) {
      cut = true
      return { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
    }
    return cut ? { status: 128, stdout: "", stderr: "fatal: cannot read ref" } : spawnSync(cmd, args, opts)
  }
  const again = await send(input, { spawnGit })
  assert.equal(again.status, "commit_unknown", JSON.stringify(again))
  assert.equal(records().length, 1)
})

test("when the card was edited after the save was cut off, the answer says what landed and leaves the rest to the caller", async () => {
  const { root, send, crash, once } = await desk({ onGit: false })
  const input = { ...SLOW, ...WORDS }
  await send(input, { heard: false })
  crash((record) => {
    record.steps.find(({ part }) => part === "card").done = false
    record.problem = "the disk was full"
  })
  const card = path.join(root, "work", "slow", "task.md")
  writeFileSync(card, `${readFileSync(card, "utf8")}\nEdited by hand.\n`)
  const again = await send(input)
  assert.equal(again.status, "unfinished", JSON.stringify(again))
  assert.deepEqual(again.saved, { log: true, card: "unknown" })
  assert.deepEqual(again.files, ["work/slow/log.md", "work/slow/task.md"])
  assert.match(again.summary, /send only what is missing, then save them with desk_save .*the disk was full/u)
  once("work", "slow")
})

test("a call that failed after its first write is finished, not repeated", async () => {
  const { root, receipt, send, once } = await desk({ onGit: false })
  const input = { ...SLOW, log: WORDS.log, note: WORDS.note }
  const card = path.join(root, "work", "slow", "task.md")
  const before = readFileSync(card)
  const saveReceipt = receipt(input)
  await saveReceipt.find({ deskRoot: root, person: null })
  const real = saveReceipt.wrote
  saveReceipt.wrote = (part, ...rest) => {
    real(part, ...rest)
    if (part === "log") throw new Error("stopped here")
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred" }), /stopped here/u)
  saveReceipt.heard(true)
  assert.deepEqual(readFileSync(card), before)
  assert.equal((await send(input)).status, "updated")
  once("work", "slow", input)
})

test("a move whose commit failed is finished, with the update that came with it", async () => {
  for (const extra of [{}, { note: WORDS.note, log: WORDS.log }]) {
    const { root, send, block, clear, once, read } = await desk()
    const input = { ...SLOW, to_slug: "renamed", ...extra }
    block()
    const failed = await send(input)
    assert.equal(failed.commit.status, "failed", JSON.stringify(failed))
    clear()
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.equal(again.to, "work/renamed")
    if (extra.note) once("work", "renamed", extra)
    assert.equal(git(root, "status", "--short", "--", "work/renamed/task.md", "work/slow", "work/track.md"), "")
    assert.match(read("work", "track.md"), /`renamed`/u)
  }
})

test("a move whose commit went in, or that was never on Git, needs nothing more", async () => {
  for (const onGit of [true, false]) {
    const { root, send, crash } = await desk({ onGit })
    const input = { ...SLOW, to_track: "other" }
    await send(input, { heard: false })
    crash()
    const head = onGit ? git(root, "rev-parse", "HEAD") : null
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.deepEqual([again.to, again.path], ["other/slow", "other/slow/task.md"])
    if (onGit) assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a move that went in stays as others left it, and one that didn't is left alone once they committed part of it", async () => {
  const input = { ...SLOW, to_slug: "renamed" }
  const card = ["work", "renamed", "task.md"]
  const add = (root, ...file) => writeFileSync(path.join(root, ...file), `${readFileSync(path.join(root, ...file), "utf8")}\nSomebody's line.\n`)
  const commitOnly = (root, ...file) => git(root, "commit", "--no-verify", "-m", "later", "--only", "--", file.join("/"))

  // The move went in, and its card and its track changed after that.
  const landed = await desk()
  await landed.send(input, { heard: false })
  landed.crash()
  add(landed.root, ...card)
  add(landed.root, "work", "track.md")
  commitAll(landed.root)
  const head = git(landed.root, "rev-parse", "HEAD")
  assert.equal((await landed.send(input)).status, "updated")
  assert.equal(git(landed.root, "rev-parse", "HEAD"), head)

  // The move didn't go in, and somebody committed its card at the new place.
  const beside = await desk()
  beside.block()
  assert.equal((await beside.send(input)).commit.status, "failed")
  beside.clear()
  add(beside.root, ...card)
  commitOnly(beside.root, ...card)
  const finished = await beside.send(input)
  assert.deepEqual([finished.status, finished.check_paths], ["unfinished", ["work/slow", "work/renamed", "work/track.md"]], JSON.stringify(finished))
  assert.match(git(beside.root, "show", "HEAD:work/renamed/task.md"), /Somebody's line/u)

  // The move didn't go in, and somebody committed the track card it edits.
  const across = await desk()
  across.block()
  assert.equal((await across.send(input)).commit.status, "failed")
  across.clear()
  add(across.root, "work", "track.md")
  commitOnly(across.root, "work", "track.md")
  const held = await across.send(input)
  assert.equal(held.status, "unfinished", JSON.stringify(held))
  assert.match(held.summary, /Desk committed nothing now/u)
  assert.match(git(across.root, "show", "HEAD:work/track.md"), /Somebody's line/u)
})

test("a move that was put back runs again", async () => {
  const { root, send, block, clear } = await desk()
  const input = { ...SLOW, to_slug: "renamed" }
  block()
  assert.equal((await send(input)).commit.status, "failed")
  clear()
  git(root, "reset", "--hard", "-q")
  assert.deepEqual([existsSync(path.join(root, "work", "slow", "task.md")), existsSync(path.join(root, "work", "renamed"))], [true, false])
  const again = await send(input)
  assert.deepEqual([again.status, again.to], ["updated", "work/renamed"], JSON.stringify(again))
  assert.equal(again.already_saved_note, undefined)
})

test("on a branch that publishes to the default one, a finished move is published once", async () => {
  const fixture = await makeGitDesk("desk-move-publish-")
  const root = fixture.desk
  git(root, "config", "user.name", "Desk Test")
  git(root, "config", "user.email", "desk-test@example.invalid")
  git(root, "switch", "-c", "elsewhere")
  const { send, crash } = helpers(root, fixture.root)
  const input = { track: "ops", slug: "harbor-lights", to_slug: "renamed" }
  const first = await send(input, { heard: false })
  assert.equal(first.status, "updated", JSON.stringify(first))
  crash()
  git(root, "fetch", "origin")
  const main = git(root, "rev-parse", "origin/main")
  const again = await send(input)
  assert.deepEqual([again.status, again.to], ["updated", "ops/renamed"], JSON.stringify(again))
  git(root, "fetch", "origin")
  assert.equal(git(root, "rev-parse", "origin/main"), main)
})

test("a move that stopped partway is left to the caller, and one that never started runs", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, to_slug: "renamed" }
  await send(input, { heard: false })
  crash((record) => {
    record.steps[0].done = false
    delete record.steps[0].commit
  })
  const again = await send(input)
  assert.equal(again.status, "unfinished", JSON.stringify(again))
  assert.deepEqual([again.saved, again.files], [{ move: "unknown" }, ["work/renamed"]])
  assert.match(again.summary, /row in each track\.md/u)
  renameSync(path.join(root, "work", "renamed"), path.join(root, "work", "slow"))
  assert.equal((await send(input)).to, "work/renamed")
})

test("an archived task renamed with a resource's outcome gets that outcome when the move is finished", async () => {
  const { root, send, block, clear } = await desk()
  const identity = "branch:o/widgets#shared"
  const old = path.join(root, "work", "_archive", "past")
  mkdirSync(old, { recursive: true })
  writeFileSync(path.join(old, "task.md"), `---\nstatus: done\n---\n${applyResource("", { identity, disposition: "retained-with-trigger", details: "Owner QA", review_on: "2000-01-01" }, "task_update", "work/past").body}`)
  commitAll(root)
  const resource = { identity, disposition: "named transfer", details: "QA acknowledged" }
  const input = { track: "work", slug: "past", to_slug: "older", resource }
  block()
  assert.equal((await send(input)).commit.status, "failed")
  clear()
  const again = await send(input)
  assert.equal(again.status, "updated", JSON.stringify(again))
  assert.match(readFileSync(path.join(root, "work", "_archive", "older", "task.md"), "utf8"), /named transfer: QA acknowledged/u)
})

test("an archived task's resource outcome whose commit failed is finished by the same call", async () => {
  const { root, send, block, clear } = await desk()
  const identity = "branch:o/widgets#shared"
  const old = path.join(root, "work", "_archive", "past")
  mkdirSync(old, { recursive: true })
  writeFileSync(path.join(old, "task.md"), `---\nstatus: done\n---\n${applyResource("", { identity, disposition: "retained-with-trigger", details: "Owner QA", review_on: "2000-01-01" }, "task_update", "work/past").body}`)
  commitAll(root)
  const input = { track: "work", slug: "past", archived_track: false, archived_task: true, resource: { identity, disposition: "named transfer", details: "QA acknowledged" } }
  block()
  assert.equal((await send(input)).commit.status, "failed")
  clear()
  const again = await send(input)
  assert.deepEqual([again.status, again.path], ["updated", "work/_archive/past/task.md"], JSON.stringify(again))
  assert.match(git(root, "show", "HEAD:work/_archive/past/task.md"), /named transfer: QA acknowledged/u)
})

// A finished card folds without carrying its work over, so its own update is the merge's first half.
const finish = (root, track, slug) => {
  const file = path.join(root, track, slug, "task.md")
  writeFileSync(file, readFileSync(file, "utf8").replace(/^status: .*$/mu, "status: done"))
  commitAll(root)
}

test("a merge that stopped after the card's update goes on to merge", async () => {
  const { root, send, block, clear } = await desk({ slugs: ["slow", "keeper"] })
  finish(root, "work", "slow")
  const input = { ...SLOW, into_task: "keeper", note: WORDS.note }
  block()
  const failed = await send(input)
  assert.equal(failed.commit.status, "failed", JSON.stringify(failed))
  clear()
  const again = await send(input)
  assert.match(again.to, /^work\/keeper\/_iterations\/.*-slow$/u, JSON.stringify(again))
  assert.match(again.already_saved_note, /finished the rest/u)
  assert.equal(count(readFileSync(path.join(root, again.to, "merged-task.md"), "utf8"), WORDS.note), 1)
})

test("a fold that stopped at the kept card's commit goes on, and leaves nothing uncommitted", async () => {
  const { root, send, block, clear } = await desk({ slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper", note: WORDS.note, log: WORDS.log }
  block()
  const failed = await send(input)
  assert.equal(failed.commit.status, "failed", JSON.stringify(failed))
  clear()
  // Desk's background retry can commit the kept card during the move, which then refuses and moves nothing. The same call sent once more goes on from there.
  let again
  for (let tries = 0; again?.to === undefined && tries < 3; tries += 1) again = await send(input).catch((error) => ({ refused: error.message }))
  assert.match(again.to, /^work\/keeper\/_iterations\/.*-slow$/u, JSON.stringify(again))
  assert.equal(count(readFileSync(path.join(root, again.to, "merged-task.md"), "utf8"), WORDS.note), 1)
  assert.equal(count(readFileSync(path.join(root, "work", "keeper", "log.md"), "utf8"), WORDS.log), 1)
  assert.equal(git(root, "status", "--short", "--", "work/keeper/task.md"), "")
})

test("on a branch that publishes to the default one, half a merge is left to the caller", async () => {
  const fixture = await makeGitDesk("desk-half-merge-")
  const root = fixture.desk
  git(root, "config", "user.name", "Desk Test")
  git(root, "config", "user.email", "desk-test@example.invalid")
  mkdirSync(path.join(root, "ops", "keeper"), { recursive: true })
  writeFileSync(path.join(root, "ops", "keeper", "task.md"), "---\nschema_version: 1\ntitle: Keeper\nstatus: active\n---\n\n# Keeper\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "keeper")
  const { send } = helpers(root, fixture.root)
  const input = { track: "ops", slug: "harbor-lights", into_task: "keeper", note: WORDS.note }
  finish(root, "ops", "harbor-lights")
  // Only the card's half of a merge has landed.
  const { block, clear } = blockCommits(root)
  block()
  assert.equal((await send(input, { heard: false })).commit.status, "failed")
  clear()
  git(root, "switch", "-c", "elsewhere")
  const again = await send(input)
  assert.equal(again.status, "unfinished", JSON.stringify(again))
  assert.deepEqual(again.saved, { card: true })
  assert.match(again.summary, /It stopped with: .*the hook said no/su)
})

test("the answer to a finished save tells the truth about a card that has changed since", async () => {
  const input = { ...SLOW, ...WORDS }
  const { root, send, once } = await desk({ onGit: false })
  const dir = path.join(root, "work", "slow")
  const cardFile = path.join(dir, "task.md")
  await send(input, { heard: false })
  const saved = readFileSync(cardFile, "utf8")
  const log = readFileSync(path.join(dir, "log.md"), "utf8")

  writeFileSync(cardFile, `${saved}\nEdited by hand.\n`)
  const kept = await send(input, { heard: false })
  assert.equal(kept.status, "already_saved", JSON.stringify(kept))
  assert.equal(kept.no_longer_there, undefined)
  assert.match(kept.already_saved_note, /^Read the card before you send more/u)
  once("work", "slow")

  writeFileSync(cardFile, "---\nstatus: active\n---\n# Rewritten\n")
  for (const text of ["# Log\n", null]) {
    if (text === null) rmSync(path.join(dir, "log.md"))
    else writeFileSync(path.join(dir, "log.md"), text)
    const gone = await send(input, { heard: false })
    assert.deepEqual(gone.no_longer_there, ["note", "body_append", "log"], JSON.stringify(gone))
    assert.match(gone.already_saved_note, /send only those fields/u)
  }

  writeFileSync(cardFile, saved)
  writeFileSync(path.join(dir, "log.md"), log)
  mkdirSync(path.join(root, "work", "_archive"), { recursive: true })
  renameSync(dir, path.join(root, "work", "_archive", "slow"))
  const archived = await send(input, { heard: false })
  assert.deepEqual([archived.status, archived.path], ["already_saved", "work/_archive/slow/task.md"], JSON.stringify(archived))

  renameSync(path.join(root, "work", "_archive", "slow"), path.join(root, "other", "elsewhere"))
  const lost = await send(input)
  assert.deepEqual([lost.status, lost.path], ["already_saved", "work/slow/task.md"], JSON.stringify(lost))
  assert.match(lost.already_saved_note, /^Look for the card with desk_search/u)
  assert.equal((await send({ ...input, slug: "elsewhere", track: "other" })).status, "updated", "another address is another call")
})

test("a finished merge sent again says where the card is", async () => {
  const { send } = await desk({ onGit: false, slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper" }
  const merged = await send(input, { heard: false })
  const again = await send(input)
  assert.deepEqual([again.status, again.to], ["already_saved", merged.to], JSON.stringify(again))
})

test("a call whose caller has given up refuses to begin, whether its time ran out or it was cancelled", async () => {
  const { stateDir, receipt, root } = await desk({ onGit: false })
  const expired = receipt(SLOW)
  assert.equal(expired.expire(45_000).status, "not_saved")
  const cancelled = receipt(SLOW, { signal: AbortSignal.abort() })
  for (const one of [expired, cancelled]) {
    assert.throws(() => one.begin({ part: "card" }), { code: "task_update_answered_before_writing" })
    await assert.rejects(one.find({ deskRoot: root, person: null }), { code: "task_update_answered_before_writing" })
  }
  assert.equal(existsSync(stateDir), false)
})

test("a call the idle proxy has already answered does not write", async () => {
  const { stateDir, receipt, root } = await desk({ onGit: false })
  mkdirSync(stateDir)
  assert.equal(lateAnswer.claim(stateDir, "call", {}), true)
  const one = receipt(SLOW, { key: "call", shared: true })
  await one.find({ deskRoot: root, person: null })
  assert.throws(() => one.begin({ part: "card" }), { code: "task_update_answered_before_writing" })
  assert.equal(one.begun, false)
})

test("where no record can be written, a call the idle proxy may stop does not write, and one it can't stop is remembered by its server", async () => {
  const { stateDir, receipt, root } = await desk({ onGit: false })
  writeFileSync(stateDir, "a file where the folder goes")
  const shared = receipt(SLOW, { shared: true })
  await shared.find({ deskRoot: root, person: null })
  assert.throws(() => shared.begin({ part: "card" }), { code: "task_update_record_failed", message: /Nothing was written, because .* got E[A-Z]+\.$/u })
  assert.equal(shared.begun, false)

  const alone = receipt(SLOW)
  await alone.find({ deskRoot: root, person: null })
  alone.begin({ part: "card" })
  alone.wrote("card", "the commit")
  alone.ended({ complete: true, result: {} })
  alone.heard(false)
  const again = receipt(SLOW)
  const prior = await again.find({ deskRoot: root, person: null })
  assert.equal(prior.complete, true)
  again.settle()
  again.heard(true)
  assert.equal(await receipt(SLOW).find({ deskRoot: root, person: null }), null)
})

async function left(one, root, end = { complete: true, result: {} }) {
  await one.find({ deskRoot: root, person: null })
  one.begin({ part: "card" })
  one.wrote("card", "the commit")
  if (end) one.ended(end)
}

test("a record that can't be read or is more than a day old is dropped, and so is any other old file", async () => {
  const { stateDir, receipt, root, records } = await desk({ onGit: false })
  await left(receipt(SLOW), root)
  const file = path.join(stateDir, records()[0])
  writeFileSync(file, "{")
  assert.equal(await receipt(SLOW).find({ deskRoot: root, person: null }), null)
  assert.equal(existsSync(file), false)

  await left(receipt(SLOW), root)
  assert.equal(await receipt(SLOW, { now: () => Date.now() + DAY + 1000 }).find({ deskRoot: root, person: null }), null)
  assert.equal(existsSync(file), false)

  writeFileSync(path.join(stateDir, "old.json"), "{}")
  const then = new Date(Date.now() - DAY - 1000)
  utimesSync(path.join(stateDir, "old.json"), then, then)
  // Gone by the time it is looked at.
  if (process.platform !== "win32") symlinkSync(path.join(stateDir, "nowhere"), path.join(stateDir, "dangling.json"))
  await left(receipt(SLOW), root)
  assert.equal(existsSync(path.join(stateDir, "old.json")), false)
  assert.equal(records().length, 1)
})

test("a save another server is doing is waited for, unless its process is gone or it has run past every limit", async () => {
  const { stateDir, receipt, root, records } = await desk({ onGit: false })
  await left(receipt(SLOW), root)
  const file = path.join(stateDir, records()[0])
  const put = (change) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ended: false, owner: "another", ...change }))
  put({ pid: process.ppid })
  const waits = []
  const one = receipt(SLOW, { report: ({ waiting_on: step }) => { waits.push(step); if (/sent earlier/u.test(step)) setTimeout(() => put({ ended: true }), 20) } })
  assert.equal((await one.find({ deskRoot: root, person: null })).ended, true)
  assert.equal(waits.some((step) => /the same call sent earlier to finish/u.test(step)), true)
  put({ pid: process.ppid, at: Date.now() - 2 * 60 * 60 * 1000 })
  assert.equal((await receipt(SLOW).find({ deskRoot: root, person: null })).ended, false)
  put({ pid: process.pid })
  assert.equal((await receipt(SLOW).find({ deskRoot: root, person: null })).ended, false, "an earlier process that had this process's id is gone")
})

test("when two servers take the same save at once, only one writes", async () => {
  const { stateDir, receipt, root, records } = await desk({ onGit: false })
  const [first, second] = [receipt(SLOW), receipt(SLOW)]
  await first.find({ deskRoot: root, person: null })
  await left(second, root)
  assert.throws(() => first.begin({ part: "card" }), { code: "task_update_saving_elsewhere", message: /this one wrote nothing/u })
  assert.equal(first.begun, false)

  const finishing = receipt(SLOW)
  await finishing.find({ deskRoot: root, person: null })
  // Another server finished it meanwhile, and its caller has read the answer, so the record is gone.
  const other = receipt(SLOW)
  await left(other, root)
  rmSync(path.join(stateDir, records().find((name) => name.startsWith("save-"))))
  assert.throws(() => finishing.begin({ part: "card" }), { code: "task_update_saving_elsewhere" })
})

test("a record that can no longer be changed on the disk is kept in memory", async () => {
  const { stateDir, receipt, root, records } = await desk({ onGit: false })
  await left(receipt(SLOW), root)
  const file = path.join(stateDir, records()[0])
  // Something in the way of the rename, and of clearing it away.
  mkdirSync(path.join(`${file}.next`, "full"), { recursive: true })
  const next = receipt(SLOW, { key: "next" })
  await left(next, root)
  assert.equal(next.begun, true)
  const after = receipt(SLOW)
  assert.equal((await after.find({ deskRoot: root, person: null })).complete, true)

  // The folder goes away while the call runs.
  const last = receipt({ ...SLOW, note: "another" })
  await last.find({ deskRoot: root, person: null })
  last.begin({ part: "card" })
  removeTreeSync(stateDir)
  last.wrote("card", "the commit")
  last.ended({ complete: true, result: {} })
  assert.equal((await receipt({ ...SLOW, note: "another" }).find({ deskRoot: root, person: null })).complete, true)
})

test("a late answer keeps the record even if it is said later that the caller read the real one", async () => {
  const { receipt, root, records } = await desk({ onGit: false })
  const one = receipt(SLOW)
  await left(one, root, null)
  assert.deepEqual(one.expire(45_000).saved, { card: true })
  one.ended({ complete: true, result: {} })
  one.heard(true)
  assert.equal(records().length, 1)
  // An answer that says nothing was saved is not the last word on the earlier save.
  const refused = receipt(SLOW)
  await refused.find({ deskRoot: root, person: null })
  refused.heard(true)
  assert.equal(records().length, 1)
})

test("a file that is not there has no hash", async () => {
  assert.equal(fileHash(path.join(await mkTempRoot("desk-receipt-"), "none")), null)
})

const text = (root, ...parts) => readFileSync(path.join(root, ...parts), "utf8")

test("two servers that both found the same dead save: one finishes it, and the other writes nothing", async () => {
  for (const together of [false, true]) {
    for (const input of [{ ...SLOW, log: WORDS.log }, { ...SLOW, ...WORDS }]) {
      const { root, receipt, send, crash, once } = await desk({ onGit: false })
      const card = text(root, "work", "slow", "task.md")
      await send(input, { heard: false })
      crash((record) => { for (const step of record.steps) step.done = false })
      writeFileSync(path.join(root, "work", "slow", "task.md"), card)
      rmSync(path.join(root, "work", "slow", "log.md"))
      const servers = [receipt(input), receipt(input)]
      for (const one of servers) await one.find({ deskRoot: root, person: null })
      const go = (saveReceipt) => server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred" }).then(({ status }) => status, ({ code }) => code)
      const answers = together ? await Promise.all(servers.map(go)) : [await go(servers[0]), await go(servers[1])]
      assert.equal(answers.filter((answer) => answer === "task_update_saving_elsewhere").length, 1, JSON.stringify(answers))
      once("work", "slow", input)
    }
  }
})

test("after `unfinished`, the same call never writes its text again, however often it is sent", async () => {
  const { root, send, crash, once } = await desk({ onGit: false })
  const input = { ...SLOW, ...WORDS }
  await send(input, { heard: false })
  crash((record) => { record.steps.find(({ part }) => part === "card").done = false })
  const card = path.join(root, "work", "slow", "task.md")
  writeFileSync(card, `${readFileSync(card, "utf8")}\nAn edit by hand.\n`)
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await send(input)).status, "unfinished")
    once("work", "slow")
  }
})

test("a server that looked before another one saved the same call and was heard writes nothing", async () => {
  for (const input of [{ ...SLOW, log: WORDS.log }, { ...SLOW, ...WORDS }]) {
    const { root, receipt, once } = await desk({ onGit: false })
    const [first, second] = [receipt(input), receipt(input)]
    for (const one of [first, second]) await one.find({ deskRoot: root, person: null })
    const go = (saveReceipt) => server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred" })
    await go(first)
    first.heard(true)
    await assert.rejects(go(second), { code: "task_update_saving_elsewhere" })
    once("work", "slow", input)
  }
})

test("`written` is only said once the call's last text is in, and never while an earlier save is being finished", async () => {
  const { root, receipt, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, log: WORDS.log, note: WORDS.note }
  const said = []
  const watch = async (saveReceipt) => {
    await saveReceipt.find({ deskRoot: root, person: null })
    await server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred" })
  }
  const report = ({ written }) => said.push([written, readFileSync(path.join(root, "work", "slow", "task.md"), "utf8").includes(WORDS.note)])
  await watch(receipt(input, { report }))
  assert.ok(said.some(([written]) => written))
  assert.ok(said.every(([written, there]) => !written || there), JSON.stringify(said))
  crash()
  said.length = 0
  await watch(receipt(input, { report }))
  assert.ok(said.every(([written]) => !written))
  assert.equal((await send({ ...SLOW, note: "another" })).status, "updated")
})

test("after `unfinished`, the same fields with the card's current hash are saved", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, status: "processing" }
  await send(input, { heard: false })
  crash()
  await send({ ...SLOW, status: "validating" })
  assert.equal((await send(input)).status, "unfinished")
  const card = path.join(root, "work", "slow", "task.md")
  const expected_hash = createHash("sha256").update(readFileSync(card)).digest("hex")
  assert.equal((await send({ ...input, expected_hash })).status, "updated")
  assert.match(readFileSync(card, "utf8"), /^status: processing$/mu)
})

test("a log entry cut off before it was marked is found after its card was archived, not written again", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, log: WORDS.log }
  await send(input, { heard: false })
  crash((record) => { record.steps[0].done = false })
  mkdirSync(path.join(root, "work", "_archive"), { recursive: true })
  renameSync(path.join(root, "work", "slow"), path.join(root, "work", "_archive", "slow"))
  const again = await send(input)
  assert.deepEqual([again.status, again.saved, again.files], ["unfinished", { log: true }, ["work/_archive/slow/task.md"]], JSON.stringify(again))
  assert.equal(count(text(root, "work", "_archive", "slow", "log.md"), WORDS.log), 1)
})

test("appended text counts as there only as whole lines", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, body_append: "Done" }
  await send(input, { heard: false })
  crash()
  const card = path.join(root, "work", "slow", "task.md")
  writeFileSync(card, readFileSync(card, "utf8").replace(/^Done$/mu, "Not Done yet"))
  assert.equal((await send(input)).status, "unfinished")
})

test("a save that was cut off is called saved only while what it wrote is still there", async () => {
  const gone = {
    log: (root) => writeFileSync(path.join(root, "work", "slow", "log.md"), "# Log\n"),
    note: (root) => { const file = path.join(root, "work", "slow", "task.md"); writeFileSync(file, readFileSync(file, "utf8").replace(/^.*Kept as a note.*\n/mu, "")) },
    body_append: (root) => { const file = path.join(root, "work", "slow", "task.md"); writeFileSync(file, readFileSync(file, "utf8").replace(WORDS.body_append, "")) },
  }
  for (const [name, remove] of Object.entries(gone)) {
    const { root, send, crash } = await desk({ onGit: false })
    await send({ ...SLOW, [name]: WORDS[name] }, { heard: false })
    crash()
    remove(root)
    assert.equal((await send({ ...SLOW, [name]: WORDS[name] })).status, "unfinished", name)
  }
  // Somebody else's note on the same card takes nothing away from this one.
  const { send, crash, once } = await desk({ onGit: false })
  await send({ ...SLOW, note: WORDS.note }, { heard: false })
  crash()
  await send({ ...SLOW, note: "Another session's note." })
  assert.equal((await send({ ...SLOW, note: WORDS.note })).status, "updated")
  once("work", "slow", { note: WORDS.note })
})

test("finishing an old status change never undoes a newer one, in the card or in the track's table", async () => {
  for (const onGit of [false, true]) {
    const { root, send, crash } = await desk({ onGit })
    const input = { ...SLOW, status: "processing" }
    await send(input, { heard: false })
    crash((record) => { delete record.steps[0].row })
    await send({ ...SLOW, status: "validating" })
    assert.equal((await send(input)).status, "unfinished")
    assert.match(text(root, "work", "slow", "task.md"), /^status: validating$/mu)
    assert.match(text(root, "work", "track.md"), /\| `slow` \| validating \|/u)
  }
})

test("a cut-off save names the card where it is now", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  await send({ ...SLOW, note: WORDS.note }, { heard: false })
  crash()
  mkdirSync(path.join(root, "work", "_archive"), { recursive: true })
  renameSync(path.join(root, "work", "slow"), path.join(root, "work", "_archive", "slow"))
  const again = await send({ ...SLOW, note: WORDS.note })
  assert.deepEqual([again.status, again.files], ["unfinished", ["work/_archive/slow/task.md"]], JSON.stringify(again))
})

test("a fold whose server died before committing the kept card commits it when the same call is sent again", async () => {
  const { root, receipt, send, crash } = await desk({ slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  // The server dies at the kept card's first Git write.
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add") && args.includes("task.md")) throw new Error("the server died here")
    return spawnSync(cmd, args, opts)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, spawnGit, schedulePush: () => "deferred" }))
  crash()
  assert.notEqual(git(root, "status", "--short", "--", "work/keeper/task.md"), "")
  const again = await send(input)
  assert.match(again.to, /^work\/keeper\/_iterations\//u, JSON.stringify(again))
  assert.equal(git(root, "status", "--short", "--", "work/keeper/task.md"), "")
  assert.equal(count(text(root, "work", "keeper", "log.md"), WORDS.log), 1)
})

test("a return whose server died before the sync that follows asks for it when it is finished", async () => {
  const { send } = await desk({ onGit: false })
  await send({ ...SLOW, status: "processing" })
  await send({ ...SLOW, status: "validating" })
  const input = { ...SLOW, status: "processing", return_reason: "It broke on a phone." }
  await assert.rejects(send(input, { finalize: async () => { throw new Error("the server died here") } }))
  let asked = 0
  assert.equal((await send(input, { finalize: async () => { asked += 1 } })).status, "updated")
  assert.equal(asked, 1)
})

test("a resent fold names the kept card when an earlier server left it uncommitted and somebody has edited it since", async () => {
  const { root, receipt, send, crash } = await desk({ slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add") && args.includes("task.md")) throw new Error("the server died here")
    return spawnSync(cmd, args, opts)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, spawnGit, schedulePush: () => "deferred" }))
  crash()
  const keeper = path.join(root, "work", "keeper", "task.md")
  writeFileSync(keeper, `${readFileSync(keeper, "utf8")}\nAn edit by hand.\n`)
  const again = await send(input)
  assert.match(again.to, /^work\/keeper\/_iterations\//u, JSON.stringify(again))
  const names = ["work/keeper/task.md", "work/keeper/log.md"]
  assert.deepEqual(again.uncommitted_paths, names.filter((name) => git(root, "status", "--short", "--", name) !== ""), JSON.stringify(again))
  assert.ok(again.uncommitted_paths.includes("work/keeper/task.md"))
  assert.match(readFileSync(keeper, "utf8"), /An edit by hand/u)
})

test("text written at any Git call before a resent desk_save writes is kept, and the answer names the file", async () => {
  for (const existing of [true, false]) {
    for (let at = 1, before = true; before; at += 1) {
      const { root, receipt } = await desk()
      const file = path.join(root, "work", "page.md")
      if (existing) {
        writeFileSync(file, "before\n")
        commitAll(root)
      }
      const input = { message: "save the page", files: [{ path: "work/page.md", content: "mine\n" }] }
      const save = { tool: "desk_save" }
      const first = receipt(input, save)
      await first.find({ deskRoot: root, person: null })
      // The server dies before it writes the file.
      first.begin({ part: "files", files: [{ file, before: existing ? createHash("sha256").update("before\n").digest("hex") : null }] })
      first.ended({ complete: false })
      const second = receipt(input, save)
      await second.find({ deskRoot: root, person: null })
      let calls = 0
      const spawnGit = (cmd, args, opts) => {
        calls += 1
        if (calls === at) {
          before = !existsSync(file) || readFileSync(file, "utf8") !== "mine\n"
          if (before) writeFileSync(file, "somebody newer\n")
        }
        return spawnSync(cmd, args, opts)
      }
      const saving = server.TOOL_IMPLS.desk_save({ deskRoot: root, input, saveReceipt: second, spawnGit, schedulePush: () => "deferred" })
      const refused = await saving.then(() => null, (error) => error)
      if (!before || calls < at) {
        assert.ok(at > 1, "no Git call came before the write")
        break
      }
      assert.equal(refused?.code, "desk_save_changed_since", `Git call ${at}`)
      assert.match(refused.message, /work\/page\.md/u)
      assert.equal(readFileSync(file, "utf8"), "somebody newer\n")
    }
  }
})

const hashOf = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

test("the same call with the card's current hash never writes text again that the earlier one left there", async () => {
  for (const guard of [{}, { expected_hash: "0".repeat(64) }]) {
    for (const gone of [null, "log", "note", "body_append"]) {
      const { root, send, crash, once } = await desk({ onGit: false })
      const card = path.join(root, "work", "slow", "task.md")
      const input = { ...SLOW, ...WORDS }
      if (guard.expected_hash) guard.expected_hash = hashOf(card)
      await send({ ...input, ...guard }, { heard: false })
      crash()
      if (gone === "log") writeFileSync(path.join(root, "work", "slow", "log.md"), "# Log\n")
      if (gone === "note") writeFileSync(card, readFileSync(card, "utf8").replace(/^.*Kept as a note.*\n/mu, ""))
      if (gone === "body_append") writeFileSync(card, readFileSync(card, "utf8").replace(WORDS.body_append, ""))
      // Somebody's own edit, so nothing but the text itself says what landed.
      writeFileSync(card, `${readFileSync(card, "utf8")}\nAn edit by hand.\n`)
      const again = await send({ ...input, expected_hash: hashOf(card) })
      assert.notEqual(again.isError, true)
      once("work", "slow")
      if (gone) assert.deepEqual([...again.already_there].sort(), ["body_append", "log", "note"].filter((name) => name !== gone), JSON.stringify(again))
    }
  }
})

test("after a failed commit, the same call with the card's current hash only commits", async () => {
  const { root, send, block, clear, once } = await desk()
  block()
  assert.equal((await send({ ...SLOW, ...WORDS })).commit.status, "failed")
  clear()
  const card = path.join(root, "work", "slow", "task.md")
  assert.equal((await send({ ...SLOW, ...WORDS, expected_hash: hashOf(card) })).status, "updated")
  once("work", "slow")
  assert.equal(git(root, "status", "--short", "--", "work/slow/task.md"), "")
})

test("with its card gone, the same call and a new hash is still told what it can't finish", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  await send({ ...SLOW, note: WORDS.note }, { heard: false })
  crash()
  removeTreeSync(path.join(root, "work", "slow"))
  const again = await send({ ...SLOW, note: WORDS.note, expected_hash: "0".repeat(64) })
  assert.deepEqual([again.status, again.files], ["unfinished", []], JSON.stringify(again))
  assert.match(again.summary, /which desk_search finds/u)
})

const PAGE = { message: "save the page", files: [{ path: "work/page.md", content: "mine\n" }] }
/** One desk_save through its receipt, ended as the session ends it. */
async function savePage({ root, receipt }, input = PAGE, { heard = true, ...args } = {}) {
  const saveReceipt = receipt(input, { tool: "desk_save" })
  await saveReceipt.find({ deskRoot: root, person: null })
  let complete = false
  try {
    const answer = await server.TOOL_IMPLS.desk_save({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred", ...args })
    complete = !answer.status.startsWith("commit_") && answer.commit?.status === undefined
    return answer
  } finally {
    saveReceipt.ended({ complete })
    saveReceipt.heard(heard)
  }
}
const CHANGED = { code: "desk_save_changed_since", message: /work\/page\.md/u }

test("a resent desk_save doesn't bring back a file that was moved or deleted since", async () => {
  const made = await desk()
  const file = path.join(made.root, "work", "page.md")
  assert.equal((await savePage(made, PAGE, { heard: false })).status, "committed")
  renameSync(file, path.join(made.root, "work", "page-v2.md"))
  for (const heard of [true, false, true]) await assert.rejects(savePage(made, PAGE, { heard }), { ...CHANGED, message: /isn't there any more/u })
  assert.equal(existsSync(file), false)
  // Git still holds the same text at that path, so there may be nothing to commit.
  await savePage(made, { ...PAGE, message: "make it again" })
  assert.equal(readFileSync(file, "utf8"), "mine\n")
})

test("after a failed commit, the same desk_save commits its text and never replaces somebody newer's", async () => {
  for (const newer of [false, true]) {
    const made = await desk()
    const file = path.join(made.root, "work", "page.md")
    made.block()
    const failed = await savePage(made)
    assert.ok(failed.commit?.status ?? failed.status.startsWith("commit_"), JSON.stringify(failed))
    made.clear()
    if (!newer) {
      assert.equal((await savePage(made)).status, "committed")
      continue
    }
    writeFileSync(file, "somebody newer\n")
    for (const heard of [true, false, true]) {
      await assert.rejects(savePage(made, PAGE, { heard }), CHANGED)
      assert.equal(readFileSync(file, "utf8"), "somebody newer\n")
    }
  }
})

test("a desk_save that was refused over newer text stays refused, however often it is sent", async () => {
  for (const heard of [true, false]) {
    const made = await desk()
    const file = path.join(made.root, "work", "page.md")
    const first = made.receipt(PAGE, { tool: "desk_save" })
    await first.find({ deskRoot: made.root, person: null })
    first.begin({ part: "files", files: [{ file, before: null }] })
    first.ended({ complete: false })
    const spawnGit = (cmd, args, opts) => {
      if (!existsSync(file)) writeFileSync(file, "somebody newer\n")
      return spawnSync(cmd, args, opts)
    }
    await assert.rejects(savePage(made, PAGE, { heard, spawnGit }), CHANGED)
    for (let i = 0; i < 3; i += 1) await assert.rejects(savePage(made, PAGE, { heard }), CHANGED)
    assert.equal(readFileSync(file, "utf8"), "somebody newer\n")
    assert.equal((await savePage(made, { ...PAGE, expected_hash: hashOf(file) })).status, "committed")
    assert.equal(readFileSync(file, "utf8"), "mine\n")
  }
})

test("a call that waited for the same call in another server writes nothing once that one's answer was read", async () => {
  const { root, receipt, once } = await desk({ onGit: false })
  const input = { ...SLOW, log: WORDS.log }
  const go = (saveReceipt) => server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt, schedulePush: () => "deferred" })
  const first = receipt(input)
  await first.find({ deskRoot: root, person: null })
  first.begin({ part: "log", file: path.join(root, "work", "slow", "log.md"), id: "none" })
  const second = receipt(input)
  const waiting = second.find({ deskRoot: root, person: null })
  writeFileSync(path.join(root, "work", "slow", "log.md"), `${WORDS.log}\n`)
  first.wrote("log", "the commit")
  first.ended({ complete: true, result: {} })
  first.heard(true)
  await waiting
  await assert.rejects(go(second), { code: "task_update_saving_elsewhere", message: /only if its text isn't there/u })
  once("work", "slow", input)
})

test("the same call more than a day later is saved the first time", async () => {
  const { root, send, stateDir } = await desk({ onGit: false })
  await send({ ...SLOW, log: WORDS.log })
  const old = new Date(Date.now() - 2 * DAY)
  for (const name of readdirSync(stateDir)) utimesSync(path.join(stateDir, name), old, old)
  await send({ ...SLOW, log: WORDS.log })
  assert.equal(count(text(root, "work", "slow", "log.md"), WORDS.log), 2)
})

test("a resent fold names each path Git didn't answer for", async () => {
  const { root, receipt, send, crash } = await desk({ slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add") && args.includes("task.md")) throw new Error("the server died here")
    return spawnSync(cmd, args, opts)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, spawnGit, schedulePush: () => "deferred" }))
  crash()
  const silent = (cmd, args, opts) => args.includes("status") && args.at(-1) === "work/keeper/task.md" ? { status: null, stdout: "", stderr: "" } : spawnSync(cmd, args, opts)
  const again = await send(input, { spawnGit: silent })
  assert.deepEqual(again.unchecked_paths, ["work/keeper/task.md"], JSON.stringify(again))
})

test("a move that was pushed before its server died is found on the remote, and one Git can't ask about isn't taken for pushed", async () => {
  for (const reachable of [true, false]) {
    const fixture = await makeGitDesk("desk-move-asked-")
    const root = fixture.desk
    git(root, "config", "user.name", "Desk Test")
    git(root, "config", "user.email", "desk-test@example.invalid")
    git(root, "switch", "-c", "elsewhere")
    const { send, crash } = helpers(root, fixture.root)
    const input = { track: "ops", slug: "harbor-lights", to_slug: "renamed" }
    assert.equal((await send(input, { heard: false })).status, "updated")
    crash()
    // This checkout hasn't heard of its own push.
    git(root, "update-ref", "-d", "refs/remotes/origin/main")
    const spawnGit = (cmd, args, opts) => !reachable && args.includes("fetch") ? { status: 128, stdout: "", stderr: "unreachable" } : spawnSync(cmd, args, opts)
    const again = await send(input, { spawnGit })
    if (reachable) assert.deepEqual([again.status, again.to], ["updated", "ops/renamed"], JSON.stringify(again))
    else assert.notEqual(again.status, "updated", JSON.stringify(again))
  }
})

test("a record kept only in memory is taken over by one server", async () => {
  const { root, receipt, stateDir, records } = await desk({ onGit: false })
  await left(receipt(SLOW), root, { complete: false })
  const file = path.join(stateDir, records()[0])
  const [first, second] = [receipt(SLOW), receipt(SLOW)]
  const last = receipt(SLOW)
  for (const one of [first, second, last]) await one.find({ deskRoot: root, person: null })
  // Nothing can be written there any more.
  removeTreeSync(stateDir)
  writeFileSync(stateDir, "in the way\n")
  first.begin({ part: "card" })
  assert.throws(() => second.begin({ part: "card" }), { code: "task_update_saving_elsewhere" })
  first.ended({ complete: false })
  const next = receipt(SLOW)
  await next.find({ deskRoot: root, person: null })
  next.begin({ part: "card" })
  assert.equal(next.begun, true)
  assert.throws(() => last.assertCurrent(), { code: "task_update_saving_elsewhere" })
  assert.ok(file)
})

test("a move cut off before it was marked gets an answer when it is sent again with the card's hash, where the card moved and where it didn't", async () => {
  for (const landed of [true, false]) {
    const { root, receipt, send, crash } = await desk({ onGit: false })
    const input = { ...SLOW, to_slug: "renamed" }
    const dying = receipt(input)
    await dying.find({ deskRoot: root, person: null })
    if (landed) dying.wrote = () => { throw new Error("the server died here") }
    else dying.begin = ((begin) => (...steps) => { begin.call(dying, ...steps); throw new Error("the server died here") })(dying.begin)
    await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, schedulePush: () => "deferred" }), /the server died here/u)
    crash()
    const card = path.join(root, "work", landed ? "renamed" : "slow", "task.md")
    const again = await send({ ...input, expected_hash: hashOf(card) }).catch((error) => ({ refused: error.message }))
    assert.doesNotMatch(String(again.refused), /destructure|undefined \(/u)
    assert.ok(existsSync(card) || existsSync(path.join(root, "work", "renamed", "task.md")), JSON.stringify(again))
    assert.match(String(again.status ?? again.refused), /^(?:unfinished|updated|task_update: )/u, JSON.stringify(again))
  }
})

test("the same call with the card's current hash names the newer values it replaces", async () => {
  for (const how of ["commit failed", "server died"]) {
    const { root, send, block, clear, crash, read } = await desk({ onGit: how === "commit failed" })
    const input = { ...SLOW, status: "processing", note: WORDS.note }
    if (how === "commit failed") {
      block()
      assert.equal((await send(input)).commit.status, "failed")
      clear()
    } else {
      await send(input, { heard: false })
      crash()
    }
    await server.TOOL_IMPLS.task_update({ deskRoot: root, input: { ...SLOW, status: "validating", next_step: "The newer step" }, schedulePush: () => "deferred" })
    assert.equal((await send(input)).status, "unfinished")
    assert.match(read("work", "slow", "task.md"), /^status: validating$/mu)
    const again = await send({ ...input, expected_hash: hashOf(path.join(root, "work", "slow", "task.md")) })
    assert.deepEqual(again.already_there, ["note"], JSON.stringify(again))
    assert.equal(again.replaced.status, "validating", JSON.stringify(again))
    assert.match(again.replaced_note, /^Send `replaced` back/u)
    assert.match(read("work", "slow", "task.md"), /The newer step/u)
  }
})

test("a rename with other fields, cut off and sent again with the card's hash, saves the rest where the card is now", async () => {
  const { root, send, crash, once } = await desk({ onGit: false })
  const input = { ...SLOW, to_slug: "renamed", ...WORDS }
  await send(input, { heard: false })
  crash()
  const card = path.join(root, "work", "renamed", "task.md")
  writeFileSync(card, `${readFileSync(card, "utf8").replace(WORDS.body_append, "")}\nAn edit by hand.\n`)
  const again = await send({ ...input, expected_hash: hashOf(card) })
  assert.deepEqual([again.status, again.to, again.check_paths], ["updated", "work/renamed", ["work/slow", "work/renamed"]], JSON.stringify(again))
  once("work", "renamed")
})

test("a fold cut off after its move, sent again with a hash, is told what is left and carries nothing twice", async () => {
  const { root, send, crash } = await desk({ slugs: ["slow", "keeper"], onGit: false })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  await send(input, { heard: false })
  crash((record) => { record.steps.find(({ part }) => part === "move").done = false })
  const again = await send({ ...input, expected_hash: "0".repeat(64) })
  assert.equal(again.status, "unfinished", JSON.stringify(again))
  assert.equal(count(text(root, "work", "keeper", "log.md"), WORDS.log), 1)
})

test("a desk_save of paths alone, turned away by another server, is told to send the same call again", async () => {
  const { root, receipt } = await desk({ onGit: false })
  const input = { message: "save", paths: ["work/slow/task.md"] }
  const [first, second] = [receipt(input, { tool: "desk_save" }), receipt(input, { tool: "desk_save" })]
  for (const one of [first, second]) await one.find({ deskRoot: root, person: null })
  first.begin({ part: "files", files: [] })
  assert.throws(() => second.begin({ part: "files", files: [] }), { code: "desk_save_saving_elsewhere", message: /Send exactly this call again/u })
})

/** Sends `input`, and lets the server die when it is about to write `part`, or right after writing it. */
async function dieAt({ root, receipt, crash }, input, part, { after = false } = {}) {
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const [name, hits] = after ? ["wrote", (args) => args[0] === part] : ["begin", (args) => args.some((step) => step.part === part)]
  const real = dying[name]
  dying[name] = (...args) => {
    if (hits(args)) throw new Error("the server died here")
    return real.call(dying, ...args)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, schedulePush: () => "deferred" }))
  crash()
}

test("a rename that died before its log was begun saves the log where the card is now", async () => {
  const made = await desk({ onGit: false })
  const input = { ...SLOW, to_slug: "renamed", log: WORDS.log }
  await dieAt(made, input, "move", { after: true })
  const card = path.join(made.root, "work", "renamed", "task.md")
  const again = await made.send({ ...input, expected_hash: hashOf(card) })
  assert.equal(again.to, "work/renamed", JSON.stringify(again))
  assert.equal(count(made.read("work", "renamed", "log.md"), WORDS.log), 1)
})

test("a cut-off rename whose card has since gone somewhere else is left to the caller", async () => {
  const made = await desk({ onGit: false })
  const input = { ...SLOW, to_slug: "renamed" }
  await dieAt(made, input, "move", { after: true })
  renameSync(path.join(made.root, "work", "renamed"), path.join(made.root, "other", "elsewhere"))
  const again = await made.send({ ...input, expected_hash: "0".repeat(64) })
  assert.deepEqual([again.status, again.files], ["unfinished", []], JSON.stringify(again))
})

test("a fold that died between its card's update and its move is finished once, with and without the card's hash", async () => {
  for (const edited of [false, true]) {
    const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
    const input = { ...SLOW, into_task: "keeper", note: WORDS.note, log: WORDS.log }
    await dieAt(made, input, "move")
    const card = path.join(made.root, "work", "slow", "task.md")
    if (edited) writeFileSync(card, `${readFileSync(card, "utf8")}\nAn edit by hand.\n`)
    const again = await made.send(edited ? { ...input, expected_hash: hashOf(card) } : input)
    assert.match(String(again.to), /^work\/keeper\/_iterations\/.*-slow$/u, JSON.stringify(again))
    assert.equal(count(readFileSync(path.join(made.root, again.to, "merged-task.md"), "utf8"), WORDS.note), 1)
    assert.equal(count(made.read("work", "keeper", "log.md"), WORDS.log), 1)
  }
})

test("a fold that died right after its move is left to the caller, also with a hash", async () => {
  const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  await dieAt(made, input, "move", { after: true })
  const again = await made.send({ ...input, expected_hash: "0".repeat(64) })
  assert.equal(again.status, "unfinished", JSON.stringify(again))
  assert.equal(count(made.read("work", "keeper", "log.md"), WORDS.log), 1)
})

test("a kept card that still can't be committed stops the resent fold, which says so", async () => {
  const made = await desk({ slugs: ["slow", "keeper"] })
  const { root, receipt, send, crash, block, clear } = made
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add") && args.includes("task.md")) throw new Error("the server died here")
    return spawnSync(cmd, args, opts)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, spawnGit, schedulePush: () => "deferred" }))
  crash()
  block()
  const again = await send(input, { heard: false })
  assert.deepEqual([again.status, again.path], ["commit_failed", "work/keeper/task.md"], JSON.stringify(again))
  clear()
  assert.match(String((await send(input)).to), /^work\/keeper\/_iterations\//u)
})

test("when Git answers for none of the kept card's paths, the resent fold names them all and calls none uncommitted", async () => {
  const { root, receipt, send, crash } = await desk({ slugs: ["slow", "keeper"] })
  const input = { ...SLOW, into_task: "keeper", log: WORDS.log }
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add") && args.includes("task.md")) throw new Error("the server died here")
    return spawnSync(cmd, args, opts)
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, spawnGit, schedulePush: () => "deferred" }))
  crash()
  const names = ["work/keeper/task.md", "work/keeper/log.md"]
  const silent = (cmd, args, opts) => args.includes("status") && names.includes(args.at(-1)) ? { status: null, stdout: "", stderr: "" } : spawnSync(cmd, args, opts)
  const again = await send(input, { spawnGit: silent })
  assert.deepEqual([again.unchecked_paths, again.uncommitted_paths], [names, undefined], JSON.stringify(again))
})

test("a save an older release left without a list of its writes runs once its sender has read the card", async () => {
  const { root, receipt, send, once } = await desk({ onGit: false })
  const input = { ...SLOW, note: WORDS.note }
  const older = receipt(input)
  await older.find({ deskRoot: root, person: null })
  older.begin({ part: "unknown" })
  older.ended({ complete: false })
  assert.equal((await send({ ...input, expected_hash: hashOf(path.join(root, "work", "slow", "task.md")) })).status, "updated")
  once("work", "slow", input)
})

const plainly = (root, input) => server.TOOL_IMPLS.task_update({ deskRoot: root, input, schedulePush: () => "deferred" })

test("a newer value that a resend replaced is named until somebody has read it, and can be sent back as it is", async () => {
  const section = (markdown) => ({ heading: "Plan", markdown })
  const input = { ...SLOW, status: "processing", next_step: "The older step", replace_section: section("The older plan."), frontmatter: { priority: "low" }, note: WORDS.note }
  const newer = { status: "paused", next_step: "The newer step", replace_section: section("The newer plan."), frontmatter: { priority: "high" } }
  for (const how of ["answer unread", "died after the card", "commit failed"]) {
    const { root, receipt, send, crash, block, clear, read } = await desk({ onGit: how === "commit failed" })
    const card = path.join(root, "work", "slow", "task.md")
    await send(input, { heard: false })
    crash()
    await plainly(root, { ...SLOW, ...newer, pause_reason: { operator_words: "It waits for a part." } })
    const informed = { ...input, expected_hash: hashOf(card) }
    if (how === "answer unread") await send(informed, { heard: false })
    else if (how === "commit failed") {
      block()
      assert.equal((await send(informed, { heard: false })).commit.status, "failed")
      clear()
    } else {
      const dying = receipt(informed)
      await dying.find({ deskRoot: root, person: null })
      dying.wrote = (part) => { if (part === "card") throw new Error("the server died here") }
      await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input: informed, saveReceipt: dying, schedulePush: () => "deferred" }))
      crash()
    }
    const again = await send(input)
    assert.deepEqual(again.replaced, { ...newer, pause_reason: { operator_words: "It waits for a part." } }, `${how}: ${JSON.stringify(again)}`)
    assert.equal((await plainly(root, { ...SLOW, ...again.replaced })).status, "updated")
    assert.match(read("work", "slow", "task.md"), /It waits for a part\./u)
    for (const words of [/^status: paused$/mu, /The newer step/u, /The newer plan\./u, /^priority: high$/mu]) assert.match(read("work", "slow", "task.md"), words)
    assert.equal(count(read("work", "slow", "task.md"), WORDS.note), 1)
  }
})

test("a resend names nothing it replaces when the card never had those values", async () => {
  const made = await desk({ onGit: false })
  const input = { ...SLOW, next_step: "First step", replace_section: { heading: "Plan", markdown: "First plan." }, frontmatter: { priority: "low" }, note: WORDS.note }
  await dieAt(made, input, "card", { after: true })
  const card = path.join(made.root, "work", "slow", "task.md")
  writeFileSync(card, readFileSync(card, "utf8").replace(/^.*Kept as a note.*\n/mu, ""))
  const again = await made.send({ ...input, expected_hash: hashOf(card) })
  assert.deepEqual([again.status, again.replaced], ["updated", undefined], JSON.stringify(again))
})

test("a resent fold leaves a newer status on the kept card, and says so", async () => {
  for (const [status, extra] of [["paused", { pause_reason: "It waits for a part." }], ["validating", {}], ["cancelled", {}]]) {
    for (const how of ["died", "died twice", "commit failed"]) {
      const made = await desk({ slugs: ["slow", "keeper"], onGit: how === "commit failed" })
      const { root, send, block, clear, read } = made
      const input = { ...SLOW, into_task: "keeper", status: "processing", next_step: "The older step", log: WORDS.log }
      if (how === "commit failed") {
        block()
        assert.equal((await send(input)).commit.status, "failed")
        clear()
      } else await dieAt(made, input, "move")
      await plainly(root, { track: "work", slug: "keeper", status, ...(status === "cancelled" ? {} : { next_step: "The newer step" }), ...extra })
      if (how === "died twice") await dieAt(made, input, "move")
      const again = await send(input)
      assert.match(String(again.to), /^work\/keeper\/_iterations\//u, `${how}: ${JSON.stringify(again)}`)
      assert.equal(again.kept_status, status, `${how}: ${JSON.stringify(again)}`)
      assert.match(again.kept_status_note, /^Send keeper a status/u)
      assert.match(read("work", "keeper", "task.md"), new RegExp(`^status: ${status}$`, "mu"))
      if (status !== "cancelled") assert.match(read("work", "keeper", "task.md"), /The newer step/u)
      assert.equal(count(read("work", "keeper", "log.md"), WORDS.log), 1)
    }
  }
})

test("a cut-off rename says where the card is, also after it was archived and after a second cut", async () => {
  const input = { ...SLOW, to_slug: "renamed", ...WORDS }
  const archived = await desk({ onGit: false })
  await dieAt(archived, input, "card", { after: true })
  mkdirSync(path.join(archived.root, "work", "_archive"), { recursive: true })
  const away = path.join(archived.root, "work", "_archive", "renamed")
  renameSync(path.join(archived.root, "work", "renamed"), away)
  const told = await archived.send({ ...input, expected_hash: hashOf(path.join(away, "task.md")) })
  assert.deepEqual([told.status, told.files], ["unfinished", ["work/_archive/renamed/task.md"]], JSON.stringify(told))

  const twice = await desk({ onGit: false })
  await dieAt(twice, input, "card")
  const card = path.join(twice.root, "work", "renamed", "task.md")
  const informed = { ...input, expected_hash: hashOf(card) }
  await dieAt(twice, informed, "card")
  const again = await twice.send(informed)
  assert.ok(["updated", "unfinished"].includes(again.status), JSON.stringify(again))
  assert.match(JSON.stringify(again), /work\/renamed/u)
  assert.ok(count(readFileSync(card, "utf8"), WORDS.note) <= 1)
})

test("a linked card's cut-off move is finished with the file it links to, or names that file", async () => {
  for (const noted of [true, false]) {
    const { root, receipt, send, crash } = await desk()
    const shared = path.join(root, "shared.md")
    const card = path.join(root, "work", "slow", "task.md")
    renameSync(card, shared)
    symlinkSync(path.relative(path.dirname(card), shared), card)
    commitAll(root)
    const input = { ...SLOW, to_slug: "renamed" }
    const dying = receipt(input)
    await dying.find({ deskRoot: root, person: null })
    const wrote = dying.wrote
    dying.wrote = (...args) => {
      if (noted) wrote.call(dying, ...args)
      throw new Error("the server died here")
    }
    await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, schedulePush: () => "deferred" }))
    crash()
    const again = await send(input)
    if (noted) {
      assert.equal(again.status, "updated", JSON.stringify(again))
      assert.equal(git(root, "status", "--short"), "")
    } else assert.deepEqual([again.status, again.files], ["unfinished", ["work/renamed", "shared.md"]], JSON.stringify(again))
  }
})

test("a newer pause reason that a resend replaced is named, with the pause it belongs to", async () => {
  const { root, send, crash } = await desk({ onGit: false })
  const input = { ...SLOW, status: "paused", pause_reason: { operator_words: "Hold this one." }, note: WORDS.note }
  await send(input, { heard: false })
  crash()
  await plainly(root, { ...SLOW, status: "paused", pause_reason: { operator_words: "Stop until Monday." } })
  const again = await send({ ...input, expected_hash: hashOf(path.join(root, "work", "slow", "task.md")) })
  assert.deepEqual(again.replaced, { status: "paused", pause_reason: { operator_words: "Stop until Monday." } }, JSON.stringify(again))
})

const FOLDED = { ...SLOW, into_task: "keeper", status: "processing", next_step: "The fold's step", step: { id: "do-it", state: "in progress" } }
/** The server notes what it is about to write to the kept card, and dies before that write. */
async function dieBeforeKeptCard({ root, receipt, crash }, input) {
  const dying = receipt(input)
  await dying.find({ deskRoot: root, person: null })
  const real = dying.note
  dying.note = (part, more) => {
    real.call(dying, part, more)
    if (more.card) throw new Error("the server died here")
  }
  await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, schedulePush: () => "deferred" }), /the server died here/u)
  crash()
}

test("a fold that never wrote the kept card writes it when sent again, and names what it left out once somebody has edited that card", async () => {
  for (const edited of [false, true]) {
    for (const guarded of [false, true]) {
      for (const status of ["processing", "validating"]) {
        const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
        const { root, send, read } = made
        await plainly(root, { track: "work", slug: "keeper", step: { id: "do-it", state: "pending" } })
        const input = { ...FOLDED, status }
        await dieBeforeKeptCard(made, input)
        if (edited) await plainly(root, { track: "work", slug: "keeper", status: "processing", note: "Somebody's note." })
        // A second send that is cut off as well must not take the doubt away.
        if (edited) await dieAt(made, input, "move")
        const again = await send(guarded ? { ...input, expected_hash: hashOf(path.join(root, "work", "slow", "task.md")) } : input)
        assert.match(String(again.to), /^work\/keeper\/_iterations\//u, JSON.stringify(again))
        const card = read("work", "keeper", "task.md")
        if (edited) {
          assert.deepEqual(again.not_written, [...(status === "processing" ? [] : ["status"]), "next_step", "step"], JSON.stringify(again))
          assert.match(again.not_written_note, /^Read keeper, and send it what is missing/u)
          assert.equal(again.kept_status, undefined)
          assert.match(card, /Somebody's note\./u)
        } else {
          assert.equal(again.not_written, undefined, JSON.stringify(again))
          assert.match(card, /The fold's step/u)
          assert.match(card, new RegExp(`^status: ${status}$`, "mu"))
          assert.match(card, /do-it.*in progress/u)
        }
      }
    }
  }
})

test("a fold with a note leaves the kept card's newer status alone however often it was cut off, and names it", async () => {
  for (const [status, extra] of [["paused", { pause_reason: "It waits for a part." }], ["validating", {}], ["cancelled", {}]]) {
    for (const after of [1, 2]) {
      const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
      const { root, send, read } = made
      const input = { ...SLOW, into_task: "keeper", status: "processing", note: WORDS.note, log: WORDS.log }
      for (let cut = 1; cut <= 2; cut += 1) {
        await dieAt(made, input, "move")
        if (cut === after) await plainly(root, { track: "work", slug: "keeper", status, ...extra })
      }
      const again = await send(input)
      assert.match(String(again.to), /^work\/keeper\/_iterations\//u, JSON.stringify(again))
      assert.match(read("work", "keeper", "task.md"), new RegExp(`^status: ${status}$`, "mu"), `after ${after}`)
      assert.equal(again.kept_status, status, `after ${after}: ${JSON.stringify(again)}`)
      assert.equal(count(read("work", "keeper", "log.md"), WORDS.log), 1)
      assert.equal(count(readFileSync(path.join(root, again.to, "merged-task.md"), "utf8"), WORDS.note), 1)
    }
  }
})

test("a fold resent with the folded card's hash doesn't say it replaced that card's own status", async () => {
  const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
  const card = path.join(made.root, "work", "slow", "task.md")
  await dieAt(made, { ...FOLDED, note: WORDS.note }, "move")
  writeFileSync(card, `${readFileSync(card, "utf8")}\nAn edit by hand.\n`)
  const again = await made.send({ ...FOLDED, note: WORDS.note, expected_hash: hashOf(card) })
  assert.equal(again.replaced, undefined, JSON.stringify(again))
})

test("a queued commit says what is left of a fold or a merge", () => {
  const queued = (more) => queuedAnswer({ status: "commit_failed", next: "Steps.", commit: { status: "failed", retry_queued: true }, ...more })
  assert.match(queued({}).next, /Do not repeat the write/u)
  const fold = queued({ still_to_do: "Send it again." })
  assert.doesNotMatch(fold.next, /Do not repeat/u)
  assert.match(fold.next, /Do `still_to_do` after that/u)
})

test("when Git times out on a fold's or a merge's first commit, the answer says the card hasn't moved, and following it finishes the call once", async () => {
  for (const finished of [false, true]) {
    const { root, send, read } = await desk({ slugs: ["slow", "keeper"] })
    if (finished) finish(root, "work", "slow")
    const input = { ...SLOW, into_task: "keeper", note: WORDS.note }
    const spawnGit = (cmd, args, opts) => args.includes("commit")
      ? { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
      : spawnSync(cmd, args, opts)
    const first = queuedAnswer(await send(input, { spawnGit }))
    assert.equal(first.status, "commit_queued", JSON.stringify(first))
    assert.match(first.still_to_do, /send exactly this call again: the card hasn't moved yet/u)
    assert.doesNotMatch(first.next, /Do not repeat/u)
    const again = await send(input)
    assert.match(String(again.to), /^work\/keeper\/_iterations\//u, JSON.stringify(again))
    assert.equal(count(read(...again.to.split("/"), "merged-task.md"), WORDS.note), 1)
  }
})

test("a fold that can't tell what it wrote still says so after it carried the older card's steps and was cut off again", async () => {
  for (const steps of [false, true]) {
    const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
    const { root, send } = made
    if (steps) await plainly(root, { ...SLOW, step: { id: "carried", state: "pending" } })
    await dieBeforeKeptCard(made, FOLDED)
    await plainly(root, { track: "work", slug: "keeper", note: "Somebody's note." })
    await dieAt(made, FOLDED, "move")
    const again = await send(FOLDED)
    assert.deepEqual(again.not_written, ["status", "next_step", "step"], `steps: ${steps}: ${JSON.stringify(again)}`)
    assert.equal(again.kept_status, undefined)
  }
})

test("a fold counts its next step as written only when the kept card has exactly that step", async () => {
  for (const same of [false, true]) {
    const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
    const { root, send, read } = made
    const keeper = { track: "work", slug: "keeper" }
    const input = { ...SLOW, into_task: "keeper", next_step: "ship it" }
    await plainly(root, { ...keeper, next_step: "Do not ship it until Monday" })
    await dieBeforeKeptCard(made, input)
    if (same) {
      // What a fold of the same card writes there.
      const other = await desk({ slugs: ["slow", "keeper"], onGit: false })
      await other.send(input)
      const written = other.read("work", "keeper", "task.md").match(/^\*\*Next step:\*\* (.*)$/mu)[1]
      await plainly(root, { ...keeper, next_step: written })
    } else await plainly(root, { ...keeper, note: "Somebody's note." })
    const again = await send(input)
    assert.deepEqual(again.not_written, same ? undefined : ["next_step"], JSON.stringify(again))
    if (!same) assert.match(read("work", "keeper", "task.md"), /Do not ship it until Monday/u)
  }
})

test("a section is found as replace_section finds it", () => {
  const body = "# Card\n\n## Plan\n\nThe plan.\n\n```\n## Not a heading\n```\n\n## Last\n\nThe end.\n"
  assert.equal(sectionText(body, "Plan"), "The plan.\n\n```\n## Not a heading\n```")
  assert.equal(sectionText(body, "## plan"), sectionText(body, "Plan"))
  assert.equal(sectionText(body, "Last"), "The end.")
  assert.equal(sectionText(body, "Not a heading"), null)
})

test("a pause is named as replaced only when the resend changes it or its reason", async () => {
  const words = (operator_words) => ({ operator_words })
  for (const [sent, named] of [[{}, false], [{ status: "paused", pause_reason: words("Stop until Monday.") }, false], [{ status: "paused", pause_reason: words("Hold it.") }, true], [{ status: "processing" }, true]]) {
    const { root, send, crash } = await desk({ onGit: false })
    const card = path.join(root, "work", "slow", "task.md")
    const input = { ...SLOW, ...sent, note: WORDS.note }
    await send(input, { heard: false })
    crash()
    await plainly(root, { ...SLOW, status: "paused", pause_reason: words("Stop until Monday.") })
    writeFileSync(card, readFileSync(card, "utf8").replace(/^.*Kept as a note.*\n/mu, ""))
    const again = await send({ ...input, expected_hash: hashOf(card) })
    assert.deepEqual(again.replaced, named ? { status: "paused", pause_reason: words("Stop until Monday.") } : undefined, `${JSON.stringify(sent)}: ${JSON.stringify(again)}`)
  }
})

const PAUSE = { status: "paused", pause_reason: { operator_words: "Stop until Monday." } }
const KEEPER = { track: "work", slug: "keeper" }
const timesOut = (cmd, args, opts) => args.includes("commit") || args.includes("commit-tree")
  ? { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
  : spawnSync(cmd, args, opts)

test("a fold with its own note still names what it left out after its move was refused or cut off", async () => {
  for (const how of ["refused", "cut off"]) {
    const made = await desk({ slugs: ["slow", "keeper"] })
    const { root, send } = made
    const input = { ...FOLDED, note: WORDS.note }
    await dieBeforeKeptCard(made, input)
    await plainly(root, { ...KEEPER, note: "Somebody's note." })
    if (how === "refused") {
      const spawnGit = (cmd, args, opts) => args.includes("mv") ? { status: 128, stdout: "", stderr: "fatal: Unable to create index.lock: File exists" } : spawnSync(cmd, args, opts)
      await assert.rejects(send(input, { spawnGit }))
    } else await dieAt(made, input, "move")
    const again = await send(input)
    assert.match(String(again.to), /^work\/keeper\/_iterations\//u, JSON.stringify(again))
    assert.deepEqual([again.not_written, again.kept_status], [["status", "next_step", "step"], undefined], `${how}: ${JSON.stringify(again)}`)
  }
})

test("a fold that left something out names it also when it can't finish", async () => {
  const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
  await dieBeforeKeptCard(made, FOLDED)
  await plainly(made.root, { ...KEEPER, note: "Somebody's note." })
  await dieAt(made, FOLDED, "move", { after: true })
  const again = await made.send(FOLDED)
  assert.deepEqual([again.status, again.not_written], ["unfinished", ["status", "next_step", "step"]], JSON.stringify(again))
})

test("a kept card that came back from the archive keeps a newer status, and takes the fold's when nobody touched it", async () => {
  for (const how of ["timed out", "died"]) {
    for (const newer of [null, { note: "Somebody's note." }, PAUSE, { status: "validating" }]) {
      const made = await desk({ slugs: ["slow", "keeper"] })
      const { root, receipt, send, crash, read } = made
      await plainly(root, { ...KEEPER, status: "cancelled" })
      await server.TOOL_IMPLS.task_archive({ deskRoot: root, input: KEEPER, schedulePush: () => "deferred" })
      const input = { ...SLOW, into_task: "keeper", status: "processing", next_step: "The fold's step", log: WORDS.log }
      if (how === "timed out") assert.match((await send(input, { spawnGit: timesOut })).still_to_do, /send exactly this call again/u)
      else {
        const dying = receipt(input)
        await dying.find({ deskRoot: root, person: null })
        dying.note = () => { throw new Error("the server died here") }
        await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input, saveReceipt: dying, schedulePush: () => "deferred" }))
        crash()
      }
      commitAll(root)
      if (newer) await plainly(root, { ...KEEPER, ...newer })
      const again = await send(input)
      assert.match(String(again.to), /^work\/keeper\/_iterations\//u, JSON.stringify(again))
      assert.match(read("work", "keeper", "task.md"), new RegExp(`^status: ${newer?.status ?? "processing"}$`, "mu"), `${how}: ${JSON.stringify(again)}`)
      assert.deepEqual(again.not_written, newer?.status ? ["status", "next_step"] : undefined, `${how}: ${JSON.stringify(again)}`)
      if (newer === PAUSE) assert.match(read("work", "keeper", "task.md"), /Stop until Monday/u)
      assert.equal(count(read("work", "keeper", "log.md"), WORDS.log), 1)
    }
  }
})

test("a merge sent again with the card's hash names the newer status and next step it replaces", async () => {
  for (const finished of [false, true]) {
    const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
    const { root, send } = made
    if (finished) await plainly(root, { ...SLOW, status: "cancelled" })
    const input = { ...SLOW, into_task: "keeper", status: "cancelled", next_step: "Mine", note: WORDS.note }
    await dieAt(made, input, "move")
    await plainly(root, { ...SLOW, ...PAUSE, next_step: "Somebody's newer step" })
    const again = await send({ ...input, expected_hash: hashOf(path.join(root, "work", "slow", "task.md")) })
    assert.deepEqual(again.replaced, { ...PAUSE, next_step: "Somebody's newer step" }, JSON.stringify(again))
    assert.match(again.replaced_note, /^Send what still counts of `replaced` to keeper/u)
  }
})

test("each Git timeout before a call is finished says what is left, and following it writes the note once", async () => {
  for (const kind of ["fold", "fold with a note", "merge", "rename"]) {
    const { root, send, read } = await desk({ slugs: ["slow", "keeper"] })
    if (kind === "merge") finish(root, "work", "slow")
    const input = { ...SLOW, ...(kind === "rename" ? { to_slug: "renamed" } : { into_task: "keeper" }), ...(kind === "fold" ? { log: WORDS.log } : { note: WORDS.note }) }
    for (const time of [1, 2]) {
      const answer = queuedAnswer(await send(input, { spawnGit: timesOut }))
      assert.equal(answer.status, "commit_queued", `${kind} ${time}: ${JSON.stringify(answer)}`)
      // Desk's own retry can commit the first part between the two sends, and then the second gets further.
      const left = kind === "rename" ? count(read("work", "renamed", "task.md"), WORDS.note) === 0 : existsSync(path.join(root, "work", "slow", "task.md"))
      assert.ok(left || time === 2, `${kind} ${time}: ${JSON.stringify(answer)}`)
      assert.equal(/send exactly this call again/u.test(String(answer.still_to_do)), left, `${kind} ${time}: ${JSON.stringify(answer)}`)
      assert.equal(/Do not repeat/u.test(answer.next), !left)
    }
    const again = await send(input)
    assert.ok(again.to, `${kind}: ${JSON.stringify(again)}`)
    if (kind === "fold") assert.equal(count(read("work", "keeper", "log.md"), WORDS.log), 1)
    else assert.equal(count(read(...again.to.split("/"), kind === "rename" ? "task.md" : "merged-task.md"), WORDS.note), 1)
  }
})

test("a fold passes the content home it was given on to the card that stays", async () => {
  const { root, send } = await desk({ slugs: ["slow", "keeper"], onGit: false })
  // This desk has no published policy, so the kept card's own update refuses it, and nothing moves.
  await assert.rejects(send({ ...SLOW, into_task: "keeper", content_home: "desk" }), /content_home_policy_unpublished/u)
  assert.ok(existsSync(path.join(root, "work", "slow", "task.md")))
})

test("a rename cut off before its other fields names what somebody set since, and only that", async () => {
  const renamed = { track: "work", slug: "renamed" }
  for (const how of ["timed out", "died", "died twice"]) {
    for (const newer of [null, { next_step: "Somebody's newer step" }, { ...PAUSE, next_step: "Somebody's newer step" }, { ...PAUSE, pause_reason: { operator_words: "Stop until Friday." } }]) {
      const made = await desk({ onGit: how === "timed out" })
      const { root, send, read } = made
      // What the card said before the call is what the call means to change.
      await plainly(root, { ...SLOW, ...PAUSE, next_step: "The older step" })
      const input = { ...SLOW, to_slug: "renamed", status: "processing", next_step: "Mine", note: WORDS.note }
      if (how === "timed out") assert.equal(queuedAnswer(await send(input, { spawnGit: timesOut })).status, "commit_queued")
      else await dieAt(made, input, "card")
      if (how === "timed out") commitAll(root)
      if (newer) await plainly(root, { ...renamed, ...newer })
      if (how === "died twice") await dieAt(made, input, "card", { after: true })
      const again = await send(input)
      const named = newer?.pause_reason && newer.pause_reason !== PAUSE.pause_reason ? newer : newer && { next_step: newer.next_step }
      assert.deepEqual(again.replaced, named ?? undefined, `${how}: ${JSON.stringify(again)}`)
      assert.match(read("work", "renamed", "task.md"), /\*\*Next step:\*\* Mine/u)
      assert.equal(count(read("work", "renamed", "task.md"), WORDS.note), 1)
    }
  }
})

test("a fold that left something out still names it once its move is done, until somebody has read it", async () => {
  for (const how of ["died after the move's commit", "answer unread"]) {
    for (const edited of [false, true]) {
      const made = await desk({ slugs: ["slow", "keeper"], onGit: false })
      const { root, receipt, send, crash } = made
      await dieBeforeKeptCard(made, FOLDED)
      await plainly(root, { ...KEEPER, note: "Somebody's note." })
      if (how === "answer unread") await send(FOLDED, { heard: false })
      else {
        const dying = receipt(FOLDED)
        await dying.find({ deskRoot: root, person: null })
        const { ended } = dying
        dying.ended = (...args) => args[0]?.complete ? (() => { throw new Error("the server died here") })() : ended.call(dying, ...args)
        await assert.rejects(server.TOOL_IMPLS.task_update({ deskRoot: root, input: FOLDED, saveReceipt: dying, schedulePush: () => "deferred" }))
        crash()
      }
      const [folded] = readdirSync(path.join(root, "work", "keeper", "_iterations"))
      const card = path.join(root, "work", "keeper", "_iterations", folded, "merged-task.md")
      if (edited) writeFileSync(card, `${readFileSync(card, "utf8")}\nAn edit by hand.\n`)
      const again = await send(FOLDED)
      assert.deepEqual(again.not_written, ["status", "next_step", "step"], `${how}, edited ${edited}: ${JSON.stringify(again)}`)
    }
  }
})

test("a resent move commits nothing but the move, whatever was committed since", async () => {
  const kinds = {
    rename: [{ to_slug: "renamed" }, ["work", "renamed"]],
    "unarchive beside a local file": [{ unarchive: true }, ["work", "slow"]],
    "track move": [{ to_track: "other" }, ["other", "slow"]],
    unarchive: [{ unarchive: true }, ["work", "slow"]],
  }
  for (const [kind, [move, at]] of Object.entries(kinds)) {
    for (const row of kind.startsWith("unarchive") ? [true] : [true, false]) {
      for (const [fields, newer] of [[{}, { note: "Somebody's note." }], [{ next_step: "Mine", note: WORDS.note }, PAUSE]]) {
        const label = `${kind}, row ${row}, ${JSON.stringify(fields)}, ${JSON.stringify(newer)}`
        const { root, send, read } = await desk()
        if (kind.startsWith("unarchive")) {
          await plainly(root, { ...SLOW, status: "cancelled" })
          await server.TOOL_IMPLS.task_archive({ deskRoot: root, input: SLOW, schedulePush: () => "deferred" })
          if (kind !== "unarchive") {
            writeFileSync(path.join(root, ".gitignore"), "*.tmp\n")
            mkdirSync(path.join(root, "work", "slow"), { recursive: true })
            writeFileSync(path.join(root, "work", "slow", "local.tmp"), "local\n")
          }
        } else if (!row) {
          const table = path.join(root, "work", "track.md")
          writeFileSync(table, readFileSync(table, "utf8").replace(/^\|.*slow.*\n/gmu, ""))
        }
        commitAll(root)
        const input = { ...SLOW, ...move, ...fields }
        assert.equal(queuedAnswer(await send(input, { spawnGit: timesOut })).status, "commit_queued", label)
        // Desk's own retry commits the move, and then somebody works on the card.
        commitAll(root)
        await plainly(root, { track: at[0], slug: at[1], ...newer })
        commitAll(root)
        const before = git(root, "rev-parse", "HEAD").trim()
        const again = await send(input)
        assert.equal(again.status, "updated", `${label}: ${JSON.stringify(again)}`)
        assert.equal(git(root, "diff", "--name-only", "--diff-filter=D", before, "HEAD"), "", label)
        assert.equal(git(root, "status", "--short"), "", label)
        for (const track of ["work", "other"]) assert.equal(git(root, "show", `HEAD:${track}/track.md`).trim(), read(track, "track.md").trim(), label)
        assert.match(read(...at, "task.md"), newer === PAUSE ? /^status: paused$/mu : /Somebody's note\./u, label)
        assert.equal(count(read(...at, "task.md"), WORDS.note), fields.note ? 1 : 0, label)
      }
    }
  }
})

test("a resend names the newer values it replaces however the call was written", async () => {
  const section = (markdown) => ({ heading: "Plan", markdown })
  const newer = { ...PAUSE, next_step: "Somebody's newer step", replace_section: section("The newer plan."), frontmatter: { owner: "bob" } }
  const text = JSON.stringify
  for (const mine of [
    { status: "processing", next_step: "Mine", frontmatter: { owner: "me", priority: "high" } },
    { frontmatter: { status: "processing", next_step: "Mine", owner: "me", priority: "high" } },
    { frontmatter: text({ status: "processing", nextAction: "Mine", owner: "me", priority: "high" }) },
    { frontmatter: { status: "processing", next: "Mine", "Next-Step": "Mine", owner: "me", priority: "high" } },
  ]) {
    for (const asText of [false, true]) {
      const made = await desk({ onGit: false })
      await plainly(made.root, { ...SLOW, next_step: "The older step", frontmatter: { owner: "ann", priority: "low" }, body_append: "## Plan\n\nThe older plan." })
      const input = { ...SLOW, to_slug: "renamed", ...mine, replace_section: asText ? text(section("My plan.")) : section("My plan.") }
      await dieAt(made, input, "card")
      await plainly(made.root, { track: "work", slug: "renamed", ...newer })
      const again = await made.send(input)
      // `priority` has been the same since before the call, so it isn't named.
      assert.deepEqual(again.replaced, newer, `${text(input)}: ${text(again)}`)
    }
  }
})

test("a value that an earlier resend never got to replace isn't named once somebody has changed it back", async () => {
  const made = await desk({ onGit: false })
  const renamed = { track: "work", slug: "renamed" }
  const input = { ...SLOW, to_slug: "renamed", status: "processing", note: WORDS.note }
  await dieAt(made, input, "card")
  await plainly(made.root, { ...renamed, ...PAUSE })
  await dieAt(made, input, "card")
  await plainly(made.root, { ...renamed, status: "processing" })
  const again = await made.send(input)
  assert.deepEqual([again.status, again.replaced], ["updated", undefined], JSON.stringify(again))
})

test("a call with a field Desk can't read is refused by the update, and nothing is replaced", async () => {
  const { root, send, read } = await desk({ onGit: false })
  await assert.rejects(send({ ...SLOW, to_slug: "renamed", frontmatter: "not JSON" }), /frontmatter/u)
  assert.match(read("work", "slow", "task.md"), /^status: /mu)
  assert.ok(existsSync(path.join(root, "work", "slow")))
  // This one is read only after the move.
  await assert.rejects(send({ ...SLOW, to_slug: "renamed", replace_section: "not JSON" }), /replace_section/u)
  assert.ok(existsSync(path.join(root, "work", "renamed", "task.md")))
})

const deskSave = (root, input) => server.TOOL_IMPLS.desk_save({ deskRoot: root, input, schedulePush: () => "deferred" })

test("a move that somebody has saved since isn't committed again, and a file they removed stays removed", async () => {
  for (const fields of [{}, { next_step: "Mine", note: WORDS.note }]) {
    const { root, send, block, clear, read } = await desk()
    writeFileSync(path.join(root, "work", "slow", "notes.md"), "notes\n")
    commitAll(root)
    const input = { ...SLOW, to_slug: "renamed", ...fields }
    block()
    assert.equal((await send(input)).commit.status, "failed")
    clear()
    rmSync(path.join(root, "work", "renamed", "notes.md"))
    await deskSave(root, { message: "tidy the folder", paths: ["work"] })
    const again = await send(input)
    assert.equal(again.status, "updated", JSON.stringify(again))
    assert.equal(git(root, "ls-tree", "-r", "--name-only", "HEAD", "--", "work/renamed/notes.md", "work/slow"), "")
    assert.equal(git(root, "status", "--short"), "")
    assert.equal(count(read("work", "renamed", "task.md"), WORDS.note), fields.note ? 1 : 0)
  }
})

test("when somebody has committed part of a move since, a resend commits nothing, and its advice finishes the call", async () => {
  for (const [name, edit] of [["the card", { track: "work", slug: "renamed", note: "Somebody's note." }], ["the track card", { track: "work", slug: "beside", status: "validating" }]]) {
    const { root, send, block, clear, read } = await desk({ slugs: ["slow", "beside"] })
    const input = { ...SLOW, to_slug: "renamed", next_step: "Mine", note: WORDS.note }
    block()
    assert.equal((await send(input)).commit.status, "failed", name)
    clear()
    await plainly(root, edit)
    const head = git(root, "rev-parse", "HEAD")
    for (let i = 0; i < 2; i += 1) {
      const told = await send(input)
      assert.deepEqual([told.status, git(root, "rev-parse", "HEAD")], ["unfinished", head], `${name}: ${JSON.stringify(told)}`)
      assert.match(told.summary, /save `check_paths` with desk_save `paths`/u)
      if (i === 1) await deskSave(root, { message: "save the move", paths: told.check_paths })
    }
    const again = await send(input)
    assert.equal(again.status, "updated", `${name}: ${JSON.stringify(again)}`)
    assert.equal(git(root, "status", "--short"), "", name)
    assert.equal(git(root, "ls-tree", "-r", "--name-only", "HEAD", "--", "work/slow"), "", name)
    assert.equal(count(read("work", "renamed", "task.md"), WORDS.note), 1, name)
    if (edit.note) assert.match(read("work", "renamed", "task.md"), /Somebody's note\./u)
  }
})

test("a resend never commits somebody's half-written track card, and says what is left", async () => {
  for (const how of ["commit failed", "answer unread", "died before the row"]) {
    const made = await desk()
    const { root, send, block, clear, crash } = made
    const input = { ...SLOW, status: "validating" }
    const table = path.join(root, "work", "track.md")
    if (how === "commit failed") {
      block()
      assert.equal((await send(input)).commit.status, "failed")
      clear()
    } else if (how === "answer unread") {
      await send(input, { heard: false })
      crash()
    } else await dieAt(made, input, "card", { after: true })
    writeFileSync(table, `${readFileSync(table, "utf8")}\nHALF A DRAFT\n`)
    const again = await send(input)
    assert.equal(again.status, "updated", `${how}: ${JSON.stringify(again)}`)
    if (how === "died before the row") assert.match(again.track_row_note, /set State to validating/u, JSON.stringify(again))
    else assert.deepEqual(again.uncommitted_paths, ["work/track.md"], `${how}: ${JSON.stringify(again)}`)
    assert.doesNotMatch(git(root, "show", "HEAD:work/track.md"), /HALF A DRAFT/u, how)
    assert.match(git(root, "show", "HEAD:work/slow/task.md"), /^status: validating$/mu, how)
    assert.match(readFileSync(table, "utf8"), /HALF A DRAFT/u)
  }
})

test("a save that was published is never called unpublished once somebody has changed the card on the default branch", async () => {
  for (const how of ["published", "published, checkout behind", "push failed"]) {
    const published = how !== "push failed"
    const fixture = await makeGitDesk("desk-save-overtaken-")
    const root = fixture.desk
    git(root, "config", "user.name", "Desk Test")
    git(root, "config", "user.email", "desk-test@example.invalid")
    git(root, "switch", "-c", "elsewhere")
    const { send, crash } = helpers(root, fixture.root)
    const input = { track: "ops", slug: "harbor-lights", note: WORDS.note }
    const noPush = (cmd, args, opts) => args.includes("push") ? { status: 1, stdout: "", stderr: "fatal: could not resolve host" } : spawnSync(cmd, args, opts)
    // Somebody's other checkout.
    const peer = path.join(fixture.root, "peer")
    const peerSaves = () => {
      git(peer, "commit", "-am", "peer")
      git(peer, "push", "origin", "HEAD:main")
      git(root, "fetch", "origin", "main")
    }
    git(root, "fetch", "origin", "main")
    git(root, "worktree", "add", "--detach", peer, "origin/main")
    if (how === "published, checkout behind") {
      // A commit of its own keeps this checkout from catching up with the default branch.
      git(root, "commit", "--allow-empty", "-m", "own work")
      writeFileSync(path.join(peer, "other.md"), "other\n")
      git(peer, "add", "other.md")
      peerSaves()
    }
    const first = await send(input, published ? { heard: false } : { spawnGit: noPush })
    assert.equal(first.status, published ? "updated" : "commit_failed", JSON.stringify(first))
    if (published) crash()
    git(root, "fetch", "origin", "main")
    git(peer, "checkout", "--detach", "origin/main")
    const card = path.join(peer, "ops", "harbor-lights", "task.md")
    writeFileSync(card, `${readFileSync(card, "utf8")}\nSomebody's line.\n`)
    peerSaves()
    const again = await send(input)
    const main = git(root, "show", "origin/main:ops/harbor-lights/task.md")
    assert.match(main, /Somebody's line\./u)
    assert.equal(count(main, WORDS.note), published ? 1 : 0)
    assert.equal(again.status, published ? "updated" : "commit_failed", JSON.stringify(again))
    if (published) assert.notEqual(again.desk_pushed, false, `${how}: ${JSON.stringify(again)}`)
    if (published) assert.match(again.changed_since_note, /this save is published there/u)
  }
})

test("a save sent again that nobody touched is published once, and the answer claims no more than Git could say", async () => {
  for (const how of ["push failed", "answer unread", "answer unread, Git can't say"]) {
    const fixture = await makeGitDesk("desk-save-untouched-")
    const root = fixture.desk
    git(root, "config", "user.name", "Desk Test")
    git(root, "config", "user.email", "desk-test@example.invalid")
    git(root, "switch", "-c", "elsewhere")
    const { send, crash } = helpers(root, fixture.root)
    const input = { track: "ops", slug: "harbor-lights", note: WORDS.note }
    const without = (verb) => (cmd, args, opts) => args.includes(verb) ? { status: 1, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, opts)
    if (how === "push failed") assert.equal((await send(input, { spawnGit: without("push") })).status, "commit_failed")
    else {
      assert.equal((await send(input, { heard: false })).status, "updated", how)
      crash()
    }
    const again = await send(input, how.endsWith("can't say") ? { spawnGit: without("hash-object") } : {})
    assert.equal(again.status, "updated", `${how}: ${JSON.stringify(again)}`)
    assert.equal(again.changed_since_note, undefined, how)
    git(root, "fetch", "origin", "main")
    assert.equal(count(git(root, "show", "origin/main:ops/harbor-lights/task.md"), WORDS.note), 1, how)
  }
})

/** A desk whose branch publishes to the default one when `shared`, with tasks slow and keeper, each with a file beside its card. */
async function moveDesk(shared) {
  const made = await desk({ slugs: ["slow", "keeper"] })
  const { root } = made
  writeFileSync(path.join(root, "work", "slow", "notes.md"), "notes\n")
  commitAll(root)
  if (!shared) return { ...made, ref: "HEAD" }
  const remote = `${root}-remote.git`
  git(root, "init", "--bare", "--initial-branch=main", remote)
  git(root, "remote", "add", "origin", remote)
  git(root, "push", "origin", "HEAD:refs/heads/main")
  git(root, "fetch", "origin", "main")
  git(root, "remote", "set-head", "origin", "main")
  git(root, "switch", "-c", "elsewhere")
  return { ...made, ref: "origin/main" }
}
const MOVES = [["rename", { to_slug: "renamed" }, "work/renamed"], ["track move", { to_track: "other" }, "other/slow"]]
const refusing = (cmd, args, opts) => args.includes("push") || args.includes("commit-tree") || args.includes("commit") ? { status: 1, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, opts)
const inRef = (root, ref) => git(root, "ls-tree", "-r", "--name-only", ref)

test("a move whose folders were saved without its track card isn't called finished, and its advice finishes it", async () => {
  for (const shared of [false, true]) {
    for (const [kind, move, to] of MOVES) {
      const label = `${kind}, shared ${shared}`
      const { root, ref, send } = await moveDesk(shared)
      const input = { ...SLOW, ...move }
      assert.equal((await send(input, { spawnGit: refusing })).status, "commit_failed", label)
      await deskSave(root, { message: "the folders", paths: ["work/slow", to] })
      const told = await send(input)
      assert.equal(told.status, "unfinished", `${label}: ${JSON.stringify(told)}`)
      assert.ok(told.check_paths.includes("work/track.md"), label)
      await deskSave(root, { message: "the rest", paths: told.check_paths })
      const again = await send(input)
      assert.equal(again.status, "updated", `${label}: ${JSON.stringify(again)}`)
      assert.doesNotMatch(git(root, "show", `${ref}:work/track.md`), /^\|.*slow/mu, label)
    }
  }
})

test("finishing a move never brings back a file somebody has removed since", async () => {
  for (const shared of [false, true]) {
    for (const how of ["on disk", "staged"]) {
      const label = `${how}, shared ${shared}`
      const { root, ref, send } = await moveDesk(shared)
      const input = { ...SLOW, to_slug: "renamed" }
      const notes = path.join(root, "work", "renamed", "notes.md")
      assert.equal((await send(input, { spawnGit: refusing })).status, "commit_failed", label)
      if (how === "staged") git(root, "rm", "-q", "-f", "work/renamed/notes.md")
      else rmSync(notes)
      const told = await send(input)
      assert.deepEqual([told.status, told.removed_paths], ["unfinished", ["work/renamed/notes.md"]], `${label}: ${JSON.stringify(told)}`)
      await deskSave(root, { message: "the move", paths: told.check_paths })
      const again = await send(input)
      assert.equal(again.status, "updated", `${label}: ${JSON.stringify(again)}`)
      assert.doesNotMatch(inRef(root, ref), /notes\.md/u, label)
      assert.equal(existsSync(notes), false, label)
    }
  }
})

test("a move that is in is never denied once its old name is used again or its card has gone on", async () => {
  for (const shared of [false, true]) {
    for (const later of ["old name used again", "card archived"]) {
      const label = `${later}, shared ${shared}`
      const { root, ref, send, crash } = await moveDesk(shared)
      const input = { ...SLOW, to_slug: "renamed" }
      assert.equal((await send(input, { heard: false })).status, "updated", label)
      crash()
      if (later === "card archived") {
        await plainly(root, { track: "work", slug: "renamed", status: "cancelled" })
        await server.TOOL_IMPLS.task_archive({ deskRoot: root, input: { track: "work", slug: "renamed" }, schedulePush: () => "deferred" })
      } else await server.TOOL_IMPLS.task_create({ deskRoot: root, input: { track: "work", slug: "slow", title: "Another" }, schedulePush: () => "deferred" })
      const tree = inRef(root, ref)
      const again = await send(input)
      // The card is no longer where the move put it, so Desk says that it can't tell, and never that the move is missing.
      if (later === "card archived") assert.deepEqual([again.status, again.saved], ["unfinished", { move: "unknown" }], `${label}: ${JSON.stringify(again)}`)
      else assert.equal(again.status, "updated", `${label}: ${JSON.stringify(again)}`)
      assert.equal(inRef(root, ref), tree, label)
    }
  }
})

test("when Git can't say what happened to a move since, a resend commits nothing", async () => {
  const { root, send } = await moveDesk(false)
  const input = { ...SLOW, to_slug: "renamed" }
  await send(input, { spawnGit: refusing })
  const head = git(root, "rev-parse", "HEAD")
  const again = await send(input, { spawnGit: (cmd, args, opts) => args.includes("log") ? { status: 1, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, opts) })
  assert.match(again.status, /^commit_/u, JSON.stringify(again))
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})
