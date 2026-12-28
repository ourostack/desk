import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import nodeFs, { promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { beforeWrite } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
import { mkTempDeskRoot } from "./_helpers.js"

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

const saveFile = (deskRoot, files, extra = {}) => desk_save({ deskRoot, input: { files: Object.entries(files).map(([file, content]) => ({ path: file, content })), message: "Save" }, schedulePush: push, ...extra })
const behind = (other, mine) => {
  const second = path.join(path.dirname(mine), "second")
  git(other, "worktree", "add", "-q", "-b", "second", second, "origin/main")
  return second
}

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
