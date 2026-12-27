import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"

// A desk checkout on another branch publishes to main. What another session put on main since that branch left it must
// still be there afterwards, and so must this session's words (#3479).

const git = (root, ...args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}
const push = () => {}
const TRACK = "track/track.md"
const LOG = "track/outcome/log.md"
const CARD = "---\nschema_version: 1\ntitle: Outcome\nstatus: processing\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# Outcome\n"
const TABLE = "---\nschema_version: 1\ntitle: Track\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\nscope: garden work; not house work\n---\n\n# Track\n\nWhy it exists.\n\n| Task | Status |\n|---|---|\n| [a](a/task.md) | processing |\n| [b](b/task.md) | processing |\n\n## Notes\n\nFirst note.\n"
const HEADER = "# Log: track/outcome\n\nAppend-only.\n"
const entry = (at, text) => `\n## 2026-01-0${at} 09:00\n\n${text}\n`

async function fixture({ diverged = false, log = HEADER + entry(1, "Seed entry") } = {}) {
  const base = await mkTempDeskRoot()
  const [other, origin, mine] = ["other", "origin.git", "mine"].map((name) => path.join(base, name))
  await fs.mkdir(path.join(other, "track/outcome"), { recursive: true })
  git(base, "init", "-q", "--bare", "-b", "main", origin)
  git(other, "init", "-q", "-b", "main")
  git(other, "config", "user.email", "test@example.com")
  git(other, "config", "user.name", "Test")
  await fs.writeFile(path.join(other, "track/outcome/task.md"), CARD)
  await fs.writeFile(path.join(other, TRACK), TABLE)
  if (log !== null) await fs.writeFile(path.join(other, LOG), log)
  git(other, "add", ".")
  git(other, "commit", "-qm", "Seed")
  git(other, "remote", "add", "origin", origin)
  git(other, "push", "-q", "-u", "origin", "main")
  git(other, "remote", "set-head", "origin", "main")
  git(other, "worktree", "add", "-q", "-b", "mine", mine, "origin/main")
  if (diverged) {
    await fs.writeFile(path.join(mine, "own.md"), "Own work\n")
    git(mine, "add", "own.md")
    git(mine, "commit", "-qm", "Own work")
  }
  // What the other session does on main.
  const theirs = async (file, change) => {
    git(other, "pull", "-q", "--ff-only", "origin", "main")
    const at = path.join(other, file)
    const text = await fs.readFile(at, "utf8").catch(() => "")
    await fs.writeFile(at, change(text))
    git(other, "add", ".")
    git(other, "commit", "-qm", "Another session")
    git(other, "push", "-q", "origin", "main")
  }
  return { mine, other, origin, theirs, main: (file) => git(origin, "show", `main:${file}`) }
}

const updateTrack = (deskRoot, input) => track_update({ deskRoot, input: { slug: "track", ...input }, schedulePush: push })
const log = (deskRoot, text) => task_update({ deskRoot, input: { track: "track", slug: "outcome", log: text }, schedulePush: push })
const count = (text, part) => text.split(part).length - 1
const clean = (root) => assert.equal(git(root, "status", "--porcelain"), "")

for (const diverged of [false, true]) {
  const where = diverged ? "a branch with its own commits" : "a branch that is only behind"

  test(`track_update from ${where} keeps the newer text on main`, async () => {
    const { mine, theirs, main } = await fixture({ diverged })
    await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
    const first = await updateTrack(mine, { body_append: "My note." })
    assert.match(main(TRACK), /Their ruling\.[\s\S]*My note\./u)
    assert.match(first.merge_note, /track\/track\.md/u)
    // The checkout isn't left where its next save would undo either one, or go nowhere.
    await theirs(TRACK, (text) => text.replace("First note.", "Their second ruling."))
    await updateTrack(mine, { body_append: "My later note." })
    assert.match(main(TRACK), /Their ruling\.[\s\S]*Their second ruling\.[\s\S]*My note\.[\s\S]*My later note\./u)
    assert.equal(count(main(TRACK), "My note."), 1)
    if (!diverged) clean(mine)
  })

  test(`a log entry from ${where} joins the newer entries on main`, async () => {
    const { mine, theirs, main } = await fixture({ diverged })
    await theirs(LOG, (text) => text + entry(2, "Their entry"))
    await log(mine, "My entry")
    assert.equal(commitWaitingLogs(mine), "committed")
    assert.match(main(LOG), /Seed entry[\s\S]*Their entry[\s\S]*My entry/u)
    await theirs(LOG, (text) => text + entry(3, "Their later entry"))
    await log(mine, "My later entry")
    commitWaitingLogs(mine)
    for (const text of ["Seed entry", "Their entry", "My entry", "Their later entry", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
    if (!diverged) clean(mine)
  })
}

const saveFile = (deskRoot, files, extra = {}) => desk_save({ deskRoot, input: { files: Object.entries(files).map(([file, content]) => ({ path: file, content })), message: "Save" }, schedulePush: push, ...extra })

test("table rows two sessions change or add side by side are all kept", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("(b/task.md) | processing |", "(b/task.md) | done |\n| [c](c/task.md) | drafting |"))
  const answer = await saveFile(mine, { [TRACK]: TABLE.replace("(a/task.md) | processing", "(a/task.md) | blocked").replace("| [b](b/task.md) | processing |", "$&\n| [d](d/task.md) | drafting |") })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.merge_note, /Read track\/track\.md again/u)
  assert.match(main(TRACK), /\(a\/task\.md\) \| blocked \|\n.*\(b\/task\.md\) \| done \|\n.*\(c\/task\.md\) \| drafting \|\n.*\(d\/task\.md\) \| drafting \|\n\n## Notes/u)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), main(TRACK))
})

test("the same line changed twice publishes nothing, keeps both texts and shows them", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(TRACK, (text) => text.replace("garden work", "Garden work — théirs"))
  const before = main(TRACK)
  const answer = await updateTrack(mine, { frontmatter: { scope: "sheds; not house work" } })
  assert.equal(main(TRACK), before, "main keeps the other session's text")
  assert.match(await fs.readFile(path.join(mine, TRACK), "utf8"), /sheds; not house work/u)
  assert.match(answer.commit.reason, /Garden work — théirs.*sheds; not house work.*nothing was published/su)
  assertRoute(answer.commit.route_around)
  // Its commands work as written, and the change then goes through.
  const [, restore, merge] = /run git (.+?) and then git (.+?), and make/u.exec(answer.commit.route_around.steps[1].step)
  for (const command of [restore, merge]) assert.equal(spawnSync("git", command.split(" "), { encoding: "utf8" }).status, 0, command)
  const again = await updateTrack(mine, { frontmatter: { scope: "sheds; not house work" } })
  assert.equal(again.commit, undefined, JSON.stringify(again))
  assert.match(main(TRACK), /sheds; not house work/u)
})

test("the same new field from two sessions is shown, not written twice", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("house work\n", "house work\nplanning: theirs\n"))
  const before = main(TRACK)
  const answer = await saveFile(mine, { [TRACK]: TABLE.replace("house work\n", "house work\nplanning: mine\n") })
  assert.equal(answer.status, "commit_failed")
  assert.equal(main(TRACK), before)
})

test("repeated edits of one line from a branch that stays behind are this session's own", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  for (const scope of ["first; not second", "second; not first"]) {
    const answer = await updateTrack(mine, { frontmatter: { scope } })
    assert.equal(answer.commit, undefined, JSON.stringify(answer))
    assert.match(main(TRACK), new RegExp(`scope: ${scope}`, "u"))
    await theirs(TRACK, (text) => `${text}\nAfter ${scope}\n`)
  }
  await updateTrack(mine, { frontmatter: { scope: "third; not second" } })
  assert.match(main(TRACK), /scope: third; not second[\s\S]*After first; not second\n\nAfter second; not first/u)
})

test("text removed on main stays removed when a branch that stays behind saves again", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await updateTrack(mine, { body_append: "My note." })
  await theirs(TRACK, (text) => text.replace("My note.\n", ""))
  await theirs(LOG, (text) => text.replace("Seed entry", "Entry taken out"))
  await updateTrack(mine, { frontmatter: { status: "paused" } })
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  assert.doesNotMatch(main(TRACK), /My note\./u)
  assert.match(main(TRACK), /status: paused/u)
  assert.doesNotMatch(main(LOG), /Seed entry/u)
  assert.match(main(LOG), /Entry taken out[\s\S]*My entry/u)
})

test("two sessions that each start a task's log share one header", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  const header = "# Log: track/outcome\n\nAppend-only record for this task, oldest first: rulings, decisions and where the evidence is. Write entries with task_update's `log`.\n"
  await theirs(LOG, () => header + entry(1, "Their entry"))
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  assert.equal(count(main(LOG), "# Log:"), 1)
  assert.match(main(LOG), /Their entry\n\n## .*\n\nMy entry\n$/u)
})

test("a log saved with desk_save keeps bytes that aren't UTF-8, and an entry with no last newline stays apart", async () => {
  const { mine, other, theirs, origin } = await fixture()
  await theirs(LOG, () => HEADER)
  const odd = Buffer.concat([Buffer.from(HEADER + entry(1, "Seed entry")), Buffer.from([0x93, 0x41, 0x94])])
  await fs.writeFile(path.join(other, LOG), odd)
  git(other, "commit", "-qam", "Odd bytes")
  git(other, "push", "-q", "origin", "main")
  const answer = await saveFile(mine, { [LOG]: HEADER + entry(1, "Seed entry") + entry(2, "Mine") })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  const landed = spawnSync("git", ["-C", origin, "show", `main:${LOG}`]).stdout
  assert.deepEqual(landed, Buffer.concat([odd, Buffer.from(`\n${entry(2, "Mine")}`)]))
})

test("a folder saved whole keeps a log only main has", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await fs.writeFile(path.join(mine, "track/outcome/plan.md"), "Plan\n")
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome"], message: "Save the folder" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main(LOG), /Their entry/u)
  assert.equal(main("track/outcome/plan.md"), "Plan\n")
})

test("a log deleted here is not deleted over entries this checkout never had", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.rm(path.join(mine, LOG))
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Remove the log" }, schedulePush: push })
  assert.equal(answer.status, "commit_failed")
  assert.match(main(LOG), /Their entry/u)
})

for (const [what, move, log_, track_] of [
  ["a renamed task", (deskRoot) => moveTaskWith(task_update, { deskRoot, input: { track: "track", slug: "outcome", to_slug: "result" }, schedulePush: push }), "track/result/log.md", TRACK],
  ["a renamed track", (deskRoot) => renameTrackWith(track_update, { deskRoot, input: { slug: "track", rename_to: "garden" }, schedulePush: push }), "garden/outcome/log.md", "garden/track.md"],
]) test(`${what} takes main's newer text to its new place`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await theirs(TRACK, (text) => text.replace("First note.", "Their note."))
  const answer = await move(mine)
  assert.equal(answer.commit, undefined, JSON.stringify(answer))
  assert.match(main(log_), /Seed entry[\s\S]*Their entry/u)
  assert.match(main(track_), /Their note\./u)
})

test("a push that main outruns takes in what landed meanwhile", async () => {
  const { mine, theirs, main } = await fixture()
  let raced = false
  const racing = (command, args, options) => {
    const late = !raced && args.includes("push")
    if (late) raced = true
    return late ? { status: 1, stdout: "", stderr: "! [rejected] (fetch first)" } : spawnSync(command, args, options)
  }
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: racing })
  assert.equal(raced, true)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main(TRACK), /Their ruling\.[\s\S]*Mine/u)
  assert.equal(count(main(TRACK), "\nMine\n"), 1)
})

test("a refused push leaves both texts here, and the next save publishes them once", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  const refusing = (command, args, options) => (args.includes("push") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine, refusing), "commit_failed")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Their entry[\s\S]*My entry/u)
  await theirs(LOG, (text) => text + entry(3, "Their later entry"))
  await log(mine, "My later entry")
  commitWaitingLogs(mine)
  for (const text of ["Their entry", "My entry", "Their later entry", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

for (const [what, broken, reason] of [
  ["the file changes while it is saved", (args) => args.includes("hash-object") && !args.includes("-w"), /changed while Desk was saving it/u],
  ["Git can't read a version", (args) => args.includes("cat-file") && args.includes("blob"), /could not read track\/track\.md/u],
  ["Git can't store the text", (args) => args.includes("hash-object") && args.includes("-w"), /could not store track\/track\.md/u],
  ["Git can't stage the text", (args) => args.includes("update-index") && args.includes("--add"), /could not stage/u],
  ["Git can't write the text", (args) => args.includes("checkout-index"), /could not write/u],
  ["Git can't join the text", (args) => args.includes("merge-file"), /in the same place as yours/u],
]) test(`nothing is published when ${what}`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const before = main(TRACK)
  const failing = (command, args, options) => (broken(args) ? { status: 255, stdout: "", stderr: "failed" } : spawnSync(command, args, options))
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: failing })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, reason)
  assert.equal(main(TRACK), before)
  assert.match(await fs.readFile(path.join(mine, TRACK), "utf8"), /Mine/u)
})
