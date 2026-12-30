// What a save says when another session's commit was taken back, took a file out of Git, or did the same thing first (#4439, #4450).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync } from "node:fs"
import * as path from "node:path"
import { THEIRS, commitHere, deskHolding, failing, git, landElsewhere, onDisk, runStep, save, saveWhile, stepsOf, sweep, withSpawn, write } from "./_other_commits.js"

const OURS = "base\nour line\n"
const TWO_FILES = { "notes/a.md": "base\n", "notes/b.md": "base\n" }
const inHead = (root, file) => git(root, ["ls-tree", "--name-only", "HEAD", file]) === "" ? null : `${git(root, ["show", `HEAD:./${file}`])}\n`

// Follows the steps an answer gives, up to the one that writes the caller's text again.
function follow(root, answer) {
  const steps = [...(answer.commit?.route_around?.overtaken ? stepsOf(answer) : []), ...(answer.out_of_date?.steps ?? [])]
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
      const next = await save(root, { paths: ["notes"] })
      said += `\nthen ${JSON.stringify(next)}`
      assert.notEqual(inHead(root, "notes/a.md"), THEIRS, said)
      assert.equal(inHead(root, "notes/b.md"), THEIRS, said)
    },
  })
  assert.ok(told > 0)
})

test("every file whose text was taken back is named, and a version staged after Desk's read stays staged", async () => {
  const root = await deskHolding({ ...TWO_FILES, "notes/c.md": "base\n" })
  write(root, { "notes/a.md": OURS, "notes/b.md": OURS })
  const { spawn, landed } = failing({ when: (args) => args.includes("--name-status"), after: true, land: () => {
    write(root, { "notes/a.md": THEIRS, "notes/b.md": THEIRS })
    assert.ok(commitHere(root, ["add", "notes"]))
    landElsewhere(root, { "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/c.md": THEIRS })
    write(root, { "notes/a.md": "staged only\n" })
    git(root, ["add", "notes/a.md"])
    write(root, { "notes/a.md": THEIRS })
  } })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.ok(landed())
  const said = JSON.stringify(answer)
  const step = stepsOf(answer).find((one) => /took back or replaced/u.test(one.step))
  assert.match(step?.step ?? said, /^notes\/a\.md, notes\/b\.md on disk hold text/u)
  runStep(root, step)
  assert.equal(await onDisk(root, "notes/a.md"), "base\n", said)
  assert.equal(await onDisk(root, "notes/b.md"), "base\n", said)
  assert.equal(git(root, ["show", ":notes/a.md"]), "staged only", said)
})

test("text taken back in a file Git was told not to look at is pointed out when the rest is saved", async () => {
  let told = 0
  await sweep({
    prepare: async () => {
      const root = await deskHolding(TWO_FILES)
      git(root, ["update-index", "--assume-unchanged", "notes/a.md"])
      write(root, { "notes/a.md": OURS, "notes/b.md": OURS })
      return root
    },
    act: (root) => {
      write(root, { "notes/a.md": THEIRS })
      landElsewhere(root, { "notes/a.md": THEIRS })
      landElsewhere(root, { "notes/a.md": "base\n" })
    },
    input: { paths: ["notes"] },
    check: async (root, answer, said) => {
      assert.equal(answer.status, "committed", said)
      assert.equal(inHead(root, "notes/a.md"), "base\n", said)
      if (/put its own text in notes\/a\.md after this save began, and a later one took that back/u.test(answer.desk_note)) told += 1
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
  test(`${name} never costs you a file you took out of Git when another session commits that and changes another file`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ ".gitignore": "", "notes/b.md": "base\n", "notes/k.txt": "only here\n" })
      write(root, { ".gitignore": "notes/k.txt\n" })
      assert.ok(commitHere(root, ["add", ".gitignore"]))
      git(root, ["rm", "-q", "--cached", "notes/k.txt"])
      write(root, { "notes/b.md": OURS })
      return root
    },
    act: (root) => commitHere(root) && landElsewhere(root, { "notes/b.md": THEIRS }),
    input: { paths: ["notes/k.txt", "notes/b.md"], tidy },
    check: async (root, answer, said) => {
      assert.doesNotMatch(JSON.stringify(answer), /delete[^.]*notes\/k\.txt|write it again|no longer has that file/u, said)
      if (answer.commit?.route_around?.overtaken) for (const step of stepsOf(answer)) runStep(root, step)
      assert.equal(await onDisk(root, "notes/k.txt"), "only here\n", said)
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
        if (/made none of its own/u.test(answer.desk_note ?? "")) {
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
