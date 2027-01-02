// A stopped save names every file whose text another session's commit replaced, and its steps never lose the caller's (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { THEIRS, realSpawn, git, commitHere, stepSaying, save, CASES, deskHolding, landElsewhere, runStep, TWO, write, onDisk, stepsOf, names, sweep } from "./_other_commits.js"

for (const [name, input] of [["a folder", { paths: ["notes"] }], ["`files` and a folder", { paths: ["notes"], files: [{ path: "notes/b.md", content: "base\nour b\n" }] }]]) {
  test(`the steps for ${name} never overwrite a file of the caller's that Git ignores`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ ".gitignore": "notes/out/\n", "notes/b.md": "base\n", "notes/c.md": "base\n" })
      await fs.mkdir(path.join(root, "notes/out"))
      write(root, { "notes/out/x.md": "only here\n", "notes/b.md": "base\nour b\n" })
      return root
    },
    act: (root) => landElsewhere(root, { "notes/out/x.md": "theirs\n", "notes/b.md": THEIRS, "notes/c.md": THEIRS }),
    input,
    check: async (root, answer, said) => {
      const steps = stepsOf(answer)
      runStep(root, stepSaying(steps, /run this first/u))
      assert.equal(await onDisk(root, "notes/out/x.md"), "only here\n", said)
      assert.equal(await onDisk(root, "notes/c.md"), THEIRS, said)
      assert.ok(stepSaying(steps, /Another commit changed notes\/out\/x\.md, and this checkout has its own/u), said)
      await fs.rename(path.join(root, "notes/out/x.md"), path.join(root, "mine.md"))
      runStep(root, stepSaying(steps, /to take their version/u))
      const [now] = /[0-9a-f]{64}/u.exec(stepSaying(steps, /desk_save call again/u).step) ?? []
      write(root, { "notes/b.md": input.files ? await onDisk(root, "notes/b.md") : `${THEIRS}our b\n` })
      const again = await save(root, input.files ? { ...input, files: [{ path: "notes/b.md", content: `${THEIRS}our b\n`, ...(now ? { expected_hash: now } : {}) }] } : input)
      assert.equal(again.status, "committed", `${said}\nthen ${JSON.stringify(again)}`)
      assert.equal(git(root, ["show", "HEAD:notes/out/x.md"]), "theirs", said)
      assert.equal(git(root, ["show", "HEAD:notes/c.md"]), THEIRS.trim(), said)
    },
  }))
}

for (const tidy of [false, true]) {
  test(`a ${tidy ? "tidy" : "save"} stopped by one file names another whose staged version was committed and whose copy on disk differs`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
      write(root, { "notes/a.md": THEIRS })
      git(root, ["add", "notes/a.md"])
      write(root, { "notes/a.md": "base\nour line\n", "notes/b.md": "base\nour b\n" })
      return root
    },
    act: (root) => commitHere(root, ["rm", "-q", "-f", "notes/b.md"]),
    input: { ...TWO, tidy },
    check: async (root, answer, said) => {
      if (git(root, ["show", "HEAD:notes/a.md"]) !== THEIRS.trim() || await onDisk(root, "notes/a.md") !== "base\nour line\n") return
      assert.ok(names(answer, "notes/a.md"), said)
    },
  }))

  test(`a ${tidy ? "tidy" : "save"} stopped by one file names another that a session here committed and is still editing`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
      write(root, { "notes/a.md": "base\nour line\n", "notes/b.md": "base\nour b\n" })
      return root
    },
    act: (root) => {
      write(root, { "notes/a.md": THEIRS })
      git(root, ["add", "notes/a.md"])
      if (!commitHere(root)) return false
      write(root, { "notes/a.md": `${THEIRS}more of theirs\n` })
      landElsewhere(root, { "notes/b.md": THEIRS })
    },
    input: { ...TWO, tidy },
    check: async (root, answer, said) => {
      if (git(root, ["log", "-p", "--format=%s"]).includes("our line")) return
      assert.ok(names(answer, "notes/a.md"), said)
    },
  }))
}

test("a signed commit that replaces the caller's text is named, with signatures shown in the log", { skip: spawnSync("ssh-keygen", ["-?"]).error ? "ssh-keygen isn't installed" : false }, () => sweep({
  prepare: async () => {
    const root = await deskHolding({ "notes/a.md": "base\n" })
    const key = path.join(root, ".git/signing")
    assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status, 0)
    for (const [name, value] of [["gpg.format", "ssh"], ["user.signingkey", `${key}.pub`], ["log.showSignature", "true"]]) git(root, ["config", name, value])
    write(root, { "notes/a.md": "base\nour line\n" })
    return root
  },
  act: (root) => {
    write(root, { "notes/a.md": THEIRS })
    git(root, ["add", "notes/a.md"])
    git(root, ["commit", "-q", "-S", "-m", "theirs"])
  },
  input: { paths: ["notes/a.md"], tidy: true },
  check: (_root, answer, said) => assert.ok(names(answer, "notes/a.md"), said),
}))

for (const input of [TWO, { ...TWO, tidy: true }, { paths: ["notes"] }]) {
  test(`${JSON.stringify(input)} never brings back a version that was committed here and then taken back`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
      write(root, { "notes/a.md": "base\nour line\n", "notes/b.md": "base\nour b\n" })
      return root
    },
    act: (root) => {
      write(root, { "notes/a.md": THEIRS })
      git(root, ["add", "notes/a.md"])
      if (!commitHere(root)) return false
      landElsewhere(root, { "notes/a.md": "base\n" })
      landElsewhere(root, { "notes/b.md": THEIRS })
    },
    input,
    check: async (root, answer, said) => {
      const lost = await onDisk(root, "notes/a.md") === THEIRS
      if (lost) assert.ok(names(answer, "notes/a.md"), said)
      runStep(root, stepSaying(stepsOf(answer), /run this first/u))
      write(root, { "notes/b.md": `${THEIRS}our b\n`, ...(lost ? { "notes/a.md": "base\nour line\n" } : {}) })
      const again = await save(root, input)
      assert.equal(again.status, "committed", `${said}\nthen ${JSON.stringify(again)}`)
      assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\nour line", said)
      assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base\ntheir line\nour b", said)
    },
  }))
}

for (const [name, spec, tidy] of [["deletion", CASES["a staged deletion"], false], ["move", CASES["a staged move"], false], ["tidy's move", CASES["a tidy's move"], true]]) {
  test(`a ${name} whose old file another session here puts back is never told that text is missing`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
      await spec.change(root)
      return root
    },
    act: (root) => {
      write(root, { "notes/a.md": THEIRS })
      git(root, ["add", "notes/a.md"])
      return realSpawn("git", ["-C", root, "commit", "-q", "-m", "theirs", "--", "notes/a.md"]).status === 0
    },
    input: { paths: spec.paths, tidy },
    check: async (root, answer, said) => {
      assert.doesNotMatch(JSON.stringify(answer), /notes\/a\.md is gone|write it again|your text/u, said)
      await fs.rm(path.join(root, "notes/a.md"), { force: true })
      const again = await save(root, { paths: spec.paths, tidy })
      assert.equal(again.status, "committed", `${said}\nthen ${JSON.stringify(again)}`)
      assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/a.md"]), "", said)
    },
  }))
}

for (const [name, more, linked] of [["the only revert", false, false], ["one revert of several", true, false], ["a revert in a linked worktree", false, true]]) {
  test(`a save that finishes ${name} keeps how its conflict was resolved`, async () => {
    const main = await deskHolding({ "notes/a.md": "1\n" })
    git(main, ["config", "rerere.enabled", "true"])
    const root = linked ? path.join(await mkTempDeskRoot(), "linked") : main
    if (linked) git(main, ["worktree", "add", "-q", root])
    for (const [text, extra] of [["2\n"], ["3\n", "added\n"], ["4\n"]]) {
      write(root, { "notes/a.md": text, ...(extra ? { "notes/added.md": extra } : {}) })
      git(root, ["add", "-A"])
      git(root, ["commit", "-q", "-m", `to ${text.trim()}`])
    }
    assert.notEqual(realSpawn("git", ["-C", root, "revert", "--no-edit", "HEAD~1", ...(more ? ["HEAD~2"] : [])]).status, 0)
    write(root, { "notes/a.md": "2\n" })
    git(root, ["add", "notes/a.md"])
    const answer = await save(root, { paths: ["notes/a.md", "notes/added.md"] })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    const kept = await fs.readdir(path.join(main, ".git/rr-cache"), { recursive: true })
    assert.ok(kept.some((file) => file.endsWith("postimage")), kept.join(", "))
  })
}
