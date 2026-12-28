import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { git, push, TRACK, LOG, TABLE, entry, fixture, updateTrack, log, count, behind, squash, saveFile, PRIVATE, saveTrack } from "./_stale_checkouts.js"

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
