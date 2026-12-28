import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { git, push, TRACK, LOG, TABLE, HEADER, entry, fixture, updateTrack, log, count, behind, squash, saveFile } from "./_stale_checkouts.js"

// Text this checkout published, and main or Git has changed since: what was removed there never comes back (#3479, #3644).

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

for (const [how, publish, fetched] of [
  ["desk_save published", async ({ mine }) => {
    assert.equal((await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })).status, "committed")
  }, true],
  ...[true, false].flatMap((fetched) => [
    ["a merge of the branch brought", ({ mine, other }) => {
      git(mine, "commit", "-qam", "Own entry")
      git(other, "merge", "-q", "mine")
      git(other, "push", "-q", "origin", "main")
    }, fetched],
    ["a squash merge of the branch brought", (fixed) => {
      git(fixed.mine, "commit", "-qam", "Own entry")
      squash(fixed)
    }, fetched],
  ]),
]) test(`text main corrected after ${how} it doesn't come back${fetched ? "" : ", though this checkout hasn't fetched"}`, async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  await log(mine, "My secret")
  await publish(fixed)
  assert.match(main(LOG), /My secret/u)
  await theirs(LOG, (text) => text.replace("My secret", "Redacted"))
  // The two checkouts share their remote refs, so the last fetch is put back to where the branch started.
  if (fetched) git(mine, "fetch", "-q")
  else git(mine, "update-ref", "refs/remotes/origin/main", git(mine, "rev-parse", "HEAD~2").trim())
  assert.equal(commitWaitingLogs(mine), "empty")
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.notEqual(answer.status, "failed", JSON.stringify(answer))
  assert.doesNotMatch(main(LOG), /My secret/u)
  assert.match(main(LOG), /Redacted[\s\S]*My later entry/u)
})

const PRIVATE = "\nMy private line.\n"
const saveTrack = async (mine, change, spawnGit) => {
  const file = path.join(mine, TRACK)
  await fs.writeFile(file, change(await fs.readFile(file, "utf8")))
  return desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "Save" }, schedulePush: push, ...(spawnGit ? { spawnGit } : {}) })
}
for (const [what, start, corrected] of [
  ["removed", {}, ""],
  ["reworded", {}, "\nRedacted.\n"],
  ["removed, in a file the branch itself added,", { track: null }, ""],
]) test(`a track line main ${what} after a squash merge doesn't come back`, async () => {
  const fixed = await fixture({ diverged: true, ...(start.track === null ? { track: "" } : {}) })
  const { mine, theirs, main } = fixed
  await fs.writeFile(path.join(mine, TRACK), (start.track === null ? TABLE : await fs.readFile(path.join(mine, TRACK), "utf8")) + PRIVATE)
  git(mine, "commit", "-qam", "Own line")
  git(fixed.other, "pull", "-q", "--ff-only", "origin", "main")
  squash(fixed)
  assert.match(main(TRACK), /My private line/u)
  await theirs(TRACK, (text) => text.replace(PRIVATE, corrected))
  const answer = await saveTrack(mine, (text) => text.replace("Why it exists.", "My later ruling."))
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of [main(TRACK), await fs.readFile(path.join(mine, TRACK), "utf8")]) {
    assert.doesNotMatch(text, /My private line/u)
    assert.match(text, /My later ruling/u)
    if (corrected !== "") assert.equal(count(text, corrected), 1)
  }
})

test("a line main removed after a squash merge is shown, not put back, on a branch that had saved the file before it committed", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  assert.equal((await saveTrack(mine, (text) => text.replace("First note.", "My first note."))).status, "committed")
  await fs.appendFile(path.join(mine, TRACK), PRIVATE)
  git(mine, "commit", "-qam", "Own line")
  git(fixed.other, "pull", "-q", "--ff-only", "origin", "main")
  squash(fixed)
  await theirs(TRACK, (text) => text.replace(PRIVATE, ""))
  const answer = await saveTrack(mine, (text) => text.replace("Why it exists.", "My later ruling."))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /can't tell whether/u)
  assert.doesNotMatch(main(TRACK), /My private line/u)
})

test("a decision made again after another session changed it back is published", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  assert.equal((await saveTrack(mine, (text) => text.replace("status: active", "status: paused"))).status, "committed")
  await theirs(TRACK, (text) => text.replace("status: paused", "status: active"))
  await updateTrack(mine, { body_append: "My note." })
  assert.match(await fs.readFile(path.join(mine, TRACK), "utf8"), /status: active/u)
  await updateTrack(mine, { frontmatter: { status: "paused" } })
  assert.match(main(TRACK), /status: paused[\s\S]*My note\./u)
})

test("a decision the branch committed, took back and committed again is published", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const commit = async (from, to) => {
    const file = path.join(mine, TRACK)
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(from, to))
    git(mine, "commit", "-qam", to)
  }
  await commit("status: active", "status: paused")
  squash(fixed)
  await theirs(TRACK, (text) => text.replace("status: paused", "status: active"))
  await commit("status: paused", "status: active")
  await commit("status: active", "status: paused")
  assert.equal((await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."))).status, "committed")
  assert.match(main(TRACK), /status: paused[\s\S]*My ruling\./u)
})

test("a decision taken back in the same commit as a new note, and then made again, is published with the note", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const file = path.join(mine, TRACK)
  const change = async (edit) => fs.writeFile(file, edit(await fs.readFile(file, "utf8")))
  await change((text) => text.replace("status: active", "status: paused"))
  git(mine, "commit", "-qam", "Paused")
  squash(fixed)
  await theirs(TRACK, (text) => text.replace("status: paused", "status: active"))
  await change((text) => `${text.replace("status: paused", "status: active")}\nMy note.\n`)
  git(mine, "commit", "-qam", "Active, with a note")
  assert.equal((await saveTrack(mine, (text) => text.replace("status: active", "status: paused"))).status, "committed")
  assert.match(main(TRACK), /status: paused[\s\S]*My note\./u)
})

test("two sessions' own new tracks at one path are a clash, though this branch has committed its own", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const file = "second/track.md"
  const own = TABLE.replace("First note.", "My note.")
  await fs.mkdir(path.join(mine, "second"))
  await fs.writeFile(path.join(mine, file), own)
  git(mine, "add", file)
  git(mine, "commit", "-qm", "My track")
  const other = TABLE.replace("First note.", "Their note.")
  await fs.mkdir(path.join(mine, "../other/second"))
  await theirs(file, () => other)
  assert.equal((await saveFile(mine, { [file]: `${own}\nMore.\n` })).status, "commit_failed")
  assert.equal(main(file), other)
})

test("an entry main removed stays off it though another session's entry came before it", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const secret = entry(3, "My private line.")
  await fs.appendFile(path.join(mine, LOG), secret)
  git(mine, "commit", "-qam", "Own entry")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My first entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  await theirs(LOG, (text) => text + secret)
  await theirs(LOG, (text) => text.replace(secret, ""))
  await log(mine, "My second entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  await fs.appendFile(path.join(mine, LOG), entry(5, "My last entry"))
  assert.equal((await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })).status, "committed")
  assert.doesNotMatch(main(LOG), /My private line/u)
  for (const text of ["Their entry", "My first entry", "My second entry", "My last entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("a log merged with its entries in another order still takes a new one", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const [seed, own, other] = [main(LOG), entry(3, "My entry"), entry(2, "Their entry")]
  await fs.appendFile(path.join(mine, LOG), own)
  git(mine, "commit", "-qam", "Own entry")
  await theirs(LOG, () => seed + other + own)
  git(mine, "fetch", "-q")
  git(mine, "merge", "-q", "--no-edit", "-X", "ours", "origin/main")
  await fs.writeFile(path.join(mine, LOG), seed + own + other)
  git(mine, "commit", "-qam", "In my order")
  await fs.appendFile(path.join(mine, LOG), entry(5, "My last entry"))
  assert.equal((await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })).status, "committed")
  for (const text of ["Their entry", "My entry", "My last entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

for (const file of [TRACK, LOG]) test(`a line main removed after a squash merge doesn't come back in ${path.basename(file)} once the branch has merged main`, async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  await fs.appendFile(path.join(mine, file), file === LOG ? entry(2, "My private line.") : PRIVATE)
  git(mine, "commit", "-qam", "Own line")
  squash(fixed)
  await theirs(file, (text) => text.replace(file === LOG ? entry(2, "My private line.") : PRIVATE, ""))
  git(mine, "fetch", "-q")
  git(mine, "merge", "-q", "--no-edit", "origin/main")
  assert.match(await fs.readFile(path.join(mine, file), "utf8"), /My private line/u)
  if (file === LOG) {
    await log(mine, "My later entry")
    assert.equal(commitWaitingLogs(mine), "committed")
  }
  await fs.appendFile(path.join(mine, file), file === LOG ? entry(3, "My last entry") : "\nMy later line.\n")
  const answer = await desk_save({ deskRoot: mine, input: { paths: [file], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.doesNotMatch(main(file), /My private line/u)
  assert.match(main(file), file === LOG ? /My later entry[\s\S]*My last entry/u : /My later line/u)
})

test("a second copy of a line, and rows put in another order, are published after a squash merge took the first", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, main } = fixed
  const file = path.join(mine, TRACK)
  const [a, b] = ["| [a](a/task.md) | processing |\n", "| [b](b/task.md) | processing |\n"]
  await fs.appendFile(file, "\nApproved.\n")
  git(mine, "commit", "-qam", "First")
  squash(fixed)
  await fs.writeFile(file, `${(await fs.readFile(file, "utf8")).replace(a + b, b + a)}\n## Second\n\nApproved.\n`)
  git(mine, "commit", "-qam", "Second")
  assert.equal((await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."))).status, "committed")
  assert.equal(count(main(TRACK), "\nApproved.\n"), 2)
  assert.ok(main(TRACK).includes(b + a))
})

test("a save tried again after the file couldn't be written keeps both texts", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => `${text}\nTheir line.\n`)
  let staged = false
  const failing = (command, args, options) => {
    if (args.includes("--index-info")) staged = true
    return staged && args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
  }
  assert.equal((await saveTrack(mine, (text) => text.replace("Why it exists.", "My ruling."), failing)).status, "commit_failed")
  assert.equal((await saveTrack(mine, (text) => text.replace("First note.", "My first note."))).status, "committed")
  for (const text of ["Their line.", "My ruling.", "My first note."]) assert.equal(count(main(TRACK), text), 1, text)
})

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
