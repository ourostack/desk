import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import nodeFs, { appendFileSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { beforeWrite } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
import { git, push, TRACK, LOG, CARD, TABLE, HEADER, entry, fixture, updateTrack, log, count, withFs, refuse, saveFile } from "./_stale_checkouts.js"

// How two sessions' edits of one track.md or log.md are joined, moved and written, and what happens when that can't be done (#3479).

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

test("a task moved by hand and saved by its folders takes along a log only main has", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  git(mine, "mv", "track/outcome", "track/result")
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome", "track/result"], message: "Move" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main("track/result/log.md"), /Their entry/u)
  assert.throws(() => main(LOG))
})

for (const moves of [false, true]) test(`a log Desk published from here before a reset ${moves ? "goes along when its task is moved" : "stays on main when its folder is saved"}`, async () => {
  const { mine, main } = await fixture({ log: null })
  const before = git(mine, "rev-parse", "HEAD").trim()
  assert.equal((await saveFile(mine, { [LOG]: HEADER + entry(1, "Kept entry") })).status, "committed")
  git(mine, "reset", "-q", "--hard", before)
  await fs.rm(path.join(mine, LOG), { force: true })
  if (moves) git(mine, "mv", "track/outcome", "track/result")
  else await fs.writeFile(path.join(mine, "track/outcome/plan.md"), "Plan\n")
  const paths = moves ? ["track/outcome", "track/result"] : ["track/outcome"]
  const answer = await desk_save({ deskRoot: mine, input: { paths, message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main(moves ? "track/result/log.md" : LOG), /Kept entry/u)
  if (moves) assert.throws(() => main(LOG))
})

test("a task moved with a new log of its own keeps both sessions' entries", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  git(mine, "mv", "track/outcome", "track/result")
  await fs.writeFile(path.join(mine, "track/result/log.md"), HEADER + entry(2, "My entry"))
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome", "track/result"], message: "Move" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of ["Their entry", "My entry"]) {
    assert.equal(count(main("track/result/log.md"), `\n${text}\n`), 1, text)
    assert.equal(count(await fs.readFile(path.join(mine, "track/result/log.md"), "utf8"), `\n${text}\n`), 1, text)
  }
})

test("a log another process unstages while Desk fetches stays on main", async () => {
  const { mine, main } = await fixture()
  await fs.writeFile(path.join(mine, "track/outcome/plan.md"), "Plan\n")
  let done = false
  const spawnGit = (command, args, options) => {
    if (!done && args.includes("fetch")) {
      done = true
      git(mine, "rm", "-q", "--cached", LOG)
    }
    return spawnSync(command, args, options)
  }
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome"], message: "Save" }, schedulePush: push, spawnGit })
  assert.equal(done, true)
  assert.match(answer.commit.reason, /log\.md changed while Desk was saving it/u)
  assert.match(main(LOG), /Seed entry/u)
})

test("a file deleted from a task's folder is saved when only main has the task's log", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  const plan = "track/outcome/plan.md"
  assert.equal((await saveFile(mine, { [plan]: "Plan\n" })).status, "committed")
  git(mine, "fetch", "-q")
  git(mine, "reset", "-q", "--hard", "origin/main")
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await fs.rm(path.join(mine, plan))
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track/outcome"], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(plan))
  assert.match(main(LOG), /Their entry/u)
})

test("a track saved by its folder leaves a task only main has", async () => {
  const { mine, theirs, other, main } = await fixture()
  await fs.mkdir(path.join(other, "track/added"))
  await theirs("track/added/log.md", () => "# Log: track/added\n" + entry(3, "Added's entry"))
  await fs.writeFile(path.join(mine, "track/outcome/task.md"), `${CARD}\nMine\n`)
  const answer = await desk_save({ deskRoot: mine, input: { paths: ["track"], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main("track/outcome/task.md"), /Mine/u)
  assert.match(main("track/added/log.md"), /Added's entry/u)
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
