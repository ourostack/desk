import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import nodeFs, { appendFileSync, chmodSync, promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { adoptOlderEntries, holdsOtherText, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { clearLogsPending, logsMayBePending, markLogsPending } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { beforeWrite, textMadeFrom } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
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

test("two sessions that each start a log with desk_save share one header", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  const answer = await saveFile(mine, { [LOG]: HEADER + entry(2, "Mine") })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(LOG), `${HEADER}${entry(1, "Their entry")}${entry(2, "Mine")}`)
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

test("a refused push leaves this session's entry here, and the next save publishes both sessions' entries once", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  const refusing = (command, args, options) => (args.includes("push") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine, refusing), "commit_failed")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  assert.equal(git(mine, "diff", "--cached"), "")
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
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.deepEqual(waitingLogs(mine), [LOG], "it still waits")
  assert.match(main("track/second/log.md"), /Second task entry/u)
  assert.equal(main(LOG), "elsewhere.md")
  assert.equal(commitWaitingLogs(mine), "stage_failed", "nothing else waits")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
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
  assert.equal(textMadeFrom({ top: mine, file: LOG, onto: "refs/remotes/origin/main", spawnGit: spawnSync }), "HEAD")
})

test("a draft over the same lines main changed is left as it is, and Desk's entry still goes out once", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed entry, theirs"))
  await fs.writeFile(path.join(mine, LOG), (await fs.readFile(path.join(mine, LOG), "utf8")).replace("Seed entry", "Seed entry, draft"))
  await log(mine, "My entry")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  assert.deepEqual([commitWaitingLogs(mine), commitWaitingLogs(mine)], ["committed", "empty"])
  assert.match(main(LOG), /Seed entry, theirs[\s\S]*My entry/u)
  assert.doesNotMatch(main(LOG), /draft/u)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), here)
  assert.equal(git(mine, "diff", "--cached"), "")
})

test("an entry committed on the branch before Desk published it goes out, and so do the ones after it", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await log(mine, "Entry A")
  commitWaitingLogs(mine)
  await log(mine, "Entry B")
  git(mine, "commit", "-qam", "My own save")
  await log(mine, "Entry C")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Seed entry", "Entry A", "Entry B", "Entry C"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
  assert.deepEqual(waitingLogs(mine), [])
})

test("a log main doesn't have goes out whole, and waits while its new folder is only staged", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const moved = "track/result/log.md"
  const write = (text) => task_update({ deskRoot: mine, input: { track: "track", slug: "result", log: text }, schedulePush: push })
  git(mine, "mv", "track/outcome", "track/result")
  await write("Entry A")
  const unread = (command, args, options) => (args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.deepEqual([commitWaitingLogs(mine), commitWaitingLogs(mine, unread)], ["stage_failed", "stage_failed"])
  git(mine, "commit", "-qm", "Rename")
  assert.equal(commitWaitingLogs(mine), "committed")
  await theirs(moved, (text) => text + entry(4, "Their entry"))
  await write("Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Append-only.", "Seed entry", "Entry A", "Their entry", "Entry B"]) assert.equal(count(main(moved), `\n${text}\n`), 1, text)
})

test("where Git checks files out with carriage returns, a draft holds up nothing and main keeps its line endings", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  git(mine, "config", "core.autocrlf", "true")
  await fs.rm(path.join(mine, LOG))
  git(mine, "checkout", "--", LOG)
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.appendFile(path.join(mine, LOG), "\r\ndraft\r\n")
  for (const text of ["Entry A", "Entry B"]) {
    await log(mine, text)
    assert.equal(commitWaitingLogs(mine), "committed")
    assert.equal(count(main(LOG), `\n${text}\n`), 1)
  }
  assert.doesNotMatch(main(LOG), /draft|\r/u)
  // Desk's newest lines get their carriage returns when the file is next written.
  const here = (await fs.readFile(path.join(mine, LOG), "utf8")).replaceAll("\r\n", "\n")
  for (const text of ["Seed entry", "Their entry", "draft", "Entry A", "Entry B"]) assert.equal(count(here, `\n${text}\n`), 1, text)
})

for (const at of ["fetch", "push"]) test(`two workers at once lose nothing when the second runs during the first's ${at}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  let ran = false
  const second = (command, args, options) => {
    if (!ran && args.includes(at)) {
      ran = true
      assert.equal(commitWaitingLogs(mine), "committed")
    }
    return spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, second), "committed")
  for (const text of ["Seed entry", "Their entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("a log in conflict on the branch waits until the conflict is settled", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text.replace("Seed entry", "Theirs"))
  await fs.writeFile(path.join(mine, LOG), HEADER + entry(1, "Mine"))
  git(mine, "commit", "-qam", "Mine")
  git(mine, "fetch", "-q")
  spawnSync("git", ["-C", mine, "merge", "-q", "origin/main"])
  await log(mine, "My entry")
  const before = main(LOG)
  assert.equal(commitWaitingLogs(mine), "stage_failed")
  assert.equal(main(LOG), before)
  git(mine, "add", LOG)
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.equal(count(main(LOG), "\nMy entry\n"), 1)
  assert.doesNotMatch(main(LOG), /Mine|<<<|>>>/u)
})

for (const [how, publish] of [
  ["desk_save", async ({ mine }) => {
    assert.equal((await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })).status, "committed")
  }],
  ["a merge of the branch", async ({ mine, other }) => {
    git(mine, "commit", "-qam", "Own entry")
    git(other, "merge", "-q", "mine")
    git(other, "push", "-q", "origin", "main")
  }],
]) test(`text main corrected after ${how} published it doesn't come back`, async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  await log(mine, "My secret")
  await publish(fixed)
  assert.match(main(LOG), /My secret/u)
  await theirs(LOG, (text) => text.replace("My secret", "Redacted"))
  git(mine, "fetch", "-q")
  assert.equal(commitWaitingLogs(mine), "empty")
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.doesNotMatch(main(LOG), /My secret/u)
  assert.match(main(LOG), /Redacted[\s\S]*My later entry/u)
})

test("a publication that may still land is not made a second time by the same worker", async () => {
  const { mine } = await fixture({ diverged: true })
  await log(mine, "My entry")
  let built = 0
  const cutOff = (command, args, options) => {
    if (args.includes("commit-tree")) built += 1
    return args.includes("push") ? { status: null, signal: "SIGTERM", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" } : spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, cutOff), "commit_failed")
  assert.equal(built, 1)
})

test("an entry logged with publication deferred stays on its branch", async () => {
  const { mine, main } = await fixture({ diverged: true })
  const answer = await task_update({ deskRoot: mine, input: { track: "track", slug: "outcome", log: "Deferred entry" }, schedulePush: push, env: { ...process.env, DESK_PUBLICATION: "deferred" } })
  assert.equal(answer.commit, "committed")
  assert.equal(commitWaitingLogs(mine), "empty")
  assert.doesNotMatch(main(LOG), /Deferred entry/u)
  assert.match(git(mine, "show", `HEAD:${LOG}`), /Deferred entry/u)
})

test("the same words logged twice in one minute are there twice, not three times", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const same = async () => {
    beforeWrite(path.join(mine, LOG), {})
    recordLogEntry(mine, LOG, [entry(3, "Done")])
    appendFileSync(path.join(mine, LOG), entry(3, "Done"))
    return commitWaitingLogs(mine)
  }
  assert.equal(await same(), "committed")
  await theirs(LOG, (text) => text + entry(4, "Their entry"))
  assert.equal(await same(), "committed")
  await log(mine, "Another entry")
  commitWaitingLogs(mine)
  for (const text of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) assert.equal(count(text, "\nDone\n"), 2)
})

test("an entry main already has isn't added again after a draft that comes before it", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed, theirs"))
  const file = path.join(mine, LOG)
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Seed entry", "Seed, mine"))
  await log(mine, "First")
  assert.equal(commitWaitingLogs(mine), "committed")
  appendFileSync(file, entry(5, "Dated draft"))
  await log(mine, "Second")
  assert.equal(commitWaitingLogs(mine), "committed")
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Seed, mine", "Seed entry"))
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of ["First", "Second", "Dated draft"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("desk_save keeps and publishes what this branch committed before", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await log(mine, "My entry")
  await fs.writeFile(path.join(mine, TRACK), TABLE.replace("First note.", "My committed note."))
  git(mine, "commit", "-qam", "Own text")
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  await log(mine, "My later entry")
  appendFileSync(path.join(mine, TRACK), "\nMy later note.\n")
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG, TRACK], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) assert.match(text, /My entry[\s\S]*My later entry/u)
  for (const text of [main(TRACK), await fs.readFile(path.join(mine, TRACK), "utf8")]) assert.match(text, /Their ruling\.[\s\S]*My committed note\.[\s\S]*My later note\./u)
})

test("a log that has to wait keeps its mark when another one goes out", async () => {
  const { other } = await fixture()
  const second = path.join(other, "track/second")
  await fs.mkdir(second)
  await fs.writeFile(path.join(second, "task.md"), CARD)
  git(other, "add", ".")
  git(other, "commit", "-qm", "Second")
  git(other, "checkout", "-qb", "side")
  await fs.writeFile(path.join(other, LOG), "Side\n")
  git(other, "commit", "-qam", "Side")
  git(other, "checkout", "-q", "main")
  await fs.writeFile(path.join(other, LOG), "Main\n")
  git(other, "commit", "-qam", "Main")
  await log(other, "Goes out").catch(() => {})
  commitWaitingLogs(other)
  spawnSync("git", ["-C", other, "merge", "-q", "side"])
  await log(other, "Has to wait")
  const at = { root: other, env: process.env }
  markLogsPending(at)
  await syncWorkspace({ ...at, scheduleDelivery: () => "skipped" })
  assert.deepEqual([waitingLogs(other), logsMayBePending(at)], [[LOG], true])
  clearLogsPending(at)
})

test("a Git that fails partway loses nothing and publishes nothing twice", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  const before = main(LOG)
  let fetched = false
  // The logs on the commit just fetched, first all of them and then the one being built.
  for (const skipped of [0, 1]) {
    let seen = 0
    fetched = false
    const failing = (command, args, options) => {
      if (args.includes("fetch")) fetched = true
      return fetched && args.includes("ls-tree") && !args.includes("-r") && seen++ === skipped ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
    }
    assert.equal(commitWaitingLogs(mine, failing), skipped === 0 ? "commit_failed" : "stage_failed")
    assert.equal(main(LOG), before)
  }
  fetched = false
  const storing = (command, args, options) => (args.includes("hash-object") && args.includes("-w") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.equal(commitWaitingLogs(mine, storing), "stage_failed")
  assert.equal(main(LOG), before)
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Their entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

for (const diverged of [false, true]) test(`a file that can't be written after publishing leaves nothing staged, on a branch ${diverged ? "with its own commits" : "that is only behind"}`, { skip: process.platform === "win32" && "Windows ignores a folder's write permission" }, async () => {
  const { mine, theirs, main } = await fixture({ diverged })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  const folder = path.join(mine, "track/outcome")
  const locking = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (args.includes("push")) chmodSync(folder, 0o555)
    return result
  }
  try {
    assert.equal(commitWaitingLogs(mine, locking), "committed")
  } finally {
    chmodSync(folder, 0o755)
  }
  assert.equal(git(mine, "diff", "--cached"), "")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const all of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) for (const text of ["Their entry", "My entry", "My later entry"]) assert.equal(count(all, `\n${text}\n`), 1, text)
})

test("what somebody stages while Desk publishes stays staged", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await log(mine, "My entry")
  const staging = (command, args, options) => {
    if (args.includes("push")) {
      appendFileSync(path.join(mine, LOG), "\nstaged meanwhile\n")
      git(mine, "add", LOG)
    }
    return spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, staging), "committed")
  assert.match(git(mine, "show", `:${LOG}`), /staged meanwhile/u)
  assert.doesNotMatch(main(LOG), /staged meanwhile/u)
})

test("text only this branch has committed is neither called uncommitted nor taken for an older server's entry", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await fs.appendFile(path.join(mine, LOG), entry(3, "Committed by hand"))
  git(mine, "commit", "-qam", "By hand")
  assert.equal(holdsOtherText(mine, LOG, spawnSync), false)
  await fs.appendFile(path.join(mine, LOG), entry(4, "Older server's entry"))
  adoptOlderEntries(mine, spawnSync)
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(main(LOG), /Older server's entry/u)
  assert.doesNotMatch(main(LOG), /Committed by hand/u)
})

test("text a save took in from main is not called somebody else's draft", async () => {
  const { mine, theirs } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.equal(holdsOtherText(mine, LOG, spawnSync), false)
  assert.equal(commitWaitingLogs(mine), "empty")
  await log(mine, "My later entry")
  const unread = (command, args, options) => (args.includes("ls-tree") && args.includes("refs/remotes/origin/main") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.equal(commitWaitingLogs(mine, unread), "commit_failed", "Desk can't tell what waits without reading main")
  assert.equal(commitWaitingLogs(mine), "committed")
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

test("a branch with no commit yet that writes a log main already has keeps both sessions' entries", async () => {
  const { mine, main } = await fixture()
  git(mine, "switch", "-q", "--orphan", "fresh")
  const answer = await saveFile(mine, { [LOG]: HEADER + entry(2, "My entry") })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of ["Seed entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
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

test("a file Desk can't bring up to date after publishing keeps its text, and catches up with the next entry", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  let pushed = false
  const failing = (command, args, options) => {
    if (args.includes("push")) pushed = true
    return pushed && args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
  }
  commitWaitingLogs(mine, failing)
  assert.doesNotMatch(await fs.readFile(path.join(mine, LOG), "utf8"), /Their entry/u)
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const all of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) for (const text of ["Their entry", "My entry", "My later entry"]) assert.equal(count(all, `\n${text}\n`), 1, text)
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

test("words added to a file while Desk joins it stay in it, unpublished", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const racing = (command, args, options) => {
    if (args.includes("merge-file")) appendFileSync(path.join(mine, TRACK), "Added meanwhile\n")
    return spawnSync(command, args, options)
  }
  const answer = await saveFile(mine, { [TRACK]: `${TABLE}\nMine\n` }, { spawnGit: racing })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main(TRACK), /Their ruling\.[\s\S]*\nMine\n$/u)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), `${main(TRACK)}Added meanwhile\n`)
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
