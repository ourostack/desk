// What a save says when another session's commit was taken back, took a file out of Git, or did the same thing first (#4439, #4450).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync } from "node:fs"
import * as path from "node:path"
import { THEIRS, commitHere, deskHolding, git, landElsewhere, onDisk, runStep, save, saveWhile, stepsOf, sweep, write } from "./_other_commits.js"

const OURS = "base\nour line\n"
const TWO_FILES = { "notes/a.md": "base\n", "notes/b.md": "base\n" }
const inHead = (root, file) => git(root, ["ls-tree", "--name-only", "HEAD", file]) === "" ? null : `${git(root, ["show", `HEAD:./${file}`])}\n`

// Follows the steps an answer gives, up to the one that writes the caller's text again.
function follow(root, answer) {
  const steps = [...stepsOf(answer), ...(answer.out_of_date?.steps ?? [])]
  const end = steps.findIndex(({ step }) => /^To save yours as well|^Or, to keep/u.test(step))
  for (const step of end < 0 ? steps : steps.slice(0, end)) runStep(root, step)
}

test("text another session committed over yours and then took back is never saved by following the answer", async () => {
  let told = 0
  await sweep({
    prepare: async () => {
      const root = await deskHolding(TWO_FILES)
      write(root, { "notes/a.md": OURS })
      return root
    },
    act: (root) => {
      write(root, { "notes/a.md": THEIRS })
      if (!commitHere(root, ["add", "notes/a.md"])) return false
      landElsewhere(root, { "notes/a.md": "base\n", "notes/b.md": THEIRS })
    },
    input: { paths: ["notes"] },
    check: async (root, answer, said) => {
      if (/a later one took/u.test(JSON.stringify(answer))) {
        told += 1
        assert.match(JSON.stringify(answer), /it's gone from disk/u, said)
      }
      follow(root, answer)
      await save(root, { paths: ["notes"] })
      assert.notEqual(inHead(root, "notes/a.md"), THEIRS, said)
      assert.equal(inHead(root, "notes/b.md"), THEIRS, said)
    },
  })
  assert.ok(told > 0)
})

test("text of your own that another commit also added and took back can still be saved", async () => {
  const root = await deskHolding(TWO_FILES)
  write(root, { "notes/a.md": THEIRS })
  const { answer } = await saveWhile(3, () => {
    landElsewhere(root, { "notes/a.md": THEIRS })
    landElsewhere(root, { "notes/a.md": "base\n", "notes/b.md": THEIRS })
  }, () => save(root, { paths: ["notes/a.md"] }))
  if (answer.status !== "committed") {
    assert.equal(await onDisk(root, "notes/a.md"), THEIRS)
    const again = await save(root, { paths: ["notes/a.md"] })
    assert.equal(again.status, "committed", JSON.stringify(again))
  }
  assert.equal(inHead(root, "notes/a.md"), THEIRS)
  assert.equal(inHead(root, "notes/b.md"), THEIRS)
})

for (const [name, tidy] of [["a save", false], ["a tidy", true]]) {
  test(`${name} never asks for an edited file to be deleted because another session took it out of Git`, () => sweep({
    prepare: async () => {
      const root = await deskHolding(TWO_FILES)
      write(root, { "notes/a.md": OURS })
      return root
    },
    act: (root) => commitHere(root, ["rm", "-q", "-f", "--cached", "notes/a.md"]),
    input: { paths: ["notes/a.md"], tidy },
    check: async (root, answer, said) => {
      assert.doesNotMatch(JSON.stringify(answer), /delete notes\/a\.md|discard yours|write it again|now holds|no longer has that file/u, said)
      assert.match(JSON.stringify(answer), /notes\/a\.md/u, said)
      for (const step of stepsOf(answer)) runStep(root, step)
      assert.equal(await onDisk(root, "notes/a.md"), OURS, said)
      if (inHead(root, "notes/a.md") === null) await save(root, { paths: ["notes/a.md"], tidy })
      assert.equal(inHead(root, "notes/a.md"), OURS, said)
    },
  }))

  test(`${name} that takes a file out of Git says so when another session puts it back`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ ".gitignore": "notes/k.txt\n", "notes/a.md": "base\n" })
      write(root, { "notes/k.txt": "base\n" })
      assert.ok(commitHere(root, ["add", "-f", "notes/k.txt"]))
      git(root, ["rm", "-q", "--cached", "notes/k.txt"])
      return root
    },
    act: (root) => commitHere(root) && commitHere(root, ["add", "-f", "notes/k.txt"]),
    input: { paths: ["notes/k.txt"], tidy },
    check: async (root, answer, said) => {
      assert.match(JSON.stringify([answer.desk_note, stepsOf(answer).slice(1)]), /notes\/k\.txt/u, said)
      assert.doesNotMatch(JSON.stringify(answer), /nothing is left to do/u, said)
      assert.equal(await onDisk(root, "notes/k.txt"), "base\n", said)
    },
  }))
}

for (const [where, folder] of [["a desk", ""], ["a desk inside a bigger repository", "desk"]]) {
  test(`a tidy in ${where} that another session commits first is reported as committed`, async () => {
    let told = 0
    await sweep({
      prepare: async () => {
        const root = path.join(await deskHolding({ [path.posix.join(folder, "notes/a.md")]: "base\n" }), folder)
        mkdirSync(path.join(root, "old"))
        git(root, ["mv", "notes/a.md", "old/a.md"])
        return root
      },
      act: (root) => commitHere(root),
      input: { paths: ["notes/a.md", "old/a.md"], tidy: true },
      check: (root, answer, said) => {
        assert.doesNotMatch(JSON.stringify(answer), /nothing to commit: HEAD already/u, said)
        if (/made no commit of its own/u.test(answer.desk_note ?? "")) {
          told += 1
          assert.equal(answer.status, "committed", said)
        }
      },
    })
    assert.ok(told > 0)
  })
}

test("a tidy another commit made first still names what else that commit changed", async () => {
  let told = 0
  await sweep({
    prepare: async () => {
      const root = await deskHolding(TWO_FILES)
      mkdirSync(path.join(root, "old"))
      git(root, ["mv", "notes/a.md", "old/a.md"])
      return root
    },
    act: (root) => landElsewhere(root, { "notes/a.md": null, "old/a.md": "base\n", "notes/b.md": THEIRS }),
    input: { paths: ["notes/a.md", "old/a.md"], tidy: true },
    check: async (root, answer, said) => {
      if (answer.status !== "committed") return
      told += 1
      assert.deepEqual(answer.out_of_date?.files, ["notes/b.md"], said)
      follow(root, answer)
      await save(root, { paths: ["notes"] })
      assert.equal(inHead(root, "notes/b.md"), THEIRS, said)
    },
  })
  assert.ok(told > 0)
})
