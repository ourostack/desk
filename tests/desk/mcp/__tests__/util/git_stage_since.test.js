// What Desk reads about commits that landed since a save began (#4310): each answer is right or null, never a wrong list.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { changedBetween, commitIndexPaths, emptyTree, entryOnDisk, readBackCommit, stagedSince, standingSince } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { THEIRS, deskHolding, failing, git, landElsewhere, landMany, manyNames, putInConflict, realSpawn, write } from "../tools/_other_commits.js"

const windows = process.platform === "win32"
const head = (root) => git(root, ["rev-parse", "HEAD"])
const blob = (root, text) => `100644 ${git(root, ["hash-object", "--stdin"], { input: text })}`

// A desk with an edit staged, one unstaged, a file Git ignores and one Git was told not to look at, and a commit landed on all four.
async function busyDesk() {
  const root = await deskHolding({ ".gitignore": "out/\n", "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/f.md": "base\n" })
  const base = head(root)
  write(root, { "notes/a.md": "ours\n", "notes/f.md": "ours\n" })
  git(root, ["add", "notes/a.md"])
  git(root, ["update-index", "--assume-unchanged", "notes/f.md"])
  write(root, { "notes/b.md": "ours\n" })
  mkdirSync(path.join(root, "out"))
  write(root, { "out/x.md": "ours\n", "loose": "ours\n" })
  landElsewhere(root, { "notes/a.md": THEIRS, "notes/b.md": THEIRS, "notes/f.md": THEIRS, "out/x.md": THEIRS, "loose/y.md": THEIRS })
  return { root, base, now: head(root) }
}

test("a Git call that fails while Desk reads what landed gives null, never a wrong list", async () => {
  const { root, base, now } = await busyDesk()
  const reads = {
    "the empty tree": (spawn) => emptyTree(root, spawn),
    "what is staged": (spawn) => stagedSince(root, ["."], base, spawn),
    "what is staged on an unborn branch": (spawn) => stagedSince(root, ["."], "", spawn),
    "what changed": (spawn) => changedBetween(root, ["notes/a.md", "loose/y.md"], base, now, null, spawn),
    "what changed since an unborn branch": (spawn) => changedBetween(root, ["notes/a.md"], "", now, null, spawn),
  }
  for (const [name, read] of Object.entries(reads)) {
    assert.notEqual(read(realSpawn), null, name)
    let nth = 1
    for (; nth < 30; nth += 1) {
      const { spawn, failed } = failing({ nth })
      const answer = read(spawn)
      if (!failed()) break
      assert.equal(answer, null, `${name}, with call ${nth} failing`)
    }
    assert.ok(nth > 1, name)
  }
  const whole = standingSince(root, ["."], base, now, realSpawn)
  for (let nth = 1; nth < 30; nth += 1) {
    const { spawn, failed } = failing({ nth })
    const standing = standingSince(root, ["."], base, now, spawn)
    if (!failed()) break
    if (standing === null) continue
    assert.deepEqual([...standing.keys()], [...whole.keys()], `with call ${nth} failing`)
    for (const [file, found] of standing) {
      const { disk, ...rest } = whole.get(file)
      assert.deepEqual([found.base, found.head, found.index], [rest.base, rest.head, rest.index], `${file}, with call ${nth} failing`)
      assert.ok(found.disk === null || found.disk === disk, `${file}, with call ${nth} failing`)
    }
  }
})

test("a staged move with one side already committed by another session is only its other side", async () => {
  for (const [landed, left] of [[{ "notes/a.md": null }, { status: "A", paths: ["notes/moved.md"] }], [{ "notes/moved.md": "base\n" }, { status: "D", paths: ["notes/a.md"] }]]) {
    const root = await deskHolding({ "notes/a.md": "base\n" })
    const base = head(root)
    git(root, ["mv", "notes/a.md", "notes/moved.md"])
    landElsewhere(root, landed)
    assert.deepEqual(stagedSince(root, ["notes"], base, realSpawn).everything, [left])
  }
})

test("each file another commit changed is described as it stands here", async () => {
  const root = await deskHolding({ "notes/conflict.md": "base\n", "notes/deleted.md": "base\n", "notes/plain.md": "base\n", "notes/b.md": "base\n" })
  const base = head(root)
  putInConflict(root, "notes/conflict.md")
  rmSync(path.join(root, "notes/deleted.md"))
  write(root, { "notes/conflict.md": "mine\n", loose: "mine\n" })
  landElsewhere(root, { "notes/conflict.md": THEIRS, "notes/deleted.md": THEIRS, "notes/plain.md": THEIRS, "top.md": THEIRS, "new/deep/x.md": THEIRS, "loose/x.md": THEIRS, "notes/b.md/x.md": THEIRS })
  const standing = standingSince(root, ["."], base, head(root), realSpawn)
  const [was, theirs] = [blob(root, "base\n"), blob(root, THEIRS)]
  const of = (file) => {
    const { versions, ...rest } = standing.get(file)
    return rest
  }
  assert.equal(of("notes/conflict.md").index, null)
  assert.deepEqual(of("notes/deleted.md"), { base: was, head: theirs, index: was, disk: "" })
  assert.deepEqual(of("notes/plain.md"), { base: was, head: theirs, index: was, disk: was })
  assert.deepEqual(of("top.md"), { base: "", head: theirs, index: "", disk: "" })
  assert.deepEqual(of("new/deep/x.md"), { base: "", head: theirs, index: "", disk: "" })
  assert.deepEqual(of("loose/x.md"), { base: "", head: theirs, index: "", disk: "", keptOut: "loose" })
  assert.deepEqual(of("notes/b.md/x.md"), { base: "", head: theirs, index: "", disk: "" })
})

test("an unborn branch's first commit counts every file as added", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  const standing = standingSince(root, ["."], "", head(root), realSpawn)
  assert.deepEqual([...standing.keys()], ["notes/a.md"])
  assert.equal(standing.get("notes/a.md").base, "")
})

test("a first commit that landed and was undone again leaves nothing to report", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  git(root, ["update-ref", "-d", "HEAD"])
  assert.deepEqual(standingSince(root, ["."], "", "", realSpawn), new Map())
})

test("a file whose name Git can't be handed on a line is never said to hold a committed version", { skip: windows ? "Windows has no such file names" : false }, async () => {
  const file = 'notes/"q"\n.md'
  const root = await deskHolding({ [file]: "base\n" })
  const base = head(root)
  write(root, { [file]: "ours\n" })
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  git(root, ["read-tree", "HEAD"], { env })
  const theirs = git(root, ["hash-object", "-w", "--stdin"], { input: THEIRS })
  git(root, ["update-index", "-z", "--index-info"], { env, input: `100644 ${theirs}\t${file}\0` })
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "theirs"])])
  assert.equal(standingSince(root, ["notes"], base, head(root), realSpawn).get(file).disk, null)
})

test("more files than one command line holds are each still accounted for", { skip: windows ? "too slow there" : false }, async () => {
  const files = manyNames()
  const root = await deskHolding({ "notes/a.md": "base\n" })
  const base = head(root)
  landElsewhere(root, { "notes/a.md": THEIRS })
  const between = head(root)
  assert.equal(readBackCommit(root, files, "ours", base, [], realSpawn).readback, "absent")
  landMany(root, files, "ours\n", "ours")
  const standing = standingSince(root, ["."], between, head(root), realSpawn)
  assert.equal(standing.size, files.length)
  assert.equal(standing.get(files[7]).head, blob(root, "ours\n"))
  const ours = blob(root, "ours\n")
  const expected = files.map((file) => `${ours}\t${file}`).sort()
  assert.equal(readBackCommit(root, files, "ours", base, expected, realSpawn).readback, "committed")
  assert.equal(readBackCommit(root, files, "ours", base, null, realSpawn).readback, "unknown")
})

test("a name too long for the disk is an error, not a missing file", { skip: windows ? "Windows reports it as missing" : false }, () => {
  assert.throws(() => entryOnDisk(`/${"x".repeat(5000)}`), { code: "ENAMETOOLONG" })
})

const wide = async (files, seeded) => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  if (seeded) landMany(root, files, "base\n")
  return root
}

test("deleting more files than one command line holds commits, or says which Git call failed", { skip: windows ? "too slow there" : false }, async () => {
  const files = manyNames()
  const root = await wide(files, true)
  const before = head(root)
  for (const call of ["read-tree", "update-index", "write-tree"]) {
    const { spawn } = failing({ when: (args) => args.includes(call), nth: 1 })
    const answer = commitIndexPaths(root, files, [], "ours", spawn, undefined, { head: before, acceptSame: true, budgetMs: 60_000 })
    assert.equal(answer.ok, false, call)
    assert.match(answer.stderr, new RegExp(`git ${call} failed: fatal: this call was made to fail`, "u"))
    assert.equal(head(root), before, call)
  }
  const answer = commitIndexPaths(root, files, [], "ours", realSpawn, undefined, { head: before, acceptSame: true, budgetMs: 60_000 })
  assert.equal(answer.ok, true, answer.stderr)
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), "notes/a.md")
})

test("a repository's first commit can hold more files than one command line does", { skip: windows ? "too slow there" : false }, async () => {
  const files = manyNames()
  const root = await wide(files, false)
  const sha = git(root, ["rev-parse", "HEAD:notes/a.md"])
  git(root, ["update-ref", "-d", "HEAD"])
  const answer = commitIndexPaths(root, files, files.map((file) => ({ mode: "100644", sha, stage: "0", path: file })), "ours", realSpawn, undefined, { head: "", acceptSame: true, budgetMs: 60_000 })
  assert.equal(answer.ok, true, answer.stderr)
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").length, files.length)
})

for (const [what, hook, made] of [["stages every changed file", "git add -u", []], ["stages a file of its own", "echo made > made.txt\ngit add made.txt", ["made.txt"]]]) {
  for (const unborn of [true, false]) {
    test(`a hook that ${what} keeps ${unborn ? "the repository's first commit" : "a commit"} another session made`, async () => {
      const root = await deskHolding({ "notes/a.md": "base\n", "notes/theirs.md": THEIRS })
      const theirs = head(root)
      const entry = { mode: "100644", sha: git(root, ["hash-object", "-w", "--stdin"], { input: "ours\n" }), stage: "0", path: "notes/ours.md" }
      let base = ""
      if (!unborn) {
        base = theirs
        landElsewhere(root, { "notes/more.md": THEIRS })
      } else rmSync(path.join(root, "notes/theirs.md"))
      writeFileSync(path.join(root, ".git/hooks/pre-commit"), `#!/bin/sh\n${hook}\n`, { mode: 0o755 })
      const answer = commitIndexPaths(root, ["notes/ours.md"], [entry], "ours", realSpawn, undefined, { head: base, asGitCommit: true, acceptSame: true, budgetMs: 60_000 })
      assert.equal(answer.ok, true, answer.stderr)
      const held = git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n")
      assert.deepEqual(held.filter((file) => file !== "notes/ours.md"), [...made, "notes/a.md", ...(unborn ? [] : ["notes/more.md"]), "notes/theirs.md"])
    })
  }
}
