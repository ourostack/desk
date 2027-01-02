import { strict as assert } from "node:assert"
import * as path from "node:path"
import { appendFileSync, existsSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { track_create, track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { otherTextState, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { joinTexts } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
import { assertRoute } from "./_route_around.js"
import { git, push, TRACK, LOG, TABLE, HEADER, entry, fixture, updateTrack, log, count, clean, FENCE, behind, refusing, saveFile } from "./_stale_checkouts.js"

// The tests, given to `test` one by one: a Windows machine needs them in several files (stale_track_and_log_part1.test.js and on).
export function tests(test) {
// A desk checkout on another branch publishes to main. What another session put on main since that branch left it must
// still be there afterwards, and so must this session's words (#3479).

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
  assert.match(main(LOG), /Their entry\n\n## .*\n\n<!-- desk-log-id: [0-9a-f-]{36} -->\n\nMy entry\n$/u)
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

test("text a save took in from main is not called somebody else's draft", async () => {
  const { mine, theirs } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.equal(otherTextState(mine, LOG, spawnSync), false)
  assert.equal(commitWaitingLogs(mine), "empty")
  await log(mine, "My later entry")
  const unread = (command, args, options) => (args.includes("ls-tree") && args.includes("refs/remotes/origin/main") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.equal(commitWaitingLogs(mine, unread), "commit_failed", "Desk can't tell what waits without reading main")
  assert.equal(commitWaitingLogs(mine), "committed")
})

// Text a branch committed itself looks the same whether it was never published or was published and taken out again (#3961).
const commitOwn = async (root, file, change) => {
  await fs.writeFile(path.join(root, file), change(await fs.readFile(path.join(root, file), "utf8")))
  git(root, "commit", "-qm", "Own text", "--", file)
}
const again = (root, file) => desk_save({ deskRoot: root, input: { paths: [file], message: "Save" }, schedulePush: push })

for (const [name, file, add] of [["log.md", LOG, entry(2, "Branch paragraph")], ["track.md", TRACK, "\nBranch paragraph\n"]]) {
  for (const [when, prepare] of [
    ["main has newer text", ({ theirs }) => theirs(file, (text) => text.replace(/Seed entry|Why it exists\./u, "$& Theirs."))],
    ["main hasn't changed", () => {}],
    ["the branch has taken in main", async ({ mine, theirs }) => {
      await theirs("track/outcome/task.md", (text) => text.replace("# Outcome", "# Outcome, theirs"))
      git(mine, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main")
    }],
  ]) test(`text a branch committed to ${name} stays in the file and is shown when ${when}`, async () => {
    const desk = await fixture()
    const { mine, main } = desk
    await commitOwn(mine, file, (text) => text + add)
    await prepare(desk)
    const before = main(file)
    await fs.appendFile(path.join(mine, file), "\nSaved later\n")
    const answer = await again(mine, file)
    assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
    assert.match(answer.commit.reason, /changes this branch committed.*Branch paragraph.*nothing was published/su)
    assert.equal(main(file), before)
    const kept = await fs.readFile(path.join(mine, file), "utf8")
    assert.match(kept, /Branch paragraph[\s\S]*Saved later/u)
    // The way out it gives works as written, and later saves then go through.
    assertRoute(answer.commit.route_around)
    assert.match(answer.commit.route_around.summary, /^This branch committed a change/u)
    const [, checkout] = /run git (.+?), and save/u.exec(answer.commit.route_around.steps[1].step)
    assert.equal(spawnSync("git", checkout.split(" "), { encoding: "utf8" }).status, 0, checkout)
    const taken = await fs.readFile(path.join(mine, file), "utf8")
    const saved = await saveFile(mine, { [file]: `${taken}${add}\nSaved later\n` })
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    await fs.appendFile(path.join(mine, file), "\nSaved last\n")
    assert.equal((await again(mine, file)).status, "committed")
    for (const text of ["Branch paragraph", "Saved later", "Saved last"]) assert.equal(count(main(file), `\n${text}\n`), 1, text)
    if (when === "main has newer text") assert.match(main(file), /Theirs\./u)
    assert.equal(await fs.readFile(path.join(mine, file), "utf8"), main(file))
  })
}

test("text a branch committed again after it was published is shown, not dropped", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(TRACK, (text) => `${text}\nSame words\n`)
  await commitOwn(mine, TRACK, (text) => `${text.replace("Why it exists.", "Same words\n\nSame words")}`)
  await fs.appendFile(path.join(mine, TRACK), "\nSaved later\n")
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.equal(count(await fs.readFile(path.join(mine, TRACK), "utf8"), "Same words"), 2)
  assert.equal(count(main(TRACK), "Same words"), 1)
})

test("Desk's own log entries still publish beside text main removed, which stays here and isn't brought back", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Password is sample"))
  await theirs(LOG, (text) => text + entry(2, "Password is sample"))
  await theirs(LOG, (text) => text.replace("Password is sample", "Redacted"))
  for (const text of ["My entry", "My later entry"]) {
    await log(mine, text)
    assert.equal(commitWaitingLogs(mine), "committed")
  }
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  for (const text of ["My entry", "My later entry"]) assert.deepEqual([count(main(LOG), `\n${text}\n`), count(here, `\n${text}\n`)], [1, 1], text)
  assert.equal(count(here, "Password is sample"), 1)
  await fs.appendFile(path.join(mine, LOG), "\nSaved later\n")
  const answer = await again(mine, LOG)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /changes this branch committed.*Password is sample/su)
  assert.doesNotMatch(main(LOG), /Password|Saved later/u)
})

test("text a branch committed and main has after a squash merge doesn't stop a save", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("First note.", "$&\n\nBranch paragraph"))
  await theirs(TRACK, (text) => text.replace("First note.", "$&\n\nTheir note.\n\nBranch paragraph"))
  await updateTrack(mine, { body_append: "My note." })
  assert.match(main(TRACK), /Their note\.[\s\S]*My note\./u)
  assert.equal(count(main(TRACK), "Branch paragraph"), 1)
})

for (const identified of [false, true]) test(`a log keeps each entry whole beside the branch's own, and text main removes later isn't published again (${identified ? "identified" : "legacy"} entries)`, async () => {
  const { mine, theirs, main } = await fixture()
  const append = async text => {
    if (identified) return log(mine, text)
    const part = entry(4, text)
    assert.ok(recordLogEntry(mine, LOG, [part]))
    await fs.appendFile(path.join(mine, LOG), part)
  }
  const [own, private_] = [entry(3, "Own entry"), entry(2, "Private line")]
  await commitOwn(mine, LOG, (text) => text + own)
  await theirs(LOG, (text) => text + private_)
  await append("Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  for (const part of [own, private_]) assert.equal(count(here, part), 1, here)
  await theirs(LOG, (text) => text.replace(private_, "") + own)
  await append("Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  await fs.appendFile(path.join(mine, LOG), "\nSaved later\n")
  // Identity markers give Git distinct anchors; ambiguous legacy ordering still refuses the save.
  const saved = await again(mine, LOG)
  assert.equal(saved.status, identified ? "committed" : "commit_failed", JSON.stringify(saved))
  for (const text of ["Seed entry", "Own entry", "Entry A", "Entry B"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, main(LOG))
  assert.doesNotMatch(main(LOG), /Private line/u)
  assert.equal(count(main(LOG), "\nSaved later\n"), identified ? 1 : 0)
})

test("a save right after the branch's own entry reached main doesn't double it", async () => {
  const { mine, theirs, main } = await fixture()
  const own = entry(3, "Own entry")
  await commitOwn(mine, LOG, (text) => text + own)
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  await theirs(LOG, (text) => text + own)
  await fs.appendFile(path.join(mine, LOG), "\nSaved later\n")
  const saved = await again(mine, LOG)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  for (const text of ["Seed entry", "Their entry", "Own entry", "Entry A", "Saved later"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, main(LOG))
})

test("an earlier entry corrected on the branch doesn't get its old words back", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text.replace("Seed entry", "Seed entry corrected"))
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  for (const text of ["Entry A", "Entry B"]) {
    await log(mine, text)
    assert.equal(commitWaitingLogs(mine), "committed")
    const here = await fs.readFile(path.join(mine, LOG), "utf8")
    assert.deepEqual(["Seed entry corrected\n", "Seed entry\n", `\n${text}\n`].map((part) => count(here, part)), [1, 0, 1], here)
  }
  assert.doesNotMatch(main(LOG), /corrected/u)
})

test("a save refused after Desk published its own entry goes through as the answer says", async () => {
  const { mine, theirs, main } = await fixture()
  const own = entry(3, "Own entry")
  await commitOwn(mine, LOG, (text) => text + own)
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  const answer = await again(mine, LOG)
  assert.match(answer.commit.reason, /changes this branch committed.*Own entry/su)
  const [, checkout] = /run git (.+?), and save/u.exec(answer.commit.route_around.steps[1].step)
  assert.equal(spawnSync("git", checkout.split(" "), { encoding: "utf8" }).status, 0, checkout)
  const taken = await fs.readFile(path.join(mine, LOG), "utf8")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  const saved = await saveFile(mine, { [LOG]: `${taken}${own}` })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  for (const text of ["Seed entry", "Entry A", "Their entry", "Own entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, main(LOG))
})

test("text published after the version here was made from, then removed, is shown before a save publishes it again", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const secret = entry(3, "Private line")
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  await commitOwn(mine, LOG, (text) => text + secret)
  await fs.appendFile(path.join(mine, LOG), "\nUnsaved words\n")
  await theirs(LOG, (text) => text + secret)
  await theirs(LOG, (text) => text.replace(secret, ""))
  await log(mine, "Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  const answer = await again(mine, LOG)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /changes this branch committed.*Private line/su)
  assert.doesNotMatch(main(LOG), /Private line/u)
  for (const text of ["Entry A", "Entry B"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

// The same words elsewhere on main, and text the branch took out (#4051).
const wayOut = (answer) => {
  const [, checkout] = /run git (.+?), and save/u.exec(answer.commit.route_around.steps[1].step)
  assert.equal(spawnSync("git", checkout.split(" "), { encoding: "utf8" }).status, 0, checkout)
}

test("a line the branch committed is shown when main has the same words under another heading", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => `${text}\n## Risks\n\nNone yet.\n`)
  await theirs(TRACK, (text) => `${text}\n## Risks\n\nTheir risk.\n\n## Asks\n\nNone yet.\n`)
  const before = main(TRACK)
  await fs.appendFile(path.join(mine, TRACK), "\nSaved later\n")
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /changes this branch committed.*## Risks\\nNone yet\..*nothing was published/su)
  assert.equal(main(TRACK), before)
  assert.match(await fs.readFile(path.join(mine, TRACK), "utf8"), /## Risks\n\nNone yet\./u)
  wayOut(answer)
  const saved = await saveFile(mine, { [TRACK]: before.replace("Their risk.", "$&\n\nNone yet.") })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(count(main(TRACK), "None yet."), 2)
})

for (const [name, change] of [["removed", (text) => text.replace("First note.\n", "")], ["moved", (text) => text.replace("First note.\n", "").replace("Why it exists.", "$&\n\nFirst note.")]]) {
  test(`a line the branch ${name} doesn't come back, and the save shows it`, async () => {
    const { mine, main } = await fixture()
    await commitOwn(mine, TRACK, change)
    await fs.appendFile(path.join(mine, TRACK), "\nSaved later\n")
    const here = await fs.readFile(path.join(mine, TRACK), "utf8")
    const before = main(TRACK)
    const answer = await again(mine, TRACK)
    assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
    assert.match(answer.commit.reason, /took out .*First note\..*nothing was published/su)
    assert.equal(main(TRACK), before)
    assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), here)
    wayOut(answer)
    const saved = await saveFile(mine, { [TRACK]: here })
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    assert.equal(main(TRACK).includes("## Notes\n\nFirst note."), false)
    await fs.appendFile(path.join(mine, TRACK), "\nSaved last\n")
    assert.equal((await again(mine, TRACK)).status, "committed")
  })
}

test("a log entry the branch took out stays out of the file while Desk's own entries publish, and a save shows it", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text.replace(entry(1, "Seed entry"), ""))
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  for (const text of ["Entry A", "Entry B"]) {
    await log(mine, text)
    assert.equal(commitWaitingLogs(mine), "committed")
    assert.equal(count(main(LOG), `\n${text}\n`), 1, main(LOG))
    assert.doesNotMatch(await fs.readFile(path.join(mine, LOG), "utf8"), /Seed entry/u)
  }
  const answer = await again(mine, LOG)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /took out .*Seed entry/su)
  assert.match(main(LOG), /Seed entry/u)
})

test("edits main has after a squash merge don't stop a save when main then moves on or renames their heading", async () => {
  const { mine, theirs, main } = await fixture()
  const change = (text) => text.replace("Why it exists.\n\n", "").replace("First note.", "$&\n\nBranch paragraph")
  await commitOwn(mine, TRACK, change)
  await theirs(TRACK, change)
  await theirs(TRACK, (text) => text.replace("## Notes", "Their note.\n\n## Findings"))
  await fs.appendFile(path.join(mine, TRACK), "\nSaved later\n")
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.match(main(TRACK), /Their note\.[\s\S]*## Findings[\s\S]*Branch paragraph[\s\S]*Saved later/u)
  assert.doesNotMatch(main(TRACK), /Why it exists|## Notes/u)
})

test("text a branch committed and this session took out again doesn't stop a save", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => `${text}\nBranch paragraph\n`)
  await theirs(TRACK, (text) => text.replace("Why it exists.", "Their ruling."))
  const here = await fs.readFile(path.join(mine, TRACK), "utf8")
  await fs.writeFile(path.join(mine, TRACK), here.replace("\nBranch paragraph\n", "").replace("garden work", "Saved later"))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.match(main(TRACK), /Saved later[\s\S]*Their ruling\./u)
  assert.doesNotMatch(main(TRACK), /Branch paragraph/u)
})

test("text a branch committed to a log is shown when its task is renamed", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(3, "Own entry"))
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  const before = main(LOG)
  const answer = await moveTaskWith(task_update, { deskRoot: mine, input: { track: "track", slug: "outcome", to_slug: "result" }, schedulePush: push })
  assert.match(answer.commit.reason, /changes this branch committed.*Own entry.*on a checkout that has it, putting back only the text/su)
  assert.equal(main(LOG), before)
})

test("a log both sides started keeps the branch's own entry here beside main's", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await fs.writeFile(path.join(mine, LOG), HEADER + entry(3, "Own entry"))
  git(mine, "add", LOG)
  git(mine, "commit", "-qm", "Own log")
  await theirs(LOG, () => HEADER + entry(2, "Their entry"))
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Own entry/u)
  assert.match(main(LOG), /Their entry[\s\S]*Entry A/u)
  assert.doesNotMatch(main(LOG), /Own entry/u)
})

test("the log here is left as it is when Git can't read the version the branch left from", async () => {
  const { mine, theirs, main } = await fixture()
  const seed = git(mine, "rev-parse", `HEAD:${LOG}`).trim()
  await commitOwn(mine, LOG, (text) => text + entry(3, "Own entry"))
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "Entry A")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  let unread = 0
  commitWaitingLogs(mine, (command, args, options) => {
    if (!args.includes("--filters") || !args.includes(seed)) return spawnSync(command, args, options)
    unread += 1
    return { status: 1, stdout: "", stderr: "no" }
  })
  assert.equal(unread, 1)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), here)
  assert.match(main(LOG), /Their entry[\s\S]*Entry A/u)
})

const PLAN = "track/outcome/plan.md"
const saveFolder = (root, paths = ["track/outcome"], extra = {}) => desk_save({ deskRoot: root, input: { paths, message: "Save" }, schedulePush: push, ...extra })
for (const [how, paths] of [["by name", ["track/outcome"]], ["with an exclusion", ["track/outcome", ":!track/outcome/task.md"]]]) test(`a folder saved ${how} names the files in it that this branch's own commits changed, and publishes none of them`, async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Branch paragraph"))
  await commitOwn(mine, "track/outcome/task.md", (text) => text.replace("# Outcome", "# Outcome, mine"))
  await theirs("track/outcome/other.md", () => "Theirs\n")
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const answer = await saveFolder(mine, paths)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.branch_note, how === "by name"
    ? /^This save left out changes .* in track\/outcome\/log\.md, track\/outcome\/task\.md\. main differs there/u
    : /^This save left out changes .* in track\/outcome\/log\.md\. main differs there/u)
  assert.equal(main(PLAN), "Plan\n")
  assert.equal(main("track/outcome/other.md"), "Theirs\n")
  assert.doesNotMatch(main(LOG) + main("track/outcome/task.md"), /Branch paragraph|Outcome, mine/u)
})

test("a folder save has no note about files main once had as this branch committed them, or about the files it saves", async () => {
  const { mine, theirs } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("First note.", "Shared note."))
  await theirs(TRACK, (text) => text.replace("First note.", "Shared note."))
  await theirs(TRACK, (text) => text.replace("Shared note.", "Newer note."))
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.branch_note, undefined)
})

test("a folder save names ten of many files this branch committed, and says so when Git can't tell", async () => {
  const { mine } = await fixture()
  for (let i = 10; i < 22; i += 1) await fs.writeFile(path.join(mine, `track/outcome/n${i}.md`), `${i}\n`)
  git(mine, "add", ".")
  git(mine, "commit", "-qm", "Own files")
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  assert.match((await saveFolder(mine)).branch_note, /n19\.md and 2 more\. /u)
  await fs.writeFile(path.join(mine, PLAN), "Plan two\n")
  const spawnGit = (command, args, options) => args.some((arg) => arg.endsWith("...HEAD")) ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(command, args, options)
  const answer = await saveFolder(mine, undefined, { spawnGit })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.branch_note, /A Git command failed or was cut off while Desk looked for them\.$/u)
})

for (const named of ["track/other", "track/other/log.md"]) test(`a folder save names a file this branch committed at a listed path with nothing new to save: ${named}`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs("track/outcome/gone.md", () => "Kept on main\n")
  git(mine, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main")
  await fs.mkdir(path.join(mine, "track/other"))
  await fs.writeFile(path.join(mine, "track/other/log.md"), "Branch paragraph\n")
  git(mine, "rm", "-q", "track/outcome/gone.md")
  git(mine, "add", ".")
  git(mine, "commit", "-qm", "Own text and a removal")
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const answer = await saveFolder(mine, ["track/outcome", named])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.branch_note, /in track\/other\/log\.md, track\/outcome\/gone\.md\. main differs there: it may lack them, have them in another version or have taken them out/u)
  assert.equal(main("track/outcome/gone.md"), "Kept on main\n")
})

const RISKS = `${TABLE}\n## Risks\n\nIntro.\n\n## Asks\n\nAsk intro.\n`
const LABELS = TABLE.replace("First note.", "**Risks**\n\nIntro.\n\n**Asks**\n\nAsk intro.")
const inOrder = (...words) => TABLE.replace("First note.", words.join("\n\n"))
for (const [what, track, ours, main_, here, says] of [
  ["a line main has under another heading, when this save also renames the title", RISKS, ["Intro.", "Intro.\n\nNone yet."], ["Ask intro.", "Ask intro.\n\nNone yet."], ["# Track\n", "# Garden\n"], /added "## Risks\\nNone yet\."/u],
  ["a line main has under another label", LABELS, ["Intro.", "Intro.\n\nNone yet."], ["Ask intro.", "Ask intro.\n\nNone yet."], ["Why it exists.", "Saved later."], /added "## Notes\\nNone yet\."/u],
  ["a line taken out under one label while main took it out under another", inOrder("**Risks**", "None yet.", "Middle.", "**Asks**", "None yet.", "End."), ["**Risks**\n\nNone yet.\n\n", "**Risks**\n\n"], ["**Asks**\n\nNone yet.\n\n", "**Asks**\n\n"], ["Why it exists.", "Saved later."], /took out .*None yet\./u],
  ["a line main has under another heading, beside main's own new line", RISKS, ["Intro.", "Intro.\n\nNone yet."], ["Intro.\n\n## Asks\n\nAsk intro.", "Intro.\n\nTheir risk.\n\n## Asks\n\nAsk intro.\n\nNone yet."], ["Why it exists.", "Saved later."], /added "## Risks\\nNone yet\."/u],
  ["a new order", inOrder("Alpha", "Beta", "Gamma", "Delta"), ["Alpha\n\nBeta\n\nGamma", "Gamma\n\nAlpha\n\nBeta"], ["", ""], ["Why it exists.", "Saved later."], /This branch moved .*Gamma/u],
]) test(`a branch's own commit is shown, not undone: ${what}`, async () => {
  const { mine, theirs, main } = await fixture({ track })
  await commitOwn(mine, TRACK, (text) => text.replace(...ours))
  if (main_[0] !== "") await theirs(TRACK, (text) => text.replace(...main_))
  const before = main(TRACK)
  const mineNow = (await fs.readFile(path.join(mine, TRACK), "utf8")).replace(...here)
  await fs.writeFile(path.join(mine, TRACK), mineNow)
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, says)
  assert.equal(main(TRACK), before)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), mineNow)
})

for (const [what, later] of [
  ["renames its heading and adds a line above it", (text) => text.replace("## Notes", "## Findings").replace("Branch paragraph", "Their note.\n\n$&")],
  ["moves it under a new heading", (text) => `${text.replace("\n\nBranch paragraph", "")}\n## Settled\n\nBranch paragraph\n`],
]) test(`an edit main has after a squash merge doesn't stop a save when main then ${what}`, async () => {
  const { mine, theirs, main } = await fixture()
  const change = (text) => text.replace("First note.", "$&\n\nBranch paragraph")
  await commitOwn(mine, TRACK, change)
  await theirs(TRACK, change)
  await theirs(TRACK, later)
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(main(TRACK), wanted)
})

const PARA = (text) => text.replace("First note.", "$&\n\nBranch paragraph")
const NO_NOTE = (text) => text.replace("First note.\n", "")
const PUT_BACK = (text) => `${text}First note.\n`
const status = (from, to) => (text) => text.replace(`(a/task.md) | ${from}`, `(a/task.md) | ${to}`)
// Makes each change a minute after the one before, on this branch, on main or on both.
const inTurn = async ({ mine, other, theirs }, steps, seconds = steps.map((_, i) => 60 * (i + 1)), file = TRACK, start = Math.floor(Date.now() / 1000)) => {
  try {
    for (const [i, [change, where]] of steps.entries()) {
      process.env.GIT_COMMITTER_DATE = `@${start + seconds[i]} +0000`
      process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE
      if (where === "merge") {
        git(other, "merge", "-q", "--no-ff", "--no-edit", "mine")
        git(other, "push", "-q", "origin", "main")
        continue
      }
      if (where !== "theirs") await commitOwn(mine, file, change)
      if (where !== "mine") await theirs(file, change)
    }
  } finally {
    delete process.env.GIT_COMMITTER_DATE
    delete process.env.GIT_AUTHOR_DATE
  }
}
// The save is published with main's text, and the answer names the branch's edit and the commit that has it.
const saysWhatItReplaced = ({ answer, says, head, file, saved, wanted }) => {
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(saved.replace(/\n{2,}/gu, "\n\n").trimEnd(), wanted.replace(/\n{2,}/gu, "\n\n").trimEnd())
  assert.match(answer.merge_note, says)
  assert.match(answer.merge_note, /main's text was kept/u)
  assert.doesNotMatch(answer.merge_note, /kept both changes/u)
  assert.ok(answer.merge_note.includes(`make only that edit again in the file as it is now, taking out what it took out, and save. \`git show '${head.slice(0, 12)}:${file}'\` has the branch's version.`), answer.merge_note)
}
const LONG = "Published words. ".repeat(30).trim()
for (const [what, track, steps, seconds, says] of [
  ["main rewords a replaced line", TABLE, [
    [(text) => text.replace("First note.", "Ask Lee."), "mine"],
    [(text) => text.replace("First note.", "First note, theirs.\n\nAsk Lee."), "theirs"],
  ], undefined, /took out .*First note\./u],
  ["main rewords before adding the replacement", TABLE, [
    [(text) => text.replace("First note.", "Ask Lee."), "mine"],
    [(text) => text.replace("First note.", "First note, theirs."), "theirs"],
    [(text) => `${text}\nAsk Lee.\n`, "theirs"],
  ], undefined, /took out .*First note\./u],
  ["main adds the words under a different new bold label", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n**Risks**\n\nNone yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n**Risks**\n\nFixed.\n\n**Asks**\n\nNone yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main adds the words under a different new bold label with a colon after it", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n**Risks**:\n\nNone yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n**Risks**:\n\nFixed.\n\n**Asks**:\n\nNone yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main adds the words inside a different new list item", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n\n  None yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n\n  Fixed.\n\n- Asks\n\n  None yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main adds the words under the same bold label in a different new list item", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n\n  **Details:**\n\n  None yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n\n  Fixed.\n\n- Asks\n\n  **Details:**\n\n  None yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main adds the words under a different new list item", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n  - None yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n  - Fixed.\n- Asks\n  - None yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main adds a tab-indented item under a different parent", inOrder("Intro."), [
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n\t- None yet."), "mine"],
    [(text) => text.replace("Intro.", "Intro.\n\n- Risks\n  - Asks\n\t- None yet."), "theirs"],
  ], undefined, /None yet\./u],
  ["main has a restored line elsewhere", TABLE, [
    [NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"],
    [(text) => `${text}\n## Asks\n\nFirst note.\n`, "theirs"], [PUT_BACK, "mine"],
  ], undefined, /First note\./u],
  ["both restorations share a Git second", TABLE, [
    [NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"], [PUT_BACK, "mine"],
  ], [1, 3, 4, 3], /First note\./u],
  ["the branch restoration has an earlier Git second", TABLE, [
    [NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"], [PUT_BACK, "mine"],
  ], [1, 3, 4, 2], /First note\./u],
]) test(`a save never undoes the branch's edit unsaid when ${what}`, async () => {
  const checkouts = await fixture({ track })
  const { mine, main, origin } = checkouts
  await inTurn(checkouts, steps, seconds)
  const before = main(TRACK)
  const tip = git(origin, "rev-parse", "main")
  const mineNow = (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), mineNow)
  const head = git(mine, "rev-parse", "HEAD").trim()
  const answer = await again(mine, TRACK)
  // Git's history is the same as after an ordinary published edit here, so the save goes through and names what it replaced.
  if (what.includes("Git second") || what.includes("rewords")) return saysWhatItReplaced({ answer, says, head, file: TRACK, saved: main(TRACK), wanted: before.replace("Why it exists.", "Saved later.") })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, says)
  assert.equal(git(origin, "rev-parse", "main"), tip)
  assert.equal(main(TRACK), before)
  assert.equal(await fs.readFile(path.join(mine, TRACK), "utf8"), mineNow)
})

test("a put-back before or after main's same-second put-back can have identical Git history", async () => {
  const checkouts = await fixture()
  const { mine, other, origin } = checkouts
  const fork = git(mine, "rev-parse", "HEAD").trim()
  const start = 1800000000
  await inTurn(checkouts, [[NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"], [PUT_BACK, "mine"]], [1, 3, 4, 3], TRACK, start)
  const tips = [git(mine, "rev-parse", "HEAD"), git(origin, "rev-parse", "main")]
  git(origin, "update-ref", "refs/heads/main", fork)
  git(other, "reset", "--hard", fork)
  git(mine, "reset", "--hard", fork)
  await inTurn(checkouts, [[NO_NOTE, "both"], [PUT_BACK, "mine"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"]], [1, 3, 3, 4], TRACK, start)
  assert.deepEqual([git(mine, "rev-parse", "HEAD"), git(origin, "rev-parse", "main")], tips)
})

for (const [what, ours, theirs] of [
  ["a bold label", "Intro.\n\n**Risks**\n\nNone yet.", "Intro.\n\n**Risks**\n\nNone yet.\n\n**Asks**\n\nHelp."],
  ["a nested list", "Intro.\n\n- Risks\n  - None yet.", "Intro.\n\n- Risks\n  - None yet.\n- Asks\n  - Help."],
  ["a bold label after another", "Intro.\n\n**Risks**\n\nNone yet.", "Intro.\n\n**Other**\n\nHelp.\n\n**Risks**\n\nNone yet."],
  ["a nested list after another", "Intro.\n\n- Risks\n  - None yet.", "Intro.\n\n- Other\n  - Help.\n- Risks\n  - None yet."],
  ["a paragraph after an unrelated list", "Intro.\n\nNone yet.", "Intro.\n\n- Check alarms\n\nNone yet."],
  ["a tab-indented list after another", "Intro.\n\n- Risks\n\t- None yet.", "Intro.\n\n- Other\n\t- Help.\n- Risks\n\t- None yet."],
]) test(`a branch can save after main took in ${what} and added another`, async () => {
  const { mine, theirs: editMain, main } = await fixture({ track: inOrder("Intro.") })
  await commitOwn(mine, TRACK, (text) => text.replace("Intro.", ours))
  await editMain(TRACK, (text) => text.replace("Intro.", theirs))
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(TRACK).trimEnd(), wanted.trimEnd())
  assert.match(answer.merge_note, /kept both changes/u)
})

test("a branch can save after main took in its replacement and added a separate note", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("First note.", "Ask Lee."))
  await theirs(TRACK, (text) => text.replace("First note.", "Ask Lee.\n\nTheir own note."))
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(TRACK).trimEnd(), wanted.trimEnd())
  assert.match(answer.merge_note, /kept both changes/u)
})

test("a save names every place the branch edited when none of them clashes by itself", async () => {
  const { mine, theirs, main } = await fixture({ track: inOrder("Call Lee.\nNothing new.\nWater the beds.\nToo dry.\nNothing new.") })
  const ours = (text) => text.replace("Water the beds.\nToo dry.", "Weed first.\nWater the beds.\nStill dry.")
  await commitOwn(mine, TRACK, ours)
  await theirs(TRACK, (text) => ours(text).replace("Call Lee.", "Nothing new."))
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(TRACK).trimEnd(), wanted.trimEnd())
  assert.match(answer.merge_note, /Weed first\..*Still dry\..*took out .*Too dry\./u)
})

const TO_LEE = ["Intro.", "Ask Lee."]
const TO_KIM = ["Ask intro.", "Ask Kim."]
for (const [what, asks, names, omits] of [
  ["both lines the branch replaced, in two commits", "Ask intro, theirs.\n\nAsk Kim.", /took out "## Risks\\nIntro\.\\n## Asks\\nAsk intro\."/u, /added "## (?:Risks|Asks)\\n(?:Intro|Ask intro)/u],
  ["the line the first of the branch's two commits replaced", "Ask Kim.", /took out "## Risks\\nIntro\."/u, /Ask intro|Ask Kim/u],
]) test(`a save names what it replaced when main has a new wording of ${what}`, async () => {
  const checkouts = await fixture({ track: RISKS })
  const { mine, main } = checkouts
  await inTurn(checkouts, [
    [(text) => text.replace(...TO_LEE), "mine"],
    [(text) => text.replace(...TO_KIM), "mine"],
    [(text) => text.replace("Ask intro.", asks).replace("Intro.", "Intro, theirs.\n\nAsk Lee."), "theirs"],
  ])
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(main(TRACK).trimEnd(), wanted.trimEnd())
  assert.match(answer.merge_note, names)
  assert.doesNotMatch(answer.merge_note, omits)
})

for (const [what, steps] of [
  ["a replaced line is reworded", [
    [(text) => text.replace("First note.", "Ask Lee."), "mine"],
    [(text) => text.replace("First note.", "First note, theirs.\n\nAsk Lee."), "theirs"],
  ]],
  ["the same words are under another new label", [
    [(text) => text.replace("First note.", "**Risks**\n\nNone yet."), "mine"],
    [(text) => text.replace("First note.", "**Risks**\n\nFixed.\n\n**Asks**\n\nNone yet."), "theirs"],
  ]],
  ["the restored line is in another entry", [
    [NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"],
    [(text) => text + entry(2, "First note."), "theirs"], [PUT_BACK, "mine"],
  ]],
]) test(`a log save never undoes the branch's edit unsaid when ${what}`, async () => {
  const checkouts = await fixture({ log: HEADER + entry(1, "First note.") })
  const { mine, main, origin } = checkouts
  await inTurn(checkouts, steps, undefined, LOG)
  const before = main(LOG)
  const tip = git(origin, "rev-parse", "main")
  const mineNow = (await fs.readFile(path.join(mine, LOG), "utf8")) + entry(3, "Saved later.")
  await fs.writeFile(path.join(mine, LOG), mineNow)
  const head = git(mine, "rev-parse", "HEAD").trim()
  const answer = await again(mine, LOG)
  if (what.includes("reworded")) return saysWhatItReplaced({ answer, says: /took out ".*First note\./u, head, file: LOG, saved: main(LOG), wanted: before + entry(3, "Saved later.") })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /First note\.|None yet\./u)
  assert.equal(git(origin, "rev-parse", "main"), tip)
  assert.equal(main(LOG), before)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), mineNow)
})

for (const [what, steps, says] of [
  ["took back text main has", [[PARA, "both"], [(text) => text.replace("\n\nBranch paragraph", ""), "mine"]], /took out "## Notes\\nBranch paragraph"/u],
  ["put back text main took out", [[(text) => text.replace("First note.\n", ""), "both"], [(text) => `${text}First note.\n`, "mine"]], /added "## Notes\\nFirst note\."/u],
  ["took back text main has and made another edit", [[PARA, "both"], [(text) => text.replace("\n\nBranch paragraph", "").replace("garden work", "tree work"), "mine"]], /added "scope: tree work.*took out .*Branch paragraph/u],
  ["added a line after a long published one", [[(text) => text.replace("First note.", `$&\n\n${LONG}`), "both"], [(text) => `${text}\nSecond point.\n`, "mine"]], /This branch added "(?!.*Published words).*Second point\./u],
  ["took back text a merge commit gave main", [[PARA, "mine"], [(text) => text.replace("# Track", "# Their track"), "theirs"], [null, "merge"], [(text) => text.replace("\n\nBranch paragraph", ""), "mine"]], /took out "## Notes\\nBranch paragraph"/u],
  ["took out text main had taken out and put back", [[PARA, "both"], [(text) => text.replace("\n\nBranch paragraph", ""), "theirs"], [PARA, "theirs"], [(text) => text.replace("\n\nBranch paragraph", ""), "mine"]], /took out "## Notes\\nBranch paragraph"/u],
  ["put back text main had put back and taken out again", [[NO_NOTE, "both"], [PUT_BACK, "theirs"], [NO_NOTE, "theirs"], [PUT_BACK, "mine"]], /added "## Notes\\nFirst note\."/u],
  ["took a line out where main has reworded it", [[(text) => text.replace("First note.\n", ""), "mine"], [(text) => text.replace("First note.", "First note, theirs."), "theirs"]], /took out "## Notes\\nFirst note\."/u],
]) test(`a save shows only what main hasn't taken in when the branch ${what}`, async () => {
  const checkouts = await fixture()
  const { mine, main } = checkouts
  await inTurn(checkouts, steps)
  const before = main(TRACK)
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const answer = await again(mine, TRACK)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, says)
  assert.equal(main(TRACK), before)
})

for (const [what, steps] of [
  ["a status the branch changed and changed back, both published", [[status("processing", "blocked"), "both"], [status("blocked", "processing"), "both"], [status("processing", "done"), "theirs"]]],
  ["a line the branch took out and put back, both published", [[NO_NOTE, "both"], [PUT_BACK, "both"], [(text) => text.replace("First note.", "First note, theirs."), "theirs"]]],
  ["a line the branch took out and published, by putting it back", [[NO_NOTE, "both"], [PUT_BACK, "theirs"]]],
  ["a line the branch took out too, by taking it out first", [[NO_NOTE, "theirs"], [NO_NOTE, "mine"], [status("processing", "done"), "theirs"]]],
  ["a line the branch put back too, by putting it back first", [[NO_NOTE, "both"], [PUT_BACK, "theirs"], [PUT_BACK, "mine"], [status("processing", "done"), "theirs"]]],
  ["nothing but a blank line at the end", [[NO_NOTE, "both"], [PUT_BACK, "both"], [(text) => `${text}\n`, "theirs"]]],
]) test(`a branch can save after main changes ${what}`, async () => {
  const checkouts = await fixture()
  const { mine, main } = checkouts
  await inTurn(checkouts, steps)
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  // A join drops a blank line at the end.
  assert.equal(main(TRACK).trimEnd(), wanted.trimEnd())
})

test("a branch merged in parts can save when main moved the first part before it took the second", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, PARA)
  await theirs(TRACK, PARA)
  await theirs(TRACK, (text) => `${text.replace("\n\nBranch paragraph", "")}\n## Settled\n\nBranch paragraph\n`)
  const second = (text) => text.replace("Why it exists.", "$&\n\nSecond point.")
  await commitOwn(mine, TRACK, second)
  await theirs(TRACK, second)
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(main(TRACK), wanted)
})

test("an edit main took in beside its own new wording of the line before doesn't stop a save", async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, TRACK, PARA)
  await theirs(TRACK, (text) => text.replace("First note.", "First note, theirs.\n\nTheir paragraph\n\nBranch paragraph"))
  const wanted = main(TRACK).replace("Why it exists.", "Saved later.")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("Why it exists.", "Saved later."))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(main(TRACK), wanted)
})

const SECOND = (text) => text.replace("Why it exists.", "$&\n\nSecond point.")
for (const [what, ours, main_] of [
  ["two commits in one squash merge, one of them moved since", [PARA, SECOND], [(text) => SECOND(PARA(text)), (text) => `${text.replace("\n\nSecond point.", "")}\n## Settled\n\nSecond point.\n`]],
  ["a paragraph after a line main had reworded", [PARA], [(text) => text.replace("First note.", "First note, theirs."), (text) => text.replace("First note, theirs.", "$&\n\nBranch paragraph")]],
]) test(`a branch can save after main took in ${what}`, async () => {
  const { mine, theirs, main } = await fixture({ track: `${TABLE}\n## End\n\nLast note.\n` })
  for (const change of ours) await commitOwn(mine, TRACK, change)
  for (const change of main_) await theirs(TRACK, change)
  const wanted = main(TRACK).replace("garden work", "Saved later")
  await fs.writeFile(path.join(mine, TRACK), (await fs.readFile(path.join(mine, TRACK), "utf8")).replace("garden work", "Saved later"))
  const saved = await again(mine, TRACK)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(main(TRACK), wanted)
})

const commitOwnLog = async (root) => {
  await fs.mkdir(path.join(root, "track/result"))
  await fs.writeFile(path.join(root, "track/result/log.md"), HEADER + entry(2, "Own entry"))
  git(root, "add", ".")
  git(root, "commit", "-qm", "Own log")
}
const taskMoves = (root) => git(root, "mv", "track/outcome/task.md", "track/result/task.md")
const kept = (main, mine, place, entries) => {
  for (const words of entries) for (const text of [main(place), readFileSync(path.join(mine, place), "utf8")]) assert.equal(count(text, words), 1, `${words}:\n${text}`)
}
for (const [what, also] of [["the task's log on main", ""], ["the task's log on main, which it already holds", entry(1, "Their entry")]]) test(`a log this branch committed where a task moves is joined with ${what}`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await fs.mkdir(path.join(mine, "track/result"))
  await fs.writeFile(path.join(mine, "track/result/log.md"), HEADER + also + entry(2, "Own entry"))
  git(mine, "add", ".")
  git(mine, "commit", "-qm", "Own log")
  taskMoves(mine)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.merge_note, "Read track/result/log.md again before you edit it: it now also holds the entries main had in track/outcome/log.md, and what this branch had already committed in it is published too.")
  for (const text of [main("track/result/log.md"), await fs.readFile(path.join(mine, "track/result/log.md"), "utf8")]) {
    assert.equal(text.match(/Their entry/gu).length, 1)
    assert.equal(text.match(/Own entry/gu).length, 1)
  }
  assert.throws(() => main(LOG))
  assert.equal(git(mine, "status", "--porcelain"), "")
})

for (const [what, change, status] of [
  ["is added to", (text) => text + entry(3, "Draft"), "committed"],
  ["is rewritten", (text) => text.replace("Own entry", "Draft"), "commit_failed"],
]) test(`a log this branch committed where a task moves keeps a draft when it ${what} during the save`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  const there = path.join(mine, "track/result/log.md")
  await fs.mkdir(path.dirname(there))
  await fs.writeFile(there, HEADER + entry(2, "Own entry"))
  git(mine, "add", ".")
  git(mine, "commit", "-qm", "Own log")
  taskMoves(mine)
  const spawnGit = (command, args, options) => {
    if (args.includes("fetch")) writeFileSync(there, change(readFileSync(there, "utf8")))
    return spawnSync(command, args, options)
  }
  const answer = await saveFolder(mine, ["track"], { spawnGit })
  assert.equal(answer.status, status, JSON.stringify(answer))
  assert.match(await fs.readFile(there, "utf8"), /Draft/u)
  if (status === "committed") {
    assert.match(main("track/result/log.md"), /Their entry[\s\S]*Own entry/u)
    assert.doesNotMatch(main("track/result/log.md"), /Draft/u)
    return
  }
  assert.match(answer.commit.reason, /track\/result\/log\.md changed while Desk was saving it/u)
  assert.match(main(LOG), /Their entry/u)
})

for (const [how, leave] of [["removed", (root) => git(root, "rm", "-q", LOG)], ["moved away", (root) => git(root, "mv", "track/outcome", "track/result")]]) test(`a folder save leaves a log this branch ${how} in a commit as it is here and on main, and names it`, async () => {
  const { mine, theirs, main } = await fixture()
  leave(mine)
  git(mine, "commit", "-qm", "Own choice")
  await theirs(LOG, (text) => text + entry(3, "Their entry"))
  await fs.mkdir(path.join(mine, "track/outcome"), { recursive: true })
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const answer = await saveFolder(mine)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.branch_note, /track\/outcome\/log\.md/u)
  assert.equal(main(PLAN), "Plan\n")
  assert.match(main(LOG), /Their entry/u)
  assert.equal(existsSync(path.join(mine, LOG)), false)
})

for (const paths of [[LOG], ["track/outcome"]]) test(`a log this branch had edited can be deleted, unless main has changed it: ${paths}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  await fs.rm(path.join(mine, LOG))
  const answer = await saveFolder(mine, paths)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))

  const later = await fixture()
  await commitOwn(later.mine, LOG, (text) => text + entry(2, "Own entry"))
  await later.theirs(LOG, (text) => text + entry(3, "Their entry"))
  await fs.rm(path.join(later.mine, LOG))
  const refused = await saveFolder(later.mine, paths)
  assert.equal(refused.status, "commit_failed", JSON.stringify(refused))
  assert.match(refused.commit.reason, /has a newer track\/outcome\/log\.md/u)
  assert.match(later.main(LOG), /Their entry/u)
})

for (const [what, theirBack] of [["main never took in", null], ["another session put back on main", HEADER + entry(1, "Seed entry")]]) test(`a task renamed by the tool keeps main's log after this branch removed it, when that is a removal ${what}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  if (theirBack === null) {
    git(mine, "rm", "-q", LOG)
    git(mine, "commit", "-qm", "Own removal")
  } else {
    await fs.rm(path.join(mine, LOG))
    assert.equal((await saveFolder(mine, [LOG])).status, "committed")
    await theirs(LOG, () => theirBack)
  }
  await moveTaskWith(task_update, { deskRoot: mine, input: { track: "track", slug: "outcome", to_slug: "result" }, schedulePush: push })
  assert.match(main("track/result/log.md"), /Seed entry/u)
})

for (const moves of [true, false]) test(`a log another session started after this branch's removal reached main comes along ${moves ? "when its task moves" : "with its folder"}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await fs.rm(path.join(mine, LOG))
  assert.equal((await saveFolder(mine, [LOG])).status, "committed")
  await theirs(LOG, () => HEADER + entry(6, "New their entry"))
  await fs.mkdir(path.join(mine, "track/result"))
  if (moves) taskMoves(mine)
  else await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  const now = moves ? "track/result/log.md" : LOG
  assert.match(main(now), /New their entry/u)
  assert.match(await fs.readFile(path.join(mine, now), "utf8"), /New their entry/u)
})

for (const lines of [1, 60]) test(`a branch's own log text is shown when its task moves by hand and the session adds ${lines} lines`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  git(mine, "mv", "track/outcome", "track/result")
  appendFileSync(path.join(mine, "track/result/log.md"), entry(4, Array.from({ length: lines }, (_, i) => `Line ${i} of what this session wrote down.`).join("\n")))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /This branch added .*Own entry/u)
  assert.doesNotMatch(main(LOG), /Own entry/u)
})

const manyLines = Array.from({ length: 60 }, (_, i) => `Line ${i} of what this session wrote down.`).join("\n")
for (const by of ["the tool", "hand"]) test(`a branch's own track note is shown when the track is renamed by ${by} after much was added`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => `${text}\nOwn note\n`)
  const before = main(TRACK)
  appendFileSync(path.join(mine, TRACK), `\n${manyLines}\n`)
  git(mine, "add", TRACK)
  let answer
  if (by === "hand") {
    git(mine, "mv", "track", "garden")
    answer = await saveFolder(mine, ["track", "garden"])
  } else answer = await renameTrackWith(track_update, { deskRoot: mine, input: { slug: "track", rename_to: "garden" }, schedulePush: push })
  assert.match(JSON.stringify(answer), /This branch added .*Own note/u)
  assert.equal(main(TRACK), before)
  assert.throws(() => main("garden/track.md"))
})

for (const [what, change, card] of [
  ["its older entries are cut", (text) => text.replace(/## 2026-01-01[\s\S]*?(?=## 2026-01-02)/u, "") + entry(5, manyLines), ""],
  ["much is added to it and to the card", (text) => text + entry(5, manyLines), `\n${manyLines}\n`],
]) test(`a branch's own log text is shown when its task moves by hand and ${what}`, async () => {
  const { mine, main } = await fixture({ log: HEADER + entry(1, "One\n\nTwo\n\nThree\n\nFour") })
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  git(mine, "mv", "track/outcome", "track/result")
  const there = path.join(mine, "track/result/log.md")
  await fs.writeFile(there, change(await fs.readFile(there, "utf8")))
  appendFileSync(path.join(mine, "track/result/task.md"), card)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /This branch added .*Own entry/u)
  assert.doesNotMatch(main(LOG), /Own entry/u)
})

const OTHER = "track/result/log.md"
for (const lines of [1, 60]) for (const [what, own, prepare, to] of [
  ["where main has another session's log", "Own entry", async ({ mine, theirs }) => {
    await theirs(OTHER, () => HEADER + entry(5, "Another session's entry"))
    git(mine, "pull", "-q", "--no-rebase", "origin", "main")
  }, OTHER],
  ["and its words repeat an entry main has", "Seed entry", async () => {}, OTHER],
  ["under another file name", "Own entry", async () => {}, "track/result/history.md"],
]) test(`a branch's own log text is shown when the log moves ${what} and the session adds ${lines} lines`, async () => {
  const shared = await fixture()
  const { mine, main } = shared
  await commitOwn(mine, LOG, (text) => text + entry(2, own))
  await prepare(shared)
  await fs.mkdir(path.join(mine, "track/result"), { recursive: true })
  const more = entry(4, Array.from({ length: lines }, (_, i) => `Line ${i} of what this session wrote down.`).join("\n"))
  const there = existsSync(path.join(mine, to)) ? await fs.readFile(path.join(mine, to), "utf8") : ""
  await fs.writeFile(path.join(mine, to), there + (await fs.readFile(path.join(mine, LOG), "utf8")) + more)
  await fs.rm(path.join(mine, LOG))
  const before = main(LOG)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, new RegExp(`This branch added .*${own}`, "u"))
  assert.equal(main(LOG), before)
})

for (const line of ["", "Child session: child-0001\n\n"]) test(`a log this branch had edited can be deleted beside a new log for another task${line && " with the same child session"}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, `${line}Own entry`))
  await fs.rm(path.join(mine, LOG))
  await fs.mkdir(path.join(mine, "track/next"))
  await fs.writeFile(path.join(mine, "track/next/log.md"), HEADER + entry(3, `${line}Other work`))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
  assert.match(main("track/next/log.md"), /Other work/u)
})

for (const [what, change, shown] of [
  ["status", (text) => text.replace("status: active", "status: paused"), /status: paused/u],
  ["created date", (text) => text.replace("created: 2026-01-01", "created: 2026-01-05"), /created: 2026-01-05/u],
  ["heading", (text) => text.replace("## Notes", "## Own notes"), /## Own notes/u],
]) for (const more of ["", `\n${manyLines}\n`]) test(`a branch's own ${what} is shown when its track is renamed${more && " and much is added"}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, TRACK, change)
  const before = main(TRACK)
  git(mine, "mv", "track", "garden")
  appendFileSync(path.join(mine, "garden/track.md"), more)
  const answer = await saveFolder(mine, ["track", "garden"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, shown)
  assert.equal(main(TRACK), before)
  assert.throws(() => main("garden/track.md"))
})

for (const line of ["## Own heading only", "status: checked"]) test(`a branch's own log line "${line}" is shown when its task moves`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => `${text}\n${line}\n`)
  git(mine, "mv", "track/outcome", "track/result")
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, new RegExp(line, "u"))
  assert.throws(() => main(OTHER))
})

for (const [what, set] of [
  ["Git colours its output", (root) => git(root, "config", "color.ui", "always")],
  [".gitattributes calls every log binary", (root) => {
    writeFileSync(path.join(root, ".gitattributes"), "*.md -diff\n")
    git(root, "add", ".gitattributes")
    git(root, "commit", "-qm", "Attributes")
  }],
]) test(`a branch's own log text is shown when its task moves, much is added and ${what}`, async () => {
  const { mine, main } = await fixture()
  set(mine)
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  git(mine, "mv", "track/outcome", "track/result")
  appendFileSync(path.join(mine, OTHER), entry(4, manyLines))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Own entry/u)
  assert.throws(() => main(OTHER))
})

const edits = { "much is added": (text) => text + entry(5, manyLines), "a short entry is added": (text) => text + entry(5, "Later") }
for (const [what, change] of Object.entries(edits)) test(`an entry this branch took out is shown when its log moves and ${what}`, async () => {
  const { mine, main } = await fixture({ log: HEADER + entry(1, "Seed entry") + entry(2, "Second entry") })
  await commitOwn(mine, LOG, (text) => text.replace(entry(1, "Seed entry"), ""))
  git(mine, "mv", "track/outcome", "track/result")
  await fs.writeFile(path.join(mine, OTHER), change(await fs.readFile(path.join(mine, OTHER), "utf8")))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /took out .*Seed entry/u)
  assert.match(main(LOG), /Seed entry/u)
})

for (const more of ["", `\n${manyLines}\n`]) for (const [what, file, seed, change, shown] of [
  ["swap of two table rows", TRACK, {}, (text) => text.replace(/(\| \[a\].*\n)(\| \[b\].*\n)/u, "$2$1"), /a\/task\.md/u],
  ["repeat of a line", LOG, { log: HEADER + entry(1, "Tests pass.") }, (text) => `${text}\nTests pass.\n`, /Tests pass\./u],
  ["removal of a line that stands under another heading too", TRACK, { track: `${TABLE}\n## Blockers\n\nNone.\n\n## Risks\n\nNone.\n` }, (text) => text.replace("## Blockers\n\nNone.\n", "## Blockers\n"), /took out .*None\./u],
  ["entry in Hebrew", LOG, { log: HEADER + entry(1, "שלום") }, (text) => text + entry(2, "עולם"), /added/u],
]) test(`a branch's own ${what} is shown when the file moves${more && " and much is added"}`, async () => {
  const { mine, main } = await fixture(seed)
  await commitOwn(mine, file, change)
  const before = main(file)
  const [from, to] = file === TRACK ? ["track", "garden"] : ["track/outcome", "track/result"]
  git(mine, "mv", from, to)
  appendFileSync(path.join(mine, to, path.basename(file)), more)
  const answer = await saveFolder(mine, file === TRACK ? [from, to] : ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, shown)
  assert.equal(main(file), before)
})

test("a branch's own track status is shown when everything else in a small track is reworded in the rename", async () => {
  const small = "---\nschema_version: 1\ntitle: Track\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\nscope: garden work\n---\n\n# Track\n\n| Task | Status |\n|---|---|\n| [a](a/task.md) | processing |\n"
  const { mine, main } = await fixture({ track: small })
  await commitOwn(mine, TRACK, (text) => text.replace("status: active", "status: paused"))
  git(mine, "mv", "track", "garden")
  const there = path.join(mine, "garden/track.md")
  await fs.writeFile(there, (await fs.readFile(there, "utf8")).replace("title: Track", "title: Garden").replace("garden work", "yard work").replace("| processing |", "| done |"))
  const answer = await saveFolder(mine, ["track", "garden"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /status: paused/u)
  assert.equal(main(TRACK), small)
})

test("a branch's own child session line is shown when its task moves and the log's other line is corrected", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Child session: child-0001"))
  git(mine, "mv", "track/outcome", "track/result")
  await fs.writeFile(path.join(mine, OTHER), (await fs.readFile(path.join(mine, OTHER), "utf8")).replace("Seed entry", "Corrected entry"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Child session: child-0001/u)
  assert.throws(() => main(OTHER))
})

for (const [what, log, own, reworded, shown] of [
  ["entry it took out", HEADER + entry(1, "Seed entry") + entry(2, "Second entry"), (text) => text.replace(entry(2, "Second entry"), ""), (text) => text.replace("Seed entry", "Seed entry, corrected"), /took out .*Second entry/u],
  ["child session line under a shortened heading", HEADER + entry(1, "Seed entry"), (text) => text + entry(2, "Child session: child-0001"), (text) => text.replace("Seed entry", "Corrected").replace("2026-01-02 09:00", "2026-01-02"), /Child session: child-0001/u],
]) for (const more of ["", `\n${manyLines}\n`]) test(`a branch's own change is shown when its task moves${more && ", much is added"} and every other line is reworded: ${what}`, async () => {
  const { mine, main } = await fixture({ log })
  await commitOwn(mine, LOG, own)
  git(mine, "mv", "track/outcome", "track/result")
  await fs.writeFile(path.join(mine, OTHER), reworded(await fs.readFile(path.join(mine, OTHER), "utf8")) + more)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, shown)
  assert.equal(main(LOG), log)
})

test("a row this branch took out of a track is shown when the track is renamed and its other lines are reworded", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("| [b](b/task.md) | processing |\n", ""))
  git(mine, "mv", "track", "garden")
  const there = path.join(mine, "garden/track.md")
  await fs.writeFile(there, (await fs.readFile(there, "utf8")).replace("title: Track", "title: Garden").replace("garden work", "yard work").replace("Why it exists.", "Why it's here.").replace("| processing |", "| done |").replace("First note.", "Another note."))
  const answer = await saveFolder(mine, ["track", "garden"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /took out .*b\/task\.md/u)
  assert.equal(main(TRACK), TABLE)
})

for (const text of ["Unrelated work", manyLines]) test(`another session's log entry never lands in the log of a new task with a similar card, ${text === manyLines ? "however long" : "short"}`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (log) => log + entry(2, "Their entry"))
  await fs.mkdir(path.join(mine, "track/result"))
  taskMoves(mine)
  await fs.rm(path.join(mine, LOG))
  await fs.writeFile(path.join(mine, OTHER), `# Log\n${entry(4, text)}`)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(main(LOG), /Their entry/u)
  assert.throws(() => main(OTHER))
})

test("a moved log can be saved beside another task's log that says what an entry taken back here said", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Tests pass."))
  git(mine, "mv", "track/outcome", "track/result")
  await fs.writeFile(path.join(mine, OTHER), (await fs.readFile(path.join(mine, OTHER), "utf8")).replace(entry(2, "Tests pass."), ""))
  await fs.mkdir(path.join(mine, "track/next"))
  await fs.writeFile(path.join(mine, "track/next/log.md"), HEADER + entry(3, "Tests pass."))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.doesNotMatch(main(OTHER), /Tests pass/u)
})

test("a renamed track can be saved beside a plan that repeats one of its lines once the branch's change is undone", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("First note.", "Own wording."))
  git(mine, "mv", "track", "garden")
  const there = path.join(mine, "garden/track.md")
  await fs.writeFile(there, (await fs.readFile(there, "utf8")).replace("Own wording.", "First note."))
  await fs.writeFile(path.join(mine, "garden/plan.md"), "# Plan\n\nWhy it exists.\n")
  const answer = await saveFolder(mine, ["track", "garden"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(main("garden/track.md"), /First note\./u)
})

test("a branch's own track text is shown when every part of the renamed track is edited too", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, TRACK, (text) => text.replace("status: active", "status: paused"))
  const before = main(TRACK)
  git(mine, "mv", "track", "garden")
  const there = path.join(mine, "garden/track.md")
  const text = await fs.readFile(there, "utf8")
  await fs.writeFile(there, text.replace("scope: garden work", "scope: yard work").replace("Why it exists.", "Why it's here.").replace("| [a](a/task.md) | processing |", "| [a](a/task.md) | done |").replace("First note.", "Another note."))
  const answer = await saveFolder(mine, ["track", "garden"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /status: paused/u)
  assert.equal(main(TRACK), before)
})

for (const [what, own, kept] of [["some of its paragraphs", "One\n\nTwo\n\nThree", "One\n\nTwo"], ["one routine sentence", "Tests pass.", "Tests pass."]]) test(`a branch's own log text is shown when its log is deleted and a summary keeps ${what}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, own))
  await fs.rm(path.join(mine, LOG))
  await fs.writeFile(path.join(mine, "track/outcome/history.md"), `# History\n\n${kept}\n`)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, new RegExp(`This branch added .*${kept.split("\n")[0]}`, "u"))
  assert.throws(() => main("track/outcome/history.md"))
})

test("a branch's own log text is shown when its log is split over two files", async () => {
  const seed = HEADER + entry(1, "Seed entry") + entry(2, "Second entry")
  const { mine, main } = await fixture({ log: seed })
  await commitOwn(mine, LOG, (text) => text + entry(3, "Own entry"))
  await fs.rm(path.join(mine, LOG))
  await fs.mkdir(path.join(mine, "track/result"))
  await fs.writeFile(path.join(mine, OTHER), seed)
  await fs.writeFile(path.join(mine, "track/result/history.md"), `Own entry\n\n${manyLines}\n`)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /This branch added .*Own entry/u)
  assert.throws(() => main("track/result/history.md"))
})

for (const [what, shared] of [["code fence", "```\n---\n```"], ["child session", "Child session: child-0001"]]) test(`a log this branch had edited can be deleted beside an unrelated plan with the same ${what}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, `Own entry\n\n${shared}`))
  await fs.rm(path.join(mine, LOG))
  await fs.mkdir(path.join(mine, "track/next"))
  await fs.writeFile(path.join(mine, "track/next/plan.md"), `# Plan\n\nOther work\n\n${shared}\n`)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
  assert.match(main("track/next/plan.md"), /Other work/u)
})

test("a log this branch had edited can be deleted beside one that only quotes part of its line", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  await fs.rm(path.join(mine, LOG))
  await fs.mkdir(path.join(mine, "track/next"))
  await fs.writeFile(path.join(mine, "track/next/log.md"), HEADER + entry(3, "Own entry was the wrong idea"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
  assert.match(main("track/next/log.md"), /wrong idea/u)
})

test("a log in which this branch changed only blank lines can be deleted beside one that repeats a line", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text.replace("Seed entry\n", "Seed entry\n\n"))
  await fs.rm(path.join(mine, LOG))
  await fs.mkdir(path.join(mine, "track/next"))
  await fs.writeFile(path.join(mine, "track/next/plan.md"), "# Plan\n\nSeed entry\n")
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
})

test("a log this branch had emptied can be deleted", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, () => HEADER)
  await fs.rm(path.join(mine, LOG))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
})

test("a log this branch had only shortened can be deleted", async () => {
  const { mine, main } = await fixture({ log: HEADER + entry(1, "Seed entry") + entry(2, "Second entry") })
  await commitOwn(mine, LOG, (text) => text.replace(entry(2, "Second entry"), ""))
  await fs.rm(path.join(mine, LOG))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.throws(() => main(LOG))
})

test("a joined log is still named once when main outruns the push", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await commitOwnLog(mine)
  taskMoves(mine)
  let raced = false
  const spawnGit = (command, args, options) => {
    const late = !raced && args.includes("push")
    raced ||= late
    return late ? { status: 1, stdout: "", stderr: "! [rejected] (fetch first)" } : spawnSync(command, args, options)
  }
  const answer = await saveFolder(mine, ["track"], { spawnGit })
  assert.equal(raced, true)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.merge_note, "Read track/result/log.md again before you edit it: it now also holds the entries main had in track/outcome/log.md, and what this branch had already committed in it is published too.")
  for (const words of [/Their entry/gu, /Own entry/gu]) assert.equal(main(OTHER).match(words).length, 1)
})

// The old log grows on main while the save is being pushed, once Desk has joined it with the one at the new place.
for (const [what, setUp, move, words] of [
  ["committed here", async ({ mine, theirs }) => {
    await theirs(LOG, () => HEADER + entry(1, "Their entry"))
    await commitOwnLog(mine)
  }, taskMoves, ["Their entry", "Own entry"]],
  ["new on main", async ({ theirs }) => {
    await theirs(LOG, () => HEADER + entry(1, "Seed entry") + entry(2, "Their entry"))
    await theirs(OTHER, () => HEADER.replace("outcome", "result") + entry(2, "Their result entry"))
  }, (mine) => git(mine, "mv", "track/outcome", "track/result"), ["Seed entry", "Their entry", "Their result entry"]],
]) for (const lands of [true, false]) test(`every entry is kept once when the old log grows on main during ${lands ? "the push" : "a refused push"} and the log at the new place is ${what}`, async () => {
  const desk = await fixture(what === "new on main" ? {} : { log: null })
  const { mine, other, main } = desk
  await setUp(desk)
  move(mine)
  let raced = false
  const spawnGit = (command, args, options) => {
    if (!args.includes("push")) return spawnSync(command, args, options)
    if (!raced) {
      raced = true
      appendFileSync(path.join(other, LOG), entry(3, "Their later entry"))
      git(other, "commit", "-qam", "Another session")
      git(other, "push", "-q", "origin", "main")
    }
    return lands ? spawnSync(command, args, options) : { status: 1, stdout: "", stderr: "no" }
  }
  let answer = await saveFolder(mine, ["track"], { spawnGit })
  assert.equal(raced, true)
  if (lands) assert.equal(answer.merge_note.split("track/outcome/log.md").length, 2, answer.merge_note)
  else {
    assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
    answer = await saveFolder(mine, ["track"])
  }
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  kept(main, mine, OTHER, [...words, "Their later entry"])
  assert.throws(() => main(LOG))
})

test("the note on a joined log claims nothing of this branch's for text it took in from main", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(OTHER, () => HEADER + entry(1, "Their first entry"))
  await fs.writeFile(path.join(mine, PLAN), "Own plan\n")
  git(mine, "add", PLAN)
  git(mine, "commit", "-qm", "Own plan", "--", PLAN)
  git(mine, "pull", "-q", "--no-rebase", "origin", "main")
  await theirs(LOG, () => HEADER + entry(2, "Their later entry"))
  taskMoves(mine)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.merge_note, "Read track/result/log.md again before you edit it: it now also holds the entries main had in track/outcome/log.md.")
  for (const words of [/Their first entry/gu, /Their later entry/gu]) assert.equal(main(OTHER).match(words).length, 1)
})

for (const what of ["the old log", "the search for its lines", "the new log"]) test(`a save publishes nothing when Git can't read whether a removed log's own text is in its new place: ${what}`, async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  const own = git(mine, "rev-parse", `HEAD:${LOG}`).trim()
  // Its card stays, so that Desk has to look for the lines.
  await fs.mkdir(path.join(mine, "track/result"))
  git(mine, "mv", LOG, OTHER)
  appendFileSync(path.join(mine, "track/result/log.md"), entry(4, manyLines))
  const wanted = { "the old log": ["cat-file", own], "the search for its lines": ["grep"], "the new log": ["cat-file", git(mine, "hash-object", "track/result/log.md").trim()] }[what]
  const spawnGit = (command, args, options) => wanted.every((arg) => args.includes(arg)) ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  const answer = await saveFolder(mine, ["track"], { spawnGit })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Git could not read track\/outcome\/log\.md/u)
  assert.doesNotMatch(main(LOG), /Own entry/u)
})

test("the note on a joined log names the branch's own text when this session also added to that log", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await commitOwnLog(mine)
  taskMoves(mine)
  appendFileSync(path.join(mine, "track/result/log.md"), entry(4, "Session entry"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.merge_note, /what this branch had already committed in it is published too/u)
  assert.match(main("track/result/log.md"), /Their entry[\s\S]*Own entry[\s\S]*Session entry/u)
})

test("a branch's own log text is shown when a log is started afresh where its task moved", async () => {
  const { mine, main } = await fixture()
  await commitOwn(mine, LOG, (text) => text + entry(2, "Own entry"))
  await fs.mkdir(path.join(mine, "track/result"))
  taskMoves(mine)
  git(mine, "rm", "-q", LOG)
  await fs.writeFile(path.join(mine, "track/result/log.md"), HEADER + entry(4, "Restarted"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Own entry/u)
  assert.throws(() => main("track/result/log.md"))
})

// Another session's entry in the log at the new place stays, whether this save would have listed that log or not, and whichever log Git lists first.
for (const [what, there, edits] of [["", "result"], [" and this session added to it", "result", true], [" and sorts first", "alpha"], [" and sorts first and this session added to it", "alpha", true]]) test(`an entry another session added where a task moves stays when that log was committed here${what}`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  const place = `track/${there}/log.md`
  await theirs(place, () => HEADER + entry(1, "Their first entry"))
  git(mine, "pull", "-q", "--ff-only", "origin", "main")
  await theirs(place, (text) => text + entry(2, "Their newer entry"))
  await theirs(LOG, () => HEADER + entry(3, "Their outcome entry"))
  git(mine, "mv", "track/outcome/task.md", path.posix.join(path.posix.dirname(place), "task.md"))
  if (edits) appendFileSync(path.join(mine, place), entry(4, "Session entry"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const words of ["Their first entry", "Their newer entry", "Their outcome entry", ...(edits ? ["Session entry"] : [])]) {
    assert.equal(count(main(place), words), 1, words)
    assert.equal(count(readFileSync(path.join(mine, place), "utf8"), words), 1, words)
  }
  assert.match(answer.merge_note, /now also holds the entries main had in track\/outcome\/log\.md/u)
  assert.match(answer.merge_note, /another session had changed it on main/u)
  assert.throws(() => main(LOG))
})

const QUOTED = `${FENCE}\n# Log: track/other\n\nAppend-only.\n${FENCE}`
for (const [what, their, own, at = 3] of [
  ["both sessions quote", `They saw:\n\n${QUOTED}`, `I saw this title:\n\n${QUOTED}`],
  ["only this session quotes", "Their entry", `I saw this title:\n\n${QUOTED}`],
  ["both sessions start an entry at the same minute with", "# Log: track/third\n\nAppend-only.\n\nTheirs", "# Log: track/other\n\nAppend-only.", 2],
  ["this session quotes twice", "Their entry", `I saw this title:\n\n${QUOTED}\n\nAnd again:\n\n${QUOTED}`],
]) for (const log of [undefined, null]) test(`log entries stay exactly as written when ${what} another log's title${log === null ? " and each starts the log" : ""}`, async () => {
  const { mine, theirs, main } = await fixture({ log })
  await theirs(LOG, (text) => (text || HEADER) + entry(2, their))
  const before = log === null ? HEADER : await fs.readFile(path.join(mine, LOG), "utf8")
  await fs.writeFile(path.join(mine, LOG), before + entry(at, own))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const words of [entry(2, their), entry(at, own)]) assert.equal(count(main(LOG), words), 1, main(LOG))
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), main(LOG))
})

for (const [what, their, own] of [
  ["one more character", "Done", "Done."],
  ["one character less", "Build 12", "Build 1"],
  ["another quoted header", "Same\n\n# Log: track/other\n\nAppend-only.", "Same\n\n# Log: track/other\n\nAppend-only record."],
]) test(`an entry that differs from another session's by ${what} is published as written`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(2, their) + entry(3, "Their later entry"))
  await fs.writeFile(path.join(mine, LOG), HEADER + entry(2, own))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const words of [entry(2, their), entry(2, own), entry(3, "Their later entry")]) assert.equal(count(main(LOG), words), 1, main(LOG))
})

test("a save is refused when the old log had no entries and the card moves to a log about something else", async () => {
  const { mine, theirs, main } = await fixture({ log: "# Log\n" })
  await theirs(LOG, (text) => text + "\nMore about this log.\n")
  appendFileSync(path.join(mine, LOG), "\nMine.\n")
  assert.equal((await saveFolder(mine, ["track"])).status, "committed")
  const old = main(LOG)
  await theirs(LOG, (text) => text + entry(4, "Late"))
  await fs.mkdir(path.join(mine, "track/result"), { recursive: true })
  await fs.rename(path.join(mine, "track/outcome/task.md"), path.join(mine, "track/result/task.md"))
  await fs.unlink(path.join(mine, LOG))
  await fs.writeFile(path.join(mine, OTHER), old + entry(5, "Something else"))
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(main(LOG), /Late/u)
  assert.throws(() => main(OTHER))
})

test("words after a quoted title stay under their own entry when both sessions start a log with the same words", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(2, "Same words") + entry(3, "Their later entry"))
  const own = entry(2, "Same words\n\n# Log: track/other\n\nTail words.")
  await fs.writeFile(path.join(mine, LOG), HEADER + own)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(count(main(LOG), own), 1, main(LOG))
})

// This session takes out a log Desk had published from here, and another session's newer entry in it is on main.
for (const [what, place, there] of [
  ["a new task has a card like the old one's", "track/second/log.md", null],
  ["the card moves to a new log about something else", OTHER, null],
  ["the card moves to another session's log", OTHER, "main"],
]) for (const saved of [true, false]) test(`a save is refused and main keeps every entry when a log is taken out and ${what}${saved ? "" : ", after a refused push"}`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  appendFileSync(path.join(mine, LOG), entry(3, "Mine"))
  assert.equal((await saveFolder(mine, ["track"], saved ? {} : { spawnGit: refusing })).status, saved ? "committed" : "commit_failed")
  await theirs(LOG, (text) => text + entry(4, "Late"))
  if (there) await theirs(place, () => HEADER.replace("outcome", "result") + entry(1, "Another job"))
  await fs.mkdir(path.join(mine, path.dirname(place)), { recursive: true })
  await fs.rename(path.join(mine, "track/outcome/task.md"), path.join(mine, path.dirname(place), "task.md"))
  await fs.unlink(path.join(mine, LOG))
  if (!there) await fs.writeFile(path.join(mine, place), HEADER.replace("outcome", "second") + entry(5, "Something else"))
  const before = main(LOG)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /origin\/main has a newer track\/outcome\/log\.md that Desk can't join with this save/u)
  assert.equal(main(LOG), before)
  if (there) assert.doesNotMatch(main(place), /Late/u)
  else assert.throws(() => main(place))
})

// Git lists files in the order of their text, so each case runs with several texts.
for (const slug of ["result", "early"]) for (const at of [1, 2, 3, 4]) test(`two logs that are both new on main are both kept when a task moves by hand to ${slug} (${at})`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  const place = `track/${slug}/log.md`
  await theirs(LOG, () => HEADER + entry(at, "Their outcome entry"))
  await theirs(place, () => HEADER.replace("outcome", slug) + entry(at, "Their other entry"))
  await fs.mkdir(path.join(mine, `track/${slug}`), { recursive: true })
  git(mine, "mv", "track/outcome/task.md", `track/${slug}/task.md`)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  kept(main, mine, place, ["Their outcome entry", "Their other entry"])
  assert.match(answer.merge_note, /now also holds the entries main had in track\/outcome\/log\.md/u)
  assert.throws(() => main(LOG))
})

for (const whole of [true, false]) for (const at of [2, 3, 4, 5]) test(`new entries in both logs are kept when ${whole ? "a task's folder" : "only a log"} moves to a place where main has a new log (${at})`, async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text + entry(at, "Their outcome entry"))
  await theirs(OTHER, () => HEADER.replace("outcome", "result") + entry(at, "Their result entry"))
  if (!whole) await fs.mkdir(path.join(mine, "track/result"), { recursive: true })
  if (whole) git(mine, "mv", "track/outcome", "track/result")
  else git(mine, "mv", LOG, OTHER)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  kept(main, mine, OTHER, ["Seed entry", "Their outcome entry", "Their result entry"])
  assert.match(answer.merge_note, /track\/result\/log\.md/u)
})

for (const [what, start] of [["", HEADER], [" that only have a title", "# Log: track/outcome\n"]]) test(`a save repeated after a refused push has each entry of two joined logs${what} once`, async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(OTHER, () => start.replace("outcome", "result") + entry(1, "Their first entry"))
  git(mine, "pull", "-q", "--ff-only", "origin", "main")
  await theirs(LOG, () => start + entry(3, "Their outcome entry"))
  taskMoves(mine)
  assert.equal((await saveFolder(mine, ["track"], { spawnGit: refusing })).status, "commit_failed")
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  kept(main, mine, OTHER, ["Their first entry", "Their outcome entry"])
})

for (const line of ["", "Append-only.\n\n"]) test(`joining a log again into one that has it changes nothing${line ? "" : " when they only have titles"}, whichever has grown`, async () => {
  const { mine } = await fixture({ log: null })
  const join = (base, main, own) => joinTexts({ name: "log.md", base, main, mine: own, top: mine, gitDir: path.dirname(mine), spawnGit: spawnSync }).text
  const one = `# Log: track/one\n\n${line}## 2026-01-01 00:00\n\nfirst\n`, two = `# Log: track/two\n\n${line}## 2026-01-02 00:00\n\nsecond\n`, late = "\n## 2026-01-03 00:00\n\nlate\n"
  const joined = join(null, one, two)
  const once = (text, ...parts) => { for (const part of ["# Log: track/one", "# Log: track/two", "\nfirst\n", "\nsecond\n", ...parts]) assert.equal(`${text}`.split(part).length, 2, `${part}\n${text}`) }
  once(joined)
  for (const same of [two, one, joined]) assert.equal(join(null, joined, same), joined)
  for (const [base, main, own] of [[null, joined, two + late], [null, joined, one + late], [null, one + late, joined], [null, two + late, joined], [one, one + late, joined]]) once(join(base, main, own), "\nlate\n")
  // Words added under an entry stay there, whatever follows on either side.
  const under = join(one, one + late, `${one}more on it\n\n${two}`)
  once(under, "\nlate\n", "first\nmore on it\n")
  // A line of main's that only starts with the same words isn't that line.
  assert.deepEqual(join(one, `${one}checked again\n`, `${one}checked\n`).match(/^checked.*$/gmu).sort(), ["checked", "checked again"])
})

test("a save publishes nothing when Git can't say whether main has the log where a task moves", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(OTHER, () => HEADER + entry(1, "Their first entry"))
  git(mine, "pull", "-q", "--ff-only", "origin", "main")
  await theirs(OTHER, (text) => text + entry(2, "Their newer entry"))
  await theirs(LOG, () => HEADER + entry(3, "Their outcome entry"))
  const before = [LOG, OTHER].map(main)
  taskMoves(mine)
  let asked = 0
  const spawnGit = (command, args, options) => {
    if (!args.includes("ls-tree") || args.includes("HEAD") || !args.at(-1).endsWith(OTHER)) return spawnSync(command, args, options)
    asked += 1
    return { status: null, error: new Error("timed out"), stdout: "", stderr: "" }
  }
  const answer = await saveFolder(mine, ["track"], { spawnGit })
  assert.equal(asked, 1)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /did not say whether track\/result\/log\.md is on the default branch/u)
  assert.deepEqual([LOG, OTHER].map(main), before)
})

test("a branch's own entry where a task moves is shown when main has that log too", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(OTHER, () => HEADER + entry(1, "Their first entry"))
  git(mine, "pull", "-q", "--ff-only", "origin", "main")
  await commitOwn(mine, OTHER, (text) => text + entry(2, "Own entry"))
  await theirs(OTHER, (text) => text + entry(3, "Their newer entry"))
  await theirs(LOG, () => HEADER + entry(4, "Their outcome entry"))
  const before = [LOG, OTHER].map(main)
  taskMoves(mine)
  const answer = await saveFolder(mine, ["track"])
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /added "## 2026-01-02 09:00\\nOwn entry"/u)
  assert.match(answer.commit.reason, /track\/result\/log\.md/u)
  assert.deepEqual([LOG, OTHER].map(main), before)
})

test("a log whose removal is staged where the tool moves its task is not taken for one that is still there", async () => {
  const { mine, theirs, main } = await fixture({ log: null })
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await commitOwnLog(mine)
  git(mine, "rm", "-q", "track/result/log.md")
  await moveTaskWith(task_update, { deskRoot: mine, input: { track: "track", slug: "outcome", to_slug: "result" }, schedulePush: push })
  assert.equal(main("track/result/log.md").includes("Their entry"), true)
  assert.doesNotMatch(main("track/result/log.md"), /Own entry/u)
})

test("a folder save publishes nothing when Git is cut off before it says which logs this branch removed", async () => {
  const { mine, main } = await fixture()
  git(mine, "rm", "-q", LOG)
  git(mine, "commit", "-qm", "Own removal")
  await fs.mkdir(path.join(mine, "track/outcome"), { recursive: true })
  await fs.writeFile(path.join(mine, PLAN), "Plan\n")
  const spawnGit = (command, args, options) => args.some((arg) => arg.endsWith("...HEAD")) ? { status: null, error: new Error("timed out"), stdout: "", stderr: "" } : spawnSync(command, args, options)
  const answer = await saveFolder(mine, undefined, { spawnGit })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /track\/outcome\/log\.md is on origin\/main and not here, and Desk had no time to see/u)
  assert.throws(() => main(PLAN))
  assert.equal(existsSync(path.join(mine, LOG)), false)
})

for (const [what, change, says] of [
  ["took out an entry main has", (text) => text.replace(entry(1, "Seed entry"), ""), /took out "## 2026-01-01 09:00\\nSeed entry"/u],
  ["added words main has in another entry", (text) => text.replace("Seed entry", "$&\n\nTheir words"), /added "## 2026-01-01 09:00\\nTheir words"/u],
]) test(`a save of a log is shown, not undone, when the branch ${what}`, async () => {
  const { mine, theirs, main } = await fixture()
  await commitOwn(mine, LOG, change)
  await theirs(LOG, (text) => text + entry(2, "Their words"))
  const before = main(LOG)
  await fs.appendFile(path.join(mine, LOG), entry(3, "Saved later"))
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  const answer = await again(mine, LOG)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, says)
  assert.equal(main(LOG), before)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), here)
})
}
