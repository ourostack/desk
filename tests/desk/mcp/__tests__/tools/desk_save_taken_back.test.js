// What a save says when another session's commit was taken back, took a file out of Git, or did the same thing first (#4439, #4450).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, rmSync } from "node:fs"
import * as path from "node:path"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { FAILED, THEIRS, commitHere, deskHolding, failing, git, landElsewhere, onDisk, realSpawn, runStep, save, saveWhile, stepsOf, sweep, withSpawn, write } from "./_other_commits.js"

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

for (const [what, theirs, note] of [
  ["text", THEIRS, /put its own text in notes\/a\.md after this save began, and a later one took that back/u],
  ["a deletion", null, /deleted notes\/a\.md after this save began, and a later one put it back, but it's still missing here/u],
]) test(`${what} taken back in a file Git was told not to look at is pointed out when the rest is saved`, async () => {
  let told = 0
  await sweep({
    prepare: async () => {
      const root = await deskHolding(TWO_FILES)
      git(root, ["update-index", "--assume-unchanged", "notes/a.md"])
      write(root, { "notes/a.md": OURS, "notes/b.md": OURS })
      return root
    },
    act: (root) => {
      if (theirs === null) rmSync(path.join(root, "notes/a.md"), { force: true })
      else write(root, { "notes/a.md": theirs })
      landElsewhere(root, { "notes/a.md": theirs })
      landElsewhere(root, { "notes/a.md": "base\n" })
    },
    input: { paths: ["notes"] },
    check: async (root, answer, said) => {
      assert.equal(answer.status, "committed", said)
      assert.equal(inHead(root, "notes/a.md"), "base\n", said)
      if (note.test(answer.desk_note)) told += 1
    },
  })
  assert.ok(told > 0)
})

// The other session's change is on disk before Desk first looks, so Desk can't tell whose it is.
const ALREADY_HERE = {
  "text another session wrote before Desk looked, then committed and took back,": { change: (root) => write(root, { "notes/a.md": THEIRS }), stage: ["add", "notes/a.md"], told: /a later one took/u, wrong: THEIRS, own: THEIRS },
  "a file another session deleted before Desk looked, then committed and put back,": { change: (root) => rmSync(path.join(root, "notes/a.md")), stage: ["rm", "-q", "--cached", "--ignore-unmatch", "notes/a.md"], told: /still missing here/u, wrong: null, own: null },
}

for (const [name, { change, stage, told, wrong, own }] of Object.entries(ALREADY_HERE)) {
  const race = { prepare: async () => {
    const root = await deskHolding(TWO_FILES)
    change(root)
    return root
  }, act: (root) => commitHere(root, stage) && landElsewhere(root, { "notes/a.md": "base\n", "notes/b.md": THEIRS }), input: { paths: ["notes"] } }

  test(`${name} is pointed out, and following the answer keeps the later commit`, () => sweep({ ...race, check: async (root, answer, said) => {
    assert.match(JSON.stringify(answer), told, said)
    assert.match(JSON.stringify(answer), /it's gone from disk/u, said)
    assert.doesNotMatch(JSON.stringify(answer), /now holds another commit's version|the desk now holds that version/u, said)
    follow(root, answer)
    await save(root, { paths: ["notes"] })
    assert.notEqual(inHead(root, "notes/a.md"), wrong, said)
  } }))

  test(`${name} can still be saved by whoever really meant it`, () => sweep({ ...race, check: async (root, answer, said) => {
    const again = await save(root, { paths: ["notes/a.md"] })
    assert.equal(again.status, "committed", `${said}\nthen ${JSON.stringify(again)}`)
    assert.equal(inHead(root, "notes/a.md"), own, said)
  } }))
}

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

const moveAndEdit = ["notes/a.md", "notes/moved.md", "notes/b.md"]
async function prepareMove(folder) {
  const repo = await deskHolding({
    [path.posix.join(folder, "notes/a.md")]: "base\n",
    [path.posix.join(folder, "notes/b.md")]: "base\n",
  })
  const root = path.join(repo, folder)
  git(root, ["mv", "notes/a.md", "notes/moved.md"])
  write(root, { "notes/b.md": OURS })
  return root
}

function afterStaging(boundary, land) {
  let added = false
  return failing({
    when: (args) => {
      if (args.includes("add") && args.includes("--sparse")) {
        added = true
        return boundary === "add"
      }
      return added && args.includes("--cached") && args.includes("--raw")
    },
    after: true,
    land,
  })
}

for (const [where, folder] of [["at the repository root", ""], ["inside a repository", "desk"]]) {
  for (const tidy of [false, true]) {
    for (const boundary of ["add", "raw"]) {
      test(`a ${tidy ? "tidy" : "save"} ${where} credits a complete peer commit after ${boundary}`, async () => {
        const root = await prepareMove(folder)
        const { spawn, landed } = afterStaging(boundary, () => assert.ok(commitHere(root)))
        const answer = await withSpawn(spawn, () => save(root, { paths: moveAndEdit, tidy }))
        assert.ok(landed())
        assert.equal(answer.status, "committed", JSON.stringify(answer))
        assert.match(answer.desk_note, /Another session committed.*That commit already held exactly these changes/u)
        assert.equal(answer.unsaved_paths, undefined, JSON.stringify(answer))
        assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "2")
        assert.equal(git(root, ["status", "--porcelain"]), "")
        assert.equal(inHead(root, "notes/a.md"), null)
        assert.equal(inHead(root, "notes/moved.md"), "base\n")
        assert.equal(inHead(root, "notes/b.md"), OURS)
      })
    }
  }

  test(`a tidy ${where} commits what a partial peer commit left staged`, async () => {
    const root = await prepareMove(folder)
    const { spawn, landed } = afterStaging("add", () => git(root, ["commit", "-q", "-m", "theirs", "--", "notes/a.md", "notes/moved.md"]))
    const answer = await withSpawn(spawn, () => save(root, { paths: moveAndEdit, tidy: true }))
    assert.ok(landed())
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "3")
    assert.equal(inHead(root, "notes/b.md"), OURS)
    assert.equal(inHead(root, "notes/moved.md"), "base\n")
    assert.equal(git(root, ["status", "--porcelain"]), "")
  })

  for (const boundary of ["add", "raw"]) {
    test(`a tidy ${where} stops when a peer commits a different edit after ${boundary} and leaves the move staged`, async () => {
      const root = await prepareMove(folder)
      const { spawn, landed } = afterStaging(boundary, () => {
        write(root, { "notes/b.md": THEIRS })
        git(root, ["commit", "-q", "-m", "theirs", "--", "notes/b.md"])
      })
      const answer = await withSpawn(spawn, () => save(root, { paths: moveAndEdit, tidy: true }))
      assert.ok(landed())
      assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
      assert.match(answer.commit.reason, /notes\/b\.md/u)
      assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "2")
      assert.equal(inHead(root, "notes/b.md"), THEIRS)
      assert.equal(inHead(root, "notes/a.md"), "base\n")
      assert.equal(git(root, ["show", ":./notes/moved.md"]), "base")
    })
  }
}

test("a tidy does not credit a peer that replaced the caller's edit", async () => {
  const root = await deskHolding(TWO_FILES)
  write(root, { "notes/a.md": OURS })
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => {
      write(root, { "notes/a.md": THEIRS })
      assert.ok(commitHere(root, ["add", "notes/a.md"]))
    },
  })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md"], tidy: true }))
  assert.ok(landed())
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.match(JSON.stringify(answer), /notes\/a\.md/u)
  assert.equal(inHead(root, "notes/a.md"), THEIRS)
})

for (const partial of [false, true]) {
  test(`a tidy cannot report a ${partial ? "partial" : "whole"} peer save when Git cannot show what landed`, async () => {
    const root = await prepareMove("")
    const { spawn, landed } = afterStaging("add", () => {
      git(root, ["commit", "-q", "-m", "theirs", ...(partial ? ["--", "notes/b.md"] : [])])
    })
    let failed = false
    const answer = await withSpawn((command, args, options) => {
      if (!failed && args.includes("diff-tree") && args.includes("--stdin")) {
        failed = true
        return FAILED
      }
      return spawn(command, args, options)
    }, () => save(root, { paths: moveAndEdit, tidy: true }))
    assert.ok(landed() && failed)
    assert.notEqual(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "2")
    assert.equal(inHead(root, "notes/b.md"), OURS)
    assert.equal(git(root, ["show", ":notes/moved.md"]), "base")
  })
}

for (const tidy of [false, true]) {
  test(`a ${tidy ? "tidy" : "save"} does not credit a peer when it observed no caller changes`, async () => {
    const root = await deskHolding(TWO_FILES)
    git(root, ["mv", "notes/a.md", "notes/moved.md"])
    const { spawn, landed } = failing({
      when: (args) => args.includes("--cached") && args.includes("--raw"),
      land: () => assert.ok(commitHere(root)),
    })
    const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/moved.md"], tidy }))
    assert.ok(landed())
    assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  })

  test(`a peer-completed ${tidy ? "tidy" : "save"} still warns about out-of-date files`, async () => {
    const root = await deskHolding({ ...TWO_FILES, "notes/c.md": "base\n" })
    git(root, ["mv", "notes/a.md", "notes/moved.md"])
    write(root, { "notes/b.md": OURS })
    const { spawn, landed } = failing({
      when: (args) => args.includes("add") && args.includes("--sparse"),
      after: true,
      land: () => {
        assert.ok(commitHere(root))
        landElsewhere(root, { "notes/c.md": THEIRS })
      },
    })
    const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/moved.md", "notes/b.md"], tidy }))
    assert.ok(landed())
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.deepEqual(answer.out_of_date?.files, ["notes/c.md"], JSON.stringify(answer))
    follow(root, answer)
    assert.equal(await onDisk(root, "notes/c.md"), THEIRS)
  })
}

test("a peer-completed save still names an ignored file it could not save", async () => {
  const root = await deskHolding({ ...TWO_FILES, ".gitignore": "notes/k.txt\n" })
  write(root, { "notes/a.md": OURS, "notes/k.txt": "only here\n" })
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => assert.ok(commitHere(root)),
  })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/b.md", "notes/k.txt"] }))
  assert.ok(landed())
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(answer.unsaved_paths, [{ path: "notes/k.txt", reason: "ignored" }])
  assert.deepEqual(answer.unchanged_paths, ["notes/b.md"])
  assert.equal(answer.partial, true)
  assert.equal(await onDisk(root, "notes/k.txt"), "only here\n")
})

test("a peer-completed folder save does not call that folder unchanged", async () => {
  const root = await deskHolding(TWO_FILES)
  write(root, { "notes/a.md": OURS })
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => assert.ok(commitHere(root)),
  })
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.ok(landed())
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.unchanged_paths, undefined, JSON.stringify(answer))
})

test("a tidy cannot credit a peer when its first staged read fails", async () => {
  const root = await deskHolding(TWO_FILES)
  write(root, { "notes/a.md": OURS, "notes/b.md": OURS })
  git(root, ["add", "notes/a.md"])
  let failed = false
  const spawn = (command, args, options) => {
    if (!failed && args.includes("--cached") && args.includes("--raw")) {
      failed = true
      return FAILED
    }
    const result = realSpawn(command, args, options)
    if (args.includes("add") && args.includes("--sparse")) {
      write(root, { "notes/a.md": THEIRS })
      assert.ok(commitHere(root, ["add", "notes/a.md"]))
    }
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/b.md"], tidy: true }))
  assert.ok(failed)
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.commit?.reason ?? "", /could not list the staged changes/u)
  assert.equal(git(root, ["show", ":notes/a.md"]), OURS.trim())
  assert.equal(await onDisk(root, "notes/b.md"), OURS)
})

test("a peer-completed shared save still warns when search skips its name", async () => {
  const root = await deskHolding({ "_shared/home/.keep": "" })
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => assert.ok(commitHere(root)),
  })
  const answer = await withSpawn(spawn, () => desk_save({
    deskRoot: root,
    person: "tester",
    input: { files: [{ path: "_shared/home/list.txt", content: OURS }], message: "ours" },
    schedulePush: () => {},
  }))
  assert.ok(landed())
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.name_note, /Rename _shared\/home\/list\.txt/u)
})

test("a peer-completed save credits the change even when another supplied file was unchanged", async () => {
  const root = await deskHolding(TWO_FILES)
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => assert.ok(commitHere(root)),
  })
  const answer = await withSpawn(spawn, () => save(root, {
    files: [{ path: "notes/a.md", content: OURS }, { path: "notes/b.md", content: "base\n" }],
  }))
  assert.ok(landed())
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(answer.unchanged_paths, ["notes/b.md"])
  assert.match(answer.desk_note, /Another session committed.*That commit already held exactly these changes/u)
  assert.equal(inHead(root, "notes/a.md"), OURS)
  assert.equal(inHead(root, "notes/b.md"), "base\n")
})

test("a peer-completed save does not discard a supplied file changed by another commit", async () => {
  const root = await deskHolding(TWO_FILES)
  const { spawn, landed } = failing({
    when: (args) => args.includes("add") && args.includes("--sparse"),
    after: true,
    land: () => {
      git(root, ["commit", "-q", "-m", "theirs", "--", "notes/a.md"])
      landElsewhere(root, { "notes/b.md": THEIRS })
    },
  })
  const answer = await withSpawn(spawn, () => save(root, {
    files: [{ path: "notes/a.md", content: OURS }, { path: "notes/b.md", content: "base\n" }],
  }))
  assert.ok(landed())
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.ok(answer.commit?.route_around?.overtaken.includes("notes/b.md"), JSON.stringify(answer))
  assert.equal(await onDisk(root, "notes/b.md"), "base\n")
  assert.equal(inHead(root, "notes/b.md"), THEIRS)
})

for (const tidy of [false, true]) {
  test(`a ${tidy ? "tidy" : "save"} completed by two peer commits credits a snapshot holding both changes`, async () => {
    const root = await deskHolding(TWO_FILES)
    write(root, { "notes/a.md": OURS, "notes/b.md": OURS })
    const { spawn, landed } = failing({
      when: (args) => args.includes("add") && args.includes("--sparse"),
      after: true,
      land: () => {
        git(root, ["commit", "-q", "-m", "first", "--", "notes/a.md"])
        git(root, ["commit", "-q", "-m", "second", "--", "notes/b.md"])
      },
    })
    const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/b.md"], tidy }))
    assert.ok(landed())
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.match(answer.desk_note, /That commit already held exactly these changes/u)
    const commit = answer.desk_commit ?? "HEAD"
    assert.equal(git(root, ["show", `${commit}:notes/a.md`]), OURS.trim())
    assert.equal(git(root, ["show", `${commit}:notes/b.md`]), OURS.trim())
    assert.equal(git(root, ["log", "-1", "--format=%s", commit]), "second")
  })
}
