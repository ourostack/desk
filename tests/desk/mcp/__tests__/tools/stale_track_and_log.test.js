import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import nodeFs, { appendFileSync, promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { holdsOtherText, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { beforeWrite, logMadeFrom } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
import { commitPendingLogs, logsMayBePending, runPushWorker, readSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { bootOnce } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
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

async function fixture({ diverged = false, log = HEADER + entry(1, "Seed entry"), track = TABLE, folder = "mine" } = {}) {
  const base = await mkTempDeskRoot()
  const [other, origin, mine] = ["other", "origin.git", folder].map((name) => path.join(base, name))
  await fs.mkdir(path.join(other, "track/outcome"), { recursive: true })
  git(base, "init", "-q", "--bare", "-b", "main", origin)
  git(other, "init", "-q", "-b", "main")
  git(other, "config", "user.email", "test@example.com")
  git(other, "config", "user.name", "Test")
  await fs.writeFile(path.join(other, "track/outcome/task.md"), CARD)
  await fs.writeFile(path.join(other, TRACK), track)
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
  ["Git can't read a version", (args) => args.includes("cat-file") && args.includes("blob"), /could not read track\/track\.md/u],
  ["Git can't store the text", (args) => args.includes("hash-object") && args.includes("-w"), /could not store track\/track\.md/u],
  ["Git can't stage the text", (args) => args.includes("update-index") && args.includes("--add"), /could not stage/u],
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

// Two sessions' own words, each on a line of its own block.
const FENCE = "```"
const behind = (other, mine) => {
  const second = path.join(path.dirname(mine), "second")
  git(other, "worktree", "add", "-q", "-b", "second", second, "origin/main")
  return second
}
const refusing = (command, args, options) => (args.includes("push") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))

for (const undo of [["restore", "--", "."], ["stash", "-q"]]) test(`git ${undo[0]} on a branch that stays behind doesn't take published text off main`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await updateTrack(mine, { body_append: "My note." })
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  git(mine, ...undo)
  await updateTrack(mine, { body_append: "My later note." })
  await log(mine, "My later entry")
  commitWaitingLogs(mine)
  assert.match(main(TRACK), /Their ruling\.[\s\S]*My later note\./u)
  for (const text of ["Their entry", "My entry", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("two sessions that create the same track don't make one broken file", async () => {
  const { mine, other, main } = await fixture()
  const second = behind(other, mine)
  const create = (deskRoot, whose) => track_create({ deskRoot, input: { slug: "garden", title: `${whose} garden`, scope: `${whose} beds; not others`, body: `# ${whose}\n` }, schedulePush: push })
  assert.equal((await create(second, "Their")).commit, undefined)
  const before = main("garden/track.md")
  const answer = await create(mine, "My")
  assert.equal(main("garden/track.md"), before)
  assert.match(answer.commit.reason, /Their garden[\s\S]*My garden/u)
  assert.match(await fs.readFile(path.join(mine, "garden/track.md"), "utf8"), /My garden/u)
})

test("blocks two sessions add at the same place each stay whole", async () => {
  const { mine, other, main } = await fixture()
  const second = behind(other, mine)
  await updateTrack(second, { body_append: `${FENCE}\ntheir command\n${FENCE}` })
  await updateTrack(mine, { body_append: `${FENCE}\nmy command\n${FENCE}` })
  const blocks = main(TRACK).split("First note.")[1].split("\n").filter(Boolean)
  assert.deepEqual(blocks, [FENCE, "their command", FENCE, FENCE, "my command", FENCE])
})

test("a long scope two sessions both add is shown, not run together", async () => {
  const { mine, other, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace(/scope:.*\n/u, ""))
  git(mine, "fetch", "-q")
  git(mine, "merge", "-q", "--ff-only", "origin/main")
  const second = behind(other, mine)
  await updateTrack(second, { frontmatter: { scope: "Work on the flower garden, the vegetable beds and the greenhouse out the back; not the house, the garage or the street" } })
  const before = main(TRACK)
  const answer = await updateTrack(mine, { frontmatter: { scope: "Work on kitchen cupboards, bathroom tiles and all of the painting inside the house; not the garden or the vegetable beds" } })
  assert.equal(answer.commit.status, "failed")
  assert.equal(main(TRACK), before)
})

test("a heading quoted in a log entry stays in that entry", async () => {
  const quoted = `${FENCE}\n## Steps\n\nRun the tests\n${FENCE}`
  const { mine, theirs, main } = await fixture({ log: HEADER + entry(1, `Template:\n\n${quoted}`) })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, `Same again:\n\n${quoted}`)
  commitWaitingLogs(mine)
  assert.ok(main(LOG).endsWith(`Same again:\n\n${quoted}\n`), main(LOG))
})

test("words added under the last log entry stay under it", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry, voilà"))
  await saveFile(mine, { [LOG]: `${HEADER}${entry(1, "Seed entry")}\nCorrection to it.\n${entry(3, "My entry")}` })
  assert.match(main(LOG), /Seed entry\n\nCorrection to it\.\n\n## .*\n\nTheir entry, voilà\n\n## .*\n\nMy entry\n$/u)
})

test("text removed on main while a push was refused stays removed", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Password is sample"))
  await theirs(TRACK, (text) => `${text}\n## Theirs\n\nWrong ruling\n`)
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine, refusing), "commit_failed")
  await saveFile(mine, { [TRACK]: TABLE.replace("Why it exists.", "Mine.") }, { spawnGit: refusing })
  await theirs(LOG, (text) => text.replace("Password is sample", "Redacted"))
  await theirs(TRACK, (text) => text.replace("\n## Theirs\n\nWrong ruling\n", ""))
  const answer = await desk_save({ deskRoot: mine, input: { paths: [TRACK, LOG], message: "Again" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main(LOG), /Redacted[\s\S]*My entry/u)
  assert.doesNotMatch(main(LOG), /Password/u)
  assert.match(main(TRACK), /Mine\./u)
  assert.doesNotMatch(main(TRACK), /Wrong ruling/u)
})

for (const [when, at] of [["is fetching", "fetch"], ["writes the file", "update-index"]]) test(`an entry added while Desk ${when} isn't lost`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  let done = false
  const racing = (command, args, options) => {
    if (!done && args.includes(at) && (at === "fetch" || args.includes("--index-info"))) {
      done = true
      recordLogEntry(mine, LOG, [entry(4, "Entry added meanwhile")])
      appendFileSync(path.join(mine, LOG), entry(4, "Entry added meanwhile"))
    }
    return spawnSync(command, args, options)
  }
  commitWaitingLogs(mine, racing)
  assert.equal(done, true)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Entry added meanwhile/u)
  commitWaitingLogs(mine)
  for (const text of ["Their entry", "My entry", "Entry added meanwhile"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
  assert.deepEqual((await fs.readdir(path.join(mine, "track/outcome"))).sort(), ["log.md", "task.md"])
})

for (const [when, at, reason] of [["joins", "merge-file", /changed while Desk was saving it/u], ["writes", "--index-info", /does not have the text from the default branch: the file changed while Desk was saving it/u]]) test(`a file changed while Desk ${when} it keeps that change, and nothing is published`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const before = main(TRACK)
  let done = false
  const racing = (command, args, options) => {
    if (!done && args.includes(at)) {
      done = true
      spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'Rewritten\\n')", path.join(mine, TRACK)])
    }
    return spawnSync(command, args, options)
  }
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: racing })
  assert.match(answer.commit.reason, reason)
  assert.equal(main(TRACK), before)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), "Rewritten\n")
})

test("one log that can't be joined doesn't hold up the others", async () => {
  const { mine, other, main } = await fixture()
  // On main the log is now a link, which has no entries to join.
  await fs.writeFile(path.join(other, "target"), "elsewhere.md")
  git(other, "update-index", "--cacheinfo", `120000,${git(other, "hash-object", "-w", "target").trim()},${LOG}`)
  git(other, "commit", "-qm", "Another session")
  git(other, "push", "-q", "origin", "main")
  await fs.mkdir(path.join(mine, "track/second"), { recursive: true })
  await fs.writeFile(path.join(mine, "track/second/task.md"), CARD)
  await log(mine, "My entry")
  await task_update({ deskRoot: mine, input: { track: "track", slug: "second", log: "Second task entry" }, schedulePush: push })
  assert.equal(commitWaitingLogs(mine), "commit_failed", "the held log keeps the pending mark")
  assert.match(main("track/second/log.md"), /Second task entry/u)
  assert.equal(main(LOG), "elsewhere.md")
  assert.equal(commitPendingLogs({ root: mine }), "commit_failed", "it is still held when nothing else waits")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  const reply = await callTool({ deskRoot: mine, name: "desk_ready", input: {} })
  const [notice] = JSON.parse(reply.content[0].text).desk_log_conflicts
  assert.match(notice.reason, /origin\/main.*symbolic link.*regular file/u)
  assert.doesNotMatch(JSON.stringify(notice), /elsewhere\.md|restore|checkout/u)
  assertRoute(notice.route_around)
})

for (const diverged of [false, true]) test(`a draft in a log main has newer entries for stays out of the commit and holds up nothing, on a branch ${diverged ? "with its own commits" : "that is only behind"}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.appendFile(path.join(mine, LOG), "\nSomebody's draft\n")
  await log(mine, "My entry")
  await fs.mkdir(path.join(mine, "track/second"), { recursive: true })
  await fs.writeFile(path.join(mine, "track/second/task.md"), CARD)
  await task_update({ deskRoot: mine, input: { track: "track", slug: "second", log: "Second task entry" }, schedulePush: push })
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(main("track/second/log.md"), /Second task entry/u)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Their entry[\s\S]*Somebody's draft[\s\S]*My entry/u)
  assert.equal(git(mine, "diff", "--cached", "--name-only"), "")
  await theirs(LOG, (text) => text.replace("My entry", "My entry, redacted"))
  await log(mine, "My later entry")
  commitWaitingLogs(mine)
  commitWaitingLogs(mine)
  for (const text of ["Seed entry", "Their entry", "My entry, redacted", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
  assert.doesNotMatch(main(LOG), /draft|My entry\n/u)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Somebody's draft/u)
})

test("a log committed on the branch keeps each entry once, here and on main, and keeps this branch's own text", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await fs.appendFile(path.join(mine, LOG), "\nMy own paragraph\n")
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  git(mine, "commit", "-qam", "Save the log here")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  for (const text of ["Seed entry", "Entry A", "Their entry", "Entry B"]) assert.deepEqual([count(here, `\n${text}\n`), count(main(LOG), `\n${text}\n`)], [1, 1], text)
  assert.deepEqual([count(here, "My own paragraph"), count(main(LOG), "My own paragraph")], [1, 0])
})

test("text staged on the branch and committed there stays in the file", async () => {
  const { mine, theirs, main } = await fixture()
  await fs.appendFile(path.join(mine, LOG), "\nMy own paragraph\n")
  git(mine, "add", LOG)
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "stage_failed")
  git(mine, "commit", "-qm", "My paragraph")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My own paragraph/u)
  assert.equal(git(mine, "diff", "--cached"), "")
  assert.doesNotMatch(main(LOG), /My own paragraph/u)
  assert.match(main(LOG), /Their entry[\s\S]*Entry A/u)
})

test("each entry is published once, and then nothing waits, when main started the log with another header", async () => {
  const { mine, origin, theirs, main } = await fixture({ log: null })
  await log(mine, "Entry A")
  await fs.appendFile(path.join(mine, LOG), "\ndraft\n")
  await log(mine, "Entry B")
  await theirs(LOG, () => "# Notes\n\nStarted by hand\n")
  const before = Number(git(origin, "rev-list", "--count", "main"))
  assert.deepEqual([commitWaitingLogs(mine), waitingLogs(mine), commitWaitingLogs(mine)], ["committed", [], "empty"])
  assert.equal(Number(git(origin, "rev-list", "--count", "main")), before + 1)
  for (const text of ["Entry A", "Entry B"]) assert.equal(count(main(LOG), text), 1, text)
  assert.doesNotMatch(main(LOG), /draft/u)
})

test("a branch that shares no commit with main has its log read from the branch itself", async () => {
  const { mine } = await fixture()
  git(mine, "switch", "-q", "--orphan", "unrelated")
  git(mine, "commit", "-q", "--allow-empty", "-m", "Unrelated")
  assert.equal(logMadeFrom({ top: mine, file: LOG, onto: "refs/remotes/origin/main", spawnGit: spawnSync }), "HEAD")
})

test("a draft over the same lines main changed waits, and nothing is written over", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed entry, theirs"))
  await fs.writeFile(path.join(mine, LOG), (await fs.readFile(path.join(mine, LOG), "utf8")).replace("Seed entry", "Seed entry, draft"))
  await log(mine, "My entry")
  const before = main(LOG)
  assert.equal(commitWaitingLogs(mine), "commit_failed")
  assert.equal(main(LOG), before)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Seed entry, draft[\s\S]*My entry/u)
  assert.equal(git(mine, "diff", "--cached"), "")
})

test("nothing is published when Git can't read the log a draft is in", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.appendFile(path.join(mine, LOG), "\ndraft\n")
  await log(mine, "My entry")
  const before = main(LOG)
  for (const nth of [1, 2]) {
    let seen = 0
    // The last two filtered reads are the staged log and the joined one.
    const total = { reads: Infinity }
    const counting = (command, args, options) => {
      if (args.includes("cat-file") && args.includes("--filters")) seen += 1
      if (seen === total.reads && args.includes("--filters")) return { status: 1, stdout: "", stderr: "no" }
      return spawnSync(command, args, options)
    }
    total.reads = nth + 2
    assert.equal(commitWaitingLogs(mine, counting), "commit_failed")
    assert.equal(main(LOG), before)
  }
  assert.equal(commitWaitingLogs(mine), "committed")
})

test("text a save took in from main is not called somebody else's draft", async () => {
  const { mine, theirs } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.equal(holdsOtherText(mine, LOG, spawnSync), false)
  assert.equal(commitWaitingLogs(mine), "empty")
  await log(mine, "My later entry")
  const published = git(mine, "rev-parse", "origin/main").trim()
  const unread = (command, args, options) => (args.includes("ls-tree") && args.includes(published) ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.equal(commitWaitingLogs(mine, unread), "commit_failed", "Desk can't build on a version it can't read")
  assert.equal(commitWaitingLogs(mine), "committed")
})

async function waitingConflict({ mine = "My ruling", other = "Their ruling", second = false, queue = true } = {}) {
  const { origin, theirs, main, other: writer } = await fixture()
  const root = path.join(await fs.realpath(path.dirname(origin)), "desk")
  const next = "track/next/log.md"
  if (second) {
    await fs.mkdir(path.join(writer, "track/next"))
    await fs.writeFile(path.join(writer, "track/next/task.md"), CARD)
    await theirs(next, () => HEADER + entry(1, "Old text"))
  }
  git(path.dirname(origin), "clone", "-q", origin, root)
  git(root, "config", "user.email", "test@example.com")
  git(root, "config", "user.name", "Test")
  git(root, "switch", "-qc", "work")
  if (second) {
    await theirs(next, () => HEADER + entry(1, "Their second ruling"))
    await fs.writeFile(path.join(root, next), HEADER + entry(1, "My second ruling"))
    await task_update({ deskRoot: root, input: { track: "track", slug: "next", log: "Second update" }, schedulePush: push })
  }
  await theirs(LOG, (text) => text.replace("Seed entry", other))
  await fs.writeFile(path.join(root, LOG), HEADER + entry(1, mine))
  if (queue) assert.equal((await log(root, "My later entry")).commit, "queued")
  const env = { ...process.env, DESK: root, XDG_STATE_HOME: path.join(path.dirname(origin), "state") }
  const read = async (options = {}) => {
    const reply = await callTool({ deskRoot: root, name: "desk_ready", input: {}, env, ...options })
    assert.ok(!reply.isError, reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  return { root, main, read, env, theirs }
}

test("unstaging or editing a waiting log keeps the warning but removes unsafe recovery advice", async () => {
  const { root, env, read } = await waitingConflict()
  commitPendingLogs({ root, env })
  const live = path.join(root, LOG)
  await fs.appendFile(live, "Private new draft\n")
  const changed = (await read()).desk_log_conflicts
  git(root, "restore", "--staged", "--", LOG)
  const unstaged = (await read()).desk_log_conflicts
  for (const notices of [changed, unstaged]) {
    assert.equal(notices?.[0].path, LOG)
    assert.match(notices[0].reason, /compare|diff/iu)
    assert.doesNotMatch(JSON.stringify(notices), /restore|checkout|Private new draft|My ruling/u)
  }
  assert.match(await fs.readFile(live, "utf8"), /Private new draft/u)
})

test("a failed fetch after a recurring clash and a failed listing cannot erase unseen waiting conflicts", async () => {
  const { root, env, read } = await waitingConflict({ second: true })
  commitPendingLogs({ root, env })
  const paths = async () => (await read()).desk_log_conflicts?.map(item => item.path).sort()
  const expected = ["track/next/log.md", LOG]
  assert.deepEqual(await paths(), expected)
  let fetches = 0
  const refuse = (when) => (cmd, args, options) => when(args) ? { status: 1, stdout: "", stderr: "refused" } : spawnSync(cmd, args, options)
  commitPendingLogs({ root, env, spawnGit: refuse(args => args.includes("fetch") && ++fetches === 2) })
  assert.equal(fetches, 2)
  const afterFetch = await paths()
  commitPendingLogs({ root, env, spawnGit: refuse(args => args.includes("ls-tree") || args.includes("status")) })
  assert.deepEqual({ afterFetch, afterList: await paths() }, { afterFetch: expected, afterList: expected })
})

async function siblingSessions(t, root) {
  const bound = await mkTempDeskRoot()
  const registry = path.join(bound, "desks.md")
  await fs.writeFile(registry, `| desk | local path | repo |\n|---|---|---|\n| sibling | ${root} | sample/sibling |\n`)
  const sessionEnv = { ...process.env, DESK: bound, DESK_REGISTRY: registry }
  const open = async () => {
    const base = await mkTempDeskRoot()
    const session = createDeskSession({
      args: { person: null }, env: sessionEnv, deskStateDir: path.join(base, "state"), readinessStateHome: path.join(base, "readiness"),
      resolveInputs: async () => ({ root: { root: bound, source: "explicit-root" }, activation: { activationStatus: null,
        readinessPolicy: { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }, stateBranch: null } }),
      loadRuntime: async () => ({ runtimeServer: { callTool, createSearchEngine: () => ({ warm() {}, searchStatus: () => ({ state: "idle" }), async close() {} }) }, runtimeStatus: { state: "ready" } }),
    })
    t.after(() => session.dispose())
    await session.admission.refresh()
    return async (name, input) => JSON.parse((await session.callTool({ name, input })).content[0].text)
  }
  return { owner: await open(), other: await open(), bound, sessionEnv }
}

test("only the session that queued a sibling log gets a pointer back there on its next bound reply", async (t) => {
  const { root } = await waitingConflict({ queue: false })
  const { owner, other, bound, sessionEnv } = await siblingSessions(t, root)
  const queued = await owner("task_update", { desk: "sibling", track: "track", slug: "outcome", log: "New entry" })
  assert.equal(queued.commit, "queued", JSON.stringify(queued))
  await t.waitFor(() => assert.equal(readSyncStatus({ root, env: sessionEnv })?.log_conflicts?.length, 1), { timeout: 90_000, interval: 100 })
  assert.equal((await other("desk_ready")).desk_log_conflicts, undefined)
  const notice = (await owner("desk_ready")).desk_log_conflicts
  assert.match(notice?.[0].reason ?? "", /sibling/u)
  assert.doesNotMatch(JSON.stringify(notice), /Their ruling|My ruling|New entry|restore/u)
  assert.equal(readSyncStatus({ root: bound, env: sessionEnv })?.log_conflicts, undefined)
  git(root, "restore", "--staged", "--worktree", "--", LOG)
  assert.equal((await owner("desk_ready")).desk_log_conflicts, undefined)
})

test("a published sibling entry never attributes the next writer's conflict to the previous session", async (t) => {
  const { root, main, theirs } = await waitingConflict({ queue: false })
  git(root, "restore", "--", LOG)
  const { owner, other, sessionEnv } = await siblingSessions(t, root)
  const queue = (session, log) => session("task_update", { desk: "sibling", track: "track", slug: "outcome", log })
  assert.equal((await queue(owner, "First entry")).commit, "queued")
  const pending = { root, env: sessionEnv }
  await t.waitFor(() => assert.equal(logsMayBePending(pending), false), { timeout: 90_000, interval: 100 })
  assert.match(main(LOG), /First entry/u)
  // The first session need not have made any call between the two workers.
  await theirs(LOG, text => text.replace("Their ruling", "New ruling on main"))
  const file = path.join(root, LOG)
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Their ruling", "Later local ruling"))
  assert.equal((await queue(other, "Later entry")).commit, "queued")
  await t.waitFor(() => assert.equal(readSyncStatus(pending)?.log_conflicts?.length, 1), { timeout: 90_000, interval: 100 })
  assert.match((await other("desk_ready")).desk_log_conflicts[0].reason, /sibling/u)
  assert.equal((await owner("desk_ready")).desk_log_conflicts, undefined)
})

test("a nested sibling on a divergent branch retires the first writer even when HEAD stays put", async (t) => {
  const { mine, other: writer, main, theirs } = await fixture()
  const full = `inside/${LOG}`
  await fs.cp(path.join(writer, "track"), path.join(writer, "inside/track"), { recursive: true })
  await theirs(full, text => text)
  git(mine, "merge", "--ff-only", "origin/main")
  git(mine, "commit", "--allow-empty", "-qm", "Only on my branch")
  const head = git(mine, "rev-parse", "HEAD")
  const root = await fs.realpath(path.join(mine, "inside"))
  const { owner, other, sessionEnv: env } = await siblingSessions(t, root)
  // A linked checkout doesn't start a detached worker. Run its commit step explicitly.
  const queue = (session, log) => session("task_update", { desk: "sibling", track: "track", slug: "outcome", log })
  assert.equal((await queue(owner, "First nested entry")).commit, "queued")
  assert.equal(commitPendingLogs({ root, env }), "committed")
  assert.match(main(full), /First nested entry/u)
  assert.equal(git(mine, "rev-parse", "HEAD"), head)
  await theirs(full, text => text.replace("Seed entry", "Remote ruling"))
  const file = path.join(root, LOG)
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Seed entry", "Local ruling"))
  assert.equal((await queue(other, "Second nested entry")).commit, "queued")
  assert.equal(commitPendingLogs({ root, env }), "commit_failed")
  assert.equal(git(mine, "rev-parse", "HEAD"), head)
  assert.match((await other("desk_ready")).desk_log_conflicts[0].reason, /sibling/u)
  assert.equal((await owner("desk_ready")).desk_log_conflicts, undefined)
})

test("a clean branch commit before the worker runs still leaves its log unpublished on main", async (t) => {
  const { mine, theirs, main } = await fixture()
  const root = await fs.realpath(mine)
  const { owner, other, sessionEnv: env } = await siblingSessions(t, root)
  await theirs(LOG, text => text.replace("Seed entry", "Their ruling"))
  await fs.writeFile(path.join(root, LOG), HEADER + entry(1, "My ruling"))
  const queued = await owner("task_update", { desk: "sibling", track: "track", slug: "outcome", log: "Local entry" })
  assert.equal(queued.commit, "queued")
  git(root, "commit", "-qam", "Saved only on this branch")
  assert.equal(commitPendingLogs({ root, env }), "commit_failed")
  clean(root)
  assert.deepEqual(waitingLogs(root), [LOG])
  assert.doesNotMatch(main(LOG), /Local entry|My ruling/u)
  const read = async () => JSON.parse((await callTool({ deskRoot: root, name: "desk_ready", input: {}, env })).content[0].text)
  const here = (await read()).desk_log_conflicts
  const pointer = (await owner("desk_ready")).desk_log_conflicts
  assert.match(here?.[0].reason ?? "", /Their ruling.*My ruling/su)
  assertRoute(here[0].route_around)
  assert.doesNotMatch(JSON.stringify(here), /restore|checkout/u)
  assert.match(pointer?.[0].reason ?? "", /sibling/u)
  assert.doesNotMatch(JSON.stringify(pointer), /Their ruling|My ruling|Local entry/u)
  assert.equal((await other("desk_ready")).desk_log_conflicts, undefined)
  const refuse = (cmd, args, options) => args.includes("fetch") ? { status: 1, stdout: "", stderr: "offline" } : spawnSync(cmd, args, options)
  assert.equal(commitPendingLogs({ root, env, spawnGit: refuse }), "commit_failed")
  assert.equal((await read()).desk_log_conflicts?.length, 1)
  assert.match((await owner("desk_ready")).desk_log_conflicts?.[0].reason ?? "", /sibling/u)
  await fs.appendFile(path.join(root, LOG), "\nLater local text\n")
  git(root, "commit", "-qam", "More work on this branch")
  clean(root)
  const stale = (await read()).desk_log_conflicts
  assert.equal(stale?.[0].status, "unknown")
  assert.doesNotMatch(JSON.stringify(stale), /Later local text|restore|checkout/u)
  assert.match((await owner("desk_ready")).desk_log_conflicts?.[0].reason ?? "", /sibling/u)
})

test("the next Desk reply explains a waiting log conflict without publishing it or reporting other logs as failed", async () => {
  const { root, main, read, env } = await waitingConflict()
  const next = "track/second/log.md"
  await fs.mkdir(path.join(root, "track/second"))
  await fs.writeFile(path.join(root, "track/second/task.md"), CARD)
  await task_update({ deskRoot: root, input: { track: "track", slug: "second", log: "Another entry" }, schedulePush: push })
  const before = await fs.readFile(path.join(root, LOG), "utf8")
  await runPushWorker({ root, env, quietMs: 0, debounceMs: 0 })
  assert.match(main(LOG), /Their ruling/u)
  assert.doesNotMatch(main(LOG), /My ruling|My later entry/u)
  assert.equal(git(root, "diff", "--cached", "--", LOG), "")
  assert.equal(await fs.readFile(path.join(root, LOG), "utf8"), before)
  assert.equal(count(main(next), "Another entry"), 1)
  const reply = await read()
  assert.equal(reply.desk_log_conflicts?.length, 1, JSON.stringify(reply))
  const [conflict] = reply.desk_log_conflicts
  assert.equal(conflict.path, LOG)
  assert.match(conflict.reason, /Their ruling.*My ruling/su)
  assert.doesNotMatch(conflict.reason, /second|Another entry/u)
  assertRoute(conflict.route_around)
  assert.equal(spawnSync("git", conflict.route_around.steps[0].argv.slice(1)).status, 1)
  assert.match(conflict.route_around.steps[1].step, /Copy .*restore .*merge origin\/main/u)
  const status = await read({ name: "desk_status" })
  assert.deepEqual(compactStatus(status).desk_log_conflicts, reply.desk_log_conflicts)
  assert.doesNotMatch(JSON.stringify(readSyncStatus({ root, env })), /Their ruling|My ruling|My later entry/u)
  assert.equal((await read({ person: "someone-else" })).desk_log_conflicts, undefined)
  assert.equal((await read({ env: { ...env, DESK_HOSTED: "1" } })).desk_log_conflicts, undefined)
  assert.equal((await read({ env: { ...env, DESK_READ_ONLY_CHILD: "1" } })).desk_log_conflicts, undefined)
  assert.equal((await read({ deskRoot: await mkTempDeskRoot() })).desk_log_conflicts, undefined)
  git(root, "restore", "--staged", "--worktree", "--", LOG)
  assert.equal((await read()).desk_log_conflicts, undefined)
  await runPushWorker({ root, env, quietMs: 0, debounceMs: 0 })
  assert.equal(readSyncStatus({ root, env }).log_conflicts, undefined)
})

test("once a writer resolves the overlap, the worker publishes only its entry and the warning ends", async () => {
  const { root, env, read, main } = await waitingConflict()
  assert.equal(commitPendingLogs({ root, env }), "commit_failed")
  assert.equal((await read()).desk_log_conflicts.length, 1)
  const file = path.join(root, LOG)
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("My ruling", "Seed entry") + "\nPrivate addition\n")
  assert.equal(commitPendingLogs({ root, env }), "committed")
  assert.equal(count(main(LOG), "My later entry"), 1)
  assert.match(main(LOG), /Their ruling/u)
  assert.doesNotMatch(main(LOG), /Private addition/u)
  assert.match(await fs.readFile(file, "utf8"), /Private addition/u)
  assert.equal((await read()).desk_log_conflicts, undefined)
})

test("a later reply quotes only the conflict, with credentials removed from both sides", async () => {
  const { root, env, read } = await waitingConflict({ mine: "I chose café, token=local-example", other: "They chose tea, password=remote-example" })
  await runPushWorker({ root, env, quietMs: 0, debounceMs: 0 })
  const { desk_log_conflicts: conflicts } = await read()
  assert.match(conflicts[0].reason, /They chose tea.*I chose café/su)
  assert.doesNotMatch(JSON.stringify(conflicts), /local-example|remote-example|My later entry/u)
  assert.doesNotMatch(JSON.stringify(readSyncStatus({ root, env })), /café|chose tea|local-example|remote-example/u)
})

test("startup shows a conflict it finds itself, including the two versions and how to continue", async () => {
  const { root, env } = await waitingConflict()
  await fs.mkdir(path.join(root, "_meta"), { recursive: true })
  await fs.mkdir(path.join(root, "_archive"), { recursive: true })
  const boot = await bootOnce({
    env, cwd: root, homeDir: root, gh: async () => ({ code: 0, stdout: "", stderr: "" }),
    jq: async () => ({ code: 0, stdout: "jq-1.7\n", stderr: "" }), migrationsFn: async () => [],
    cardGuardFn: () => ({ state: "skipped" }), backgroundFetchFn: () => {}, staleDeskFn: () => null,
    otherSessionsFn: () => null, pluginUpdateFn: () => null, releaseAlertFn: () => null,
  })
  assert.equal(boot.desk_log_conflicts?.length, 1)
  assert.match(formatBootText(boot), /track\/outcome\/log\.md.*Their ruling.*My ruling.*git .*diff .*restore .*merge origin\/main/su)
})

test("a long ruled line isn't mistaken for a merge mark", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => `${text}\nTheir table\n${"=".repeat(64)}\nTheir row\n`)
  await updateTrack(mine, { body_append: "My note." })
  assert.match(main(TRACK), /Their table\n={64}\nTheir row\n+My note\./u)
})

test("a branch with no commit yet can save a track", async () => {
  const { mine, main } = await fixture()
  git(mine, "switch", "-q", "--orphan", "fresh")
  const answer = await saveFile(mine, { "fresh/track.md": TABLE })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main("fresh/track.md"), TABLE)
})

test("a renamed task takes along a log only main has", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  const answer = await moveTaskWith(task_update, { deskRoot: mine, input: { track: "track", slug: "outcome", to_slug: "result" }, schedulePush: push })
  assert.equal(answer.commit, undefined, JSON.stringify(answer))
  assert.match(main("track/result/log.md"), /Their entry/u)
  assert.match(await fs.readFile(path.join(mine, "track/result/log.md"), "utf8"), /Their entry/u)
})

for (const [what, theirs_] of [["added", (text) => `${text}\n## Theirs\n\nTheir ruling\n`], ["removed", (text) => text.replace("First note.\n", "")]]) {
  test(`what another session ${what} survives git restore followed by a tool's save`, async () => {
    const { mine, theirs, main } = await fixture({ diverged: true })
    await theirs(TRACK, theirs_)
    await updateTrack(mine, { body_append: "My note." })
    git(mine, "restore", "--", TRACK)
    await saveFile(mine, { [TRACK]: TABLE.replace("(a/task.md) | processing", "(a/task.md) | done") })
    assert.match(main(TRACK), /\| done \|[\s\S]*My note\./u)
    assert.equal(main(TRACK).includes("Their ruling"), what === "added")
    assert.equal(main(TRACK).includes("First note."), what === "added")
  })

  test(`what another session ${what} is shown when a file put back is edited by hand`, async () => {
    const { mine, theirs, main } = await fixture({ diverged: true })
    await theirs(TRACK, theirs_)
    await updateTrack(mine, { frontmatter: { status: "paused" } })
    git(mine, "restore", "--", TRACK)
    await fs.appendFile(path.join(mine, TRACK), "\nBy hand\n")
    const before = main(TRACK)
    const answer = await desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "By hand" }, schedulePush: push })
    assert.match(answer.commit.reason, /can't tell whether you took that out/u)
    assert.equal(main(TRACK), before)
  })
}

test("this session's own published words survive git restore", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await updateTrack(mine, { body_append: "My note." })
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  git(mine, "restore", "--", ".")
  await updateTrack(mine, { body_append: "My later note." })
  await log(mine, "My later entry")
  commitWaitingLogs(mine)
  assert.match(main(TRACK), /My note\.[\s\S]*My later note\./u)
  assert.match(main(LOG), /My entry[\s\S]*My later entry/u)
})

test("words taken out on purpose on a branch that stays behind come off main", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(TRACK, (text) => `${text}\n## Theirs\n\nWrong ruling\n`)
  await updateTrack(mine, { frontmatter: { status: "paused" } })
  await log(mine, "The token is\nsample\nfor staging")
  commitWaitingLogs(mine)
  const now = (file) => fs.readFile(path.join(mine, file), "utf8")
  await saveFile(mine, { [TRACK]: (await now(TRACK)).replace("\n## Theirs\n\nWrong ruling\n", ""), [LOG]: (await now(LOG)).replace("The token is\nsample\nfor staging", "Redacted") })
  assert.doesNotMatch(main(TRACK), /Wrong ruling/u)
  assert.doesNotMatch(main(LOG), /sample/u)
  assert.equal(count(main(LOG), "Redacted"), 1)
})

for (const [who, theirs_, mine_] of [["main", "", "First note, longer.\n"], ["this session", "First note, theirs.\n", ""]]) test(`a line ${who} removed and the other side edited is shown`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("First note.\n", theirs_))
  const before = main(TRACK)
  const answer = await saveFile(mine, { [TRACK]: TABLE.replace("First note.\n", mine_) })
  assert.equal(answer.status, "commit_failed")
  assert.equal(main(TRACK), before)
})

test("a renamed track never puts one task's log in another's folder", async () => {
  const { mine, theirs, other, main } = await fixture()
  await fs.mkdir(path.join(other, "track/added"))
  await fs.writeFile(path.join(other, "track/added/task.md"), CARD.replaceAll("Outcome", "Added"))
  await theirs("track/added/log.md", () => "# Log: track/added\n" + entry(3, "Added's entry"))
  await renameTrackWith(track_update, { deskRoot: mine, input: { slug: "track", rename_to: "garden" }, schedulePush: push })
  assert.match(main("track/added/log.md"), /Added's entry/u)
})

test("a log only main has isn't put in an unrelated new task", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  git(mine, "rm", "-rq", "track/outcome")
  await fs.mkdir(path.join(mine, "track/other"))
  await fs.writeFile(path.join(mine, "track/other/task.md"), "# Something else\n\nNothing in common with it.\n")
  await desk_save({ deskRoot: mine, input: { paths: ["track/outcome", "track/other"], message: "Swap" }, schedulePush: push })
  assert.match(main(LOG), /Their entry/u)
})

test("a move saved with only the new card named says what main has, each time", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  git(mine, "mv", "track/outcome", "track/result")
  for (const _ of [1, 2]) {
    const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome", "track/result/task.md"], message: "Move" }, schedulePush: push })
    assert.match(answer.commit.reason, /newer track\/outcome\/log\.md that Desk can't join/u)
  }
  assert.match(main(LOG), /Their entry/u)
})

test("a very long table is joined", async () => {
  const { mine, theirs, main } = await fixture()
  const big = `${TABLE}\n${"| a | b |\n".repeat(30_000)}`
  await theirs(TRACK, () => big)
  git(mine, "fetch", "-q")
  git(mine, "merge", "-q", "--ff-only", "origin/main")
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const answer = await saveFile(mine, { [TRACK]: `${big}\nMine\n` })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.ok(main(TRACK).includes("Their ruling.") && main(TRACK).endsWith("\nMine\n"))
})

test("a log stashed away and started again doesn't replace the one on main", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true, log: null })
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My second entry")
  commitWaitingLogs(mine)
  git(mine, "stash", "-q", "-u")
  await log(mine, "My third entry")
  commitWaitingLogs(mine)
  for (const text of ["My entry", "Their entry", "My second entry", "My third entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("a file put back and edited by hand is shown even after this process rewrote it", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  for (const note of ["My note.", "My later note."]) await updateTrack(mine, { body_append: note })
  git(mine, "restore", "--", TRACK)
  await fs.appendFile(path.join(mine, TRACK), "\nBy hand\n")
  const before = main(TRACK)
  const answer = await desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "By hand" }, schedulePush: push })
  assert.equal(answer.status, "commit_failed")
  assert.equal(main(TRACK), before)
})

test("a save tried again after the file couldn't be written keeps both texts", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  let staged = false
  const failing = (command, args, options) => {
    if (args.includes("--index-info")) staged = true
    return staged && args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, failing), "commit_failed")
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Their entry", "My entry", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("an older version brought back by git stash pop keeps what came after it", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await log(mine, "My entry")
  commitWaitingLogs(mine)
  git(mine, "stash", "-q")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My second entry")
  commitWaitingLogs(mine)
  git(mine, "restore", "--", LOG)
  git(mine, "stash", "pop", "-q")
  await log(mine, "My third entry")
  commitWaitingLogs(mine)
  for (const text of ["My entry", "Their entry", "My second entry", "My third entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("the answer for a track both sessions created leads to a saved track", async () => {
  const { mine, other, main } = await fixture()
  const second = behind(other, mine)
  const create = (deskRoot, whose) => track_create({ deskRoot, input: { slug: "garden", title: `${whose} garden`, scope: `${whose} beds; not others`, body: `# ${whose}\n` }, schedulePush: push })
  await create(second, "Their")
  const answer = await create(mine, "My")
  const [, take] = /run git (.+?), and make/u.exec(answer.commit.route_around.steps[1].step)
  assert.equal(spawnSync("git", take.split(" "), { encoding: "utf8" }).status, 0, take)
  const again = await track_update({ deskRoot: mine, input: { slug: "garden", frontmatter: { title: "One garden" }, body_append: "My plan." }, schedulePush: push })
  assert.equal(again.commit, undefined, JSON.stringify(again))
  assert.match(main("garden/track.md"), /title: One garden[\s\S]*# Their[\s\S]*My plan\./u)
})

test("a track stashed away with its folder and created again doesn't replace the one on main", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const create = (body) => track_create({ deskRoot: mine, input: { slug: "garden", title: "Garden", scope: "beds; not sheds", body }, schedulePush: push })
  await create("# First plan\n")
  await theirs("garden/track.md", (text) => `${text}\nTheir ruling.\n`)
  git(mine, "stash", "-q", "-u")
  const answer = await create("# Second plan\n")
  assert.equal(answer.commit.status, "failed")
  assert.match(main("garden/track.md"), /First plan[\s\S]*Their ruling\./u)
})

test("track_update on an older published version put back still publishes", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await updateTrack(mine, { body_append: "Note one." })
  const older = await fs.readFile(path.join(mine, TRACK), "utf8")
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  await updateTrack(mine, { body_append: "Note two." })
  await fs.writeFile(path.join(mine, TRACK), older)
  await updateTrack(mine, { body_append: "Note three." })
  for (const text of ["Their ruling.", "Note one.", "Note two.", "Note three."]) assert.equal(count(main(TRACK), text), 1, text)
})

test("a file put back and edited by hand after an offline save is shown", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  await updateTrack(mine, { body_append: "Note one." })
  const offline = (command, args, options) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "no network" } : spawnSync(command, args, options))
  const unsaved = await track_update({ deskRoot: mine, input: { slug: "track", body_append: "Note two." }, schedulePush: push, spawnGit: offline })
  assert.equal(unsaved.commit.status, "failed", JSON.stringify(unsaved))
  git(mine, "restore", "--source=HEAD", "--staged", "--worktree", "--", TRACK)
  await fs.appendFile(path.join(mine, TRACK), "\nBy hand\n")
  const before = main(TRACK)
  const answer = await desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "By hand" }, schedulePush: push })
  assert.equal(answer.status, "commit_failed")
  assert.equal(main(TRACK), before)
})

const ROW = "| [b](b/task.md) | processing |\n"
const C = "| [c](c/task.md) | drafting |\n"
const D = "| [d](d/task.md) | drafting |\n"
for (const [what, theirs_, mine_, joined] of [
  ["a row both sessions added is kept once, with this session's next one", ROW + C, ROW + C + D, ROW + C + D],
  ["a row both sessions added is kept once, with main's next one", ROW + C + D, ROW + C, ROW + C + D],
  ["a row removed here stays removed beside one main added", ROW + C, "", C],
]) test(what, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace(ROW, theirs_))
  const answer = await saveFile(mine, { [TRACK]: TABLE.replace(ROW, mine_) })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(TRACK), TABLE.replace(ROW, joined))
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), main(TRACK))
})

test("a track without an updated stamp takes the later of the two sessions' stamps", async () => {
  const bare = TABLE.replace(/^updated:.*\n/mu, "")
  const stamped = (at) => bare.replace("scope:", `updated: 2026-01-0${at}T00:00:00Z\nscope:`)
  const { mine, theirs, main } = await fixture({ track: bare })
  await theirs(TRACK, () => stamped(3).replace("First note.", "Their note."))
  await saveFile(mine, { [TRACK]: stamped(2).replace("Why it exists.", "My reason.") })
  assert.equal(main(TRACK), stamped(3).replace("First note.", "Their note.").replace("Why it exists.", "My reason."))
})

for (const [what, start] of [["", HEADER], [" that opens with a rule", "---\nNot a header\n"]]) test(`edits to two earlier entries of a log${what} are both kept`, async () => {
  const log_ = start + entry(1, "First") + entry(2, "Second") + entry(3, "Third")
  const { mine, theirs, main } = await fixture({ log: log_ })
  await theirs(LOG, (text) => text.replace("First", "First, theirs"))
  await saveFile(mine, { [LOG]: log_.replace("Third", "Third, mine") })
  assert.equal(main(LOG), log_.replace("First", "First, theirs").replace("Third", "Third, mine"))
})

test("a file main emptied stays empty when its folder is saved from here", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, () => "")
  await fs.writeFile(path.join(mine, "track/outcome/task.md"), `${CARD}\nMine\n`)
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome"], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(LOG), "")
  assert.match(main("track/outcome/task.md"), /Mine/u)
})

test("words added under an entry main edited are kept with that edit", async () => {
  const { mine, theirs, main } = await fixture({ log: `${HEADER}${entry(1, "Seed entry")}\nMiddle\n\nEnd\n` })
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed entry, theirs"))
  await fs.appendFile(path.join(mine, LOG), "More words\n")
  await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.match(main(LOG), /Seed entry, theirs[\s\S]*End\nMore words\n/u)
})

test("words main already has under an entry are not written twice", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => `${text}More words\n${entry(2, "Their entry")}`)
  await fs.appendFile(path.join(mine, LOG), `More words\n${entry(3, "My entry")}`)
  await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.equal(main(LOG), `${HEADER}${entry(1, "Seed entry")}More words\n${entry(2, "Their entry")}${entry(3, "My entry")}`)
})

test("a new track that holds everything main's new one says is published", async () => {
  const { mine, theirs, other, main } = await fixture()
  await fs.mkdir(path.join(other, "fresh"))
  await theirs("fresh/track.md", () => TABLE)
  const answer = await saveFile(mine, { "fresh/track.md": `${TABLE}\nMine\n` })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main("fresh/track.md"), `${TABLE}\nMine\n`)
})

test("a renamed track both sessions edited in one place shows both, cut short, with commands that work in a folder with a space", async () => {
  const { mine, theirs, main } = await fixture({ folder: "my desk" })
  const long = `Their ruling. ${"Because. ".repeat(60)}`.trim()
  await theirs(TRACK, (text) => text.replace("Why it exists.", long))
  const before = main(TRACK)
  git(mine, "mv", "track", "garden")
  await fs.writeFile(path.join(mine, "garden/track.md"), TABLE.replace("Why it exists.", "My ruling."))
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track", "garden"], message: "Rename" }, schedulePush: push })
  assert.equal(answer.status, "commit_failed")
  assert.match(answer.commit.reason, /There it says "Their ruling\. [^"]{300,390}\.\.\."; here it says "My ruling\."/u)
  assert.match(answer.commit.reason, /Read that version with git -C (['"])[^'"]*my desk\1 show /u)
  assert.equal(main(TRACK), before)
})

// Puts one function in Node's `fs` in place of the real one while `run` runs.
async function withFs(replace, run) {
  const real = Object.fromEntries(Object.keys(replace).map((name) => [name, nodeFs[name]]))
  Object.assign(nodeFs, replace)
  syncBuiltinESMExports()
  try {
    return await run(real)
  } finally {
    Object.assign(nodeFs, real)
    syncBuiltinESMExports()
  }
}
const refuse = (message) => () => {
  throw new Error(message)
}

for (const [what, replace] of [
  ["has no hard links", () => ({ linkSync: refuse("not supported") })],
  ["is not the one Git's folder is on", (real) => ({ statSync: (at, ...rest) => (String(at).endsWith("outcome") ? { ...real(at, ...rest), dev: -1 } : real(at, ...rest)) })],
]) test(`both texts are saved when the desk's disk ${what}`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  assert.equal(await withFs(replace(nodeFs.statSync), () => commitWaitingLogs(mine)), "committed")
  assert.match(main(LOG), /Their entry[\s\S]*My entry/u)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), main(LOG))
  assert.deepEqual((await fs.readdir(path.join(mine, "track/outcome"))).sort(), ["log.md", "task.md"])
})

test("a full disk publishes nothing, changes nothing here and is named as the reason", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const before = main(TRACK)
  const full = refuse("ENOSPC: no space left on device")
  const answer = await withFs({ linkSync: full, copyFileSync: full }, () => saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }))
  assert.match(answer.commit.reason, /track\/track\.md does not have the text from the default branch: ENOSPC/u)
  assert.equal(main(TRACK), before)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), `${TABLE}\nMine\n`)
})

test("a file deleted while Desk joins it stays deleted, and nothing is published", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const before = main(TRACK)
  const racing = (command, args, options) => {
    if (args.includes("merge-file")) nodeFs.rmSync(path.join(mine, TRACK))
    return spawnSync(command, args, options)
  }
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: racing })
  assert.match(answer.commit.reason, /track\/track\.md changed while Desk was saving it/u)
  assert.equal(main(TRACK), before)
  assert.equal(nodeFs.existsSync(path.join(mine, TRACK)), false)
})

test("Git not listing this checkout's files publishes nothing", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const before = main(TRACK)
  const failing = (command, args, options) => (args.includes("ls-tree") && args.includes("HEAD") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: failing })
  assert.match(answer.commit.reason, /git ls-tree gave no list/u)
  assert.equal(main(TRACK), before)
})

for (const [what, race, reason] of [
  ["is started here meanwhile", (args, file) => {
    if (args.includes("ls-tree") && args.includes("HEAD")) nodeFs.writeFileSync(file, "Started here\n")
  }, /track\/outcome\/log\.md changed while Desk was saving it/u],
  ["can't be read", (args) => (args.includes("--filters") ? { status: 1, stdout: "", stderr: "bad object" } : undefined), /track\/outcome\/log\.md does not have the text from the default branch: bad object/u],
]) test(`a log only main has that ${what} is left alone, and nothing is published or staged for it`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await fs.writeFile(path.join(mine, "track/outcome/task.md"), `${CARD}\nMine\n`)
  const file = path.join(mine, LOG)
  const spawnGit = (command, args, options) => race(args, file) ?? spawnSync(command, args, options)
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome"], message: "Save" }, schedulePush: push, spawnGit })
  assert.match(answer.commit.reason, reason)
  assert.doesNotMatch(main("track/outcome/task.md"), /Mine/u)
  assert.equal(git(mine, "ls-files", "--", LOG), "")
  assert.equal(await fs.readFile(file, "utf8").catch(() => null), what.startsWith("is started") ? "Started here\n" : null)
})

test("a tool's write goes on when Git can't be started", async () => {
  const { mine } = await fixture()
  const missing = () => ({ error: new Error("spawn git ENOENT"), status: null, stdout: null, stderr: null })
  assert.equal(beforeWrite(path.join(mine, TRACK), { spawnGit: missing }), false)
})
