import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { git, push, TRACK, LOG, TABLE, HEADER, entry, fixture, updateTrack, log, count, behind, squash, saveFile, PRIVATE, saveTrack } from "./_stale_checkouts.js"

// The rest of stale_published_text.test.js, split so neither file nears the Windows time limit.

test("an entry main removed after a squash merge doesn't come back in a log the branch started", async () => {
  const fixed = await fixture({ diverged: true, log: null })
  const { mine, theirs, main } = fixed
  await fs.writeFile(path.join(mine, LOG), HEADER + entry(1, "First entry") + entry(2, "My private line."))
  git(mine, "add", LOG)
  git(mine, "commit", "-qm", "Own log")
  squash(fixed)
  await theirs(LOG, (text) => text.replace(entry(2, "My private line."), ""))
  await fs.appendFile(path.join(mine, LOG), entry(3, "My last entry"))
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(LOG), HEADER + entry(1, "First entry") + entry(3, "My last entry"))
})

test("a decision saved, changed on the branch and changed again on main after its squash merge is shown", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const file = path.join(mine, TRACK)
  await updateTrack(mine, { frontmatter: { status: "paused" } })
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("status: paused", "status: done"))
  git(mine, "commit", "-qam", "Done")
  git(fixed.other, "pull", "-q", "--ff-only", "origin", "main")
  squash(fixed)
  await theirs(TRACK, (text) => text.replace("status: done", "status: active"))
  const answer = await saveTrack(mine, (text) => text.replace("status: done", "status: blocked"))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.deepEqual([/status: active/u.test(answer.commit.reason), /status: blocked/u.test(answer.commit.reason)], [true, true], answer.commit.reason)
  assert.match(main(TRACK), /status: active/u)
})

for (const step of ["rev-list", "--batch"]) test(`nothing is saved over newer text when Git's ${step} answer is cut off`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const cutOff = (command, args, options) => args.includes(step) ? { status: null, stdout: "", stderr: "", error: new Error("cut off") } : spawnSync(command, args, options)
  await fs.appendFile(path.join(mine, TRACK), PRIVATE)
  git(mine, "commit", "-qam", "Own work")
  await theirs(TRACK, (text) => text.replace("First note.", "Their note."))
  const before = main(TRACK)
  const answer = await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."), cutOff)
  assert.match(answer.commit.reason, /history of track\/track\.md: cut off/u)
  assert.equal(main(TRACK), before)
})

test("a line saved over the branch's own committed one is where the next save starts from", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await fs.writeFile(path.join(mine, TRACK), TABLE.replace("First note.", "Draft note."))
  git(mine, "commit", "-qam", "Draft")
  assert.equal((await saveTrack(mine, (text) => text.replace("Draft note.", "Final note."))).status, "committed")
  await theirs(TRACK, (text) => text.replace("Final note.", "Draft note."))
  assert.equal((await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."))).status, "committed")
  assert.match(main(TRACK), /My ruling\.[\s\S]*Draft note\./u)
})

test("nothing is saved over newer text, and no log is changed here, while Git can't say what main has had", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const cutOff = (command, args, options) => args.includes("--no-textconv") ? { status: null, stdout: "", stderr: "", error: new Error("cut off") } : spawnSync(command, args, options)
  // Git only has to say it for files this branch has committed.
  await fs.appendFile(path.join(mine, TRACK), PRIVATE)
  await log(mine, "Own entry")
  git(mine, "commit", "-qam", "Own work")
  await theirs(TRACK, (text) => text.replace("First note.", "Their note."))
  const before = main(TRACK)
  assert.notEqual((await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."), cutOff)).status, "committed")
  assert.equal(main(TRACK), before)
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  assert.equal(commitWaitingLogs(mine, cutOff), "committed")
  assert.match(main(LOG), /Their entry[\s\S]*My entry/u)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), here)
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
