// Saves from a worktree after a reset, an amend, a rebase or an undo there (#4472).
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { git, remoteFixture, push, follow, refused, diverged, posix, cutOffAnswer, refusingHook } from "./_desk_save_worktree.js"

export function tests(test) {
const published = async ({ write, save, show }, text) => {
  await write("a.md", text)
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), text.trim())
}
const takeIn = (worktree) => {
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "theirs", "-m", "Merge", "origin/main"])
}
const amend = async ({ worktree, write }, text) => {
  await write("a.md", text)
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
}
const kinds = [["a branch with a commit of its own", diverged], ["a branch that follows its saves", remoteFixture]]

for (const [kind, start] of kinds) for (const how of ["a merge", "the steps of a refused save"]) for (const byHand of [false, true]) test(`on ${kind}, an undo it took in by ${how} stands after a reset to before that${byHand ? " and a commit" : ""}`, posix, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "1\n"))
  if (how === "a merge") takeIn(worktree)
  else {
    await write("a.md", "1\nbad\nmore\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await published(fixture, "1\nok\n")
  git(worktree, ["reset", "-q", "--hard", bad])
  if (byHand) {
    await write("a.md", "1\nbad\nb\n")
    git(worktree, ["commit", "-qam", "By hand"])
  }
  await write("a.md", "1\nbad\nb\nc\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1\nok")
})

test("an undo of an amended save stands after a reset to the amended commit", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await amend(fixture, "1\nbad, amended\n")
  const amended = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  git(worktree, ["reset", "-q", "--hard", amended])
  await write("a.md", "1\nbad, amended\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1\nok")
})

for (const [kind, start] of kinds) test(`on ${kind}, a merge that undid its save stands after a reset to that save`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  git(root, ["branch", "behind"])
  await published(fixture, "1\n")
  const saved = git(worktree, ["rev-parse", "HEAD"])
  git(root, ["pull", "-q", "origin", "main"])
  git(root, ["switch", "-q", "behind"])
  await fs.writeFile(path.join(root, "b.md"), "theirs\n")
  git(root, ["add", "b.md"])
  git(root, ["commit", "-qm", "Another session"])
  git(root, ["merge", "-q", "-s", "ours", "-m", "Keep ours", "main"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  assert.equal(show("a.md"), "a")
  takeIn(worktree)
  await published(fixture, "a\nok\n")
  git(worktree, ["reset", "-q", "--hard", saved])
  await write("a.md", "1\nc\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\nok")
})

for (const [kind, start] of kinds) for (const undone of [false, true]) test(`on ${kind}, ${undone ? "a push that undoes a save stands" : "the next save goes through"} after \`git reset --soft\` undid the save's commit`, async () => {
  const fixture = await start({ "a.md": "a\nkept\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\nkept\n")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (!undone) return published(fixture, "1\nkept\n2\n")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "a\nkept\n"))
  await write("a.md", "1\nkept\n2\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\nkept")
})

test("a save that deleted a file and was undone with `git reset --soft` doesn't stop a new file of that name", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await fs.rm(fixture.at("a.md"))
  assert.equal((await fixture.save(["a.md"])).status, "committed")
  git(fixture.worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await published(fixture, "new\n")
})

for (const [kind, start] of kinds) test(`from ${kind}, a new branch amends its save and goes on, and a push after that still stands`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\n")
  for (const name of ["next", "last"]) {
    git(worktree, ["switch", "-qc", name])
    for (const text of ["2", "3"]) {
      await amend(fixture, `${name} ${text} amended\n`)
      await published(fixture, `${name} ${text}\n`)
    }
  }
  await amend(fixture, "amended last\n")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "1\n"))
  await write("a.md", "4\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1")
})

for (const back of [false, true]) test(`an edit, a deletion and a new file of one name whose pull requests land in order ${back ? "don't hide that somebody put the file back" : "don't stop a save"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await write("a.md", "edited\n")
  git(worktree, ["commit", "-qam", "Edit"])
  git(worktree, ["rm", "-q", "a.md"])
  git(worktree, ["commit", "-qm", "Delete"])
  await write("a.md", "new\n")
  git(worktree, ["add", "a.md"])
  git(worktree, ["commit", "-qm", "New"])
  await push(root, (theirs) => theirs("a.md", "edited\n"))
  git(worktree, ["fetch", "-q", "origin"])
  spawnSync("git", ["-C", worktree, "merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  await write("a.md", "new\n")
  git(worktree, ["add", "a.md"])
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "Keep the new file"])
  await push(root, () => fs.rm(path.join(root, "a.md")))
  if (back) await push(root, (theirs) => theirs("a.md", "edited\n"))
  await write("a.md", "new\nmore\n")
  const answer = await save(["a.md"])
  if (back) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), back ? "edited" : "new\nmore")
})

test("somebody's edit that their own merge dropped doesn't stop a save after an amend", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root } = fixture
  git(root, ["branch", "behind"])
  await push(root, (theirs) => theirs("b.md", "b\n"))
  git(root, ["switch", "-q", "behind"])
  await fs.writeFile(path.join(root, "a.md"), "dropped\n")
  git(root, ["commit", "-qam", "An edit"])
  git(root, ["merge", "-q", "--no-commit", "main"])
  git(root, ["checkout", "main", "--", "a.md"])
  git(root, ["commit", "-qm", "Merge without the edit"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  for (const text of ["1\n", "2\n", "3\n"]) {
    await published(fixture, text)
    await amend(fixture, `${text}amended\n`)
  }
})

test("an amend after a save whose answer was cut off doesn't stop the next save", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save } = fixture
  await write("a.md", "1\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await write("a.md", "2\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(true) })).status, "committed")
  assert.equal(show("a.md"), "2")
  await amend(fixture, "2 amended\n")
  await published(fixture, "3\n")
})

// Makes the last save's note what an earlier Desk left: only the last one, without the commits it made.
const asEarlierDesk = async (worktree) => {
  const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
  for (const name of await fs.readdir(folder)) {
    const { published: [last] } = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
    delete last.made
    await fs.writeFile(path.join(folder, name), JSON.stringify({ published: last }))
  }
}

test("a note that an earlier Desk left doesn't stop a save from a new branch", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "1\n")
  await asEarlierDesk(worktree)
  git(worktree, ["switch", "-qc", "next"])
  await published(fixture, "2\n")
  await published(fixture, "3\n")
})

const byHand = async ({ worktree, write }, text) => {
  await write("a.md", text)
  git(worktree, ["commit", "-qam", "By hand"])
}
const stands = async ({ write, save, show }, text, theirs) => {
  await write("a.md", text)
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), theirs)
}

for (const [kind, start] of kinds) for (const whose of ["its own", "somebody's"]) for (const reset of [true, false]) test(`on ${kind}, a revert of ${whose} edit ${reset ? "stands after a reset to before that" : "it took in doesn't stop a save"}`, posix, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  const pushText = async (text) => { git(root, ["pull", "-q", "origin", "main"]); await push(root, (theirs) => theirs("a.md", text)) }
  if (whose === "its own") {
    await byHand(fixture, "a\nX\n")
    await pushText("a\nX\n")
  } else {
    await pushText("a\nX\n")
    await write("a.md", "a\nmine\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  const edited = git(worktree, ["rev-parse", "HEAD"])
  await pushText("a\n")
  takeIn(worktree)
  await published(fixture, "a\nok\n")
  if (!reset) return published(fixture, "a\nok\nmore\n")
  git(worktree, ["reset", "-q", "--hard", edited])
  await stands(fixture, "a\nX\nb\n", "a\nok")
})

for (const first of [published, byHand]) for (const then of [amend, byHand]) for (const reset of [true, false]) test(`${then === amend ? "an amend" : "a commit"} ${reset ? "after a reset to before an undo doesn't hide it" : "on top of an undo doesn't stop a save"}, with the first text ${first === published ? "saved" : "committed by hand"}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await first(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  if (reset) git(worktree, ["reset", "-q", "--hard", bad])
  await then(fixture, reset ? "1\nbad\nb\n" : "1\nok\nb\n")
  if (reset) await stands(fixture, "1\nbad\nb\nc\n", "1\nok")
  else await published(fixture, "1\nok\nb\nc\n")
})

for (const how of ["an amend", "an amend of another file", "a reset"]) test(`${how} after this branch put its own text back over an undo ${how === "a reset" ? "to before that doesn't hide the undo" : "doesn't stop a save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  const first = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await write("a.md", "1\nmine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  await published(fixture, "1\n")
  if (how === "an amend of another file") {
    await write("b.md", "forgotten\n")
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
    return published(fixture, "1\n3\n")
  }
  await published(fixture, "1\n2\n")
  if (how === "an amend") {
    await amend(fixture, "1\n2 amended\n")
    return published(fixture, "1\n2 amended\n3\n")
  }
  git(worktree, ["reset", "-q", "--hard", first])
  await stands(fixture, "1\n3\n", "1\n2")
})

for (const [kind, start] of kinds) for (const [what, text] of [["reworded", "title\nstatus: final\nowner\n"], ["partly removed", "title\nstatus: draft\n"], ["added to", "title\nstatus: draft\nowner\nmore\n"]]) for (const theirs of [false, true]) test(`on ${kind}, text ${what} after \`git reset --soft\` undid its save ${theirs ? "doesn't hide a push" : "is saved"}`, async () => {
  const fixture = await start({ "a.md": "title\nstatus: a\n" })
  const { root, worktree } = fixture
  await published(fixture, "title\nstatus: draft\nowner\n")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (!theirs) return published(fixture, text)
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (write) => write("a.md", "title\nstatus: a\n"))
  await stands(fixture, text, "title\nstatus: a")
})

for (const squashed of [true, false]) test(`two saves undone one by one with \`git reset --soft\`${squashed ? " and committed as one" : ""} don't stop the next save`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "1\n")
  await published(fixture, "2\n")
  for (const _ of [1, 2]) git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (squashed) git(worktree, ["commit", "-qm", "Both"])
  await published(fixture, "3\n")
})

test("a rebase of this branch's saves doesn't stop the next one", async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { worktree, pushLatest } = fixture
  await pushLatest((theirs) => theirs("b.md", "theirs\n"))
  await published(fixture, "1\n")
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "Later"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["rebase", "-q", "--reapply-cherry-picks", "origin/main~1"])
  await published(fixture, "2\n")
})

for (const undone of [false, true]) test(`a rebase that folds a save into later work ${undone ? "doesn't hide a push that undoes it" : "doesn't stop the next save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await published(fixture, "1\n")
  await byHand(fixture, "2\n")
  git(worktree, ["-c", "sequence.editor=sed -i.bak '2s/^pick/fixup/'", "rebase", "-q", "-i", "HEAD~2"])
  if (undone) await pushLatest((theirs) => theirs("a.md", "a\n"))
  await (undone ? stands(fixture, "3\n", "a") : published(fixture, "3\n"))
})

for (const [what, name] of [["a new file", "n.md"], ["text that replaced a line", "a.md"]]) test(`${what}, added to and committed by hand after \`git reset --soft\` undid its save, is saved`, async () => {
  const { worktree, write, save, show } = await diverged({ "a.md": "a\n" })
  await write(name, "1\n")
  assert.equal((await save([name])).status, "committed")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await write(name, "1\nmore\n")
  git(worktree, ["add", name])
  git(worktree, ["commit", "-qm", "By hand"])
  await write(name, "1\nmore\nagain\n")
  const answer = await save([name])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show(name), "1\nmore\nagain")
})

for (const keep of ["1\n", "dropped\n"]) test(`somebody's edit that their merge ${keep === "1\n" ? "dropped doesn't stop" : "kept stops"} a save of work that lands in order`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  git(root, ["branch", "older"])
  for (const text of ["1\n", "2\n", "3\n"]) await byHand(fixture, text)
  await push(root, (theirs) => theirs("a.md", "1\n"))
  git(root, ["switch", "-q", "older"])
  await fs.writeFile(path.join(root, "a.md"), "dropped\n")
  git(root, ["commit", "-qam", "Dropped"])
  spawnSync("git", ["-C", root, "merge", "-q", "main"])
  await fs.writeFile(path.join(root, "a.md"), keep)
  git(root, ["commit", "-qam", "Merge"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  git(root, ["switch", "-q", "main"])
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "2\n"))
  if (keep === "1\n") return published(fixture, "3\nmore\n")
  await write("a.md", "3\nmore\n")
  refused(await save(["a.md"]), "a.md")
})

for (const reset of [true, false]) test(`a new branch ${reset ? "reset to before a save doesn't publish over it" : "that amends a save goes on from it"}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "a\nsaved\n")
  git(worktree, ["switch", "-qc", "next"])
  if (!reset) {
    await amend(fixture, "a\nsaved, amended\n")
    return published(fixture, "a\nsaved, amended\nb\n")
  }
  git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
  await fixture.write("a.md", "a\nb\n")
  git(worktree, ["commit", "-qam", "By hand", "--date", "2020-01-01T00:00:00Z"])
  await stands(fixture, "a\nb\nc\n", "a\nsaved")
})

const editing = (sequence, message = "") => ["-c", `sequence.editor=sed -i.bak '${sequence}'`, "-c", `core.editor=sed -i.bak '1s/.*/${message}/'`]

const waysBack = {
  "a squash and a hard reset": (worktree, bad) => {
    git(worktree, ["reset", "-q", "--soft", bad])
    git(worktree, ["commit", "-qm", "Squashed"])
    git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
  },
  "a rebase that drops it": (worktree, bad) => git(worktree, [...editing("s/^pick/drop/"), "rebase", "-q", "-i", bad]),
  "a squash amended to the older text": (worktree, bad) => {
    git(worktree, ["reset", "-q", "--soft", bad])
    git(worktree, ["commit", "-qm", "Squashed"])
    git(worktree, ["checkout", "-q", bad, "--", "a.md"])
    git(worktree, ["commit", "-q", "--amend", "--allow-empty", "-m", "Older text"])
  },
}
for (const theirs of ["1\n", "1\ntheirs\n"]) for (const how of ["a merge", "the steps of a refused save"]) for (const [way, back] of Object.entries(waysBack)) test(`${theirs === "1\n" ? "an undo" : "new text"} it took in by ${how} stands after ${way}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((change) => change("a.md", theirs))
  if (how === "a merge") takeIn(worktree)
  else {
    await write("a.md", "1\nbad\nmore\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await published(fixture, `${theirs}ok\n`)
  back(worktree, bad)
  await stands(fixture, "1\nbad\nc\n", `${theirs}ok`)
})

test("an undo that only a newer branch took in stands after a rebase of the older one", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  const [start, work] = [git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["branch", "--show-current"])]
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  git(worktree, ["switch", "-qc", "next"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  git(worktree, ["switch", "-qc", "newbase", start])
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "New base"])
  git(worktree, ["rebase", "-q", "newbase", work])
  await stands(fixture, "1\nbad\nc\n", "1\nok")
})

const smallChanges = [
  ["reordered lines", "title\none\ntwo\n", "title\ntwo\none\n"],
  ["added a blank line", "title\none\ntwo\n", "title\n\none\ntwo\n"],
  ["removed one of two equal lines", "title\none\none\n", "title\none\n"],
  ["repeated a line", "title\none\ntwo\n", "title\none\none\ntwo\n"],
]
for (const [what, first, then] of [...smallChanges, ["changed the mode", "title\none\n", "title\none\n"]]) test(`a push that only ${what} stands after a reset to before it`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, pushLatest } = fixture
  await published(fixture, first)
  const saved = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest(async (theirs) => { await theirs("a.md", then); if (first === then) await fs.chmod(path.join(root, "a.md"), 0o755) })
  takeIn(worktree)
  git(worktree, ["reset", "-q", "--hard", saved])
  await stands(fixture, `${first}more\n`, then.trim())
})

for (const [what, first, then] of smallChanges) for (const how of ["--soft", "--mixed"]) for (const undone of [false, true]) test(`a save that only ${what}, undone with \`git reset ${how}\` and added to, ${undone ? "doesn't hide a push that undoes it" : "is saved again"}`, async () => {
  const fixture = await diverged({ "a.md": first })
  const { worktree, pushLatest } = fixture
  await published(fixture, then)
  git(worktree, ["reset", "-q", how, "HEAD~1"])
  if (undone) await pushLatest((theirs) => theirs("a.md", first))
  if (how === "--soft") await byHand(fixture, `${then}more\n`)
  await (undone ? stands(fixture, `${then}more\nagain\n`, first.trim()) : published(fixture, `${then}more\nagain\n`))
})

for (const steps of ["never", "before", "after"]) test(`an undo of a save stands when an older commit with its text is reworded${steps === "never" ? "" : `, and the steps followed ${steps} that finish the save`}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  await write("a.md", "1\nbad\nmore\n")
  const step = refused(await save(["a.md"]), "a.md")
  if (steps === "before") follow(step)
  else git(worktree, ["checkout", "-q", "HEAD", "--", "a.md"])
  git(worktree, [...editing("1s/^pick/reword/", "Reworded"), "rebase", "-q", "-i", start])
  if (steps !== "before") {
    await write("a.md", "1\nbad\nmore\n")
    const again = refused(await save(["a.md"]), "a.md")
    assert.equal(fixture.show("a.md"), "1")
    if (steps === "never") return
    follow(again)
  }
  await published(fixture, "1\nok\n")
})

for (const how of ["a rebase from another branch", "an expired reflog"]) for (const undone of [false, true]) test(`an amended save ${undone ? "doesn't hide a push that undoes it" : "doesn't stop the next one"} after ${how}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  const [start, work] = [git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["branch", "--show-current"])]
  await published(fixture, "1\n")
  await amend(fixture, "1\namended\n")
  if (how === "an expired reflog") git(worktree, ["reflog", "expire", "--expire=now", "--all"])
  else {
    git(worktree, ["switch", "-qc", "other", start])
    git(worktree, ["commit", "-q", "--allow-empty", "-m", "Other"])
    git(worktree, ["rebase", "-q", "other", work])
  }
  if (undone) await pushLatest((theirs) => theirs("a.md", "a\n"))
  await (undone ? stands(fixture, "1\namended\n2\n", "a") : published(fixture, "1\namended\n2\n"))
})

for (const first of [published, byHand]) test(`a push that puts back text this branch ${first === published ? "saved" : "only committed by hand"} stands after an amend of the save on top`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await first(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "1\n"))
  await amend(fixture, "1\nbad, amended\n")
  await stands(fixture, "1\nbad, amended\nmore\n", "1")
})

test("a branch that went back to the old text itself goes on after somebody pushed that too", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await published(fixture, "2\n")
  git(fixture.worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await byHand(fixture, "a\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "a\n"))
  await published(fixture, "a\nmore\n")
})

test("work committed on top of an amended save goes on after it landed as a pull request", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await amend(fixture, "1 amended\n")
  await byHand(fixture, "2\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "2\n"))
  await published(fixture, "2\n3\n")
})

test("a save whose commit on its branch failed stands against another branch that never had it", posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  const hook = await refusingHook(root)
  await write("a.md", "a\nsaved\n")
  assert.match(JSON.stringify(await save(["a.md"])), /local_commit/u)
  await fs.rm(hook)
  git(worktree, ["reset", "-q", "--hard"])
  git(worktree, ["switch", "-qc", "next"])
  await byHand(fixture, "a\nb\n")
  await stands(fixture, "a\nb\nc\n", "a\nsaved")
})

for (const how of ["on a new branch", "with a note from an earlier Desk"]) test(`the steps of a refused save finish it ${how}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "mine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  if (how === "on a new branch") git(worktree, ["switch", "-qc", "next"])
  else {
    const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
    for (const name of await fs.readdir(folder)) {
      const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
      delete record.offered.had
      await fs.writeFile(path.join(folder, name), JSON.stringify(record))
    }
  }
  await published(fixture, "theirs\nmine\n")
})

for (const deleted of ["then", "first"]) test(`${deleted === "then" ? "a deletion after" : "a new file after a deletion was saved and"} \`git reset\` undid it is refused with steps that finish it`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { at, worktree, write, save, published: names } = fixture
  if (deleted === "then") await published(fixture, "1\n")
  else {
    await fs.rm(at("a.md"))
    assert.equal((await save(["a.md"])).status, "committed")
  }
  git(worktree, ["reset", "-q", "HEAD~1"])
  const change = () => deleted === "then" ? fs.rm(at("a.md"), { force: true }) : write("a.md", "new\n")
  await change()
  follow(refused(await save(["a.md"]), "a.md"))
  await change()
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(names().includes("a.md"), deleted === "first")
})

test("a save that Git can't answer about publishes nothing, and one whose note can't be written still counts", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { write, save, show } = fixture
  const failing = (arg) => (command, args, options) => args.includes(arg) ? { status: null, stdout: null, stderr: null } : spawnSync(command, args, options)
  await write("a.md", "1\n")
  assert.equal((await save(["a.md"], { spawnGit: failing("-20") })).status, "committed")
  await write("a.md", "2\n")
  const answer = await save(["a.md"], { spawnGit: failing("--ignore-missing") })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Git gave no history of these files/u)
  assert.equal(show("a.md"), "1")
  await published(fixture, "2\n")
  await amend(fixture, "2\namended\n")
  await write("a.md", "2\namended\nmore\n")
  assert.match((await save(["a.md"], { spawnGit: failing("--batch") })).commit.reason, /Git gave no history of these files/u)
  assert.equal(show("a.md"), "2")
  await published(fixture, "2\namended\nmore\n")
})

test("a save asks Git no more often after many rebases, amends and resets than after one", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  const asked = []
  for (let i = 0; i < 8; i += 1) {
    await write("a.md", `${i}\n`)
    let calls = 0
    const answer = await save(["a.md"], { spawnGit: (...args) => { calls += 1; return spawnSync(...args) } })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    asked.push(calls)
    await amend(fixture, `${i} amended\n`)
    git(worktree, ["rebase", "-q", "--force-rebase", start])
    git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
    git(worktree, ["commit", "-qm", "Again"])
  }
  assert.ok(asked.at(-1) <= asked[1] + 2, asked.join(" "))
})

for (const text of ["typed", "checked out", "typed in an earlier Desk"]) for (const drop of ["a reset", "a branch started over", null]) test(`somebody's push that this branch saved again, ${text}, ${drop ? `stands after ${drop}` : "doesn't stop the next save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, show, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "a\ntheirs\n"))
  if (text === "checked out") {
    git(root, ["fetch", "-q", "origin"])
    git(worktree, ["checkout", "-q", "origin/main", "--", "a.md"])
  }
  await published(fixture, "a\ntheirs\n")
  if (text === "typed in an earlier Desk") await asEarlierDesk(worktree)
  if (!drop) return published(fixture, "a\nmine\n")
  git(worktree, drop === "a reset" ? ["reset", "-q", "--hard", start] : ["switch", "-q", "-C", "save-lane", start])
  await byHand(fixture, "a\nmine\n")
  await fixture.write("a.md", "a\nmine\nmore\n")
  follow(refused(await fixture.save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "a\ntheirs")
  await published(fixture, "a\ntheirs\nmine\n")
})

// A desk whose saves land through pull requests, each with a merge commit, as GitHub makes them.
const throughPullRequests = async (files) => {
  const fixture = await diverged({ ...files, ".desk/publication.json": JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["ci"] }) })
  const { root } = fixture
  let pr
  const spawnGit = (command, args, options) => {
    if (command === "git" && args.includes("get-url")) return { status: 0, stdout: "https://github.com/sample/context.git\n", stderr: "" }
    if (command !== "gh") return spawnSync(command, args, options)
    const branch = args.find((word) => word.startsWith("desk/publish/"))
    if (branch !== undefined && pr?.headRefName !== branch) {
      git(root, ["pull", "-q", "origin", "main"])
      git(root, ["fetch", "-q", "origin", branch])
      git(root, ["merge", "-q", "--no-ff", "-m", "Merge pull request", "FETCH_HEAD"])
      git(root, ["push", "-q", "origin", "main"])
      pr = { number: 1, url: "https://github.com/sample/context/pull/1", state: "MERGED", isDraft: false, headRefName: branch, headRefOid: branch.slice("desk/publish/".length), baseRefName: "main", mergeCommit: { oid: git(root, ["rev-parse", "HEAD"]) } }
    }
    return { status: 0, stdout: JSON.stringify(args.includes("list") ? [pr] : pr), stderr: "" }
  }
  return { ...fixture, save: (paths) => fixture.save(paths, { spawnGit }) }
}

const undone = {
  "an amend that extends it": [(fixture) => amend(fixture, "1\n2\n"), "1\n2\n3\n"],
  "an amend that rewrites it": [(fixture) => amend(fixture, "1 amended\n"), "2\n"],
  "a mixed reset": [({ worktree }) => git(worktree, ["reset", "-q", "HEAD~1"]), "1\n2\n"],
  "a mixed reset on a new branch": [({ worktree }) => { git(worktree, ["switch", "-qc", "next"]); git(worktree, ["reset", "-q", "HEAD~1"]) }, "1\n2\n"],
  "a mixed reset on a renamed branch": [({ worktree }) => { git(worktree, ["branch", "-m", "renamed"]); git(worktree, ["reset", "-q", "HEAD~1"]) }, "1\n2\n"],
}
for (const [where, start] of [["pull requests", throughPullRequests], ["pushes", diverged]]) for (const [how, [undo, next]] of Object.entries(undone)) for (const meanwhile of [false, true]) test(`with ${where}, ${how} ${meanwhile ? "of a save doesn't publish over a push after it" : "of a save doesn't stop the next one"}`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await undo(fixture)
  if (!meanwhile) return published(fixture, next)
  await fixture.pushLatest((theirs) => theirs("a.md", "1\ntheirs\n"))
  await stands(fixture, next, "1\ntheirs")
})

for (const branch of ["the same branch", "a new branch"]) for (const how of ["--mixed", "--soft"]) test(`an undo of a save stands after \`git reset ${how}\` on ${branch}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, show, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  if (branch === "a new branch") git(worktree, ["switch", "-qc", "next"])
  git(worktree, ["reset", "-q", how, "HEAD~1"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  await write("a.md", "1\nbad\nmore\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "1")
  await published(fixture, "1\nbad\nmore\n")
})

for (const [how, texts, change, next] of [
  ["an amend", ["a\nbad\n"], (fixture) => amend(fixture, "a\nbad\nx\n"), "a\nbad\nx\nmore\n"],
  ["an amend of the second commit", ["1\n", "1\nbad\n"], (fixture) => amend(fixture, "1\nbad\nx\n"), "1\nbad\nx\nmore\n"],
]) test(`an undo of work committed by hand stands after ${how}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { write, save, show, pushLatest } = fixture
  for (const text of texts) await byHand(fixture, text)
  for (const text of [...texts, texts.at(-2) ?? "a\n"]) await pushLatest((theirs) => theirs("a.md", text))
  await change(fixture)
  await write("a.md", next)
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), (texts.at(-2) ?? "a\n").trim())
  await published(fixture, next)
})

for (const [first, second, squashed, next] of [["a\nb\n", "a\n", "a\n3\n", "a\n3\n4\n"], ["1\n2\n", "1\n", "1\n3\n", "1\n2\n3\n"]]) for (const changes of [false, true]) test(`somebody's merge that ${changes ? "changed the file stands" : "left the file alone doesn't stop a save"} after two saves were squashed to ${JSON.stringify(squashed)}`, async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { root, worktree, write } = fixture
  if (first !== "a\nb\n") git(root, ["switch", "-qc", "side"])
  await published(fixture, first)
  if (first === "a\nb\n") {
    git(root, ["pull", "-q", "origin", "main"])
    git(root, ["switch", "-qc", "side"])
  }
  await fs.writeFile(path.join(root, "b.md"), "theirs\n")
  git(root, ["commit", "-qam", "Another session"])
  await published(fixture, second)
  git(root, ["switch", "-q", "main"])
  git(root, ["pull", "-q", "origin", "main"])
  git(root, ["merge", "-q", "--no-ff", "--no-commit", "side"])
  if (changes) await fs.writeFile(path.join(root, "a.md"), `${second}theirs\n`)
  git(root, ["commit", "-qam", "Merge side"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["reset", "-q", "--soft", "HEAD~2"])
  await write("a.md", squashed)
  git(worktree, ["commit", "-qam", "Both"])
  if (changes) await stands(fixture, next, `${second}theirs`)
  else await published(fixture, next)
})

test("a branch that took an undo in by hand can put the text back", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await byHand(fixture, "1\nbad\n")
  for (const text of ["1\nbad\n", "1\n"]) await fixture.pushLatest((theirs) => theirs("a.md", text))
  for (const text of ["1\n", "1\n2\n"]) await byHand(fixture, text)
  await published(fixture, "1\nbad\nmore\n")
})

for (const elsewhere of [false, true]) test(`going back to older commits ${elsewhere ? "on another branch " : ""}doesn't count as following a refusal's steps`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, show, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  git(worktree, elsewhere ? ["switch", "-qc", "other", start] : ["reset", "-q", "--hard", start])
  await write("a.md", "x\n")
  refused(await save(["a.md"]), "a.md")
  git(worktree, ["reset", "-q", "--hard", ...(elsewhere ? [] : ["ORIG_HEAD"])])
  if (elsewhere) git(worktree, ["switch", "-q", "save-lane"])
  await write("a.md", "1\nbad\nmore\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "1")
  await published(fixture, "1\nok\n")
})

test("an undo stands when this desk no longer has the older notes of what it undid", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await published(fixture, "1\n")
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["switch", "-qc", "other", "origin/main"])
  await published(fixture, "1\n2\n")
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  git(worktree, ["switch", "-q", "save-lane"])
  git(worktree, ["reset", "-q", "HEAD~1"])
  const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
  for (const name of await fs.readdir(folder)) {
    const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
    await fs.writeFile(path.join(folder, name), JSON.stringify({ ...record, published: record.published.slice(0, 1) }))
  }
  await stands(fixture, "1\n3\n", "a")
})

test("a save whose answer was cut off doesn't stop the next one after the default branch was rewritten without it", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, write, save, pushLatest } = fixture
  await pushLatest((theirs) => theirs("b.md", "theirs\n"))
  await write("a.md", "1\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(true) })).status, "committed")
  git(root, ["fetch", "-q", "origin"])
  git(root, ["reset", "-q", "--hard", "origin/main~2"])
  git(root, ["push", "-q", "--force", "origin", "HEAD:main"])
  await published(fixture, "2\n")
})
}
