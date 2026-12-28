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

const saveTrack = async (mine, change, spawnGit) => {
  const file = path.join(mine, TRACK)
  await fs.writeFile(file, change(await fs.readFile(file, "utf8")))
  return desk_save({ deskRoot: mine, input: { paths: [TRACK], message: "Save" }, schedulePush: push, ...(spawnGit ? { spawnGit } : {}) })
}
// Desk can't tell text main took out from text it never had, so a save shows it and publishes nothing (#3961).
const showsPrivateLine = async (mine) => {
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /changes this branch committed.*My private line/su)
}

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
  await showsPrivateLine(mine)
  assert.doesNotMatch(main(LOG), /My private line/u)
  for (const text of ["Their entry", "My first entry", "My second entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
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

test("an entry main removed after a squash merge doesn't come back once the branch has merged main", async () => {
  const fixed = await fixture({ diverged: true })
  const { mine, theirs, main } = fixed
  const secret = entry(2, "My private line.")
  await fs.appendFile(path.join(mine, LOG), secret)
  git(mine, "commit", "-qam", "Own line")
  squash(fixed)
  await theirs(LOG, (text) => text.replace(secret, ""))
  git(mine, "fetch", "-q")
  git(mine, "merge", "-q", "--no-edit", "origin/main")
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  await fs.appendFile(path.join(mine, LOG), entry(3, "My last entry"))
  await showsPrivateLine(mine)
  assert.doesNotMatch(main(LOG), /My private line/u)
  assert.match(main(LOG), /My later entry/u)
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
  await showsPrivateLine(mine)
  assert.equal(main(LOG), HEADER + entry(1, "First entry"))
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
