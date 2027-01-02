// Commits that land late in a save, or that do what the caller was doing, get a true answer (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, rmSync } from "node:fs"
import { THEIRS, realSpawn, git, commitHere, stepSaying, saveWhile, save, CASES, STRIDE, deskHolding, landElsewhere, runStep, TWO, write, onDisk, stepsOf, names, sweep } from "./_other_commits.js"

test("a commit that lands after a save has already been beaten is taken into its steps", async () => {
  let late = false
  for (let nth = 4; nth < 80; nth += STRIDE) {
    const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
    write(root, { "notes/a.md": "base\nour line\n", "notes/b.md": "base\nour b\n" })
    let landed = false
    const { answer, raced } = await saveWhile([3, nth], (at) => {
      if (at === 3) return landElsewhere(root, { "notes/b.md": THEIRS })
      write(root, { "notes/a.md": THEIRS })
      git(root, ["add", "notes/a.md"])
      landed = realSpawn("git", ["-C", root, "commit", "-q", "-m", "theirs too", "--", "notes/a.md"]).status === 0
    }, () => save(root, TWO))
    if (!raced) break
    assert.equal(late, false, "only the very last Git call may come too late to be noticed")
    assert.equal(landed, true)
    assert.equal(answer.status, "commit_failed")
    late = !names(answer, "notes/a.md")
  }
})

const GONE = {
  "a deleted file": { paths: ["notes/a.md"], change: (root) => rmSync(path.join(root, "notes/a.md")) },
  "a deleted file and an edit": { paths: ["notes/a.md", "notes/b.md"], edits: true, change: (root) => rmSync(path.join(root, "notes/a.md")) },
  "a staged deletion": CASES["a staged deletion"],
  "a deletion in a folder": { paths: ["notes"], change: CASES["a staged deletion"].change },
  "a staged move": CASES["a staged move"],
  "a tidy's deletion": { paths: ["notes/a.md"], tidy: true, change: (root) => rmSync(path.join(root, "notes/a.md")) },
  "a tidy's move": CASES["a tidy's move"],
}
for (const [name, { paths, tidy, edits, change }] of Object.entries(GONE)) {
  test(`${name} that another session here commits first is never asked for again`, () => {
    let early = true
    return sweep({
      prepare: async () => {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        await change(root)
        if (edits) write(root, { "notes/b.md": "base\nour b\n" })
        return root
      },
      act: (root) => commitHere(root, ["add", "-A", "--", "notes", ...(edits ? [":!notes/b.md"] : [])]),
      input: { paths, tidy },
      check: async (root, answer, said) => {
        assert.doesNotMatch(JSON.stringify(answer), /isn't there|once more|is gone from disk|put it back|no longer holds/u, said)
        // Until Desk has read what was changed here, it can't tell whose deletion this is.
        const neutral = /If you wanted that, nothing is left to do|If your change isn't in it/u.test(JSON.stringify(answer))
        if (!neutral) early = false
        assert.ok(early || !neutral, said)
        if (edits && answer.status !== "committed") await save(root, { paths, tidy })
        assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/a.md"]), "", said)
        if (edits) assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base\nour b", said)
      },
    })
  })
}

for (const [name, tidy] of [["a save", false], ["a tidy", true]]) for (const text of ["base\n", "base\nonly here\n"]) {
  test(`${name} that takes ${text === "base\n" ? "a file" : "an edited file"} out of Git is never told the desk holds it once another session here commits that`, () => {
    let early = true
    return sweep({
      prepare: async () => {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/k.txt": "base\n" })
        write(root, { ".gitignore": "notes/k.txt\n", "notes/k.txt": text })
        git(root, ["add", ".gitignore"])
        git(root, ["commit", "-q", "-m", "ignore it"])
        git(root, ["rm", "-q", "--cached", "notes/k.txt"])
        return root
      },
      act: (root) => commitHere(root),
      input: { paths: ["notes/k.txt"], tidy },
      check: async (root, answer, said) => {
        assert.doesNotMatch(JSON.stringify(answer), /now holds|make it again|isn't there|once more/u, said)
        // Until Desk has read what was changed here, it can't tell whose removal this is.
        const neutral = /If you wanted that, nothing is left to do/u.test(JSON.stringify(answer))
        if (!neutral) early = false
        assert.ok(early || !neutral, said)
        assert.equal(await onDisk(root, "notes/k.txt"), text, said)
        assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/k.txt"]), "", said)
      },
    })
  })
}

for (const flags of [["--assume-unchanged"], ["--skip-worktree"], ["--assume-unchanged", "--skip-worktree"]]) {
  test(`the steps keep an edit Git was told not to look at with ${flags.join(" and ")}`, () => sweep({
    prepare: async () => {
      const root = await deskHolding({ "notes/b.md": "base\n", "notes/c.md": "base\n", "notes/d.md": "base\n" })
      for (const flag of flags) git(root, ["update-index", flag, "notes/c.md", "notes/d.md"])
      write(root, { "notes/b.md": "base\nour b\n", "notes/c.md": "base\nonly here\n" })
      return root
    },
    act: (root) => landElsewhere(root, { "notes/b.md": THEIRS, "notes/c.md": THEIRS, "notes/d.md": THEIRS }),
    input: { paths: ["notes"] },
    check: async (root, answer, said) => {
      const steps = stepsOf(answer)
      runStep(root, stepSaying(steps, /run this first/u))
      assert.equal(await onDisk(root, "notes/c.md"), "base\nonly here\n", said)
      assert.equal(await onDisk(root, "notes/d.md"), THEIRS, said)
      const told = steps.filter(({ argv }) => argv?.includes("update-index"))
      assert.deepEqual(told.map(({ argv }) => argv[4]).sort(), flags.map((flag) => flag.replace("--", "--no-")), said)
      for (const step of told) runStep(root, step)
      write(root, { "notes/b.md": `${THEIRS}our b\n`, "notes/c.md": `${THEIRS}only here\n` })
      const again = await save(root, { paths: ["notes"] })
      assert.equal(again.status, "committed", `${said}\nthen ${JSON.stringify(again)}`)
      assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "base\ntheir line\nonly here", said)
      assert.equal(git(root, ["show", "HEAD:notes/d.md"]), THEIRS.trim(), said)
    },
  }))
}

test("a desk inside a bigger repository isn't confused by a file of the same name at the top", async () => {
  const answers = []
  for (const top of [undefined, "theirs\n"]) {
    const root = await deskHolding({ ".gitignore": "out/\n", "desk/notes/b.md": "base\n" })
    for (const dir of ["notes/out", "desk/notes/out"]) await fs.mkdir(path.join(root, dir), { recursive: true })
    write(root, { "desk/notes/out/x.md": "only here\n", "desk/notes/b.md": "base\nour b\n", ...(top ? { "notes/out/x.md": top } : {}) })
    const { answer, raced } = await saveWhile(8, () => landElsewhere(root, { "desk/notes/out/x.md": "theirs\n", "desk/notes/b.md": THEIRS }), () => save(path.join(root, "desk"), { paths: ["notes"] }))
    assert.equal(raced, true)
    const steps = stepsOf(answer)
    runStep(path.join(root, "desk"), stepSaying(steps, /run this first/u))
    assert.equal(await onDisk(root, "desk/notes/out/x.md"), "only here\n", JSON.stringify(answer))
    answers.push(steps.map(({ step }) => step.replace(/[0-9a-f]{40,}/gu, "")))
  }
  assert.match(answers[0].join("\n"), /Another commit changed notes\/out\/x\.md, and this checkout has its own/u)
  assert.deepEqual(answers[1], answers[0])
})
