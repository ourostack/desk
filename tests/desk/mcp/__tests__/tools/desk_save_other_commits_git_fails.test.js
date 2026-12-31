// When a Git call fails after another session's commit landed, a save still keeps that commit and says truly whether its own was made (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { rmSync, writeFileSync } from "node:fs"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTree } from "../_remove_tree.js"
import { THEIRS, git, commitHere, deskHolding, failing, landElsewhere, onDisk, save, withSpawn, write } from "./_other_commits.js"

const skip = process.platform === "win32" ? "the branches are the same there, and starting this many Git processes takes minutes" : false
const adds = (args) => args.includes("add")
const edit = (root) => write(root, { "notes/a.md": "base\nour line\n" })
const deleteIt = (root) => rmSync(path.join(root, "notes/a.md"))
const theirEdit = (root) => landElsewhere(root, { "notes/a.md": THEIRS })
const theirText = { "notes/a.md": THEIRS }
const deletedHere = (root) => assert.ok(commitHere(root, ["rm", "-q", "--cached", "notes/a.md"]))

const SCENARIOS = {
  "an edit, with nothing landing": { change: edit, input: { paths: ["notes/a.md"] }, ours: "notes/a.md" },
  "a tidy, with nothing landing": { change: edit, input: { paths: ["notes/a.md"], tidy: true }, ours: "notes/a.md" },
  "an edit, once their edit landed before it was staged": { change: edit, input: { paths: ["notes"] }, when: adds, land: theirEdit, holds: theirText, ours: "notes/a.md" },
  "an edit, once their edit landed after it was staged": { change: edit, input: { paths: ["notes"] }, when: adds, after: true, land: theirEdit, holds: theirText, ours: "notes/a.md" },
  "a deletion they committed first": { change: deleteIt, input: { paths: ["notes/a.md"] }, when: adds, land: deletedHere, holds: { "notes/a.md": null } },
  "a tidy's deletion they committed first": { change: deleteIt, input: { paths: ["notes/a.md"], tidy: true }, when: adds, land: deletedHere, holds: { "notes/a.md": null } },
  "`files` they replaced here": {
    change: () => {},
    input: { files: [{ path: "notes/a.md", content: "base\nour line\n" }] },
    when: adds,
    after: true,
    land: (root) => {
      write(root, theirText)
      assert.ok(commitHere(root, ["add", "notes/a.md"]))
    },
    holds: theirText,
  },
  "a tidy's move of a file they edited": { change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]), input: { paths: ["notes/a.md", "notes/moved.md"], tidy: true }, when: (args) => args.includes("--name-status"), after: true, land: theirEdit, holds: theirText },
  "an edit, once a repository's first commit landed as the save began": {
    change: (root) => {
      git(root, ["update-ref", "-d", "HEAD"])
      edit(root)
    },
    input: { paths: ["notes/a.md"] },
    when: (args) => args.includes("--others"),
    after: true,
    land: (root) => {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
      git(root, ["update-index", "--add", "--cacheinfo", `100644,${git(root, ["hash-object", "-w", "--stdin"], { input: THEIRS })},notes/c.md`], { env })
      git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-m", "theirs"])])
    },
    holds: { "notes/c.md": THEIRS },
    ours: "notes/a.md",
  },
  "a deletion whose hook stages every changed file": {
    // With a runner passed in, a save ends in `git commit` itself, which lets such a hook commit what it likes.
    runners: [true],
    change: (root) => {
      git(root, ["rm", "-q", "notes/a.md"])
      writeFileSync(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\ngit add -u\n", { mode: 0o755 })
    },
    input: { paths: ["notes/a.md"] },
    when: (args) => args.includes("--name-status"),
    after: true,
    land: (root) => landElsewhere(root, { "notes/b.md": THEIRS }),
    holds: { "notes/b.md": THEIRS },
  },
}

const committed = (root, file) => git(root, ["ls-tree", "--name-only", "HEAD", file]) === "" ? null : `${git(root, ["show", `HEAD:${file}`])}\n`

for (const [name, { change, input, when, after, land, holds = {}, ours, runners = [true, false] }] of Object.entries(SCENARIOS)) {
  for (const own of runners) {
    test(`${name}: any one Git call can fail, ${own ? "with Desk's own runner" : "with a runner passed in"}`, { skip }, async () => {
      let places = 0
      for (let nth = 1; nth < 150; nth += 1) {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        change(root)
        const { spawn, landed, failed } = failing({ when, after, land: () => land(root), nth })
        const answer = own ? await withSpawn(spawn, () => save(root, input)) : await desk_save({ deskRoot: root, input: { message: "ours", ...input }, spawnGit: spawn, schedulePush: () => {} })
        const said = `with call ${nth} failing: ${JSON.stringify(answer)}`
        assert.ok(landed(), said)
        for (const [file, text] of Object.entries(holds)) assert.equal(committed(root, file), text, said)
        const made = git(root, ["log", "--format=%s"]).split("\n").some((subject) => subject.startsWith("ours"))
        if (made) assert.match(answer.status, /^(?:committed|commit_unknown)$/u, said)
        else if ((name === "a deletion they committed first" || name === "a tidy's deletion they committed first") && answer.status === "committed") {
          assert.match(answer.desk_note, /Another session committed.*That commit already held exactly these changes/u, said)
          assert.equal(await onDisk(root, "notes/a.md"), null, said)
        } else {
          assert.notEqual(answer.status, "committed", said)
          if (ours) assert.ok(answer.commit?.reason, said)
        }
        if (ours) assert.equal(await onDisk(root, ours), "base\nour line\n", said)
        await removeTree(root)
        if (!failed()) break
        places += 1
      }
      assert.ok(places > 5, `only ${places} places were tried`)
    })
  }
}
