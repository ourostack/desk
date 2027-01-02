// A save that commits says which files another session's commit left out of date here, so the next save can't undo that commit (#4438).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTreeSync } from "../_remove_tree.js"
import { FAILED, THEIRS, commitHere, deskHolding, failing, git, landElsewhere, landMany, manyNames, onDisk, realSpawn, runStep, save, stepSaying, withSpawn, write } from "./_other_commits.js"

const DESK = { "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/c.md": "base\n" }
const makesCommit = (args) => args.includes("commit-tree")
// The first Git process after the save's own commit is on the branch.
const committed = (args) => args.includes("--short") && args.includes("rev-parse")

async function savedDuring(root, act, { when = makesCommit, after = false, input = { paths: ["notes/a.md"] } } = {}) {
  const { spawn, landed } = failing({ when, after, land: () => act(root) })
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.ok(landed(), JSON.stringify(answer))
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  return answer
}

async function thenSaveTheFolder(root, answer) {
  for (const step of answer.out_of_date.steps) runStep(root, step)
  write(root, { "notes/b.md": "base\nlater\n" })
  const next = await save(root, { paths: ["notes"] })
  assert.equal(next.status, "committed", JSON.stringify(next))
}

const remote = (args) => args.at(-1) === "remote"

test("a peer landing after the push receipt's last Git call is kept through the next folder save", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "our line\n", "draft.md": "staged\n" })
  git(root, ["add", "draft.md"])
  write(root, { "draft.md": "still editing\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }), { when: remote, after: true })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
  await thenSaveTheFolder(root, answer)
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "our line")
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
  assert.equal(git(root, ["show", ":draft.md"]), "staged")
  assert.equal(await onDisk(root, "draft.md"), "still editing\n")
})

test("a late peer's text and a local edit both survive the comparison and folder save", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n", "notes/c.md": "base\nlocal\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }), { when: remote, after: true })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
  assert.match(answer.out_of_date.steps.map((step) => runStep(root, step)).join("\n"), /\+their line/u)
  assert.equal(await onDisk(root, "notes/c.md"), "base\nlocal\n")
  write(root, { "notes/c.md": `${THEIRS}local\n` })
  const next = await save(root, { paths: ["notes"] })
  assert.equal(next.status, "committed", JSON.stringify(next))
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), `${THEIRS}local`)
})

test("a commit even after the answer's last check cannot be undone by saving the folder", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  const first = await save(root, { paths: ["notes/a.md"] })
  assert.equal(first.status, "committed")
  landElsewhere(root, { "notes/c.md": THEIRS, "notes/new.md": THEIRS })
  write(root, { "notes/b.md": "later\n" })
  const next = await save(root, { paths: ["notes"] })
  assert.equal(next.status, "commit_failed", JSON.stringify(next))
  assert.deepEqual(next.commit.route_around.overtaken, ["notes/c.md", "notes/new.md"])
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim(), JSON.stringify(next))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
  assert.equal(await onDisk(root, "notes/b.md"), "later\n")
  for (const step of next.commit.route_around.steps) runStep(root, step)
  const retry = await save(root, { paths: ["notes"] })
  assert.equal(retry.status, "committed", JSON.stringify(retry))
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "later")
  for (const file of ["notes/c.md", "notes/new.md"]) assert.equal(git(root, ["show", `HEAD:${file}`]), THEIRS.trim())
})

test("a folder save checks before staging a local edit over an unseen commit", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n", "notes/c.md": "only staged\n" })
  git(root, ["add", "notes/c.md"])
  write(root, { "notes/c.md": "still editing\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/c.md": THEIRS })
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  const shown = answer.commit.route_around.steps.map((step) => runStep(root, step)).join("\n")
  assert.match(shown, /\+their line/u)
  assert.match(shown, /only staged/u)
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
  assert.equal(git(root, ["show", ":notes/c.md"]), "only staged")
  assert.equal(await onDisk(root, "notes/c.md"), "still editing\n")
  const merged = `${THEIRS}only staged\nstill editing\n`
  write(root, { "notes/c.md": merged })
  assert.equal((await save(root, { paths: ["notes/c.md"] })).status, "committed")
  assert.equal((await save(root, { paths: ["notes"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), merged.trim())
})

for (const indexed of [false, true]) test(`an intervening save cannot forget a late edit (index refreshed: ${indexed})`, async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/c.md": THEIRS })
  if (indexed) git(root, ["restore", "--staged", "--", "notes/c.md"])
  write(root, { "notes/b.md": "another save\n" })
  const intervening = await save(root, { paths: ["notes/b.md"] })
  assert.equal(intervening.status, "committed")
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  for (const step of answer.commit.route_around.steps) runStep(root, step)
  assert.equal((await save(root, { paths: ["notes"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "another save")
})

for (const merge of [false, true]) test(`a peer ${merge ? "merge" : "amendment"} retaining our change cannot pass for our own commit`, async () => {
  const root = await deskHolding(DESK)
  const base = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/a.md": "ours\n" })
  const answer = await savedDuring(root, () => {
    const ours = git(root, ["rev-parse", "HEAD"])
    landElsewhere(root, { "notes/c.md": THEIRS })
    const theirs = git(root, ["commit-tree", "HEAD^{tree}", "-p", base, ...(merge ? ["-p", ours] : []), "-m", "peer"])
    git(root, ["update-ref", "HEAD", theirs])
  }, { when: remote, after: true })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"])
  await thenSaveTheFolder(root, answer)
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
})

test("saving the folder does not stop an already staged addition on top of a local commit", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  write(root, { "notes/c.md": THEIRS })
  assert.ok(commitHere(root, ["add", "notes/c.md"]))
  write(root, { "notes/c.md": `${THEIRS}more\n` })
  git(root, ["add", "notes/c.md"])
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), `${THEIRS}more`)
})

test("restoring what a peer deleted alongside a staged addition is not a harmless append", async () => {
  const root = await deskHolding({ ...DESK, "notes/c.md": "base\nold\n" })
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/c.md": "base\n" })
  write(root, { "notes/c.md": "base\nold\nlocal\n" })
  git(root, ["add", "notes/c.md"])
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "base")
  assert.equal(git(root, ["show", ":notes/c.md"]), "base\nold\nlocal")
})

test("a file replacing the folder is protected along with the local draft inside it", async () => {
  const root = await deskHolding({ ...DESK, "notes/sub/b.md": "base\n" })
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  write(root, { "notes/sub/draft.md": "my draft\n" })
  landElsewhere(root, { "notes/sub": THEIRS })
  const answer = await save(root, { paths: ["notes/sub"] })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  for (const step of answer.commit.route_around.steps) {
    if (step.step.startsWith("Another commit changed") && !step.argv) renameSync(path.join(root, "notes/sub"), path.join(root, "aside"))
    runStep(root, step)
  }
  assert.equal(await onDisk(root, "aside/draft.md"), "my draft\n")
  assert.equal((await save(root, { paths: ["notes/sub"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", "HEAD:notes/sub"]), THEIRS.trim())
})

for (const staged of [false, true]) test(`a restore of a former file preserves local drafts (staged copy: ${staged})`, async () => {
  const root = await deskHolding({ ...DESK, "notes/sub": "base\n", ".gitignore": "*.log\n" })
  write(root, { "notes/a.md": "ours\n" })
  if (staged) {
    write(root, { "notes/sub": "only staged\n" })
    git(root, ["add", "notes/sub"])
  }
  rmSync(path.join(root, "notes/sub"))
  mkdirSync(path.join(root, "notes/sub"))
  write(root, { "notes/sub/b.md": "draft\n", "notes/sub/b.log": "private draft\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/sub/b.md": THEIRS, "notes/sub/b.log": THEIRS }), { when: remote, after: true })
  const [move, ...rest] = answer.out_of_date.steps
  assert.match(move.step, /Move everything of yours at notes\/sub /u)
  renameSync(path.join(root, "notes/sub"), path.join(root, "aside"))
  const shown = rest.map(step => runStep(root, step))
  if (staged) assert.ok(shown.includes("only staged"))
  assert.equal(await onDisk(root, "aside/b.md"), "draft\n")
  assert.equal(await onDisk(root, "aside/b.log"), "private draft\n")
  assert.equal((await save(root, { paths: ["notes"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", "HEAD:notes/sub/b.md"]), THEIRS.trim())
})

test("a child excluded from a folder save is not overwritten by restoring its parent", async () => {
  const root = await deskHolding({ ...DESK, "notes/sub": "base\n" })
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  rmSync(path.join(root, "notes/sub"))
  mkdirSync(path.join(root, "notes/sub"))
  write(root, { "notes/sub/c.md": "private draft\n" })
  landElsewhere(root, { "notes/sub/c.md": THEIRS })
  const answer = await save(root, { paths: ["notes", ":!notes/sub/c.md"] })
  const [move, ...rest] = answer.commit.route_around.steps
  assert.match(move.step, /Move everything of yours at notes\/sub /u)
  renameSync(path.join(root, "notes/sub"), path.join(root, "aside"))
  for (const step of rest) runStep(root, step)
  assert.equal(await onDisk(root, "aside/c.md"), "private draft\n")
  assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
})

test("a peer returning to an earlier saved version still warns about the draft made since", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/b.md": "saved first\n" })
  await save(root, { paths: ["notes/b.md"] })
  write(root, { "notes/c.md": "obsolete\n" })
  assert.ok(commitHere(root, ["add", "notes/c.md"]))
  write(root, { "notes/a.md": "ours\n", "notes/c.md": "obsolete\nlocal\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": "base\n" }), { when: remote, after: true })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"])
  assert.match(answer.out_of_date.steps.map(step => runStep(root, step)).join("\n"), /-obsolete/u)
  write(root, { "notes/c.md": "base\nlocal\n" })
  assert.equal((await save(root, { paths: ["notes/c.md"] })).status, "committed")
  assert.equal((await save(root, { paths: ["notes"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "base\nlocal")
})

test("a refreshed index does not prove a draft took in another commit, including a deletion", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/b.md": null, "notes/c.md": THEIRS })
  git(root, ["restore", "--staged", "notes"])
  write(root, { "notes/c.md": "base\ndraft\n" })
  const answer = await save(root, { paths: ["notes"] })
  assert.deepEqual(answer.commit?.route_around.overtaken, ["notes/b.md", "notes/c.md"], JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
  assert.equal(await onDisk(root, "notes/c.md"), "base\ndraft\n")
  assert.equal(git(root, ["ls-tree", "HEAD", "notes/b.md"]), "")
  assert.equal(await onDisk(root, "notes/b.md"), "base\n")
})

for (const warning of [false, true]) test(`a sibling desk cannot clear the comparison (first save warned: ${warning})`, async () => {
  const repo = await deskHolding({ "one/notes/a.md": "base\n", "one/notes/c.md": "base\n", "two/notes/b.md": "base\n" })
  const first = path.join(repo, "one")
  write(first, { "notes/a.md": "ours\n" })
  if (warning) {
    const answer = await savedDuring(first, () => landElsewhere(repo, { "one/notes/c.md": "intermediate\n" }), { when: remote, after: true })
    for (const step of answer.out_of_date.steps) runStep(first, step)
  } else await save(first, { paths: ["notes/a.md"] })
  landElsewhere(repo, { "one/notes/c.md": THEIRS })
  write(repo, { "two/notes/b.md": "another save\n" })
  assert.equal((await save(path.join(repo, "two"), { paths: ["notes/b.md"] })).status, "committed")
  const answer = await save(first, { paths: ["notes"] })
  assert.deepEqual(answer.commit?.route_around.overtaken, ["notes/c.md"], JSON.stringify(answer))
  assert.equal(git(repo, ["show", "HEAD:one/notes/c.md"]), THEIRS.trim())
})

for (const draft of [false, true]) test(`a folder save cannot bring back a rewritten change (draft: ${draft})`, async () => {
  const root = await deskHolding(DESK)
  const seed = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/c.md": "base\nobsolete\n" })
  assert.ok(commitHere(root, ["add", "notes/c.md"]))
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/c.md": "base\n" })
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", "HEAD^{tree}", "-p", seed, "-m", "rewritten"])])
  if (draft) write(root, { "notes/c.md": "base\nobsolete\nlocal\n" })
  write(root, { "notes/b.md": "saved after amendment\n" })
  assert.equal((await save(root, { paths: ["notes/b.md"] })).status, "committed")
  const answer = await save(root, { paths: ["notes"] })
  assert.deepEqual(answer.commit?.route_around.overtaken, ["notes/c.md"], JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "base")
})

test("a staged move after an unrelated commit is still saved with the folder", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "outside.md": THEIRS })
  git(root, ["mv", "notes/b.md", "notes/moved.md"])
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/moved.md"]), "base")
  assert.equal(git(root, ["show", "HEAD:outside.md"]), THEIRS.trim())
})

test("an intentional staged reversal after moving the branch back isn't a late peer commit", async () => {
  const root = await deskHolding(DESK)
  const before = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  git(root, ["update-ref", "HEAD", before])
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
})

test("an unreadable comparison stops the folder save before it changes the index", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  landElsewhere(root, { "notes/c.md": THEIRS })
  write(root, { "notes/c.md": "local\n" })
  for (const fails of [args => args.includes("--quiet") && args.some(arg => arg.startsWith("refs/worktree/desk-save-checked/")), args => args.includes("--is-ancestor"), args => args.includes("--max-count=2")]) {
    const spawnGit = (command, args, options) => fails(args) ? FAILED : realSpawn(command, args, options)
    const answer = await desk_save({ deskRoot: root, input: { paths: ["notes"], message: "ours" }, spawnGit, schedulePush: () => {} })
    assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
    assert.match(answer.next, /notes/u)
    assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
    assert.equal(git(root, ["show", ":notes/c.md"]), "base")
    assert.equal(await onDisk(root, "notes/c.md"), "local\n")
  }
})

test("a save that can't record its check still commits and warns before another save", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  const answer = await withSpawn((command, args, options) => args.includes("update-ref") && args.some(arg => arg.startsWith("refs/worktree/desk-save-checked/")) ? FAILED : realSpawn(command, args, options), () => save(root, { paths: ["notes/a.md"] }))
  assert.equal(answer.status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
  assert.match(answer.next, /out_of_date\.steps/u)
})

test("a folder save cannot delete a peer's additions too numerous for one command line", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "ours\n" })
  await save(root, { paths: ["notes/a.md"] })
  const files = manyNames()
  landMany(root, files, THEIRS, "theirs")
  const answer = await save(root, { paths: ["many"] })
  assert.equal(answer.status, "commit_failed")
  assert.equal(answer.commit.route_around.overtaken.length, files.length)
  for (const step of answer.commit.route_around.steps) runStep(root, step)
  assert.equal((await save(root, { paths: ["many"] })).status, "nothing_to_commit")
  assert.equal(git(root, ["show", `HEAD:${files.at(-1)}`]), THEIRS.trim())
})

for (const [name, options] of Object.entries({ "before the save's own": {}, "on top of the save's own": { when: committed } })) {
  test(`a commit that lands ${name} is named, and following the answer keeps it through a folder save`, async () => {
    const root = await deskHolding(DESK)
    write(root, { "notes/a.md": "base\nour line\n" })
    const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }), options)
    assert.deepEqual(answer.out_of_date.files, ["notes/c.md"], JSON.stringify(answer))
    assert.match(answer.next, /Your save is committed.*notes\/c\.md.*out_of_date\.steps/u)
    await thenSaveTheFolder(root, answer)
    assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
    assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\nour line")
  })
}

test("a commit on top that changes the very file just saved is named too", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/a.md": "base\nour line\ntheir line\n" }), { when: committed })
  assert.deepEqual(answer.out_of_date?.files, ["notes/a.md"], JSON.stringify(answer))
  assert.equal(git(root, ["log", "-1", "--format=%s", answer.desk_commit]), "ours")
  await thenSaveTheFolder(root, answer)
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\nour line\ntheir line")
})

test("an unsaved edit to a file the other commit changed is named and never overwritten", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n", "notes/c.md": "base\nunsaved\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }))
  assert.deepEqual(answer.out_of_date.files, ["notes/c.md"], JSON.stringify(answer))
  const shown = answer.out_of_date.steps.map((step) => runStep(root, step))
  assert.match(shown.join("\n"), /\+their line/u)
  assert.equal(await onDisk(root, "notes/c.md"), "base\nunsaved\n")
})

test("something of yours in the way of a file the other commit added is named and left alone", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n", "notes/d": "only here\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/d/x.md": THEIRS }))
  assert.deepEqual(answer.out_of_date.files, ["notes/d/x.md"], JSON.stringify(answer))
  assert.match(answer.out_of_date.steps[0].step, /Move everything of yours at notes\/d /u)
  assert.equal(answer.out_of_date.steps[0].argv, undefined)
})

test("a tidy names them as well", async () => {
  const root = await deskHolding(DESK)
  mkdirSync(path.join(root, "old"))
  git(root, ["mv", "notes/a.md", "old/a.md"])
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }), { input: { paths: ["notes/a.md", "old/a.md"], tidy: true } })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
})

test("a save nobody raced, or raced by a commit made in this same checkout, says nothing", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  const alone = await save(root, { paths: ["notes/a.md"] })
  assert.equal(alone.status, "committed")
  assert.ok(!("out_of_date" in alone) && !("next" in alone), JSON.stringify(alone))
  write(root, { "notes/a.md": "base\nagain\n" })
  const beside = await savedDuring(root, () => {
    write(root, { "notes/c.md": THEIRS })
    assert.ok(commitHere(root, ["add", "notes/c.md"]))
  }, { when: committed })
  assert.ok(!("out_of_date" in beside), JSON.stringify(beside))
})

test("when Git can't say what the other commit changed, the save is still committed and says how to look", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  const answer = await withSpawn((command, args, options) => (args?.includes("--max-count=2") ? FAILED : realSpawn(command, args, options)), () => save(root, { paths: ["notes/a.md"] }))
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(answer.out_of_date.files, [])
  assert.ok(answer.out_of_date.steps[0].argv.includes("--name-only"))
})

test("commits that keep landing don't keep the save from answering", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  let landed = 0
  const answer = await withSpawn((command, args, options) => {
    if (args?.includes("--max-count=2")) landElsewhere(root, { "notes/c.md": `base\n${landed += 1}\n` })
    const result = realSpawn(command, args, options)
    if (args?.includes("--max-count=2")) landElsewhere(root, { "notes/c.md": `base\n${landed += 1}\n` })
    return result
  }, () => save(root, { paths: ["notes/a.md"] }))
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(answer.out_of_date.files, ["notes/c.md"], JSON.stringify(answer))
  await thenSaveTheFolder(root, answer)
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), `base\n${landed}`)
})

test("an edit Git was told not to look at is named with the command that shows it again", async () => {
  const root = await deskHolding(DESK)
  git(root, ["update-index", "--assume-unchanged", "notes/c.md"])
  write(root, { "notes/a.md": "base\nour line\n", "notes/c.md": "base\nunsaved\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }))
  assert.deepEqual(answer.out_of_date.files, ["notes/c.md"], JSON.stringify(answer))
  for (const step of answer.out_of_date.steps) runStep(root, step)
  assert.match(git(root, ["ls-files", "-v", "notes/c.md"]), /^H /u)
  assert.equal(await onDisk(root, "notes/c.md"), "base\nunsaved\n")
})

test("the first save of a new desk names what landed on top of it, and counts the files past five", async () => {
  const root = await deskHolding(DESK)
  git(root, ["update-ref", "-d", "HEAD"])
  git(root, ["rm", "-q", "-r", "--cached", "."])
  const more = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`notes/${n}.md`, THEIRS]))
  write(root, { "notes/1.md": "mine\n" })
  const answer = await savedDuring(root, () => landElsewhere(root, { ...more, "notes/6.md": THEIRS }), { when: committed })
  assert.equal(answer.out_of_date.files.length, 6, JSON.stringify(answer))
  assert.match(answer.next, /notes\/5\.md and 1 more/u)
  assert.match(answer.out_of_date.steps.map((step) => runStep(root, step)).join("\n"), /\+their line/u)
  assert.equal(await onDisk(root, "notes/1.md"), "mine\n")
})

test("a file another session committed in this same checkout and went on editing isn't out of date", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  const answer = await savedDuring(root, () => {
    write(root, { "notes/c.md": THEIRS })
    assert.ok(commitHere(root, ["add", "notes/c.md"]))
    write(root, { "notes/c.md": `${THEIRS}still typing\n` })
  }, { when: committed })
  assert.ok(!("out_of_date" in answer), JSON.stringify(answer))
})

test("an edit on top of a peer's new file also stays current during the first save", async () => {
  const root = await deskHolding(DESK)
  git(root, ["update-ref", "-d", "HEAD"])
  git(root, ["rm", "-q", "-r", "--cached", "."])
  const answer = await savedDuring(root, () => {
    write(root, { "notes/c.md": THEIRS })
    assert.ok(commitHere(root, ["add", "notes/c.md"]))
    write(root, { "notes/c.md": `${THEIRS}still typing\n` })
  }, { when: remote, after: true })
  assert.ok(!answer.out_of_date, JSON.stringify(answer))
  assert.equal(await onDisk(root, "notes/c.md"), `${THEIRS}still typing\n`)
})

for (const [name, change] of Object.entries({ "edited again": "base\nour line\nmore\n", "put back as it was": "base\n" })) {
  test(`the file just saved, ${name} since, isn't blamed on the commit that changed another`, async () => {
    const root = await deskHolding(DESK)
    write(root, { "notes/a.md": "base\nour line\n" })
    const answer = await savedDuring(root, () => {
      landElsewhere(root, { "notes/c.md": THEIRS })
      write(root, { "notes/a.md": change })
    }, { when: committed })
    assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
  })
}

test("files a formatting hook changed in the save's own commit aren't blamed on another one", async () => {
  const root = await deskHolding(DESK)
  writeFileSync(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nprintf 'base\\nformatted\\n' > notes/a.md\ngit add notes/a.md\n", { mode: 0o755 })
  write(root, { "notes/a.md": "base\nour line\n" })
  git(root, ["rm", "-q", "notes/b.md"])
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }), { when: committed, input: { paths: ["notes/a.md", "notes/b.md"] } })
  assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
})

for (const tidy of [false, true]) {
  test(`a ${tidy ? "tidy" : "save"} whose change another session committed first says once whose commit it is`, async () => {
    const root = await deskHolding(DESK)
    write(root, { "notes/a.md": THEIRS })
    const answer = await savedDuring(root, () => landElsewhere(root, { "notes/a.md": THEIRS }), { input: { paths: ["notes/a.md"], tidy } })
    assert.match(answer.desk_note, /^Another session committed this locally\. This checkout has no remote\. That commit already held exactly these changes/u)
    assert.doesNotMatch(answer.desk_note, /Desk committed/u)
  })
}

test("a save another session committed first names their commit, whatever landed on top of it", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": THEIRS })
  const answer = await savedDuring(root, () => {
    landElsewhere(root, { "notes/a.md": THEIRS })
    landElsewhere(root, { "notes/c.md": THEIRS })
  }, { input: { paths: ["notes/a.md"] } })
  assert.equal(git(root, ["show", "--format=", "--name-only", answer.desk_commit]), "notes/a.md", JSON.stringify(answer))
})

for (const [name, mark] of Object.entries({ "deleted here but not saved": [], "deleted here, with the deletion staged": ["rm", "-q", "--cached", "notes/c.md"], "missing here, which Git was told not to look at,": ["update-index", "--assume-unchanged", "notes/c.md"] })) {
  test(`a file ${name} is called missing, and following the answer keeps the other commit's change`, async () => {
    const root = await deskHolding(DESK)
    if (mark.length > 0) git(root, mark)
    write(root, { "notes/a.md": "base\nour line\n" })
    rmSync(path.join(root, "notes/c.md"))
    const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }))
    assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
    assert.match(answer.out_of_date.steps[0].step, /notes\/c\.md, but it's missing here/u)
    assert.doesNotMatch(JSON.stringify(answer), /your own version of it here|changed here as well/u)
    await thenSaveTheFolder(root, answer)
    assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
  })
}

// What is on disk where a file another commit changed belongs. A restore of that file would delete it without a word.
const MINE = "only here\n"
const inPlaceOf = (root, file, files) => {
  removeTreeSync(path.join(root, file))
  for (const name of Object.keys(files)) mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
  write(root, files)
}
const IN_THE_WAY = {
  "a folder with an unsaved file": { put: (root) => inPlaceOf(root, "notes/sub/c.md", { "notes/sub/c.md/draft.md": MINE }), at: "notes/sub/c.md", mine: "draft.md" },
  "a folder with an ignored file": { put: (root) => inPlaceOf(root, "notes/sub/c.md", { "notes/sub/c.md/draft.log": MINE }), at: "notes/sub/c.md", mine: "draft.log" },
  "a folder, with the file's deletion staged": { put: (root) => {
    git(root, ["rm", "-q", "notes/sub/c.md"])
    inPlaceOf(root, "notes/sub/c.md", { "notes/sub/c.md/draft.md": MINE })
  }, at: "notes/sub/c.md", mine: "draft.md" },
  "a folder, where Git was told not to look,": { put: (root) => {
    git(root, ["update-index", "--assume-unchanged", "notes/sub/c.md"])
    inPlaceOf(root, "notes/sub/c.md", { "notes/sub/c.md/draft.md": MINE })
  }, at: "notes/sub/c.md", mine: "draft.md" },
  "a folder with its own repository": { put: (root) => {
    inPlaceOf(root, "notes/sub/c.md", { "notes/sub/c.md/draft.md": MINE })
    git(path.join(root, "notes/sub/c.md"), ["init", "-q"])
    git(path.join(root, "notes/sub/c.md"), ["add", "-A"])
    git(path.join(root, "notes/sub/c.md"), ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "inner"])
  }, at: "notes/sub/c.md", mine: "draft.md" },
  "a file in place of its folder, left out by a sparse checkout,": { put: (root) => {
    git(root, ["update-index", "--skip-worktree", "notes/sub/c.md"])
    inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
  }, at: "notes/sub", mine: "" },
  "a file in place of its folder": { put: (root) => inPlaceOf(root, "notes/sub", { "notes/sub": MINE }), at: "notes/sub", mine: "" },
  "a staged file in place of its folder": { put: (root) => {
    inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
    git(root, ["add", "-A", "notes/sub"])
  }, at: "notes/sub", mine: "" },
  "an edited file where they made a folder": { put: (root) => write(root, { "notes/b.md": MINE }), at: "notes/b.md", mine: "", theirs: { "notes/b.md": null, "notes/b.md/x.md": THEIRS } },
  "a staged edit to a file where they made a folder": { put: (root) => {
    write(root, { "notes/b.md": MINE })
    git(root, ["add", "notes/b.md"])
  }, at: "notes/b.md", mine: "", theirs: { "notes/b.md": null, "notes/b.md/x.md": THEIRS } },
}

for (const [name, { put, at, mine, theirs = { "notes/sub/c.md": THEIRS } }] of Object.entries(IN_THE_WAY)) {
  test(`${name} is named as in the way, and following the answer keeps it and the other commit's change`, async () => {
    const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", ".gitignore": "*.log\n" })
    write(root, { "notes/a.md": "base\nour line\n" })
    put(root)
    const answer = await savedDuring(root, () => landElsewhere(root, theirs))
    const [move, ...rest] = answer.out_of_date.steps
    assert.ok(move.step.includes(`Move everything of yours at ${at} to another name`), JSON.stringify(answer))
    renameSync(path.join(root, at), path.join(root, "moved"))
    for (const step of rest) runStep(root, step)
    assert.equal(readFileSync(path.join(root, "moved", mine), "utf8"), MINE)
    const next = await save(root, { paths: ["notes"] })
    assert.ok(["committed", "nothing_to_commit"].includes(next.status), JSON.stringify(next))
    for (const [file, text] of Object.entries(theirs)) if (text !== null) assert.equal(git(root, ["show", `HEAD:${file}`]), text.trim())
  })
}

for (const [name, { file, at, put }] of Object.entries({
  "the file a folder replaced": { file: "notes/sub/c.md", at: "notes/sub/c.md", put: { "notes/sub/c.md/draft.md": MINE } },
  "another file in the folder a file replaced": { file: "notes/sub/d.md", at: "notes/sub", put: { "notes/sub": MINE } },
})) {
  test(`a staged version of ${name} is named, and following the answer keeps it`, async () => {
    const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", "notes/sub/d.md": "base\n" })
    write(root, { "notes/a.md": "base\nour line\n", [file]: "only staged\n" })
    git(root, ["add", file])
    inPlaceOf(root, at, put)
    const answer = await savedDuring(root, () => landElsewhere(root, { "notes/sub/c.md": THEIRS }))
    const [move, print, ...rest] = answer.out_of_date.steps
    assert.ok(move.step.includes(`Move everything of yours at ${at} to another name`) && print.step.includes(file), JSON.stringify(answer))
    renameSync(path.join(root, at), path.join(root, "moved"))
    assert.equal(runStep(root, print).trim(), "only staged")
    for (const step of rest) runStep(root, step)
    assert.equal(git(root, ["show", `:${file}`]), "only staged")
    assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
    assert.equal((await save(root, { paths: ["notes"] })).status === "commit_failed", false)
    assert.equal(git(root, ["show", "HEAD:notes/sub/c.md"]), THEIRS.trim())
  })
}

test("an empty folder where the other commit's file belongs isn't something to move", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  rmSync(path.join(root, "notes/c.md"))
  mkdirSync(path.join(root, "notes/c.md"))
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/c.md": THEIRS }))
  assert.match(answer.out_of_date.steps[0].step, /it's missing here/u)
  await thenSaveTheFolder(root, answer)
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim())
})

test("a refused save doesn't offer to discard a folder that is where the other commit's file belongs", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/b.md": "base\nour line\n" })
  inPlaceOf(root, "notes/c.md", { "notes/c.md/draft.md": MINE })
  const { spawn, landed } = failing({ when: makesCommit, land: () => landElsewhere(root, { "notes/b.md": THEIRS, "notes/c.md": THEIRS }) })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.ok(landed())
  const steps = answer.commit.route_around.steps
  const before = steps.findIndex(({ step }) => /move everything of yours at notes\/c\.md /iu.test(step))
  const overwrites = steps.flatMap(({ argv = [] }, i) => argv.includes("restore") && argv.some((arg) => arg.endsWith("notes/c.md")) ? [i] : [])
  assert.ok(before >= 0 && overwrites.every((i) => i === before + 1), JSON.stringify(answer))
})

test("giving up a file that replaced a folder brings back everything the folder held", async () => {
  const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", "notes/sub/d.md": "base\n" })
  inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
  const { spawn, landed } = failing({ when: makesCommit, land: () => landElsewhere(root, { "notes/sub/c.md": THEIRS }) })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.ok(landed())
  renameSync(path.join(root, "notes/sub"), path.join(root, "moved"))
  runStep(root, stepSaying(answer.commit.route_around.steps, /still only to keep the other version/u))
  assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
  assert.equal(await onDisk(root, "notes/sub/d.md"), "base\n")
})

for (const refused of [false, true]) {
  test(`a repository staged where the other commit's file belongs is never called a version to print, in a ${refused ? "refused" : "finished"} save`, async () => {
    const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n" })
    write(root, { "notes/a.md": "base\nour line\n" })
    IN_THE_WAY["a folder with its own repository"].put(root)
    if (!refused) git(root, ["add", "notes/sub/c.md"])
    const land = () => landElsewhere(root, { "notes/sub/c.md": THEIRS })
    const { spawn } = failing({ when: makesCommit, land })
    const answer = refused ? await withSpawn(spawn, () => save(root, { paths: ["notes"] })) : await savedDuring(root, land)
    const steps = refused ? answer.commit.route_around.steps : answer.out_of_date.steps
    assert.ok(steps.some(({ step }) => /move everything of yours at notes\/sub\/c\.md /iu.test(step)), JSON.stringify(answer))
    renameSync(path.join(root, "notes/sub/c.md"), path.join(root, "moved"))
    for (const step of steps) runStep(root, step)
    assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
    assert.equal(readFileSync(path.join(root, "moved/draft.md"), "utf8"), MINE)
  })
}

for (const [refused, what, fails] of [false, true].flatMap((refused) => [
  [refused, "list what is staged there", (args) => args.includes("ls-files") && args.includes("-s") && args.at(-1) === "notes/sub"],
  [refused, "read history to list what is staged there", (args) => args.at(-2) === "rev-list" && args.at(-1) === "HEAD"],
])) {
  test(`when Git can't ${what}, the steps of a ${refused ? "refused" : "finished"} save leave it alone`, async () => {
    const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", "notes/sub/d.md": "base\n", "notes/sub/e.md": "base\n" })
    write(root, { "notes/a.md": "base\nour line\n", "notes/sub/d.md": "only staged\n" })
    git(root, ["add", "notes/sub/d.md"])
    // Desk reads a plain index itself. With this set it asks Git, whose answer can fail.
    git(root, ["config", "core.sparseCheckout", "false"])
    inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
    const { spawn } = failing({ when: makesCommit, land: () => landElsewhere(root, { "notes/sub/c.md": THEIRS, ...(refused ? { "notes/a.md": THEIRS } : {}) }) })
    const paths = ["notes/a.md", ...(refused ? ["notes/sub/c.md"] : [])]
    const answer = await withSpawn((command, args, options) => (args !== undefined && fails(args) ? FAILED : spawn(command, args, options)), () => save(root, { paths }))
    assert.equal(answer.status, refused ? "commit_failed" : "committed", JSON.stringify(answer))
    assert.match(JSON.stringify(answer), /Git couldn't list what is staged at notes\/sub/u)
    renameSync(path.join(root, "notes/sub"), path.join(root, "moved"))
    for (const step of refused ? answer.commit.route_around.steps : answer.out_of_date.steps) runStep(root, step)
    assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
    assert.equal(git(root, ["show", ":notes/sub/d.md"]), "only staged")
    assert.deepEqual([await onDisk(root, "notes/sub/d.md"), await onDisk(root, "notes/sub/e.md")], ["base\n", "base\n"], JSON.stringify(answer))
  })
}

test("a new desk's first save names an unsaved file where the other commit needs a folder", async () => {
  const root = await deskHolding(DESK)
  git(root, ["update-ref", "-d", "HEAD"])
  git(root, ["rm", "-q", "-r", "--cached", "."])
  write(root, { "notes/sub": MINE })
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/sub/c.md": THEIRS }), { when: committed })
  assert.match(answer.out_of_date.steps[0].step, /Move everything of yours at notes\/sub to another name/u)
  assert.equal(await onDisk(root, "notes/sub"), MINE)
})

test("two files missing here are both brought back by one step", async () => {
  const root = await deskHolding(DESK)
  write(root, { "notes/a.md": "base\nour line\n" })
  for (const file of ["notes/b.md", "notes/c.md"]) rmSync(path.join(root, file))
  const answer = await savedDuring(root, () => landElsewhere(root, { "notes/b.md": THEIRS, "notes/c.md": THEIRS }))
  assert.match(answer.out_of_date.steps[0].step, /they're missing here/u)
  for (const step of answer.out_of_date.steps) runStep(root, step)
  await save(root, { paths: ["notes"] })
  for (const file of ["notes/b.md", "notes/c.md"]) assert.equal(git(root, ["show", `HEAD:${file}`]), THEIRS.trim())
})

test("giving up a file that replaced a folder keeps a version of another file there that is only staged", async () => {
  const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", "notes/sub/d.md": "base\n" })
  write(root, { "notes/sub/d.md": "only staged\n" })
  git(root, ["add", "notes/sub/d.md"])
  inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
  const { spawn } = failing({ when: makesCommit, land: () => landElsewhere(root, { "notes/sub/c.md": THEIRS }) })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/sub/c.md"] }))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  renameSync(path.join(root, "notes/sub"), path.join(root, "moved"))
  const printed = answer.commit.route_around.steps.map((step) => runStep(root, step))
  assert.ok(printed.some((text) => text?.trim() === "only staged"), JSON.stringify(answer))
  assert.equal(await onDisk(root, "notes/sub/c.md"), THEIRS)
  assert.equal(git(root, ["show", ":notes/sub/d.md"]), "only staged")
  await save(root, { paths: ["notes"] })
  assert.equal(git(root, ["show", "HEAD:notes/sub/d.md"]), "base")
})

test("giving up a file that replaced a folder never calls a version history holds the only one", async () => {
  const root = await deskHolding({ ...DESK, "notes/sub/c.md": "base\n", "notes/sub/d.md": "base\n", "notes/sub/e.md": "first\n" })
  write(root, { "notes/sub/e.md": "second\n" })
  assert.ok(commitHere(root, ["add", "notes/sub/e.md"]))
  write(root, { "notes/sub/e.md": "first\n" })
  git(root, ["add", "notes/sub/e.md"])
  inPlaceOf(root, "notes/sub", { "notes/sub": MINE })
  const { spawn } = failing({ when: makesCommit, land: () => landElsewhere(root, { "notes/sub/c.md": THEIRS, "notes/sub/d.md": THEIRS }) })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/sub/c.md"] }))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.doesNotMatch(JSON.stringify(answer), /nowhere else/u)
  renameSync(path.join(root, "notes/sub"), path.join(root, "moved"))
  for (const step of answer.commit.route_around.steps) runStep(root, step)
  await save(root, { paths: ["notes"] })
  assert.deepEqual(["c", "d", "e"].map((name) => git(root, ["show", `HEAD:notes/sub/${name}.md`])), [THEIRS.trim(), THEIRS.trim(), "second"])
})
